//! The desktop follows a phone's screen (--enable-resize=phone): while a phone uses it,
//! the desktop takes a shape that fits the phone and ordinary windows are maximized, since
//! they keep their size when the desktop shrinks and would mostly end up off screen. The
//! next desktop browser to connect gets the old size and windows back.

use crate::hub::Hub;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{AtomEnum, ClientMessageEvent, ConnectionExt as _, EventMask};
use x11rb::rust_connection::RustConnection;

#[derive(Default, Serialize, Deserialize)]
struct State {
    /// The desktop's size before a phone changed it; `None` when no phone has.
    normal: Option<(u32, u32)>,
    /// Windows that were maximized for the phone.
    fitted: Vec<u32>,
}

pub struct Phone {
    display: Option<String>,
    file: PathBuf,
    state: Mutex<State>,
    /// Held while windows are being moved, which takes a second or two.
    moving: Mutex<()>,
    /// Counts requests, so work for one that was overtaken is dropped.
    turn: AtomicU64,
}

impl Phone {
    pub fn new(display: Option<String>) -> Arc<Self> {
        let dir = std::env::var("XDG_RUNTIME_DIR").unwrap_or_else(|_| "/tmp".into());
        let name = display.as_deref().unwrap_or(":0").replace([':', '/'], "_");
        let file = PathBuf::from(dir).join(format!("voxl-phone{name}.json"));
        // A restart while a phone was in use must not lose the size to go back to.
        let state = std::fs::read(&file)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        Arc::new(Phone {
            display,
            file,
            state: Mutex::new(state),
            moving: Mutex::new(()),
            turn: AtomicU64::new(0),
        })
    }

    fn save(&self, s: &State) {
        if s.normal.is_none() {
            let _ = std::fs::remove_file(&self.file);
        } else if let Ok(b) = serde_json::to_vec(s) {
            let _ = std::fs::write(&self.file, b);
        }
    }

    /// A phone wants the desktop at `want`.
    pub fn enter(self: &Arc<Self>, hub: &Arc<Hub>, want: (u32, u32)) {
        {
            let mut s = self.state.lock();
            if s.normal.is_none() {
                s.normal = Some(size(hub));
                self.save(&s);
            }
        }
        self.apply(hub, want, true);
    }

    /// A desktop browser connected: undo what a phone changed.
    pub fn leave(self: &Arc<Self>, hub: &Arc<Hub>) {
        let normal = self.state.lock().normal;
        if let Some(want) = normal {
            self.apply(hub, want, false);
        }
    }

    /// A desktop browser picked a size: it also becomes the one to go back to after a phone.
    pub fn choose(self: &Arc<Self>, hub: &Arc<Hub>, want: (u32, u32)) {
        let phone = {
            let mut s = self.state.lock();
            let phone = s.normal.is_some();
            if phone {
                s.normal = Some(want);
                self.save(&s);
            }
            phone
        };
        if phone || want != size(hub) {
            self.apply(hub, want, false);
        }
    }

    fn apply(self: &Arc<Self>, hub: &Arc<Hub>, want: (u32, u32), phone: bool) {
        let turn = self.turn.fetch_add(1, Ordering::SeqCst) + 1;
        // Windows only need drawing afresh when the desktop's size changes, not each time
        // someone comes back to the page.
        let resized = want != size(hub);
        *hub.resize_req.lock() = (want != size(hub)).then_some(want);
        hub.wake();
        let (me, hub) = (self.clone(), hub.clone());
        std::thread::spawn(move || {
            let start = Instant::now();
            while size(&hub) != want && start.elapsed() < Duration::from_secs(5) {
                std::thread::sleep(Duration::from_millis(50));
            }
            // Let the window manager take in the new size first.
            std::thread::sleep(Duration::from_millis(400));
            let _moving = me.moving.lock();
            if me.turn.load(Ordering::SeqCst) != turn {
                return;
            }
            let windows = match Windows::open(me.display.as_deref()) {
                Ok(w) => w,
                Err(e) => return log::warn!("fitting windows: {e}"),
            };
            if phone {
                let changed = windows.fit();
                let mut s = me.state.lock();
                s.fitted.extend(changed);
                s.fitted.sort_unstable();
                s.fitted.dedup();
                me.save(&s);
                drop(s);
                if resized {
                    windows.refresh(&[]);
                }
            } else {
                if size(&hub) != want {
                    // Kept for the next desktop browser to try again.
                    return log::warn!("the desktop did not go back to {}x{}", want.0, want.1);
                }
                let fitted = std::mem::take(&mut *me.state.lock()).fitted;
                me.save(&State::default());
                windows.restore(&fitted);
                if resized {
                    windows.refresh(&fitted);
                }
            }
        });
    }
}

fn size(hub: &Hub) -> (u32, u32) {
    (
        hub.width.load(Ordering::Relaxed),
        hub.height.load(Ordering::Relaxed),
    )
}

struct Windows {
    conn: RustConnection,
    root: u32,
}

impl Windows {
    fn open(display: Option<&str>) -> Result<Self, String> {
        let (conn, n) = RustConnection::connect(display).map_err(|e| e.to_string())?;
        let root = conn.setup().roots[n].root;
        Ok(Windows { conn, root })
    }

    fn atom(&self, name: &str) -> u32 {
        self.conn
            .intern_atom(false, name.as_bytes())
            .ok()
            .and_then(|c| c.reply().ok())
            .map_or(0, |r| r.atom)
    }

    /// A property's 32-bit values; empty when the window has gone or lacks it.
    fn values(&self, window: u32, name: &str) -> Vec<u32> {
        self.conn
            .get_property(false, window, self.atom(name), AtomEnum::ANY, 0, 4096)
            .ok()
            .and_then(|c| c.reply().ok())
            .and_then(|r| r.value32().map(Iterator::collect))
            .unwrap_or_default()
    }

    /// Ask the window manager to maximize a window, or to undo that.
    fn maximize(&self, window: u32, on: bool) {
        let data = [
            u32::from(on),
            self.atom("_NET_WM_STATE_MAXIMIZED_VERT"),
            self.atom("_NET_WM_STATE_MAXIMIZED_HORZ"),
            1,
            0,
        ];
        let event = ClientMessageEvent::new(32, window, self.atom("_NET_WM_STATE"), data);
        let mask = EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY;
        let _ = self.conn.send_event(false, self.root, mask, event);
    }

    /// The ordinary application windows, and whether each is maximized.
    fn ordinary(&self) -> Vec<(u32, bool)> {
        let normal = self.atom("_NET_WM_WINDOW_TYPE_NORMAL");
        let skip = [
            self.atom("_NET_WM_STATE_SKIP_TASKBAR"),
            self.atom("_NET_WM_STATE_MODAL"),
            self.atom("_NET_WM_STATE_FULLSCREEN"),
        ];
        let full = [
            self.atom("_NET_WM_STATE_MAXIMIZED_VERT"),
            self.atom("_NET_WM_STATE_MAXIMIZED_HORZ"),
        ];
        self.values(self.root, "_NET_CLIENT_LIST")
            .into_iter()
            .filter_map(|w| {
                let kinds = self.values(w, "_NET_WM_WINDOW_TYPE");
                let state = self.values(w, "_NET_WM_STATE");
                let ordinary = (kinds.is_empty() || kinds.contains(&normal))
                    && !state.iter().any(|s| skip.contains(s))
                    && self.values(w, "WM_TRANSIENT_FOR").is_empty();
                ordinary.then(|| (w, full.iter().all(|f| state.contains(f))))
            })
            .collect()
    }

    /// Maximizes ordinary windows; returns the ones that were not already.
    fn fit(&self) -> Vec<u32> {
        let changed: Vec<u32> = self
            .ordinary()
            .into_iter()
            .filter(|&(_, maximized)| !maximized)
            .map(|(w, _)| w)
            .collect();
        for &w in &changed {
            self.maximize(w, true);
        }
        self.sync();
        changed
    }

    /// Maximizes the maximized windows afresh: some applications, Chromium among them,
    /// keep drawing at their old size when the desktop changes size underneath them.
    fn refresh(&self, skip: &[u32]) {
        std::thread::sleep(Duration::from_millis(400));
        let windows: Vec<u32> = self
            .ordinary()
            .into_iter()
            .filter(|(w, maximized)| *maximized && !skip.contains(w))
            .map(|(w, _)| w)
            .collect();
        for &w in &windows {
            self.maximize(w, false);
        }
        self.sync();
        std::thread::sleep(Duration::from_millis(800));
        for &w in &windows {
            self.maximize(w, true);
        }
        self.sync();
    }

    fn restore(&self, windows: &[u32]) {
        let present = self.values(self.root, "_NET_CLIENT_LIST");
        for &w in windows.iter().filter(|w| present.contains(w)) {
            self.maximize(w, false);
        }
        self.sync();
    }

    fn sync(&self) {
        let _ = self.conn.get_input_focus().map(|c| c.reply());
    }
}
