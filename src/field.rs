//! Whether a click landed in something to type into, for phones, which bring up their
//! keyboard then. No toolkit tells outsiders, but it shows: the pointer over a text field
//! is an I-beam (as over any text), and once the field has the focus its caret blinks,
//! which the screen capture sees as a tiny upright change; mostly the caret is found even
//! before that, comparing the screen around the click. Terminals, whose carets may be
//! still or blocks, are known by name, and so are browsers, which select the whole address
//! on a click in it and show no caret then.

use crate::hub::Hub;
use parking_lot::Mutex;
use std::sync::Arc;
use std::time::{Duration, Instant};
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{AtomEnum, ConnectionExt as _, ImageFormat};
use x11rb::rust_connection::RustConnection;

/// When a caret was last seen to appear or vanish.
static CARET: Mutex<Option<Instant>> = Mutex::new(None);

/// How long applications get to show the right pointer, and between looks at the screen.
const POINTER: Duration = Duration::from_millis(150);
const LOOK_EVERY: Duration = Duration::from_millis(15);
/// A click elsewhere erases the caret of the field that had the focus: that isn't a blink.
const ERASED: Duration = Duration::from_millis(200);
/// Two blinks of the slowest usual carets.
const BLINKS: Duration = Duration::from_millis(1500);
/// How much of the screen's height is looked at for the caret itself.
const STRIP: i16 = 320;
/// How far down a browser's window its address bar reaches at most, tabs included.
const ADDRESS_BAR: i32 = 88;

fn is_caret(width: usize, height: usize) -> bool {
    width <= 3 && (10..=60).contains(&height)
}

/// The capture saw a change of this size.
pub fn changed(width: usize, height: usize) {
    if is_caret(width, height) {
        *CARET.lock() = Some(Instant::now());
    }
}

/// Whether a click sent just now goes into a text field.
pub async fn clicked(hub: Arc<Hub>, display: Option<String>) -> bool {
    tokio::task::spawn_blocking(move || {
        let start = Instant::now();
        // Taken before applications react to the click, to see what that changes.
        let screen = Around::pointer(display.as_deref());
        let before = screen.as_ref().and_then(Around::shot);
        let mut known = None;
        let mut last: Option<Vec<u32>> = None;
        let mut nudges = [0, 0, 1, -1].into_iter();
        while start.elapsed() < BLINKS {
            std::thread::sleep(LOOK_EVERY);
            if !hub.cursor.lock().as_ref().is_some_and(|c| is_ibeam(c)) {
                // A window that wasn't active yet only looks where the pointer is when
                // that moves again.
                if let Some(step) = nudges.next() {
                    screen.as_ref().and_then(|s| s.nudge(step));
                }
                if start.elapsed() > POINTER {
                    return false;
                }
                continue;
            }
            let known = known.get_or_insert_with(|| {
                screen.as_ref().and_then(Around::over_known_field) == Some(true)
            });
            if *known || CARET.lock().is_some_and(|t| t > start + ERASED) {
                return true;
            }
            let Some((screen, before)) = screen.as_ref().zip(before.as_ref()) else {
                continue;
            };
            let Some(now) = screen.shot() else { continue };
            let blinked = |last: &Vec<u32>| {
                caret_appeared(last, &now, screen.width) || caret_appeared(&now, last, screen.width)
            };
            if caret_appeared(before, &now, screen.width) || last.as_ref().is_some_and(blinked) {
                return true;
            }
            // The first change may hide the caret in a border drawn next to it.
            if start.elapsed() > ERASED {
                last = Some(now);
            }
        }
        false
    })
    .await
    .unwrap_or(false)
}

/// The strip of the screen around the pointer.
struct Around {
    conn: RustConnection,
    root: u32,
    y: i16,
    width: usize,
    height: usize,
}

impl Around {
    fn pointer(display: Option<&str>) -> Option<Self> {
        let (conn, screen) = x11rb::connect(display).ok()?;
        let root = conn.setup().roots[screen].root;
        let at = conn.query_pointer(root).ok()?.reply().ok()?;
        let size = conn.get_geometry(root).ok()?.reply().ok()?;
        let top = (at.root_y - STRIP / 2).max(0);
        let bottom = (at.root_y + STRIP / 2).min(size.height as i16);
        Some(Around {
            conn,
            root,
            y: top,
            width: size.width.into(),
            height: usize::try_from(bottom - top).ok().filter(|&h| h > 0)?,
        })
    }

    fn shot(&self) -> Option<Vec<u32>> {
        let (w, h) = (self.width as u16, self.height as u16);
        let image = self
            .conn
            .get_image(ImageFormat::Z_PIXMAP, self.root, 0, self.y, w, h, !0)
            .ok()?
            .reply()
            .ok()?;
        let pixels: Vec<u32> = image
            .data
            .chunks_exact(4)
            .map(|p| u32::from_le_bytes([p[0], p[1], p[2], 0]))
            .collect();
        (pixels.len() == self.width * self.height).then_some(pixels)
    }

    fn nudge(&self, x: i16) -> Option<()> {
        let none = x11rb::NONE;
        let sent = self.conn.warp_pointer(none, none, 0, 0, 0, 0, x, 0);
        sent.ok()?.check().ok()
    }

    /// Whether the pointer, being an I-beam, is over text to type into for sure.
    fn over_known_field(&self) -> Option<bool> {
        let mut window = self.root;
        // The window manager's frame is outermost; the application's own window has the
        // class.
        loop {
            let class = self.property(window, AtomEnum::WM_CLASS.into())?;
            let at = self.conn.query_pointer(window).ok()?.reply().ok()?;
            if !class.is_empty() {
                // Invisible shadows some windows draw around themselves.
                let name = b"_GTK_FRAME_EXTENTS";
                let extents = self.conn.intern_atom(true, name).ok()?.reply().ok()?.atom;
                let shadow = match extents {
                    x11rb::NONE => None,
                    atom => self.property(window, atom),
                };
                let above = shadow
                    .and_then(|e| Some(i32::from_ne_bytes(e.get(8..12)?.try_into().ok()?)))
                    .unwrap_or(0);
                return Some(is_known_field(&class, i32::from(at.win_y) - above));
            }
            window = at.child;
            if window == x11rb::NONE {
                return Some(false);
            }
        }
    }

    fn property(&self, window: u32, name: u32) -> Option<Vec<u8>> {
        let any = AtomEnum::ANY;
        let reply = self.conn.get_property(false, window, name, any, 0, 128);
        Some(reply.ok()?.reply().ok()?.value)
    }
}

/// Whether a thin upright line that wasn't there `before` stands out `after`, apart from
/// whatever else changed (the field's border, say).
fn caret_appeared(before: &[u32], after: &[u32], width: usize) -> bool {
    let height = after.len() / width;
    let mut changed: Vec<bool> = before.iter().zip(after).map(|(a, b)| a != b).collect();
    let mut todo = Vec::new();
    for first in 0..changed.len() {
        if !changed[first] {
            continue;
        }
        let (mut x0, mut x1, mut y0, mut y1) = (width, 0, height, 0);
        changed[first] = false;
        todo.push(first);
        while let Some(i) = todo.pop() {
            let (x, y) = (i % width, i / width);
            (x0, x1) = (x0.min(x), x1.max(x));
            (y0, y1) = (y0.min(y), y1.max(y));
            for ny in y.saturating_sub(1)..=(y + 1).min(height - 1) {
                for nx in x.saturating_sub(1)..=(x + 1).min(width - 1) {
                    let n = ny * width + nx;
                    if std::mem::take(&mut changed[n]) {
                        todo.push(n);
                    }
                }
            }
        }
        if !is_caret(x1 - x0 + 1, y1 - y0 + 1) || x0 == 0 || x1 + 1 == width {
            continue;
        }
        // Where a caret went away the background is whole again.
        let middle = (y0 + y1) / 2 * width;
        let stands_out = |image: &[u32]| image[middle + x0] != image[middle + x0 - 1];
        if stands_out(after) && !stands_out(before) {
            return true;
        }
    }
    false
}

/// A cursor message (see `desktop::send_cursor`) whose image is upright and narrow, with
/// its hot spot in the middle.
fn is_ibeam(msg: &[u8]) -> bool {
    let u16_at = |i: usize| {
        msg.get(i..i + 2)
            .map_or(0, |b| usize::from(u16::from_be_bytes([b[0], b[1]])))
    };
    let (w, h, hot_x, hot_y) = (u16_at(2), u16_at(4), u16_at(6), u16_at(8));
    let (mut x0, mut y0, mut x1, mut y1) = (w, h, 0, 0);
    for (i, pixel) in msg.get(14..).unwrap_or(&[]).chunks_exact(4).enumerate() {
        if pixel[3] > 128 {
            let (x, y) = (i % w.max(1), i / w.max(1));
            (x0, y0) = (x0.min(x), y0.min(y));
            (x1, y1) = (x1.max(x + 1), y1.max(y + 1));
        }
    }
    if x1 <= x0 || y1 <= y0 {
        return false;
    }
    let (wide, tall) = (x1 - x0, y1 - y0);
    let middle = |hot: usize, from: usize, size: usize| {
        hot >= from + size / 4 && hot <= from + size - size / 4
    };
    2 * tall >= 3 * wide && middle(hot_x, x0, wide) && middle(hot_y, y0, tall)
}

/// Whether text at `y` in a window of this class is a terminal's or an address bar's.
fn is_known_field(class: &[u8], y: i32) -> bool {
    let class = String::from_utf8_lossy(class).to_lowercase();
    let any = |names: &[&str]| names.iter().any(|name| class.contains(name));
    any(&["term", "konsole", "ghostty", "kitty", "alacritty"])
        || (y < ADDRESS_BAR && any(&["chrom", "firefox", "brave", "edge", "vivaldi"]))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A cursor message with the image drawn as text, `#` for opaque pixels.
    fn cursor(hot: (u8, u8), rows: &[&str]) -> Vec<u8> {
        let mut m = vec![3, 0, 0, rows[0].len() as u8, 0, rows.len() as u8];
        m.extend([0, hot.0, 0, hot.1, 0, 0, 0, 0]);
        for c in rows.iter().flat_map(|r| r.bytes()) {
            m.extend([0, 0, 0, if c == b'#' { 255 } else { 0 }]);
        }
        m
    }

    #[test]
    fn tells_an_ibeam_from_other_pointers() {
        let beam = [
            " ### ", "  #  ", "  #  ", "  #  ", "  #  ", "  #  ", "  #  ", " ### ",
        ];
        assert!(is_ibeam(&cursor((2, 4), &beam)));
        let arrow = [
            "#    ", "##   ", "###  ", "#### ", "#####", "###  ", "# ## ", "  ## ",
        ];
        assert!(!is_ibeam(&cursor((0, 0), &arrow)));
        let cross = ["  #  ", "  #  ", "#####", "  #  ", "  #  "];
        assert!(!is_ibeam(&cursor((2, 2), &cross)));
        assert!(!is_ibeam(&cursor((0, 0), &["  "])));
        assert!(!is_ibeam(&[3, 0]));
    }

    #[test]
    fn finds_a_caret_beside_other_changes() {
        const W: usize = 40;
        let blank = vec![7u32; W * 30];
        let line = |image: &mut Vec<u32>, x: usize, y0: usize, y1: usize| {
            for y in y0..y1 {
                image[y * W + x] = 1;
            }
        };
        let mut caret = blank.clone();
        line(&mut caret, 10, 8, 22);
        assert!(caret_appeared(&blank, &caret, W));
        assert!(!caret_appeared(&caret, &blank, W));
        assert!(!caret_appeared(&caret, &caret, W));
        // The border the field gets with the focus, alone and around the caret.
        let mut border = blank.clone();
        line(&mut border, 4, 2, 28);
        line(&mut border, 30, 2, 28);
        for x in 4..=30 {
            border[2 * W + x] = 1;
            border[27 * W + x] = 1;
        }
        assert!(!caret_appeared(&blank, &border, W));
        line(&mut border, 10, 8, 22);
        assert!(caret_appeared(&blank, &border, W));
    }

    #[test]
    fn knows_terminals_and_address_bars() {
        assert!(is_known_field(b"xfce4-terminal\0Xfce4-terminal\0", 500));
        assert!(is_known_field(b"xterm\0XTerm\0", 5));
        assert!(is_known_field(b"chromium\0Chromium\0", 60));
        assert!(!is_known_field(b"chromium\0Chromium\0", 300));
        assert!(!is_known_field(b"mousepad\0Mousepad\0", 60));
    }
}
