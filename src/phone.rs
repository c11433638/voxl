//! The desktop follows a phone's screen (--enable-resize=phone): while a phone uses it,
//! the desktop takes a shape that fits the phone and ordinary windows are maximized, since
//! they keep their size when the desktop shrinks and would mostly end up off screen. The
//! panels are hidden to make room; phones have their own way to switch programs (home.rs).
//! When the phone is put away, the old size and windows come back for a desktop browser that
//! is watching, or else for the next one to connect.

use crate::hub::Hub;
use crate::windows::Windows;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// A phone may be back after a moment, as when its connection broke.
const PUT_AWAY: Duration = Duration::from_secs(3);

#[derive(Default, Serialize, Deserialize)]
struct State {
    /// The desktop's size before a phone changed it; `None` when no phone has.
    normal: Option<(u32, u32)>,
    /// Windows that were maximized for the phone.
    fitted: Vec<u32>,
    /// Panels that were hidden.
    #[serde(default)]
    hidden: Vec<u32>,
}

pub struct Phone {
    display: Option<String>,
    file: PathBuf,
    state: Mutex<State>,
    /// Held while windows are being moved, which takes a second or two.
    moving: Mutex<()>,
    /// Counts requests, so work for one that was overtaken is dropped.
    turn: AtomicU64,
    /// The original phone request, so a newly opened app can change the floor.
    requested: Mutex<Option<(u64, (u32, u32))>>,
    /// The desktop's size changed, and the windows have not been drawn afresh since.
    stale: AtomicBool,
    /// Someone looks after windows opened meanwhile.
    watching: AtomicBool,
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
            requested: Mutex::new(None),
            stale: AtomicBool::new(false),
            watching: AtomicBool::new(false),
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
        let (me, hub) = (self.clone(), hub.clone());
        std::thread::spawn(move || {
            let windows = Windows::open(me.display.as_deref());
            let target = if phone {
                windows
                    .as_ref()
                    .map_or(want, |win| me.target(&hub, win, want))
            } else {
                want
            };
            {
                let mut requested = me.requested.lock();
                if me.turn.load(Ordering::SeqCst) != turn {
                    return;
                }
                *requested = phone.then_some((turn, want));
                me.request_size(&hub, target);
            }
            let want = target;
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
            let windows = match windows {
                Ok(w) => w,
                Err(e) => return log::warn!("fitting windows: {e}"),
            };
            if phone {
                let panels = windows.panels();
                windows.show(&panels, false);
                let changed = windows.fit();
                me.remember(changed, panels);
                if me.stale.swap(false, Ordering::SeqCst) {
                    windows.refresh(&[]);
                }
                me.watch(&hub);
            } else {
                if size(&hub) != want {
                    // Kept for the next desktop browser to try again.
                    return log::warn!("the desktop did not go back to {}x{}", want.0, want.1);
                }
                let State { fitted, hidden, .. } = std::mem::take(&mut *me.state.lock());
                me.save(&State::default());
                windows.show(&hidden, true);
                windows.restore(&fitted);
                if me.stale.swap(false, Ordering::SeqCst) {
                    windows.refresh(&fitted);
                }
            }
        });
    }

    fn target(&self, hub: &Hub, windows: &Windows, want: (u32, u32)) -> (u32, u32) {
        let max = *hub.resize_max.lock();
        max.map_or(want, |limit| {
            crate::screen::fit_apps(want, windows.minimum_area(), limit)
        })
    }

    fn request_size(&self, hub: &Hub, want: (u32, u32)) {
        let changed = want != size(hub);
        if changed {
            self.stale.store(true, Ordering::SeqCst);
        }
        *hub.resize_req.lock() = changed.then_some(want);
        hub.wake();
    }

    fn remember(&self, fitted: Vec<u32>, hidden: Vec<u32>) {
        if fitted.is_empty() && hidden.is_empty() {
            return;
        }
        let mut s = self.state.lock();
        let State {
            fitted: f,
            hidden: h,
            ..
        } = &mut *s;
        for (all, new) in [(f, fitted), (h, hidden)] {
            all.extend(new);
            all.sort_unstable();
            all.dedup();
        }
        self.save(&s);
    }

    /// Fits windows that open from now on, once each, until a phone's changes are undone,
    /// and undoes them once only desktop browsers are left.
    fn watch(self: &Arc<Self>, hub: &Arc<Hub>) {
        if self.watching.swap(true, Ordering::SeqCst) {
            return;
        }
        let (me, hub) = (self.clone(), hub.clone());
        std::thread::spawn(move || {
            if let Err(e) = me.look_after(&hub) {
                log::warn!("fitting windows: {e}");
            }
            me.watching.store(false, Ordering::SeqCst);
        });
    }

    fn look_after(self: &Arc<Self>, hub: &Arc<Hub>) -> Result<(), String> {
        let windows = Windows::open(self.display.as_deref())?;
        // When the last phone was in use, until its changes are being undone.
        let mut used = Some(Instant::now());
        let mut clients = windows.values(windows.root, "_NET_CLIENT_LIST");
        loop {
            std::thread::sleep(Duration::from_millis(700));
            match viewers(hub) {
                (true, _) => used = Some(Instant::now()),
                (false, true) if used.is_some_and(|t| t.elapsed() >= PUT_AWAY) => {
                    used = None;
                    self.leave(hub);
                }
                _ => {}
            }
            let _moving = self.moving.lock();
            if self.state.lock().normal.is_none() {
                return Ok(());
            }
            // Their marks tell windows apart that got the number of one just closed.
            let new = windows.unfitted();
            let current = windows.values(windows.root, "_NET_CLIENT_LIST");
            if current != clients || !new.is_empty() {
                clients = current;
                let request = *self.requested.lock();
                if let Some((turn, want)) = request {
                    let target = self.target(hub, &windows, want);
                    if target != size(hub) && self.turn.load(Ordering::SeqCst) == turn {
                        let _request = self.requested.lock();
                        if self.turn.load(Ordering::SeqCst) == turn {
                            self.request_size(hub, target);
                        }
                        drop(_request);
                        let start = Instant::now();
                        while size(hub) != target
                            && start.elapsed() < Duration::from_secs(5)
                            && self.turn.load(Ordering::SeqCst) == turn
                        {
                            std::thread::sleep(Duration::from_millis(50));
                        }
                        if self.turn.load(Ordering::SeqCst) != turn {
                            continue;
                        }
                        windows.refresh(&[]);
                    }
                }
            }
            if new.is_empty() {
                if !windows.sync() {
                    return Err("the display is gone".into());
                }
                continue;
            }
            let mut panels = windows.panels();
            panels.retain(|w| new.contains(w));
            windows.show(&panels, false);
            self.remember(windows.fit_some(&new), panels);
        }
    }
}

/// Whether phones, and whether others, are being looked at.
fn viewers(hub: &Hub) -> (bool, bool) {
    let clients = hub.clients.lock();
    let any = |phone: bool| {
        let mut of_kind = clients
            .iter()
            .filter(|c| c.phone.load(Ordering::Relaxed) == phone);
        of_kind.any(|c| c.looking())
    };
    // Its page doesn't take pictures while a video plays in the phone's own player.
    let watching = hub.watching.load(Ordering::Relaxed);
    (watching || any(true), any(false))
}

fn size(hub: &Hub) -> (u32, u32) {
    (
        hub.width.load(Ordering::Relaxed),
        hub.height.load(Ordering::Relaxed),
    )
}
