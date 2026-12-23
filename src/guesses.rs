//! Wrong passwords by the address they came from. The first few only cost a second each;
//! after that the address is locked out, longer with every further wrong one, and even the
//! right password is refused until the time is up, since letting it in would let the guessing
//! go on.
//! Sending the same wrong password again counts once: a page left open with an outdated
//! password in its link retries it for as long as it stays open.

use axum::extract::{ConnectInfo, Request};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};

/// Wrong passwords before the first lockout.
const FREE: u32 = 5;
/// Seconds locked out after the FREEth wrong password and each one after it.
const LOCKS: &[u64] = &[60, 5 * 60, 15 * 60, 3600];
/// An address starts afresh after this long without a wrong password.
const FORGET: u64 = 24 * 3600;
/// Addresses remembered at once, so that many senders can't fill the memory.
const MAX_SENDERS: usize = 10_000;

#[derive(Debug, PartialEq)]
pub enum Tried {
    Right,
    Wrong,
    /// Not looked at: this many seconds are left.
    Locked(u64),
}

struct Sender {
    wrong: u32,
    last_guess: String,
    last_time: u64,
    until: u64,
}

#[derive(Default)]
pub struct Guesses(Mutex<HashMap<String, Sender>>);

impl Guesses {
    /// Records that `from` sent `guess` at `now` (seconds) and says what to answer.
    pub fn tried(&self, from: &str, guess: &str, right: bool, now: u64) -> Tried {
        let mut senders = self.0.lock();
        if let Some(s) = senders.get(from).filter(|s| s.until > now) {
            return Tried::Locked(s.until - now);
        }
        if right {
            senders.remove(from);
            return Tried::Right;
        }
        if senders.len() >= MAX_SENDERS && !senders.contains_key(from) {
            senders.retain(|_, s| s.last_time + FORGET > now);
            if senders.len() >= MAX_SENDERS {
                let oldest = senders
                    .iter()
                    .min_by_key(|(_, s)| s.last_time)
                    .map(|(k, _)| k.clone());
                oldest.map(|k| senders.remove(&k));
            }
        }
        let s = senders.entry(from.to_string()).or_insert(Sender {
            wrong: 0,
            last_guess: String::new(),
            last_time: now,
            until: 0,
        });
        if s.last_time + FORGET <= now {
            s.wrong = 0;
        }
        if s.wrong == 0 || s.last_guess != guess {
            s.wrong += 1;
            s.last_guess = guess.to_string();
            if let Some(over) = s.wrong.checked_sub(FREE) {
                s.until = now + LOCKS[(over as usize).min(LOCKS.len() - 1)];
            }
        }
        s.last_time = now;
        Tried::Wrong
    }
}

/// The address a request came from.
pub fn sender(req: &Request) -> String {
    let peer = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0.ip());
    let header = |name| req.headers().get(name).and_then(|v| v.to_str().ok());
    let forwarded = header("cf-connecting-ip")
        // Each proxy adds the address it saw at the end; what comes before is the
        // sender's own claim.
        .or_else(|| header("x-forwarded-for").and_then(|v| v.rsplit(',').next()));
    address(peer, forwarded)
}

/// Only a proxy on this machine (a tunnel, nginx) is believed about who it speaks for.
fn address(peer: Option<IpAddr>, forwarded: Option<&str>) -> String {
    let Some(peer) = peer.map(|p| p.to_canonical()) else {
        return "unknown".into();
    };
    let ip = forwarded
        .filter(|_| peer.is_loopback())
        .and_then(|f| f.trim().parse::<IpAddr>().ok())
        .map_or(peer, |f| f.to_canonical());
    match ip {
        IpAddr::V4(ip) => ip.to_string(),
        // One IPv6 customer has at least a /64 to send from.
        IpAddr::V6(ip) if !ip.is_loopback() => {
            let s = ip.segments();
            format!("{:x}:{:x}:{:x}:{:x}::/64", s[0], s[1], s[2], s[3])
        }
        ip => ip.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrong_passwords_lock_an_address_out_for_longer_and_longer() {
        let g = Guesses::default();
        for i in 1..FREE {
            assert_eq!(g.tried("a", &i.to_string(), false, 1000), Tried::Wrong);
        }
        assert_eq!(g.tried("a", "x", false, 1000), Tried::Wrong);
        // Locked, for the right password too; others are not.
        assert_eq!(g.tried("a", "right", true, 1000), Tried::Locked(60));
        assert_eq!(g.tried("a", "y", false, 1059), Tried::Locked(1));
        assert_eq!(g.tried("b", "right", true, 1000), Tried::Right);
        // Each further wrong one locks for longer, up to an hour.
        let mut now = 1060;
        for lock in [300, 900, 3600, 3600] {
            assert_eq!(g.tried("a", &now.to_string(), false, now), Tried::Wrong);
            assert_eq!(g.tried("a", "right", true, now), Tried::Locked(lock));
            now += lock;
        }
        // The right one after that clears the record.
        assert_eq!(g.tried("a", "right", true, now), Tried::Right);
        assert_eq!(g.tried("a", "z", false, now), Tried::Wrong);
        assert_eq!(g.tried("a", "right", true, now), Tried::Right);
    }

    #[test]
    fn repeats_count_once_and_old_ones_are_forgotten() {
        let g = Guesses::default();
        for _ in 0..50 {
            assert_eq!(g.tried("a", "outdated", false, 1000), Tried::Wrong);
        }
        assert_eq!(g.tried("a", "right", true, 1000), Tried::Right);
        for i in 1..FREE {
            g.tried("a", &i.to_string(), false, 1000);
        }
        assert_eq!(g.tried("a", "x", false, 1000 + FORGET), Tried::Wrong);
        assert_eq!(g.tried("a", "right", true, 1000 + FORGET), Tried::Right);
    }

    #[test]
    fn memory_is_bounded() {
        let g = Guesses::default();
        for i in 0..MAX_SENDERS + 10 {
            g.tried(&i.to_string(), "x", false, 1000 + i as u64);
        }
        assert_eq!(g.0.lock().len(), MAX_SENDERS);
    }

    #[test]
    fn only_a_local_proxy_is_believed() {
        let ip = |s: &str| Some(s.parse().unwrap());
        assert_eq!(address(ip("192.0.2.1"), Some("192.0.2.9")), "192.0.2.1");
        assert_eq!(address(ip("127.0.0.1"), Some(" 192.0.2.9")), "192.0.2.9");
        assert_eq!(address(ip("::ffff:192.0.2.1"), None), "192.0.2.1");
        assert_eq!(address(ip("127.0.0.1"), Some("junk")), "127.0.0.1");
        assert_eq!(address(ip("2001:db8:1:2:3::4"), None), "2001:db8:1:2::/64");
        assert_eq!(address(None, Some("192.0.2.9")), "unknown");
    }
}
