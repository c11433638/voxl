//! Tells the desktop's programs when nobody is looking. Web pages keep their notifications
//! to themselves while they are in front and have the keyboard's focus, and on a desktop
//! left alone one always does. So as long as there is no viewer, but someone who wants the
//! notifications (push.rs), an invisible window of our own has the focus. The window that
//! had it gets it back with the next viewer, or when anything else types on the desktop.

use crate::hub::Hub;
use crate::push::Push;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use x11rb::connection::Connection;
use x11rb::protocol::screensaver::ConnectionExt as _;
use x11rb::protocol::xproto::{
    self, AtomEnum, ConnectionExt as _, CreateWindowAux, EventMask, InputFocus, NotifyMode, Window,
    WindowClass,
};
use x11rb::protocol::xtest::ConnectionExt as _;
use x11rb::protocol::Event;
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;

/// Nobody has to be there for this long, so that a short interruption changes nothing.
const ALONE: Duration = Duration::from_secs(3);
/// Something else may use the desktop, such as another remote desktop: then this long
/// has to pass without input.
const IDLE_MS: u32 = 8000;
/// A viewer whose pictures went unanswered for this long isn't looking.
const GONE_MS: u128 = 10_000;

fn watched(hub: &Hub) -> bool {
    let clients = hub.clients.lock();
    clients
        .iter()
        .any(|c| c.video.load(Ordering::Relaxed) && c.backlog().1 < GONE_MS)
}

struct Focus {
    conn: RustConnection,
    root: Window,
    /// Takes the focus; it can't be seen or clicked.
    own: Window,
    active: u32,
    clients: u32,
    /// Who had the focus, while `own` has it.
    from: Option<Window>,
}

impl Focus {
    fn new(display: Option<&str>) -> Result<Self, String> {
        let (conn, screen) = RustConnection::connect(display).map_err(|e| e.to_string())?;
        let root = conn.setup().roots[screen].root;
        let own = conn.generate_id().map_err(|e| e.to_string())?;
        // The window manager leaves windows with override_redirect alone.
        let aux = CreateWindowAux::new()
            .override_redirect(1)
            .event_mask(EventMask::KEY_PRESS | EventMask::FOCUS_CHANGE);
        let class = WindowClass::INPUT_ONLY;
        conn.create_window(0, own, root, -10, -10, 1, 1, 0, class, 0, &aux)
            .map_err(|e| e.to_string())?;
        conn.map_window(own).map_err(|e| e.to_string())?;
        let atom = |name: &[u8]| {
            let cookie = conn.intern_atom(false, name).map_err(|e| e.to_string())?;
            Ok::<_, String>(cookie.reply().map_err(|e| e.to_string())?.atom)
        };
        let active = atom(b"_NET_ACTIVE_WINDOW")?;
        let clients = atom(b"_NET_CLIENT_LIST")?;
        Ok(Focus {
            conn,
            root,
            own,
            active,
            clients,
            from: None,
        })
    }

    fn idle(&self) -> bool {
        let info = self.conn.screensaver_query_info(self.root);
        // Without the extension there is no telling.
        info.ok()
            .and_then(|c| c.reply().ok())
            .is_none_or(|i| i.ms_since_user_input >= IDLE_MS)
    }

    fn current(&self) -> Option<Window> {
        let reply = self.conn.get_input_focus().ok()?.reply().ok()?;
        Some(reply.focus)
    }

    fn set(&self, window: Window) -> bool {
        self.conn
            .set_input_focus(InputFocus::PARENT, window, x11rb::CURRENT_TIME)
            .is_ok_and(|c| c.check().is_ok())
    }

    fn take(&mut self) {
        let Some(from) = self.current().filter(|&w| w != self.own) else {
            return;
        };
        if self.set(self.own) {
            self.from = Some(from);
        }
    }

    fn windows(&self, property: u32) -> Vec<Window> {
        let kind = AtomEnum::WINDOW;
        let get = self
            .conn
            .get_property(false, self.root, property, kind, 0, 4096);
        let reply = get.ok().and_then(|c| c.reply().ok());
        reply
            .and_then(|r| r.value32().map(|v| v.collect()))
            .unwrap_or_default()
    }

    /// Whether that is, or is in, one of the windows the window manager looks after.
    fn is_programs(&self, mut window: Window) -> bool {
        let known = self.windows(self.clients);
        // 0 and 1 stand for no window and for the one under the pointer.
        while window > 1 && window != self.root {
            if known.contains(&window) {
                return true;
            }
            let tree = self.conn.query_tree(window).ok();
            let Some(tree) = tree.and_then(|c| c.reply().ok()) else {
                return false;
            };
            window = tree.parent;
        }
        false
    }

    /// Sees to it that what is typed reaches a program. When this program ends while its
    /// window has the focus, that goes to one of the window manager's, which takes the
    /// active window to have it still, so that not even a click there would help.
    fn give_back(&mut self) {
        let from = self.from.take();
        // Not if a window was opened or clicked meanwhile.
        if self.current().is_some_and(|w| self.is_programs(w)) {
            return;
        }
        if from.is_some_and(|w| self.is_programs(w) && self.set(w)) {
            return;
        }
        let active = self.windows(self.active);
        if active.iter().any(|&w| w != 0 && self.set(w)) {
            return;
        }
        if self.current() == Some(self.own) {
            self.set(self.root);
        }
    }

    /// Handles what came for the invisible window.
    fn events(&mut self) -> Result<(), String> {
        while let Some(event) = self.conn.poll_for_event().map_err(|e| e.to_string())? {
            match event {
                // Typed by something other than a viewer: it goes where it was meant to.
                Event::KeyPress(e) if e.event == self.own => {
                    self.give_back();
                    // Again, leaving the key as it is: a Shift let go of meanwhile would
                    // stay down otherwise.
                    let keys = self.conn.query_keymap().ok().and_then(|c| c.reply().ok());
                    let (byte, bit) = (usize::from(e.detail / 8), e.detail % 8);
                    let down = keys.is_some_and(|k| k.keys[byte] & (1 << bit) != 0);
                    let mut kinds = [xproto::KEY_PRESS_EVENT, xproto::KEY_RELEASE_EVENT];
                    if down {
                        kinds.reverse();
                    }
                    for kind in kinds {
                        let _ = self.conn.xtest_fake_input(
                            kind,
                            e.detail,
                            x11rb::CURRENT_TIME,
                            self.root,
                            0,
                            0,
                            0,
                        );
                    }
                }
                // Not when something grabs the keyboard for a moment.
                Event::FocusOut(e) if e.event == self.own && e.mode == NotifyMode::NORMAL => {
                    self.from = None;
                }
                _ => {}
            }
        }
        self.conn.sync().map_err(|e| e.to_string())
    }
}

pub fn spawn(push: Arc<Push>, hub: Arc<Hub>, display: Option<String>) {
    let run = move || {
        let mut focus = match Focus::new(display.as_deref()) {
            Ok(f) => f,
            Err(e) => return log::warn!("cannot tell programs that nobody is looking: {e}"),
        };
        // Whoever ran before may have ended while it had the focus.
        focus.give_back();
        let mut seen = Instant::now();
        let mut was_alone = false;
        loop {
            let held = focus.from.is_some();
            std::thread::sleep(Duration::from_millis(if held { 50 } else { 300 }));
            let alone = push.wanted() && !watched(&hub);
            if !alone {
                seen = Instant::now();
                if was_alone {
                    focus.give_back();
                }
            } else if !held && seen.elapsed() >= ALONE && focus.idle() {
                focus.take();
            }
            was_alone = alone;
            if let Err(e) = focus.events() {
                return log::warn!("cannot tell programs that nobody is looking: {e}");
            }
        }
    };
    let thread = std::thread::Builder::new().name("away".into());
    thread.spawn(run).expect("spawn away thread");
}
