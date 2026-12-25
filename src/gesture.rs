//! What phones need for gestures beyond a mouse's: selecting text with a resting finger and
//! changing the selection at its ends, and for reloading by a pull, to know whether a page that is pulled down is at its top already. The
//! desktop tells neither directly, but X announces a new selection, and a page that can't
//! scroll up any more looks the same as before.

use crate::field::is_ibeam;
use crate::hub::Hub;
use crate::input::InputEvent;
use crate::windows::Windows;
use parking_lot::Mutex;
use serde::Serialize;
use std::sync::Arc;
use std::time::{Duration, Instant};
use x11rb::protocol::xproto::{ConnectionExt as _, ImageFormat};

const BROWSERS: &[&str] = &[
    "chrom", "crx_", "firefox", "brave", "edge", "vivaldi", "opera", "epiphany",
];
const TERMINALS: &[&str] = &["term", "konsole", "ghostty", "kitty", "alacritty", "zutty"];

const BARE: &[&str] = &["xterm", "uxterm", "urxvt", "rxvt", "st-256color"];

pub fn is_browser(class: &str) -> bool {
    BROWSERS.iter().any(|b| class.contains(b))
}
pub fn is_terminal(class: &str) -> bool {
    TERMINALS.iter().any(|t| class.contains(t))
}

/// When the left button last went down, and when text was last selected.
static PRESSED: Mutex<Option<Instant>> = Mutex::new(None);
static SELECTED: Mutex<Option<Instant>> = Mutex::new(None);

pub fn pressed() {
    *PRESSED.lock() = Some(Instant::now());
}
pub fn selected(any: bool) {
    *SELECTED.lock() = any.then(Instant::now);
}

/// Programs announce what is selected only once the button is up.
const ANNOUNCED: Duration = Duration::from_millis(500);

/// One end of the selected text: the middle of its line, and how high that is.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct End {
    x: usize,
    y: usize,
    height: usize,
}

#[derive(Debug, Default, Serialize)]
pub struct Selected {
    /// Whether any text is.
    on: bool,
    /// Copying takes another shortcut there.
    terminal: bool,
    /// Where it begins and ends on the screen, if that can be seen.
    ends: Option<[End; 2]>,
}

/// The screen, to see what selecting text changes on it.
struct Shot {
    width: usize,
    pixels: Vec<u8>,
}
static UNSELECTED: Mutex<Option<Shot>> = Mutex::new(None);

fn shot(windows: &Windows) -> Option<Shot> {
    let size = windows.conn.get_geometry(windows.root).ok()?.reply().ok()?;
    let (format, w, h) = (ImageFormat::Z_PIXMAP, size.width, size.height);
    let image = windows.conn.get_image(format, windows.root, 0, 0, w, h, !0);
    let pixels = image.ok()?.reply().ok()?.data;
    let width = usize::from(w);
    (pixels.len() == width * usize::from(h) * 4).then_some(Shot { width, pixels })
}

/// Remembers the screen before text gets selected by a double tap.
pub fn unselected(display: Option<&str>) {
    let taken = Windows::open(display).ok().and_then(|w| shot(&w));
    *UNSELECTED.lock() = taken;
}

/// Blank rows there may be between the lines of selected text.
const LINE_GAP: usize = 14;
/// Heights of lines that make sense.
const LINE: std::ops::RangeInclusive<usize> = 7..=90;
/// How far from the finger the selection may be.
const NEAR: usize = 48;

/// Finds the ends of what was highlighted by a drag between two rows.
fn ends(before: &Shot, after: &Shot, drag: [usize; 2]) -> Option<[End; 2]> {
    if before.width != after.width || before.pixels.len() != after.pixels.len() {
        return None;
    }
    let row = before.width * 4;
    // The first and last changed column of each row; a caret is too narrow to count.
    let lit: Vec<Option<(usize, usize)>> = before
        .pixels
        .chunks_exact(row)
        .zip(after.pixels.chunks_exact(row))
        .map(|(a, b)| {
            if a == b {
                return None;
            }
            let pixels = a.chunks_exact(4).zip(b.chunks_exact(4));
            let mut changed = pixels.enumerate().filter(|(_, (a, b))| a[..3] != b[..3]);
            let first = changed.next()?.0;
            let last = changed.last()?.0;
            (last - first >= 3).then_some((first, last))
        })
        .collect();
    let is_lit = |r: &usize| lit.get(*r).is_some_and(|l| l.is_some());
    let near = |y: usize, d: usize| {
        let up = y.checked_sub(d).filter(is_lit);
        up.or(Some(y + d).filter(is_lit))
    };
    let [from, to] = drag.map(|y| (0..=NEAR).find_map(|d| near(y, d)));
    let (from, to) = (from.or(to)?, to.or(from)?);
    let (mut top, mut bottom) = (from.min(to), from.max(to));
    while let Some(r) = (top.saturating_sub(LINE_GAP)..top).find(|&r| lit[r].is_some()) {
        top = r;
    }
    let below = |b: usize| b + 1..(b + 1 + LINE_GAP).min(lit.len());
    while let Some(r) = below(bottom).rev().find(|&r| lit[r].is_some()) {
        bottom = r;
    }
    // A line's highlight is a box; the next line's has other sides, or a gap comes first.
    let like = |r: usize, edge: usize| {
        let ((a, b), Some((c, d))) = (lit[edge].unwrap_or_default(), lit[r]) else {
            return false;
        };
        a.abs_diff(c) <= 3 && b.abs_diff(d) <= 3
    };
    let first = (top..=bottom).take_while(|&r| like(r, top)).count();
    let last = (top..=bottom)
        .rev()
        .take_while(|&r| like(r, bottom))
        .count();
    if !LINE.contains(&first) || !LINE.contains(&last) {
        return None;
    }
    let start = End {
        x: lit[top]?.0,
        y: top + first / 2,
        height: first,
    };
    let end = End {
        x: lit[bottom]?.1 + 1,
        y: bottom - last / 2,
        height: last,
    };
    Some([start, end])
}

/// What the drag or double click between these rows that just ended selected.
pub async fn selection(display: Option<String>, drag: [usize; 2]) -> Selected {
    let none = Selected::default();
    let Some(pressed) = *PRESSED.lock() else {
        return none;
    };
    let start = Instant::now();
    while !SELECTED.lock().is_some_and(|t| t >= pressed) {
        if start.elapsed() > ANNOUNCED {
            return none;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let look = move || {
        let windows = Windows::open(display.as_deref()).ok()?;
        let class = windows.class(windows.active()?);
        if is_bare(&class) {
            return None;
        }
        // The highlight may show a little later.
        let ends = (0..4).find_map(|_| {
            std::thread::sleep(Duration::from_millis(50));
            let after = shot(&windows)?;
            ends(UNSELECTED.lock().as_ref()?, &after, drag)
        });
        Some(Selected {
            on: true,
            terminal: class.iter().any(|c| is_terminal(c)),
            ends,
        })
    };
    let looked = tokio::task::spawn_blocking(look).await;
    looked.ok().flatten().unwrap_or(none)
}

/// These have no shortcuts to copy at all, and take Ctrl+C for an interruption.
fn is_bare(class: &[String]) -> bool {
    class.iter().any(|c| BARE.contains(&c.as_str()))
}

/// Sends events as if from a mouse.
struct Mouse(Arc<Hub>);

impl Mouse {
    fn send(&self, event: InputEvent) {
        if let Some(tx) = self.0.input.lock().as_ref() {
            let _ = tx.send(event);
        }
    }

    fn button(&self, down: bool) {
        if down {
            pressed();
        }
        self.send(InputEvent::Button { button: 1, down });
    }

    fn to(&self, (x, y): (i32, i32)) {
        self.send(InputEvent::Move { x, y });
    }

    /// Whether the pointer turns into the one for text where it is now.
    fn over_text(&self, windows: &Windows) -> bool {
        // Some windows only look where it is when it moves once more.
        for step in [0, 1, -1, 0, 0, 0] {
            if step != 0 {
                let none = x11rb::NONE;
                let _ = windows.conn.warp_pointer(none, none, 0, 0, 0, 0, step, 0);
                windows.sync();
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        self.0.cursor.lock().as_ref().is_some_and(|c| is_ibeam(c))
    }
}

/// A click's effects show by then.
const CLICKED: Duration = Duration::from_millis(90);
/// Half of what keeps two clicks from being a double click (Chromium: 4 pixels, GTK: 5).
const APART: i32 = 3;
const SHIFT: u32 = 0xffe1;

/// A finger rests on the desktop, where the pointer is: over text this selects the word
/// there, as on a phone, leaving the button down, so that the finger can go on to select
/// more. Says whether it did.
pub async fn hold(hub: Arc<Hub>, display: Option<String>) -> bool {
    let run = move || {
        let windows = Windows::open(display.as_deref()).ok()?;
        let mouse = Mouse(hub);
        if !mouse.over_text(&windows) {
            return None;
        }
        // A click brings the window to the front first, whichever that is.
        mouse.button(true);
        mouse.button(false);
        std::thread::sleep(CLICKED);
        if is_bare(&windows.class(windows.active()?)) {
            return None;
        }
        *UNSELECTED.lock() = shot(&windows);
        mouse.button(true);
        Some(())
    };
    let done = tokio::task::spawn_blocking(run).await;
    done.ok().flatten().is_some()
}

/// A finger takes hold of one end of the selection, at `moving`, to change it; the other
/// one is at `fixed`. Unless the selection was made starting `from_fixed`, that needs a new
/// one from there, which is only made on text, not on a link. Leaves the button down for the
/// finger to go on, and says whether it did.
pub async fn grip(
    hub: Arc<Hub>,
    display: Option<String>,
    fixed: (i32, i32),
    moving: (i32, i32),
    from_fixed: bool,
) -> bool {
    let run = move || {
        let windows = Windows::open(display.as_deref()).ok()?;
        let class = windows.class(windows.active()?);
        let mouse = Mouse(hub);
        if class.iter().any(|c| is_terminal(c)) {
            mouse.to(fixed);
        } else if from_fixed {
            mouse.to(moving);
            mouse.send(InputEvent::Key {
                keysym: SHIFT,
                down: true,
            });
            mouse.button(true);
            return Some(());
        } else {
            mouse.to(fixed);
            if !mouse.over_text(&windows) {
                return None;
            }
            // Pressing on selected text would drag that text, so it is given up first, by a
            // click far enough from the next one for these not to be a double click.
            mouse.to((fixed.0, fixed.1 - APART));
            mouse.button(true);
            mouse.button(false);
            std::thread::sleep(CLICKED);
            mouse.to((fixed.0, fixed.1 + APART));
        }
        mouse.button(true);
        mouse.to(moving);
        Some(())
    };
    let done = tokio::task::spawn_blocking(run).await;
    done.ok().flatten().is_some()
}

/// The finger let go of that end.
pub fn release(hub: Arc<Hub>) {
    let mouse = Mouse(hub);
    mouse.button(false);
    mouse.send(InputEvent::Key {
        keysym: SHIFT,
        down: false,
    });
}

/// Rows of the screen that are compared, evenly spread.
const ROWS: usize = 64;
/// The top of a browser's window is its own and doesn't scroll.
const SKIP: usize = 96;
/// In as many rows a caret, a spinner or a highlighted link may show without the page
/// having moved, and this many pixels don't count at all.
const MAY_DIFFER: usize = 4;
const FEW: usize = 3;
/// How long a page gets to move.
const SETTLE: Duration = Duration::from_millis(250);

/// The page when the pull began.
static BEFORE: Mutex<Option<Vec<Vec<u8>>>> = Mutex::new(None);

fn rows(windows: &Windows) -> Option<Vec<Vec<u8>>> {
    let size = windows.conn.get_geometry(windows.root).ok()?.reply().ok()?;
    let height = usize::from(size.height)
        .checked_sub(SKIP)
        .filter(|&h| h > ROWS)?;
    let mut asked = Vec::new();
    for i in 0..ROWS {
        let y = (SKIP + i * height / ROWS) as i16;
        let (format, root) = (ImageFormat::Z_PIXMAP, windows.root);
        let image = windows
            .conn
            .get_image(format, root, 0, y, size.width, 1, !0);
        asked.push(image.ok()?);
    }
    let answers = asked
        .into_iter()
        .map(|image| Some(image.reply().ok()?.data));
    answers.collect()
}

fn moved(before: &[Vec<u8>], after: &[Vec<u8>]) -> bool {
    let differs = |(a, b): &(&Vec<u8>, &Vec<u8>)| {
        let pixels = a.chunks_exact(4).zip(b.chunks_exact(4));
        a.len() != b.len() || pixels.filter(|(a, b)| a[..3] != b[..3]).count() > FEW
    };
    before.len() != after.len() || before.iter().zip(after).filter(differs).count() > MAY_DIFFER
}

/// A finger starts pulling down: remembers what a browser shows, before that scrolls.
pub fn pull(display: Option<&str>) {
    let shown = || {
        let windows = Windows::open(display).ok()?;
        let class = windows.class(windows.active()?);
        if !class.iter().any(|c| is_browser(c)) {
            return None;
        }
        rows(&windows)
    };
    *BEFORE.lock() = shown();
}

/// Whether the page stayed where it was although it was pulled down.
pub async fn at_top(display: Option<String>) -> bool {
    tokio::time::sleep(SETTLE).await;
    let compare = move || {
        let windows = Windows::open(display.as_deref()).ok()?;
        let after = rows(&windows)?;
        BEFORE.lock().as_ref().map(|before| !moved(before, &after))
    };
    let result = tokio::task::spawn_blocking(compare).await;
    result.ok().flatten().unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_caret_is_no_movement() {
        let before = vec![vec![0u8; 400]; ROWS];
        let mut after = before.clone();
        for row in &mut after[..MAY_DIFFER] {
            row.fill(9);
        }
        for row in &mut after {
            row[8..16].fill(7);
        }
        assert!(!moved(&before, &after));
        after[20].fill(9);
        assert!(moved(&before, &after));
        assert!(moved(&before, &after[..3]));
    }

    #[test]
    fn finds_the_ends_of_highlighted_lines() {
        let (width, height) = (100, 120);
        let blank = Shot {
            width,
            pixels: vec![0; width * height * 4],
        };
        let with = |boxes: &[(usize, usize, usize, usize)]| {
            let mut pixels = blank.pixels.clone();
            for &(x0, y0, x1, y1) in boxes {
                for y in y0..y1 {
                    pixels[(y * width + x0) * 4..(y * width + x1) * 4].fill(9);
                }
            }
            Shot { width, pixels }
        };
        let end = |x, y, height| End { x, y, height };
        // One word, and a caret far off.
        let word = with(&[(20, 40, 50, 60), (5, 100, 6, 116)]);
        let found = ends(&blank, &word, [45, 45]);
        assert_eq!(found, Some([end(20, 50, 20), end(50, 49, 20)]));
        assert_eq!(ends(&blank, &word, [119, 119]), None);
        // Three lines, the first two without a gap between.
        let lines = with(&[(60, 10, 90, 30), (0, 30, 90, 50), (0, 56, 30, 76)]);
        let found = ends(&blank, &lines, [40, 40]);
        assert_eq!(found, Some([end(60, 20, 20), end(30, 65, 20)]));
        // Two paragraphs, dragged over upwards.
        let apart = with(&[(60, 10, 90, 30), (0, 70, 40, 90)]);
        let found = ends(&blank, &apart, [80, 20]);
        assert_eq!(found, Some([end(60, 20, 20), end(40, 79, 20)]));
    }

    #[test]
    fn knows_programs_by_class() {
        assert!(is_browser("crx_hichogg") && is_browser("chromium-browser"));
        assert!(is_terminal("xfce4-terminal") && !is_terminal("thunar"));
    }
}
