//! Wrong passwords by the address they came from. The first two only cost a second each,
//! the next ones a longer and longer wait, and the fifth in a row locks the address out for a
//! day. Until the time is up even the right password is refused, since letting it in would
//! let the guessing go on. Someone signed in can unlock an address (login.rs).
//! Sending the same wrong password again counts once: a page left open with an outdated
//! password in its link retries it for as long as it stays open.

use crate::logins::{Entry, Kind};
use axum::extract::{ConnectInfo, Request};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};

/// Seconds to wait after the first wrong password in a row, the second and so on; the last
/// one stands for all that follow.
const WAITS: [u64; 5] = [0, 0, 60, 5 * 60, LOCKED];
/// A wait this long is called a lock.
pub const LOCKED: u64 = 24 * 3600;
/// An address starts afresh after this long without a wrong password.
const FORGET: u64 = 7 * 24 * 3600;
/// Addresses remembered at once, so that many senders can't fill the memory.
const MAX_SENDERS: usize = 10_000;

#[derive(Debug, PartialEq)]
pub enum Tried {
    Right,
    /// That many in a row now, and so many seconds to wait.
    Wrong {
        times: u32,
        wait: u64,
    },
    /// The same wrong one as before, which doesn't count.
    Again,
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
            s.last_time = now;
            let wait = WAITS[(s.wrong as usize).min(WAITS.len()) - 1];
            s.until = now + wait;
            let times = s.wrong;
            return Tried::Wrong { times, wait };
        }
        s.last_time = now;
        Tried::Again
    }

    /// Takes up what the log of sign-ins says, oldest first, after a restart.
    pub fn restore(&self, entries: &[Entry]) {
        let mut senders = self.0.lock();
        for e in entries {
            senders.remove(&e.from);
            if e.kind == Kind::Wrong {
                let sender = Sender {
                    wrong: e.times,
                    last_guess: String::new(),
                    last_time: e.at,
                    until: e.at + u64::from(e.wait),
                };
                senders.insert(e.from.clone(), sender);
            }
        }
    }

    /// The addresses that have to wait, and until when.
    pub fn waiting(&self, now: u64) -> HashMap<String, u64> {
        let senders = self.0.lock();
        let waiting = senders.iter().filter(|(_, s)| s.until > now);
        waiting.map(|(from, s)| (from.clone(), s.until)).collect()
    }

    /// Lets an address start afresh; says whether it had wrong ones.
    pub fn unlock(&self, from: &str) -> bool {
        self.0.lock().remove(from).is_some()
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

    fn wrong(times: u32, wait: u64) -> Tried {
        Tried::Wrong { times, wait }
    }

    #[test]
    fn wrong_passwords_in_a_row_cost_more_and_more_time() {
        let g = Guesses::default();
        let mut now = 1000;
        for (i, wait) in [0, 0, 60, 300, LOCKED, LOCKED].into_iter().enumerate() {
            let times = i as u32 + 1;
            assert_eq!(
                g.tried("a", &times.to_string(), false, now),
                wrong(times, wait)
            );
            if wait > 0 {
                // For the right password too; others are not held up.
                assert_eq!(g.tried("a", "right", true, now), Tried::Locked(wait));
                assert_eq!(g.tried("a", "x", false, now + wait - 1), Tried::Locked(1));
                assert_eq!(g.tried("b", "right", true, now), Tried::Right);
            }
            now += wait;
        }
        // The right one after that clears the record.
        assert_eq!(g.tried("a", "right", true, now), Tried::Right);
        assert_eq!(g.tried("a", "z", false, now), wrong(1, 0));
        assert_eq!(g.tried("a", "right", true, now), Tried::Right);
    }

    #[test]
    fn repeats_count_once_and_old_ones_are_forgotten() {
        let g = Guesses::default();
        assert_eq!(g.tried("a", "outdated", false, 1000), wrong(1, 0));
        for _ in 0..50 {
            assert_eq!(g.tried("a", "outdated", false, 1000), Tried::Again);
        }
        assert_eq!(g.tried("a", "x", false, 1000), wrong(2, 0));
        assert_eq!(g.tried("a", "y", false, 1000 + FORGET), wrong(1, 0));
    }

    #[test]
    fn a_restart_unlocks_nobody_but_someone_signed_in_can() {
        let entry = |at, kind, from: &str, times, wait| Entry {
            at,
            kind,
            from: from.into(),
            how: crate::logins::How::Page,
            agent: String::new(),
            times,
            wait,
        };
        let g = Guesses::default();
        g.restore(&[
            entry(1000, Kind::Wrong, "a", 4, 300),
            entry(1300, Kind::Wrong, "a", 5, LOCKED as u32),
            entry(1300, Kind::Wrong, "b", 2, 0),
            entry(1300, Kind::Wrong, "c", 2, 0),
            entry(1301, Kind::Right, "c", 0, 0),
        ]);
        assert_eq!(
            g.waiting(1400),
            HashMap::from([("a".into(), 1300 + LOCKED)])
        );
        assert_eq!(g.tried("b", "x", false, 1400), wrong(3, 60));
        assert_eq!(g.tried("c", "x", false, 1400), wrong(1, 0));
        assert!(g.unlock("a") && !g.unlock("a"));
        assert_eq!(g.tried("a", "right", true, 1400), Tried::Right);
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
