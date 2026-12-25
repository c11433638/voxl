//! The programs that phones show first in their sheet (home.rs): those chosen there, else
//! the ones started from it most, lately above all.

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;

/// How many to show while none are chosen: a row.
const ROW: usize = 5;
const MOST_CHOSEN: usize = 50;
/// After this long (seconds) a start counts half.
const HALF: f64 = 14.0 * 86400.0;

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
struct Use {
    /// The starts, each worth less by its age, as of `at` (seconds since the epoch).
    score: f64,
    at: u64,
}

impl Use {
    fn now(self, now: u64) -> f64 {
        self.score * 0.5f64.powf(now.saturating_sub(self.at) as f64 / HALF)
    }
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
struct Kept {
    chosen: Vec<String>,
    used: HashMap<String, Use>,
}

#[derive(Default)]
pub struct Shortcuts {
    file: Option<PathBuf>,
    kept: Mutex<Kept>,
}

pub fn now() -> u64 {
    let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
    since.map_or(0, |d| d.as_secs())
}

impl Shortcuts {
    pub fn load() -> Self {
        let dir = std::env::var_os("XDG_STATE_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/state")));
        Self::open(dir.map(|d| d.join("voxl/shortcuts.json")))
    }

    fn open(file: Option<PathBuf>) -> Self {
        let saved = file.as_ref().and_then(|f| std::fs::read(f).ok());
        let kept = saved.and_then(|json| {
            serde_json::from_slice(&json)
                .inspect_err(|e| log::warn!("the saved shortcuts are unusable: {e}"))
                .ok()
        });
        Shortcuts {
            file,
            kept: Mutex::new(kept.unwrap_or_default()),
        }
    }

    /// Replaces the file as a whole, so that it is never half written.
    fn save(&self, kept: &Kept) -> std::io::Result<()> {
        let Some(file) = &self.file else {
            return Ok(());
        };
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let part = file.with_extension("json.part");
        std::fs::write(&part, serde_json::to_vec(kept)?)?;
        std::fs::rename(part, file)
    }

    pub fn started(&self, id: &str, now: u64) {
        let mut kept = self.kept.lock();
        let used = kept.used.entry(id.into()).or_default();
        *used = Use {
            score: used.now(now) + 1.0,
            at: now,
        };
        if let Err(e) = self.save(&kept) {
            log::warn!("counting the programs' starts: {e}");
        }
    }

    /// Shows these from now on, in this order; with none, those started most.
    pub fn choose(&self, mut ids: Vec<String>) -> Result<(), String> {
        let mut seen = std::collections::HashSet::new();
        ids.retain(|id| seen.insert(id.clone()));
        if ids.len() > MOST_CHOSEN {
            return Err("too many shortcuts".into());
        }
        let mut kept = self.kept.lock();
        kept.chosen = ids;
        self.save(&kept)
            .map_err(|e| format!("saving the shortcuts: {e}"))
    }

    /// The programs to show first, and whether a person chose them. `all` are the programs
    /// there are, each with whether it is a usual one, which fill up the row.
    pub fn first(&self, all: &[(&str, bool)], now: u64) -> (Vec<String>, bool) {
        let kept = self.kept.lock();
        let there = |id: &str| all.iter().any(|(a, _)| *a == id);
        let chosen: Vec<_> = kept.chosen.iter().filter(|c| there(c)).cloned().collect();
        if !chosen.is_empty() {
            return (chosen, true);
        }
        let mut used: Vec<_> = kept.used.iter().filter(|(id, _)| there(id)).collect();
        used.sort_by(|a, b| b.1.now(now).total_cmp(&a.1.now(now)).then(a.0.cmp(b.0)));
        let mut first: Vec<String> = used.into_iter().map(|(id, _)| id.clone()).collect();
        for (id, _) in all.iter().filter(|(_, usual)| *usual) {
            if !first.iter().any(|f| f == id) {
                first.push((*id).into());
            }
        }
        first.truncate(ROW);
        (first, false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: u64 = 86400;
    const ALL: [(&str, bool); 7] = [
        ("web", true),
        ("term", true),
        ("files", true),
        ("a", false),
        ("b", false),
        ("c", false),
        ("d", false),
    ];

    #[test]
    fn shows_the_most_used_first() {
        let s = Shortcuts::default();
        let first = |now| s.first(&ALL, now).0;
        assert_eq!(first(0), ["web", "term", "files"]);
        for id in ["b", "files", "b", "gone"] {
            s.started(id, 0);
        }
        assert_eq!(first(0), ["b", "files", "web", "term"]);
        // What was used a lot long ago gives way.
        s.started("a", 60 * DAY);
        assert_eq!(first(60 * DAY), ["a", "b", "files", "web", "term"]);
        s.started("c", 60 * DAY);
        s.started("d", 60 * DAY);
        assert_eq!(first(60 * DAY), ["a", "c", "d", "b", "files"]);
    }

    #[test]
    fn shows_the_chosen_ones_and_remembers_them() {
        let dir = std::env::temp_dir().join(format!("voxl-shortcuts-{}", std::process::id()));
        let file = Some(dir.join("voxl/shortcuts.json"));
        let s = Shortcuts::open(file.clone());
        s.started("a", 0);
        let ids = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        s.choose(ids(&["d", "term", "d", "gone"])).unwrap();
        let again = Shortcuts::open(file);
        for s in [&s, &again] {
            assert_eq!(s.first(&ALL, 0), (ids(&["d", "term"]), true));
        }
        assert!(s.choose((0..99).map(|n| n.to_string()).collect()).is_err());
        again.choose(vec![]).unwrap();
        let (first, chosen) = again.first(&ALL, 0);
        assert!(!chosen && first[0] == "a");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
