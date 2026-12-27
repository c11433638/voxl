//! Where typed text ends up on the screen, for a viewer that shows what is typed right away
//! instead of waiting for the picture of it (web/src/client/echo.ts). No toolkit tells
//! outsiders where its caret is, but typing at the end of a line shows it: behind the new
//! letters stands an upright bar (or a block, in terminals) that wasn't there before, with
//! nothing but background to its right.

use crate::capture::Band;
use std::time::{Duration, Instant};

/// What a viewer said it typed last.
#[derive(Clone, Copy, Debug)]
pub struct Typed {
    pub client: u64,
    /// Its number of the last key.
    pub n: u32,
    /// Changes when the viewer starts over: after a click, say, the caret is elsewhere.
    run: u32,
    at: Instant,
}

/// How long after a key changes on the screen may come from it.
const ANSWER: Duration = Duration::from_millis(1200);

impl Typed {
    /// `n` is 0 when the viewer starts over.
    pub fn next(last: Option<Typed>, client: u64, n: u32) -> Typed {
        let run = last.map_or(0, |t| t.run);
        Typed {
            client,
            n,
            run: run.wrapping_add((n == 0) as u32),
            at: Instant::now(),
        }
    }

    pub fn is_recent(&self) -> bool {
        self.n > 0 && self.at.elapsed() < ANSWER
    }
}

/// A picture: rows of `stride` bytes, 4 to a pixel (BGRX), the first being row `top`.
struct Rows<'a> {
    pixels: &'a [u8],
    stride: usize,
    top: usize,
}

impl Rows<'_> {
    fn row(&self, y: usize) -> &[u8] {
        &self.pixels[(y - self.top) * self.stride..][..self.stride]
    }
    /// 0xrrggbb
    fn at(&self, x: usize, y: usize) -> u32 {
        let p = &self.row(y)[x * 4..x * 4 + 3];
        u32::from(p[2]) << 16 | u32::from(p[1]) << 8 | u32::from(p[0])
    }
}

/// How different two colors are (the most different channel).
fn apart(a: u32, b: u32) -> u32 {
    (0..3)
        .map(|i| (a >> (8 * i) & 255).abs_diff(b >> (8 * i) & 255))
        .max()
        .unwrap()
}
/// Still the same color, and clearly another one.
const SAME: u32 = 6;
const OTHER: u32 = 40;

/// A rectangle: left, top, right, bottom; the latter two are outside.
type Area = [usize; 4];

#[derive(Clone, Debug, PartialEq)]
pub struct Caret {
    pub area: Area,
    pub color: u32,
    pub background: u32,
    /// So many pixels to its right are background.
    pub room: usize,
    /// Where it was before the last change, if that is known, and the letters since then.
    pub from: Option<usize>,
    pub ink: Option<Ink>,
}

/// What stands between the caret's last place and the new one.
#[derive(Clone, Debug, PartialEq)]
pub struct Ink {
    pub area: Area,
    pub color: u32,
    /// How much of the area is ink, in percent: about 80 for the dots of a password.
    pub cover: usize,
}

impl Caret {
    /// The message to the viewer; `frame` shows it.
    pub fn message(&self, n: u32, frame: u32) -> String {
        let color = |c: u32| format!("#{c:06x}");
        serde_json::json!({
            "t": "echo", "n": n, "frame": frame, "area": self.area,
            "color": color(self.color), "background": color(self.background),
            "room": self.room, "from": self.from,
            "ink": self.ink.as_ref().map(|i| i.area),
            "cover": self.ink.as_ref().map(|i| i.cover),
            "text": self.ink.as_ref().map(|i| color(i.color)),
        })
        .to_string()
    }
}

/// The rows of the screen that are about to change.
pub struct Before {
    pixels: Vec<u8>,
    band: Band,
    typed: Typed,
}

#[derive(Default)]
pub struct Finder {
    last: Option<Caret>,
    run: u32,
}

impl Finder {
    pub fn before(&mut self, typed: Typed, pixels: &[u8], stride: usize, band: Band) -> Before {
        if typed.run != self.run {
            self.run = typed.run;
            self.last = None;
        }
        Before {
            pixels: pixels[band.y0 as usize * stride..band.y1 as usize * stride].to_vec(),
            band,
            typed,
        }
    }

    /// Where the caret is, if what changed since `before` looks like typing.
    pub fn after(
        &mut self,
        before: Before,
        pixels: &[u8],
        stride: usize,
        width: usize,
    ) -> Option<(Typed, Caret)> {
        let (top, bottom) = (before.band.y0 as usize, before.band.y1 as usize);
        let old = Rows {
            pixels: &before.pixels,
            stride,
            top,
        };
        let new = Rows {
            pixels,
            stride,
            top: 0,
        };
        let mut found: Vec<Caret> = changed(&old, &new, width, top..bottom)
            .into_iter()
            .filter_map(|area| caret(&old, &new, width, area))
            .collect();
        // Something else may look like one, too.
        let near = |c: &Caret| {
            self.last.as_ref().is_some_and(|l| {
                (l.area[1], l.area[3]) == (c.area[1], c.area[3])
                    && l.area[0].abs_diff(c.area[0]) < 600
            })
        };
        if found.len() > 1 {
            found.retain(near);
        }
        let (Some(mut caret), true) = (found.pop(), found.is_empty()) else {
            return None;
        };
        if near(&caret) {
            caret.from = self.last.as_ref().map(|l| l.area[0]);
        }
        caret.ink = ink(&new, &caret);
        self.last = Some(caret.clone());
        Some((before.typed, caret))
    }
}

/// Cells by which changes are gathered into areas; ones no more than `GAP` cells apart in a
/// line belong together.
const CELL: [usize; 2] = [8, 4];
const GAP: usize = 2;

fn changed(old: &Rows, new: &Rows, width: usize, rows: std::ops::Range<usize>) -> Vec<Area> {
    let cols = width.div_ceil(CELL[0]);
    let lines = rows.len().div_ceil(CELL[1]);
    // The changed pixels of each cell.
    let mut cells: Vec<Option<Area>> = vec![None; cols * lines];
    for y in rows.clone() {
        let (a, b) = (&old.row(y)[..width * 4], &new.row(y)[..width * 4]);
        if a == b {
            continue;
        }
        for (i, (a, b)) in a.chunks(CELL[0] * 4).zip(b.chunks(CELL[0] * 4)).enumerate() {
            if a == b {
                continue;
            }
            let differ = |p: &usize| a[p * 4..p * 4 + 3] != b[p * 4..p * 4 + 3];
            let n = a.len() / 4;
            let (Some(first), Some(last)) = ((0..n).find(differ), (0..n).rev().find(differ)) else {
                continue;
            };
            let (l, r) = (i * CELL[0] + first, i * CELL[0] + last + 1);
            let cell = &mut cells[(y - rows.start) / CELL[1] * cols + i];
            let c = cell.get_or_insert([l, y, r, y + 1]);
            *c = [c[0].min(l), c[1], c[2].max(r), y + 1];
        }
    }
    let mut areas = Vec::new();
    let mut todo = Vec::new();
    for first in 0..cells.len() {
        let Some(mut area) = cells[first].take() else {
            continue;
        };
        todo.push(first);
        while let Some(i) = todo.pop() {
            let (x, y) = (i % cols, i / cols);
            for ny in y.saturating_sub(1)..=(y + 1).min(lines - 1) {
                for nx in x.saturating_sub(GAP)..=(x + GAP).min(cols - 1) {
                    if let Some(c) = cells[ny * cols + nx].take() {
                        area = [
                            area[0].min(c[0]),
                            area[1].min(c[1]),
                            area[2].max(c[2]),
                            area[3].max(c[3]),
                        ];
                        todo.push(ny * cols + nx);
                    }
                }
            }
        }
        areas.push(area);
    }
    areas
}

/// Heights a caret can have.
const HEIGHTS: std::ops::RangeInclusive<usize> = 11..=80;

/// The rightmost new bar in `area` with only background behind it.
fn caret(old: &Rows, new: &Rows, width: usize, area: Area) -> Option<Caret> {
    let [left, top, right, bottom] = area;
    if bottom - top < *HEIGHTS.start() {
        return None;
    }
    for x in (left..right.min(width - 1)).rev() {
        // The longest stretch of one color in this column.
        let mut best = 0..0;
        let mut y = top;
        while y < bottom {
            let color = new.at(x, y);
            let end = (y..bottom)
                .find(|&e| apart(new.at(x, e), color) > SAME)
                .unwrap_or(bottom);
            if end - y > best.len() && apart(color, new.at(x + 1, y)) > OTHER {
                best = y..end;
            }
            y = end;
        }
        if !HEIGHTS.contains(&best.len()) {
            continue;
        }
        let color = new.at(x, best.start);
        let background = new.at(x + 1, best.start);
        let fresh = best
            .clone()
            .filter(|&y| apart(old.at(x, y), color) > SAME)
            .count();
        let all = |rows: &Rows, x: usize, color: u32| {
            best.clone().all(|y| apart(rows.at(x, y), color) <= SAME)
        };
        if fresh * 10 < best.len() * 9 || !all(new, x + 1, background) {
            continue;
        }
        let start = (0..x).rev().take_while(|&x| all(new, x, color)).last();
        let start = start.unwrap_or(x);
        // A block is as wide as a letter.
        if x + 1 - start > best.len() {
            continue;
        }
        let room = (x + 1..width)
            .take_while(|&x| all(new, x, background))
            .count();
        // Where one like it vanished.
        let from = (left..start).find(|&x| all(old, x, color) && !all(new, x, color));
        return Some(Caret {
            area: [start, best.start, x + 1, best.end],
            color,
            background,
            room,
            from,
            ink: None,
        });
    }
    None
}

fn ink(new: &Rows, caret: &Caret) -> Option<Ink> {
    let [x, top, _, bottom] = caret.area;
    let from = caret.from.filter(|&f| f < x)?;
    let contrast = |x, y| apart(new.at(x, y), caret.background);
    let mut area: Option<Area> = None;
    let (mut most, mut color) = (0, 0);
    for y in top..bottom {
        for x in (from..x).filter(|&x| contrast(x, y) > OTHER) {
            let a = area.get_or_insert([x, y, x + 1, y + 1]);
            *a = [a[0].min(x), a[1], a[2].max(x + 1), y + 1];
            if contrast(x, y) > most {
                (most, color) = (contrast(x, y), new.at(x, y));
            }
        }
    }
    let area = area?;
    let [l, t, r, b] = area;
    let dark = (t..b)
        .flat_map(|y| (l..r).map(move |x| (x, y)))
        .filter(|&(x, y)| contrast(x, y) * 2 > most)
        .count();
    Some(Ink {
        area,
        color,
        cover: dark * 100 / ((r - l) * (b - t)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const W: usize = 300;
    const H: usize = 60;
    const PAPER: u32 = 0xfafafa;

    struct Screen(Vec<u8>);

    impl Screen {
        fn new() -> Self {
            let mut s = Screen(vec![0; W * H * 4]);
            s.fill([0, 0, W, H], PAPER);
            s
        }
        fn fill(&mut self, [l, t, r, b]: Area, color: u32) {
            for y in t..b {
                for x in l..r {
                    let i = (y * W + x) * 4;
                    self.0[i..i + 3].copy_from_slice(&color.to_le_bytes()[..3]);
                }
            }
        }
        /// A letter 8 pixels wide, a stem and a bowl.
        fn letter(&mut self, x: usize, tall: bool) {
            self.fill([x + 1, if tall { 22 } else { 26 }, x + 3, 36], 0x202020);
            self.fill([x + 3, 30, x + 7, 32], 0x606060);
        }
        fn caret(&mut self, x: usize, color: u32) {
            self.fill([x, 20, x + 1, 40], color);
        }
    }

    fn look(finder: &mut Finder, n: u32, old: &Screen, new: &Screen) -> Option<Caret> {
        let typed = Typed {
            client: 1,
            n,
            run: 1,
            at: Instant::now(),
        };
        let all = Band {
            y0: 0,
            y1: H as u32,
        };
        let before = finder.before(typed, &old.0, W * 4, all);
        finder.after(before, &new.0, W * 4, W).map(|(_, c)| c)
    }

    #[test]
    fn finds_the_caret_behind_what_was_typed() {
        let mut finder = Finder::default();
        let mut one = Screen::new();
        one.fill([280, 0, 282, H], 0x808080);
        one.caret(50, 0x111111);
        let mut two = Screen::new();
        two.fill([280, 0, 282, H], 0x808080);
        two.letter(50, false);
        two.caret(58, 0x111111);
        let c = look(&mut finder, 1, &one, &two).unwrap();
        assert_eq!(c.area, [58, 20, 59, 40]);
        assert_eq!((c.color, c.background), (0x111111, PAPER));
        assert_eq!((c.room, c.from), (280 - 59, Some(50)));
        let ink = c.ink.unwrap();
        assert_eq!((ink.area, ink.color), ([51, 26, 57, 36], 0x202020));
        // The next letter comes first, the caret in a picture of its own.
        let mut three = Screen::new();
        three.fill([280, 0, 282, H], 0x808080);
        three.letter(50, false);
        three.letter(58, true);
        assert_eq!(look(&mut finder, 2, &two, &three), None);
        let mut four = Screen(three.0.clone());
        four.caret(66, 0x111111);
        let c = look(&mut finder, 2, &three, &four).unwrap();
        assert_eq!((c.area[0], c.from), (66, Some(58)));
        assert_eq!(c.ink.unwrap().area, [59, 22, 65, 36]);
        // Backwards.
        let c = look(&mut finder, 3, &four, &two).unwrap();
        assert_eq!((c.area[0], c.from, c.ink), (58, Some(66), None));
        // A blink says nothing.
        assert_eq!(look(&mut finder, 3, &four, &three), None);
    }

    #[test]
    fn finds_a_block() {
        let mut one = Screen::new();
        one.fill([40, 20, 48, 36], 0x10c010);
        let mut two = Screen::new();
        two.letter(40, true);
        two.fill([48, 20, 56, 36], 0x10c010);
        // Something else on the screen changed, too.
        two.fill([200, 50, 260, 58], 0xff0000);
        let c = look(&mut Finder::default(), 1, &one, &two).unwrap();
        assert_eq!((c.area, c.from), ([48, 20, 56, 36], Some(40)));
        assert_eq!(c.ink.unwrap().area, [41, 22, 47, 36]);
    }

    #[test]
    fn stays_out_of_the_middle_of_a_line() {
        let mut one = Screen::new();
        one.caret(50, 0x111111);
        one.letter(51, true);
        let mut two = Screen::new();
        two.letter(50, false);
        two.caret(58, 0x111111);
        two.letter(59, true);
        let c = look(&mut Finder::default(), 1, &one, &two);
        assert!(c.is_none_or(|c| c.room < 8));
    }
}
