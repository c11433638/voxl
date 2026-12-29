//! The log of sign-ins: when, from which address, with which device, and whether the
//! password was right. The settings show it (web/src/client/logins.ts), and after a restart
//! it tells which addresses were locked out (guesses.rs). Passwords that were tried are not
//! in it.

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::PathBuf;

/// Entries kept of each kind, so that someone guessing can't push out the right ones.
const KEEP: usize = 500;
/// More than those may gather before the file is written anew.
const SLACK: usize = 100;
/// Programs and links send the password with every request: that counts as one sign-in for
/// this many seconds.
const SAME: u64 = 24 * 3600;
const AGENT: usize = 300;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Right,
    Wrong,
    /// Someone signed in let the address try again.
    Unlocked,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum How {
    /// On the login page.
    Page,
    /// With the password in the address.
    Link,
    /// With an Authorization header, as programs do.
    Program,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Entry {
    /// Seconds since the epoch.
    pub at: u64,
    pub kind: Kind,
    pub from: String,
    pub how: How,
    /// The browser or program, in its own words.
    pub agent: String,
    /// How many wrong ones in a row that made.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub times: u32,
    /// Seconds the address then has to wait.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub wait: u32,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

#[derive(Default)]
pub struct Logins {
    /// Oldest first.
    entries: Mutex<Vec<Entry>>,
    file: Option<PathBuf>,
}

impl Logins {
    pub fn load(file: Option<PathBuf>) -> Self {
        let text = file.as_ref().and_then(|f| std::fs::read(f).ok());
        let text = String::from_utf8_lossy(&text.unwrap_or_default()).into_owned();
        let read = |l| serde_json::from_str(l).ok();
        let entries: Vec<Entry> = text.lines().filter_map(read).collect();
        let cut = entries.len() < text.lines().count();
        let log = Logins {
            entries: Mutex::new(entries),
            file,
        };
        // A crash cut a line off. The next one would be added to that, and lost with it.
        if cut {
            if let Err(e) = log.write(&log.entries.lock()) {
                log::warn!("writing the log of sign-ins: {e}");
            }
        }
        log
    }

    pub fn entries(&self) -> Vec<Entry> {
        self.entries.lock().clone()
    }

    pub fn add(&self, mut entry: Entry) {
        if let Some((i, _)) = entry.agent.char_indices().nth(AGENT) {
            entry.agent.truncate(i);
        }
        let mut entries = self.entries.lock();
        if entry.kind == Kind::Right {
            let before = |e: &&Entry| e.at + SAME > entry.at;
            let known = |e: &Entry| {
                e.kind == Kind::Right
                    && (e.how, &e.from, &e.agent) == (entry.how, &entry.from, &entry.agent)
            };
            if entry.how != How::Page && entries.iter().rev().take_while(before).any(known) {
                return;
            }
            log::info!("signed in from {}", entry.from);
        }
        let mut line = serde_json::to_vec(&entry).unwrap_or_default();
        line.push(b'\n');
        entries.push(entry);
        let saved = match trim(&mut entries) {
            true => self.write(&entries),
            false => self.append(&line),
        };
        if let Err(e) = saved {
            log::warn!("writing the log of sign-ins: {e}");
        }
    }

    fn append(&self, line: &[u8]) -> std::io::Result<()> {
        let Some(file) = &self.file else {
            return Ok(());
        };
        file.parent().map(std::fs::create_dir_all).transpose()?;
        private(std::fs::OpenOptions::new().append(true))
            .open(file)?
            .write_all(line)
    }

    fn write(&self, entries: &[Entry]) -> std::io::Result<()> {
        let Some(file) = &self.file else {
            return Ok(());
        };
        let mut text = Vec::new();
        for e in entries {
            serde_json::to_writer(&mut text, e)?;
            text.push(b'\n');
        }
        let part = file.with_extension("jsonl.part");
        private(std::fs::OpenOptions::new().write(true).truncate(true))
            .open(&part)?
            .write_all(&text)?;
        std::fs::rename(part, file)
    }
}

/// Creates the file for its owner only.
pub fn private(options: &mut std::fs::OpenOptions) -> &mut std::fs::OpenOptions {
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(options, 0o600);
    options.create(true)
}

/// Drops the oldest entries of a kind there are too many of, and says whether it did.
fn trim(entries: &mut Vec<Entry>) -> bool {
    let mut dropped = false;
    for wrong in [true, false] {
        let of_kind = |e: &Entry| (e.kind == Kind::Wrong) == wrong;
        let count = entries.iter().filter(|e| of_kind(e)).count();
        if count <= KEEP + SLACK {
            continue;
        }
        let mut extra = count - KEEP;
        entries.retain(|e| {
            let drop = extra > 0 && of_kind(e);
            extra -= usize::from(drop);
            !drop
        });
        dropped = true;
    }
    dropped
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(at: u64, kind: Kind, from: &str, how: How) -> Entry {
        Entry {
            at,
            kind,
            from: from.into(),
            how,
            agent: "x".into(),
            times: 0,
            wait: 0,
        }
    }

    #[test]
    fn keeps_the_log_across_restarts_for_the_owner_only() {
        let dir = std::env::temp_dir().join(format!("voxl-logins-{}", std::process::id()));
        let file = dir.join("state/logins.jsonl");
        let log = Logins::load(Some(file.clone()));
        let mut long = entry(1, Kind::Wrong, "a", How::Page);
        long.agent = "é".repeat(1000);
        long.times = 3;
        long.wait = 60;
        log.add(long);
        log.add(entry(2, Kind::Right, "b", How::Page));
        let saved = Logins::load(Some(file.clone())).entries();
        assert_eq!(saved, log.entries());
        assert_eq!(saved[0].agent.chars().count(), AGENT);
        assert_eq!((saved[0].times, saved[0].wait), (3, 60));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&file).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        // A line cut off by a crash loses only itself.
        let mut text = std::fs::read(&file).unwrap();
        text.extend(b"{\"at\":1,\"ki");
        std::fs::write(&file, text).unwrap();
        let log = Logins::load(Some(file.clone()));
        log.add(entry(3, Kind::Right, "c", How::Page));
        let from = |l: &Logins| {
            l.entries()
                .iter()
                .map(|e| e.from.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(from(&log), ["a", "b", "c"]);
        assert_eq!(from(&Logins::load(Some(file))), ["a", "b", "c"]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn programs_count_once_a_day() {
        let log = Logins::default();
        for at in 0..50 {
            log.add(entry(at, Kind::Right, "a", How::Program));
        }
        assert_eq!(log.entries().len(), 1);
        log.add(entry(51, Kind::Right, "b", How::Program));
        log.add(entry(SAME, Kind::Right, "a", How::Program));
        assert_eq!(log.entries().len(), 3);
        // Each time on the login page is one of its own.
        log.add(entry(SAME, Kind::Right, "a", How::Page));
        log.add(entry(SAME, Kind::Right, "a", How::Page));
        assert_eq!(log.entries().len(), 5);
    }

    #[test]
    fn guessing_does_not_push_out_the_right_ones() {
        let log = Logins::default();
        log.add(entry(0, Kind::Right, "me", How::Page));
        for at in 1..3000 {
            log.add(entry(at, Kind::Wrong, "them", How::Page));
        }
        let entries = log.entries();
        assert!(entries.len() <= KEEP + SLACK + 1);
        assert_eq!(entries[0].from, "me");
        assert_eq!(entries.last().unwrap().at, 2999);
    }
}
