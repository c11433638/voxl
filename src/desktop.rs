//! Cursor shape tracking and two-way CLIPBOARD sync on a dedicated X connection.

use crate::hub::{Hub, Out};
use bytes::Bytes;
use nix::fcntl::OFlag;
use nix::poll::{poll, PollFd, PollFlags};
use nix::unistd::{pipe2, read, write};
use std::os::fd::{AsFd, OwnedFd};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::{Duration, Instant};
use x11rb::connection::Connection;
use x11rb::protocol::xfixes::{self, ConnectionExt as _};
use x11rb::protocol::xproto::{
    self, AtomEnum, ConnectionExt as _, EventMask, PropMode, WindowClass,
};
use x11rb::protocol::Event;
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;

/// Clipboard contents exchanged with clients.
pub enum ClipContent {
    Text(String),
    /// PNG bytes.
    Image(Vec<u8>),
    /// Absolute paths of uploaded files, served as text/uri-list so a paste
    /// in the remote file manager copies them (Selkies clipboard files).
    Files(Vec<String>),
    /// Rich text: plain text plus HTML flavour.
    RichText {
        text: String,
        html: String,
    },
}

/// Largest image moved through the clipboard (X requests are capped near 16 MiB).
const MAX_IMAGE: usize = 15 << 20;

/// The same contents again so soon are no new copy: programs that keep the clipboard take
/// it over right after others.
const ECHO: Duration = Duration::from_millis(1500);

/// Sets the remote CLIPBOARD and returns once the X server has registered us as owner,
/// so a paste shortcut injected right afterwards sees the new contents.
#[derive(Clone)]
pub struct ClipboardHandle {
    tx: mpsc::Sender<(ClipContent, mpsc::SyncSender<()>)>,
    wake_w: Arc<OwnedFd>,
}

impl ClipboardHandle {
    pub fn set_blocking(&self, content: ClipContent) {
        let (done_tx, done_rx) = mpsc::sync_channel(1);
        if self.tx.send((content, done_tx)).is_ok() {
            let _ = write(&*self.wake_w, &[1u8]);
            let _ = done_rx.recv_timeout(std::time::Duration::from_millis(300));
        }
    }
}

pub struct ClipboardMode {
    pub to_server: bool,
    pub to_client: bool,
}

struct Atoms {
    clipboard: u32,
    targets: u32,
    utf8: u32,
    text: u32,
    text_plain: u32,
    incr: u32,
    prop: u32,
    png: u32,
    uri_list: u32,
    gnome_files: u32,
    html: u32,
}

fn atom(c: &RustConnection, name: &str) -> Result<u32, String> {
    Ok(c.intern_atom(false, name.as_bytes())
        .map_err(|e| e.to_string())?
        .reply()
        .map_err(|e| e.to_string())?
        .atom)
}

pub fn spawn(
    display: Option<String>,
    hub: Arc<Hub>,
    mode: ClipboardMode,
) -> Result<ClipboardHandle, String> {
    let (conn, n) = RustConnection::connect(display.as_deref()).map_err(|e| e.to_string())?;
    let root = conn.setup().roots[n].root;
    conn.xfixes_query_version(5, 0)
        .map_err(|e| e.to_string())?
        .reply()
        .map_err(|e| e.to_string())?;
    let win = conn.generate_id().map_err(|e| e.to_string())?;
    conn.create_window(
        0,
        win,
        root,
        -10,
        -10,
        1,
        1,
        0,
        WindowClass::INPUT_ONLY,
        0,
        &xproto::CreateWindowAux::new().event_mask(EventMask::PROPERTY_CHANGE),
    )
    .map_err(|e| e.to_string())?;
    let atoms = Atoms {
        clipboard: atom(&conn, "CLIPBOARD")?,
        targets: atom(&conn, "TARGETS")?,
        utf8: atom(&conn, "UTF8_STRING")?,
        text: atom(&conn, "TEXT")?,
        text_plain: atom(&conn, "text/plain;charset=utf-8")?,
        incr: atom(&conn, "INCR")?,
        prop: atom(&conn, "VOXL_CLIP")?,
        png: atom(&conn, "image/png")?,
        uri_list: atom(&conn, "text/uri-list")?,
        gnome_files: atom(&conn, "x-special/gnome-copied-files")?,
        html: atom(&conn, "text/html")?,
    };
    conn.xfixes_select_cursor_input(root, xfixes::CursorNotifyMask::DISPLAY_CURSOR)
        .map_err(|e| e.to_string())?;
    // Clients draw the cursor locally. Xvfb's software cursor is painted into the
    // framebuffer we read directly, which would show a second, lagging cursor and
    // turn every pointer move into an encode, so hide it while we are connected.
    conn.xfixes_hide_cursor(root).map_err(|e| e.to_string())?;
    if mode.to_client {
        conn.xfixes_select_selection_input(
            root,
            atoms.clipboard,
            xfixes::SelectionEventMask::SET_SELECTION_OWNER,
        )
        .map_err(|e| e.to_string())?;
    }
    // Selected text, for the menu phones show then (gesture.rs).
    conn.xfixes_select_selection_input(
        root,
        AtomEnum::PRIMARY.into(),
        xfixes::SelectionEventMask::SET_SELECTION_OWNER,
    )
    .map_err(|e| e.to_string())?;
    conn.flush().map_err(|e| e.to_string())?;
    let (tx, rx) = mpsc::channel::<(ClipContent, mpsc::SyncSender<()>)>();
    let (wake_r, wake_w) =
        pipe2(OFlag::O_NONBLOCK | OFlag::O_CLOEXEC).map_err(|e| e.to_string())?;
    let wake_w = Arc::new(wake_w);
    std::thread::Builder::new()
        .name("desktop".into())
        .spawn(move || {
            let mut owned: Option<ClipContent> = None;
            // The clipboard being read, format by format.
            let mut fetch = Fetch::default();
            // INCR transfer in progress: (target being fetched, bytes so far).
            let mut incr: Option<(u32, Vec<u8>)> = None;
            let mut seen = Seen::default();
            send_cursor(&conn, &hub);
            loop {
                let mut drain = [0u8; 64];
                while matches!(read(&wake_r, &mut drain), Ok(n) if n > 0) {}
                while let Ok((content, done)) = rx.try_recv() {
                    if mode.to_server {
                        // What was there before is gone: the same text or image copied after
                        // this is news again.
                        let (text, image) = match &content {
                            ClipContent::Text(t) => (Some(t.clone()), None),
                            ClipContent::RichText { text, .. } => (Some(text.clone()), None),
                            ClipContent::Image(png) => (None, Some(hash(png))),
                            ClipContent::Files(_) => (None, None),
                        };
                        *hub.last_clipboard.lock() = text;
                        seen = Seen {
                            image,
                            at: Some(Instant::now()),
                        };
                        owned = Some(content);
                        let _ = conn.set_selection_owner(win, atoms.clipboard, x11rb::CURRENT_TIME);
                        // Round trip: ownership is in effect once this returns.
                        let _ = conn.get_selection_owner(atoms.clipboard).map(|c| c.reply());
                    }
                    let _ = done.send(());
                }
                let ev = match conn.poll_for_event() {
                    Ok(Some(ev)) => ev,
                    Ok(None) => {
                        let mut p = [
                            PollFd::new(conn.stream().as_fd(), PollFlags::POLLIN),
                            PollFd::new(wake_r.as_fd(), PollFlags::POLLIN),
                        ];
                        let _ = poll(&mut p, 1000u16);
                        continue;
                    }
                    Err(e) => {
                        log::error!("desktop X connection: {e}");
                        return;
                    }
                };
                match ev {
                    Event::XfixesCursorNotify(_) => send_cursor(&conn, &hub),
                    Event::XfixesSelectionNotify(e)
                        if e.selection == u32::from(AtomEnum::PRIMARY) =>
                    {
                        crate::gesture::selected(e.owner != x11rb::NONE)
                    }
                    Event::XfixesSelectionNotify(e) => {
                        // The rest of an earlier copy won't come any more.
                        incr = None;
                        if e.owner != win && e.owner != x11rb::NONE {
                            // Ask what the new owner offers, then fetch text or an image.
                            let _ = conn.convert_selection(
                                win,
                                atoms.clipboard,
                                atoms.targets,
                                atoms.prop,
                                x11rb::CURRENT_TIME,
                            );
                            let _ = conn.flush();
                        }
                    }
                    Event::SelectionNotify(e) => {
                        if e.property == x11rb::NONE {
                            // The owner can't give this format after all.
                            if e.target != atoms.targets {
                                fetch.got(&hub, &atoms, e.target, Vec::new(), &mut seen);
                                fetch.ask(&conn, win, &atoms);
                            }
                            continue;
                        }
                        if let Ok(Ok(r)) = conn
                            .get_property(true, win, atoms.prop, AtomEnum::ANY, 0, u32::MAX / 4)
                            .map(|c| c.reply())
                        {
                            if e.target == atoms.targets {
                                let offered: Vec<u32> =
                                    r.value32().map(|v| v.collect()).unwrap_or_default();
                                fetch = Fetch::plan(&atoms, &offered);
                                fetch.ask(&conn, win, &atoms);
                            } else if r.type_ == atoms.incr {
                                incr = Some((e.target, Vec::new()));
                            } else {
                                fetch.got(&hub, &atoms, e.target, r.value, &mut seen);
                                fetch.ask(&conn, win, &atoms);
                            }
                            let _ = conn.flush();
                        }
                    }
                    Event::PropertyNotify(e)
                        if e.atom == atoms.prop
                            && e.state == xproto::Property::NEW_VALUE
                            && incr.is_some() =>
                    {
                        if let Ok(Ok(r)) = conn
                            .get_property(true, win, atoms.prop, AtomEnum::ANY, 0, u32::MAX / 4)
                            .map(|c| c.reply())
                        {
                            if r.value.is_empty() {
                                let (target, data) = incr.take().unwrap();
                                fetch.got(&hub, &atoms, target, data, &mut seen);
                                fetch.ask(&conn, win, &atoms);
                            } else {
                                incr.as_mut().unwrap().1.extend_from_slice(&r.value);
                            }
                            let _ = conn.flush();
                        }
                    }
                    Event::SelectionRequest(e) => {
                        let mut prop = e.property;
                        if prop == x11rb::NONE {
                            prop = e.target;
                        }
                        let text_targets = [
                            atoms.utf8,
                            atoms.text,
                            atoms.text_plain,
                            u32::from(AtomEnum::STRING),
                        ];
                        let ok = match &owned {
                            Some(ClipContent::RichText { text, html })
                                if e.selection == atoms.clipboard =>
                            {
                                if e.target == atoms.targets {
                                    conn.change_property32(
                                        PropMode::REPLACE,
                                        e.requestor,
                                        prop,
                                        AtomEnum::ATOM,
                                        &[
                                            atoms.targets,
                                            atoms.html,
                                            atoms.utf8,
                                            u32::from(AtomEnum::STRING),
                                            atoms.text,
                                            atoms.text_plain,
                                        ],
                                    )
                                    .is_ok()
                                } else if e.target == atoms.html {
                                    conn.change_property8(
                                        PropMode::REPLACE,
                                        e.requestor,
                                        prop,
                                        atoms.html,
                                        html.as_bytes(),
                                    )
                                    .is_ok()
                                } else if text_targets.contains(&e.target) {
                                    conn.change_property8(
                                        PropMode::REPLACE,
                                        e.requestor,
                                        prop,
                                        e.target,
                                        text.as_bytes(),
                                    )
                                    .is_ok()
                                } else {
                                    false
                                }
                            }
                            Some(ClipContent::Text(text)) if e.selection == atoms.clipboard => {
                                if e.target == atoms.targets {
                                    let list = [
                                        atoms.targets,
                                        atoms.utf8,
                                        u32::from(AtomEnum::STRING),
                                        atoms.text,
                                        atoms.text_plain,
                                    ];
                                    conn.change_property32(
                                        PropMode::REPLACE,
                                        e.requestor,
                                        prop,
                                        AtomEnum::ATOM,
                                        &list,
                                    )
                                    .is_ok()
                                } else if text_targets.contains(&e.target) {
                                    conn.change_property8(
                                        PropMode::REPLACE,
                                        e.requestor,
                                        prop,
                                        e.target,
                                        text.as_bytes(),
                                    )
                                    .is_ok()
                                } else {
                                    false
                                }
                            }
                            Some(ClipContent::Files(paths)) if e.selection == atoms.clipboard => {
                                let uris: Vec<String> = paths
                                    .iter()
                                    .map(|p| format!("file://{}", percent_encode(p)))
                                    .collect();
                                if e.target == atoms.targets {
                                    conn.change_property32(
                                        PropMode::REPLACE,
                                        e.requestor,
                                        prop,
                                        AtomEnum::ATOM,
                                        &[atoms.targets, atoms.uri_list, atoms.gnome_files],
                                    )
                                    .is_ok()
                                } else if e.target == atoms.uri_list {
                                    let body = uris.join("\r\n") + "\r\n";
                                    conn.change_property8(
                                        PropMode::REPLACE,
                                        e.requestor,
                                        prop,
                                        atoms.uri_list,
                                        body.as_bytes(),
                                    )
                                    .is_ok()
                                } else if e.target == atoms.gnome_files {
                                    let body = format!("copy\n{}", uris.join("\n"));
                                    conn.change_property8(
                                        PropMode::REPLACE,
                                        e.requestor,
                                        prop,
                                        atoms.gnome_files,
                                        body.as_bytes(),
                                    )
                                    .is_ok()
                                } else {
                                    false
                                }
                            }
                            Some(ClipContent::Image(png)) if e.selection == atoms.clipboard => {
                                if e.target == atoms.targets {
                                    conn.change_property32(
                                        PropMode::REPLACE,
                                        e.requestor,
                                        prop,
                                        AtomEnum::ATOM,
                                        &[atoms.targets, atoms.png],
                                    )
                                    .is_ok()
                                } else if e.target == atoms.png {
                                    conn.change_property8(
                                        PropMode::REPLACE,
                                        e.requestor,
                                        prop,
                                        atoms.png,
                                        png,
                                    )
                                    .is_ok()
                                } else {
                                    false
                                }
                            }
                            _ => false,
                        };
                        let notify = xproto::SelectionNotifyEvent {
                            response_type: xproto::SELECTION_NOTIFY_EVENT,
                            sequence: 0,
                            time: e.time,
                            requestor: e.requestor,
                            selection: e.selection,
                            target: e.target,
                            property: if ok { prop } else { x11rb::NONE },
                        };
                        let _ = conn.send_event(false, e.requestor, EventMask::NO_EVENT, notify);
                        let _ = conn.flush();
                    }
                    Event::SelectionClear(_) => owned = None,
                    _ => {}
                }
            }
        })
        .unwrap();
    Ok(ClipboardHandle { tx, wake_w })
}

fn hash(data: &[u8]) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    data.hash(&mut h);
    h.finish()
}

/// What was last on the clipboard, besides the text (`Hub::last_clipboard`).
#[derive(Default)]
struct Seen {
    image: Option<u64>,
    at: Option<Instant>,
}

impl Seen {
    /// Whether the `same` contents again are just an echo; notes when they came.
    fn echo(&mut self, same: bool) -> bool {
        let soon = self.at.is_some_and(|t| t.elapsed() < ECHO);
        self.at = Some(Instant::now());
        same && soon
    }
}

/// Reads what another program put on the clipboard. A copy often comes in several formats;
/// `todo` holds the ones worth having, asked for one after the other.
#[derive(Default)]
struct Fetch {
    todo: std::collections::VecDeque<u32>,
    html: Option<String>,
}

impl Fetch {
    fn plan(atoms: &Atoms, offered: &[u32]) -> Self {
        let has = |a: u32| offered.contains(&a);
        let string = u32::from(AtomEnum::STRING);
        let mut todo = std::collections::VecDeque::new();
        // Files come first; a copied link is offered as a uri-list too, but is just text.
        if has(atoms.uri_list) {
            todo.push_back(atoms.uri_list);
        }
        let text = [atoms.utf8, string].into_iter().find(|&a| has(a));
        if let Some(text) = text {
            // Text wins over an image when both are offered (rich text copies carry both).
            if has(atoms.html) {
                todo.push_back(atoms.html);
            }
            todo.push_back(text);
        } else if has(atoms.png) {
            // A browser's "Copy image" offers an <img> tag beside the picture.
            todo.push_back(atoms.png);
        } else if has(atoms.html) {
            todo.push_back(atoms.html);
        }
        Fetch { todo, html: None }
    }

    fn ask(&self, conn: &RustConnection, win: u32, atoms: &Atoms) {
        if let Some(&target) = self.todo.front() {
            let _ = conn.convert_selection(
                win,
                atoms.clipboard,
                target,
                atoms.prop,
                x11rb::CURRENT_TIME,
            );
        }
        let _ = conn.flush();
    }

    /// Takes in one format; sends the clipboard to the viewers once it is complete.
    fn got(&mut self, hub: &Hub, atoms: &Atoms, target: u32, data: Vec<u8>, seen: &mut Seen) {
        // An answer to an earlier copy.
        if self.todo.front() != Some(&target) {
            return;
        }
        self.todo.pop_front();
        if target == atoms.uri_list {
            if publish_files(hub, &data) {
                // The same text or image copied after this is news again.
                *hub.last_clipboard.lock() = None;
                seen.image = None;
                self.todo.clear();
            }
        } else if target == atoms.html {
            let html = String::from_utf8(data).ok().filter(|h| !h.is_empty());
            match html {
                Some(h) if self.todo.is_empty() => publish_text(hub, None, Some(h), seen),
                h => self.html = h,
            }
        } else if target == atoms.png {
            *hub.last_clipboard.lock() = None;
            publish_image(hub, data, seen);
        } else if let Ok(text) = String::from_utf8(data) {
            seen.image = None;
            publish_text(hub, Some(text), self.html.take(), seen);
        }
    }
}

/// Tells viewers which files and folders were copied; false if the list has none.
fn publish_files(hub: &Hub, data: &[u8]) -> bool {
    let list = String::from_utf8_lossy(data);
    let paths: Vec<std::path::PathBuf> = list
        .lines()
        .filter_map(|l| l.trim().strip_prefix("file://"))
        .map(|u| percent_decode(u.strip_prefix("localhost").unwrap_or(u)).into())
        .filter(|p: &std::path::PathBuf| p.is_file() || p.is_dir())
        .take(100)
        .collect();
    if paths.is_empty() {
        return false;
    }
    let files: Vec<_> = paths
        .iter()
        .map(|p| serde_json::json!({"path": p.to_string_lossy(), "dir": p.is_dir()}))
        .collect();
    *hub.clip_files.lock() = paths;
    let msg = serde_json::json!({"t": "clipFiles", "d": files}).to_string();
    hub.broadcast(|| Out::Text(msg.clone()));
    true
}

fn publish_text(hub: &Hub, text: Option<String>, html: Option<String>, seen: &mut Seen) {
    if let Some(text) = &text {
        if text.is_empty() {
            return;
        }
        let mut last = hub.last_clipboard.lock();
        if seen.echo(last.as_ref() == Some(text)) {
            return;
        }
        *last = Some(text.clone());
    }
    let msg = match html {
        Some(html) => serde_json::json!({"t": "clipHtml", "d": html, "text": text}),
        None => serde_json::json!({"t": "clip", "d": text}),
    }
    .to_string();
    hub.broadcast(|| Out::Text(msg.clone()));
}

fn publish_image(hub: &Hub, data: Vec<u8>, seen: &mut Seen) {
    if data.is_empty() || data.len() > MAX_IMAGE {
        return;
    }
    let h = hash(&data);
    if seen.echo(seen.image == Some(h)) {
        return;
    }
    seen.image = Some(h);
    let mut msg = Vec::with_capacity(data.len() + 1);
    msg.push(0x04);
    msg.extend_from_slice(&data);
    let b = Bytes::from(msg);
    hub.broadcast(|| Out::Bin(b.clone()));
}

fn send_cursor(conn: &RustConnection, hub: &Hub) {
    let Ok(Ok(img)) = conn.xfixes_get_cursor_image().map(|c| c.reply()) else {
        return;
    };
    let (w, h) = (img.width as usize, img.height as usize);
    let mut msg = Vec::with_capacity(14 + w * h * 4);
    msg.push(0x03);
    msg.push(0);
    msg.extend_from_slice(&(w as u16).to_be_bytes());
    msg.extend_from_slice(&(h as u16).to_be_bytes());
    msg.extend_from_slice(&img.xhot.to_be_bytes());
    msg.extend_from_slice(&img.yhot.to_be_bytes());
    msg.extend_from_slice(&img.cursor_serial.to_be_bytes());
    for &p in img.cursor_image.iter().take(w * h) {
        let a = (p >> 24) & 0xff;
        let un = |c: u32| {
            if a == 0 {
                0
            } else {
                ((c * 255 + a / 2) / a).min(255) as u8
            }
        };
        msg.extend_from_slice(&[
            un((p >> 16) & 0xff),
            un((p >> 8) & 0xff),
            un(p & 0xff),
            a as u8,
        ]);
    }
    let b = Bytes::from(msg);
    *hub.cursor.lock() = Some(b.clone());
    hub.broadcast(|| Out::Bin(b.clone()));
}

fn percent_encode(path: &str) -> String {
    let mut out = String::new();
    for b in path.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'/' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            // `get`: the two bytes after a stray % may be part of a longer character.
            if let Some(Ok(v)) = s.get(i + 1..i + 3).map(|h| u8::from_str_radix(h, 16)) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}
