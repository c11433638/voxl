//! Picture and sound settings that viewers can change while voxl runs. The command line
//! gives the defaults; what differs from them is kept in a file, so it survives restarts.
//! One encoder serves everyone, so the settings are the same for all viewers.

use crate::video::VideoConfig;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Values {
    /// Most frames per second.
    pub fps: u32,
    /// Quality while things move and once they are still (x264 CRF: lower is better).
    pub crf: u32,
    pub still_crf: u32,
    /// Ceiling and floor of the adaptive bitrate.
    pub max_kbps: u32,
    pub min_kbps: u32,
    pub threads: u32,
    pub audio_kbps: u32,
}

/// The settings a viewer changed; the rest keep their defaults.
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Changes {
    #[serde(skip_serializing_if = "Option::is_none")]
    fps: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    crf: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    still_crf: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_kbps: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    min_kbps: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    threads: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    audio_kbps: Option<u32>,
}

pub struct Tuning {
    defaults: Values,
    max_threads: u32,
    file: Option<PathBuf>,
    changes: Mutex<Changes>,
}

impl Tuning {
    pub fn new(cfg: &VideoConfig, audio_bitrate: i32, max_threads: u32) -> Self {
        let dir = std::env::var_os("XDG_STATE_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/state")));
        Self::open(
            Values {
                fps: cfg.fps,
                crf: cfg.crf.round() as u32,
                still_crf: cfg.paintover_crf.round() as u32,
                max_kbps: cfg.max_kbps,
                min_kbps: cfg.min_kbps,
                threads: cfg.threads,
                audio_kbps: audio_bitrate.max(0) as u32 / 1000,
            },
            max_threads,
            dir.map(|d| d.join("voxl/settings.json")),
        )
    }

    fn open(defaults: Values, max_threads: u32, file: Option<PathBuf>) -> Self {
        let saved = file
            .as_ref()
            .and_then(|f| std::fs::read(f).ok())
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        Tuning {
            defaults,
            max_threads,
            file,
            changes: Mutex::new(saved),
        }
    }

    /// The settings in force. Values from viewers and the file are kept within what the
    /// encoder takes; the command line's are used as they are.
    pub fn values(&self) -> Values {
        let (d, c) = (self.defaults, self.changes.lock().clone());
        let pick = |v: Option<u32>, default: u32, min: u32, max: u32| {
            v.map_or(default, |v| v.clamp(min, max.max(min)))
        };
        let max_kbps = pick(c.max_kbps, d.max_kbps, 500, 100_000);
        Values {
            fps: pick(c.fps, d.fps, 5, 60),
            crf: pick(c.crf, d.crf, 10, 45),
            still_crf: pick(c.still_crf, d.still_crf, 10, 45),
            max_kbps,
            min_kbps: pick(c.min_kbps, d.min_kbps, 100, 100_000).min(max_kbps),
            threads: pick(c.threads, d.threads, 1, self.max_threads),
            audio_kbps: pick(c.audio_kbps, d.audio_kbps, 16, 320),
        }
    }

    /// Applies a viewer's changes, JSON like {"fps":30}, or null for the defaults. Says
    /// whether anything is different now.
    pub fn change(&self, json: &str) -> bool {
        let Ok(new) = serde_json::from_str::<Option<Changes>>(json) else {
            return false;
        };
        let before = self.values();
        {
            let mut c = self.changes.lock();
            *c = match new {
                None => Changes::default(),
                Some(n) => {
                    // A setting put back to its default follows the command line again.
                    let merge = |new: Option<u32>, old: Option<u32>, default: u32| {
                        new.or(old).filter(|&v| v != default)
                    };
                    let d = self.defaults;
                    Changes {
                        fps: merge(n.fps, c.fps, d.fps),
                        crf: merge(n.crf, c.crf, d.crf),
                        still_crf: merge(n.still_crf, c.still_crf, d.still_crf),
                        max_kbps: merge(n.max_kbps, c.max_kbps, d.max_kbps),
                        min_kbps: merge(n.min_kbps, c.min_kbps, d.min_kbps),
                        threads: merge(n.threads, c.threads, d.threads),
                        audio_kbps: merge(n.audio_kbps, c.audio_kbps, d.audio_kbps),
                    }
                }
            };
        }
        let changed = self.values() != before;
        if changed {
            self.save();
        }
        changed
    }

    fn save(&self) {
        let Some(file) = &self.file else { return };
        let write = || {
            if let Some(dir) = file.parent() {
                std::fs::create_dir_all(dir)?;
            }
            std::fs::write(file, serde_json::to_vec(&*self.changes.lock())?)
        };
        if let Err(e) = write() {
            log::warn!("could not save the settings: {e}");
        }
    }

    /// The video settings with the changes applied.
    pub fn apply(&self, cfg: &VideoConfig) -> VideoConfig {
        let (v, d) = (self.values(), self.defaults);
        // The command line may give fractions, which the settings do not show.
        let crf = |v: u32, default: u32, exact: f32| if v == default { exact } else { v as f32 };
        VideoConfig {
            fps: v.fps,
            crf: crf(v.crf, d.crf, cfg.crf),
            paintover_crf: crf(v.still_crf, d.still_crf, cfg.paintover_crf),
            max_kbps: v.max_kbps,
            min_kbps: v.min_kbps,
            threads: v.threads,
            ..cfg.clone()
        }
    }

    /// For the `hello` message.
    pub fn describe(&self) -> serde_json::Value {
        serde_json::json!({
            "now": self.values(),
            "defaults": self.defaults,
            "maxThreads": self.max_threads,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DEFAULTS: Values = Values {
        fps: 30,
        crf: 24,
        still_crf: 16,
        max_kbps: 6000,
        min_kbps: 1500,
        threads: 2,
        audio_kbps: 128,
    };

    #[test]
    fn changes_are_clamped_kept_and_undone() {
        let dir = std::env::temp_dir().join(format!("voxl-tuning-{}", std::process::id()));
        let file = Some(dir.join("settings.json"));
        let t = Tuning::open(DEFAULTS, 4, file.clone());
        assert_eq!(t.values(), DEFAULTS);
        assert!(t.change(r#"{"fps":60,"maxKbps":1000,"threads":99}"#));
        let v = t.values();
        assert_eq!((v.fps, v.max_kbps, v.threads, v.crf), (60, 1000, 4, 24));
        // The floor cannot be above the ceiling.
        assert_eq!(v.min_kbps, 1000);
        // Nonsense changes nothing.
        for bad in ["", "x", "[]x", r#"{"fps":-1}"#, r#"{"fps":"a"}"#, "{}"] {
            assert!(!t.change(bad), "{bad}");
        }
        // Another start reads them back, with other defaults for the rest.
        let other = Values {
            crf: 20,
            ..DEFAULTS
        };
        let v = Tuning::open(other, 4, file.clone()).values();
        assert_eq!((v.fps, v.crf), (60, 20));
        assert!(t.change("null"));
        assert_eq!(Tuning::open(DEFAULTS, 4, file).values(), DEFAULTS);
        let _ = std::fs::remove_dir_all(dir);
    }
}
