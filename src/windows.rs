//! The desktop's windows, by way of the window manager (EWMH).

use std::time::Duration;
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{
    AtomEnum, ClientMessageEvent, ConnectionExt as _, EventMask, PropMode,
};
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;

/// How often `fit` tried a window: a window manager that is still opening one ignores that.
/// Once it worked, whoever changes the window's size means it.
const MARK: &str = "_VOXL_FITTED";
const TRIES: u32 = 3;

pub struct Windows {
    pub conn: RustConnection,
    pub root: u32,
}

impl Windows {
    pub fn open(display: Option<&str>) -> Result<Self, String> {
        let (conn, n) = RustConnection::connect(display).map_err(|e| e.to_string())?;
        let root = conn.setup().roots[n].root;
        Ok(Windows { conn, root })
    }

    pub fn atom(&self, name: &str) -> u32 {
        self.conn
            .intern_atom(false, name.as_bytes())
            .ok()
            .and_then(|c| c.reply().ok())
            .map_or(0, |r| r.atom)
    }

    /// A property's 32-bit values; empty when the window has gone or lacks it.
    pub fn values(&self, window: u32, name: &str) -> Vec<u32> {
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
        self.tell(window, "_NET_WM_STATE", data);
    }

    /// Ask the window manager to do something with a window.
    fn tell(&self, window: u32, what: &str, data: [u32; 5]) {
        let event = ClientMessageEvent::new(32, window, self.atom(what), data);
        let mask = EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY;
        let _ = self.conn.send_event(false, self.root, mask, event);
    }

    /// Brings a window to the front, on its own workspace: left to themselves, some window
    /// managers move the window to the one that shows instead.
    pub fn activate(&self, window: u32) {
        if let Some(n) = self.workspace(window) {
            if n != self.workspaces().1 {
                self.show_workspace(n);
            }
        }
        // 2: on behalf of the user, so the window manager does it without asking.
        self.tell(
            window,
            "_NET_ACTIVE_WINDOW",
            [2, x11rb::CURRENT_TIME, 0, 0, 0],
        );
        self.sync();
    }

    /// How many workspaces there are, and which one shows.
    pub fn workspaces(&self) -> (u32, u32) {
        let first = |name| self.values(self.root, name).first().copied();
        (
            first("_NET_NUMBER_OF_DESKTOPS").unwrap_or(1),
            first("_NET_CURRENT_DESKTOP").unwrap_or(0),
        )
    }

    /// The workspace a window is on; `None` for one that shows on all.
    pub fn workspace(&self, window: u32) -> Option<u32> {
        let on = self.values(window, "_NET_WM_DESKTOP").first().copied();
        on.filter(|&n| n != u32::MAX)
    }

    pub fn show_workspace(&self, n: u32) {
        let data = [n, x11rb::CURRENT_TIME, 0, 0, 0];
        self.tell(self.root, "_NET_CURRENT_DESKTOP", data);
        self.sync();
    }

    /// Closes a window as its close button does; the program may still ask something.
    pub fn close(&self, window: u32) {
        self.tell(
            window,
            "_NET_CLOSE_WINDOW",
            [x11rb::CURRENT_TIME, 2, 0, 0, 0],
        );
        self.sync();
    }

    fn bytes(&self, window: u32, property: u32) -> Vec<u8> {
        self.conn
            .get_property(false, window, property, AtomEnum::ANY, 0, 4096)
            .ok()
            .and_then(|c| c.reply().ok())
            .map_or(Vec::new(), |r| r.value)
    }

    /// Both parts of the window's class, in lower case.
    pub fn class(&self, window: u32) -> Vec<String> {
        String::from_utf8_lossy(&self.bytes(window, AtomEnum::WM_CLASS.into()))
            .to_lowercase()
            .split('\0')
            .filter(|c| !c.is_empty())
            .map(String::from)
            .collect()
    }

    pub fn title(&self, window: u32) -> String {
        let mut title = self.bytes(window, self.atom("_NET_WM_NAME"));
        if title.is_empty() {
            title = self.bytes(window, AtomEnum::WM_NAME.into());
        }
        String::from_utf8_lossy(&title).into_owned()
    }

    pub fn active(&self) -> Option<u32> {
        let active = self.values(self.root, "_NET_ACTIVE_WINDOW");
        active.first().copied().filter(|&w| w != 0)
    }

    /// Only Chrome's GTK open dialog. Save and folder dialogs share the same role.
    pub fn chrome_chooser(&self) -> Option<u32> {
        let w = self.chrome_dialog()?;
        self.is_open_dialog(w).then_some(w)
    }

    pub fn is_open_dialog(&self, w: u32) -> bool {
        matches!(
            self.title(w).as_str(),
            "Open File"
                | "Open Files"
                | "Open"
                | "打开文件"
                | "打开多个文件"
                | "打开"
                | "開啟檔案"
                | "開啟"
        )
    }

    pub fn chrome_dialog(&self) -> Option<u32> {
        let w = self.active()?;
        if self.bytes(w, self.atom("WM_WINDOW_ROLE")) != b"GtkFileChooserDialog" {
            return None;
        }
        // With a desktop portal the dialog belongs to GTK's service and
        // WM_TRANSIENT_FOR identifies the browser that requested it.
        let mut class = self.class(w);
        if class.iter().any(|c| c == "xdg-desktop-portal-gtk") {
            class = self.class(*self.values(w, "WM_TRANSIENT_FOR").first()?);
        }
        class
            .iter()
            .any(|c| {
                matches!(
                    c.as_str(),
                    "google-chrome" | "chromium" | "chromium-browser"
                )
            })
            .then_some(w)
    }

    /// The windows a person switches between, topmost first.
    pub fn switchable(&self) -> Vec<u32> {
        let normal = self.atom("_NET_WM_WINDOW_TYPE_NORMAL");
        let skip = self.atom("_NET_WM_STATE_SKIP_TASKBAR");
        let mut windows = self.values(self.root, "_NET_CLIENT_LIST_STACKING");
        if windows.is_empty() {
            windows = self.values(self.root, "_NET_CLIENT_LIST");
        }
        windows.retain(|&w| {
            let kinds = self.values(w, "_NET_WM_WINDOW_TYPE");
            (kinds.is_empty() || kinds.contains(&normal))
                && !self.values(w, "_NET_WM_STATE").contains(&skip)
        });
        windows.reverse();
        windows
    }

    /// The desktop's panels, those hidden excepted.
    pub fn panels(&self) -> Vec<u32> {
        let dock = self.atom("_NET_WM_WINDOW_TYPE_DOCK");
        let mut windows = self.values(self.root, "_NET_CLIENT_LIST");
        windows.retain(|&w| self.values(w, "_NET_WM_WINDOW_TYPE").contains(&dock));
        windows
    }

    /// Hides windows from everyone, the window manager included, which gives the room they
    /// took to the others; or shows them again.
    pub fn show(&self, windows: &[u32], on: bool) {
        for &w in windows {
            // One may be gone by now.
            let _ = if on {
                self.conn.map_window(w).map(|c| c.check())
            } else {
                self.conn.unmap_window(w).map(|c| c.check())
            };
        }
        self.sync();
    }

    /// Whether the window in use fills the whole screen, as a video may.
    pub fn fullscreen(&self) -> bool {
        let full = self.atom("_NET_WM_STATE_FULLSCREEN");
        self.active()
            .is_some_and(|w| self.values(w, "_NET_WM_STATE").contains(&full))
    }

    /// The ordinary application windows, and whether each is maximized.
    pub fn ordinary(&self) -> Vec<(u32, bool)> {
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

    /// Minimum client area for resizable applications, excluding dialogs, panels
    /// and fixed-size utilities. Never rewrite the application's own size hints.
    pub fn minimum_area(&self) -> (u32, u32) {
        use x11rb::properties::WmSizeHints;
        let mut min = (0, 0);
        for (id, _) in self.ordinary() {
            let Some(hints) = WmSizeHints::get_normal_hints(&self.conn, id)
                .ok()
                .and_then(|cookie| cookie.reply().ok())
                .flatten()
            else {
                continue;
            };
            if let Some((w, h)) = hints.min_size {
                if Some((w, h)) == hints.max_size {
                    continue;
                }
                if (1..=4096).contains(&w) {
                    min.0 = min.0.max(w as u32);
                }
                if (1..=4096).contains(&h) {
                    min.1 = min.1.max(h as u32);
                }
            }
        }
        min
    }

    /// Maximizes ordinary windows; returns the ones that were not already.
    pub fn fit(&self) -> Vec<u32> {
        self.fit_some(&self.values(self.root, "_NET_CLIENT_LIST"))
    }

    /// The same for some windows only.
    pub fn fit_some(&self, windows: &[u32]) -> Vec<u32> {
        let ordinary = self.ordinary();
        let mut changed = Vec::new();
        for &w in windows {
            let tries = if ordinary.contains(&(w, false)) {
                self.maximize(w, true);
                changed.push(w);
                self.tries(w) + 1
            } else {
                TRIES
            };
            let (mark, kind) = (self.atom(MARK), AtomEnum::CARDINAL);
            let mode = PropMode::REPLACE;
            let _ = self.conn.change_property32(mode, w, mark, kind, &[tries]);
        }
        self.sync();
        changed
    }

    fn tries(&self, window: u32) -> u32 {
        self.values(window, MARK).first().copied().unwrap_or(0)
    }

    /// The windows `fit` hasn't dealt with yet.
    pub fn unfitted(&self) -> Vec<u32> {
        let mut windows = self.values(self.root, "_NET_CLIENT_LIST");
        windows.retain(|&w| self.tries(w) < TRIES);
        windows
    }

    /// Maximizes the maximized windows afresh: some applications, Chromium among them,
    /// keep drawing at their old size when the desktop changes size underneath them.
    pub fn refresh(&self, skip: &[u32]) {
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

    pub fn restore(&self, windows: &[u32]) {
        let present = self.values(self.root, "_NET_CLIENT_LIST");
        for &w in windows.iter().filter(|w| present.contains(w)) {
            self.maximize(w, false);
        }
        self.sync();
    }

    /// Waits until the server has done everything so far; says whether it is still there.
    pub fn sync(&self) -> bool {
        let answer = self.conn.get_input_focus();
        answer.is_ok_and(|c| c.reply().is_ok())
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Placement {
    id: u32,
    class: Vec<String>,
    pid: Option<u32>,
    x: i32,
    y: i32,
    w: u16,
    h: u16,
    max: bool,
}
impl Windows {
    fn placement(&self, id: u32, max: bool) -> Option<Placement> {
        let g = self.conn.get_geometry(id).ok()?.reply().ok()?;
        let pos = self
            .conn
            .translate_coordinates(id, self.root, 0, 0)
            .ok()?
            .reply()
            .ok()?;
        let border = self.values(id, "_NET_FRAME_EXTENTS");
        Some(Placement {
            id,
            class: self.class(id),
            pid: self.values(id, "_NET_WM_PID").first().copied(),
            x: i32::from(pos.dst_x) - border.first().copied().unwrap_or(0) as i32,
            y: i32::from(pos.dst_y) - border.get(2).copied().unwrap_or(0) as i32,
            w: g.width,
            h: g.height,
            max,
        })
    }
    fn place(&self, saved: Vec<Placement>) -> Result<usize, ()> {
        let current = self.ordinary();
        let screen = self
            .conn
            .get_geometry(self.root)
            .map_err(|_| ())?
            .reply()
            .map_err(|_| ())?;
        let mut count = 0;
        for p in saved.into_iter().take(128) {
            let Some(&(_, max)) = current.iter().find(|(id, _)| *id == p.id) else {
                continue;
            };
            if self.class(p.id) != p.class
                || self.values(p.id, "_NET_WM_PID").first().copied() != p.pid
            {
                continue;
            }
            if max != p.max {
                self.maximize(p.id, p.max);
            }
            if !p.max {
                let w = p.w.clamp(1, screen.width);
                let h = p.h.clamp(1, screen.height);
                let x = p.x.clamp(0, i32::from(screen.width - w));
                let y = p.y.clamp(0, i32::from(screen.height - h));
                self.tell(
                    p.id,
                    "_NET_MOVERESIZE_WINDOW",
                    [
                        1 | (15 << 8) | (2 << 12),
                        x as u32,
                        y as u32,
                        u32::from(w),
                        u32::from(h),
                    ],
                );
            }
            count += 1;
        }
        self.sync();
        Ok(count)
    }
}

pub fn layout_routes(display: Option<String>) -> axum::Router {
    use axum::{extract::State, http::StatusCode, Json};
    async fn layout(
        State(display): State<Option<String>>,
        Json(saved): Json<Option<Vec<Placement>>>,
    ) -> Result<Json<serde_json::Value>, StatusCode> {
        tokio::task::spawn_blocking(move || {
            let win = Windows::open(display.as_deref()).map_err(|_| ())?;
            if let Some(items) = saved {
                return win.place(items).map(|n| Json(serde_json::json!(n)));
            }
            let list: Vec<_> = win
                .ordinary()
                .into_iter()
                .take(128)
                .filter_map(|(id, max)| win.placement(id, max))
                .collect();
            Ok(Json(serde_json::json!(list)))
        })
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or(StatusCode::SERVICE_UNAVAILABLE)
    }
    axum::Router::new()
        .route("/layout", axum::routing::post(layout))
        .with_state(display)
}
