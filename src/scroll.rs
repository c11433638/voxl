//! What the wheel does to the screen, for a viewer that scrolls its picture right away
//! instead of waiting for the next one (web/src/client/scroll.ts). No program tells outsiders
//! what it scrolls and how far, but two pictures in a row show it: the same lines, some rows
//! further up or down.

use crate::capture::Band;
use std::collections::HashMap;
use std::time::{Duration, Instant};

/// What the wheel was last turned for.
#[derive(Clone, Copy, Debug)]
pub struct Turned {
    pub client: u64,
    /// The pointer.
    pub at: (usize, usize),
    /// The viewer's number of that turn.
    n: u32,
    /// Notches so far, down minus up, and both together.
    sum: i64,
    all: u64,
    when: Instant,
}

impl Turned {
    pub fn next(
        last: Option<Turned>,
        client: u64,
        n: u32,
        at: (usize, usize),
        notches: i32,
    ) -> Turned {
        let (sum, all) = last.map_or((0, 0), |t| (t.sum, t.all));
        Turned {
            client,
            at,
            n,
            sum: sum + i64::from(notches),
            all: all + u64::from(notches.unsigned_abs()),
            when: Instant::now(),
        }
    }
}

/// A rectangle: left, top, right, bottom; the latter two are outside.
type Area = [usize; 4];

/// What one picture shows of it.
#[derive(Clone, Debug, PartialEq)]
pub struct Moved {
    pub area: Area,
    /// From where to where the pointer may be for that.
    pub under: [usize; 2],
    /// So many rows up (the wheel turned down), or down.
    pub by: i32,
    /// The color of most empty rows in it.
    pub background: u32,
}

impl Moved {
    /// For the viewer; `step`: how many rows a notch is there.
    pub fn message(&self, step: Option<u32>, frame: u32) -> String {
        serde_json::json!({
            "t": "moved", "frame": frame, "area": self.area, "under": self.under, "by": self.by, "step": step,
            "background": format!("#{:06x}", self.background),
        })
        .to_string()
    }
}

/// How long after the wheel turned a movement may come from it, and how long one goes on
/// without a picture of it.
const ANSWER: Duration = Duration::from_millis(1200);
const GLIDE: Duration = Duration::from_millis(400);
/// When nothing moves for so long, no more comes of the wheel's last turns.
const REST: Duration = Duration::from_millis(200);

/// Follows the wheel and the pictures.
pub struct Follower {
    seen: Option<Turned>,
    /// Since it last rested: notches and rows, each with a sign and without.
    notches: (i64, u64),
    rows: (i64, u64),
    moved_at: Option<Instant>,
    /// The first turn since then.
    waiting: Option<Instant>,
    area: Option<Area>,
    /// How many rows a notch is, for areas met before; the newest last.
    steps: Vec<(Area, u32)>,
}

/// Areas to remember.
const KEEP: usize = 16;

/// The rows of the screen that are about to change.
pub struct Before {
    pixels: Vec<u8>,
    band: Band,
}

impl Follower {
    pub fn new(seen: Option<Turned>) -> Follower {
        Follower {
            seen,
            notches: (0, 0),
            rows: (0, 0),
            moved_at: None,
            waiting: None,
            area: None,
            steps: Vec::new(),
        }
    }

    /// The wheel's last turn, if what changes on the screen now may come from it.
    pub fn look(&mut self, turned: Option<Turned>) -> Option<Turned> {
        let turned = turned?;
        let (sum, all) = self.seen.map_or((0, 0), |s| (s.sum, s.all));
        self.notches.0 += turned.sum - sum;
        self.notches.1 += turned.all - all;
        if turned.all != all {
            self.waiting.get_or_insert(turned.when);
        }
        self.seen = Some(turned);
        let recent =
            turned.when.elapsed() < ANSWER || self.moved_at.is_some_and(|t| t.elapsed() < GLIDE);
        recent.then_some(turned)
    }

    pub fn before(&self, pixels: &[u8], stride: usize, band: Band) -> Before {
        Before {
            pixels: pixels[band.y0 as usize * stride..band.y1 as usize * stride].to_vec(),
            band,
        }
    }

    /// What moved since `before`.
    pub fn after(
        &mut self,
        before: Before,
        pixels: &[u8],
        stride: usize,
        width: usize,
        at: (usize, usize),
    ) -> Option<Moved> {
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
        let moved = find(&old, &new, width, top..bottom, at, self.area)?;
        self.area = Some(moved.area);
        self.rows.0 += i64::from(moved.by);
        self.rows.1 += u64::from(moved.by.unsigned_abs());
        self.moved_at = Some(Instant::now());
        self.waiting = None;
        Some(moved)
    }

    /// How many rows a notch is there, if that is known.
    pub fn step(&self, area: Area) -> Option<u32> {
        let near = |s: &&(Area, u32)| overlap(s.0, area) > 80;
        self.steps.iter().rev().find(near).map(|s| s.1)
    }

    /// Something is to be said soon.
    pub fn is_busy(&self) -> bool {
        self.waiting.is_some() || self.rows.1 > 0
    }

    /// Once all is still, also if the wheel turns on: the last turn seen, and how many rows a
    /// notch is there, if that is new.
    pub fn rest(&mut self, turned: Option<Turned>) -> Option<Rest> {
        self.look(turned);
        let turned = self.seen.filter(|_| self.is_busy())?;
        let last = self
            .waiting
            .max(self.moved_at.filter(|_| self.rows.1 > 0))?;
        if last.elapsed() < REST {
            return None;
        }
        let rest = Rest {
            client: turned.client,
            n: turned.n,
            learned: self.learn(turned),
        };
        self.waiting = None;
        self.notches = (0, 0);
        self.rows = (0, 0);
        Some(rest)
    }

    fn learn(&mut self, turned: Turned) -> Option<(Area, u32)> {
        let (notches, rows) = (self.notches, self.rows);
        let area = self.area?;
        // Turned one way only, and moved that way, to the last turn: the page may have ended.
        if notches.1 == 0
            || notches.0.unsigned_abs() != notches.1
            || rows.0.unsigned_abs() != rows.1
            || rows.1 == 0
            || (notches.0 > 0) != (rows.0 > 0)
            || self.moved_at? < turned.when
        {
            return None;
        }
        let step = (rows.1 as f64 / notches.1 as f64).round() as u32;
        // The last turn may have come to that only in part, but never to more.
        let step = step.max(self.step(area).unwrap_or(0));
        self.steps.retain(|s| overlap(s.0, area) <= 80);
        self.steps.push((area, step));
        if self.steps.len() > KEEP {
            self.steps.remove(0);
        }
        Some((area, step))
    }
}

/// Nothing moves any more.
#[derive(Debug, PartialEq)]
pub struct Rest {
    pub client: u64,
    n: u32,
    learned: Option<(Area, u32)>,
}
impl Rest {
    pub fn message(&self) -> String {
        let (area, step) = self.learned.unzip();
        serde_json::json!({"t": "rest", "n": self.n, "area": area, "step": step}).to_string()
    }
}

fn size(a: Area) -> usize {
    a[2].saturating_sub(a[0]) * a[3].saturating_sub(a[1])
}
fn join(a: Area, b: Area) -> Area {
    [
        a[0].min(b[0]),
        a[1].min(b[1]),
        a[2].max(b[2]),
        a[3].max(b[3]),
    ]
}
fn both(a: Area, b: Area) -> Area {
    [
        a[0].max(b[0]),
        a[1].max(b[1]),
        a[2].min(b[2]),
        a[3].min(b[3]),
    ]
}
/// How much of the larger one they have in common, in percent.
fn overlap(a: Area, b: Area) -> usize {
    size(both(a, b)) * 100 / size(a).max(size(b)).max(1)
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

/// Columns this wide are compared row by row.
const COLUMN: usize = 64;

/// So many that say how far it went are enough.
const ENOUGH: u32 = 200;

/// A column's rows: what each holds, as a number; `FLAT` when that is a single color.
struct Column {
    old: Vec<u64>,
    new: Vec<u64>,
}
const FLAT: u64 = 1;

/// `pixels` are those of a column's row.
fn sum_up(pixels: &[u8]) -> u64 {
    const LANES: usize = 4;
    // Two pixels each, without the bytes that mean nothing.
    let word = |p: &[u8]| u64::from_le_bytes(p.try_into().unwrap()) & 0x00ff_ffff_00ff_ffff;
    let first = word(&pixels[..8]) & 0xff_ffff;
    let all_first = first << 32 | first;
    let mut other = 0;
    let mut sums = [0u64; LANES];
    for part in pixels.chunks_exact(8 * LANES) {
        for (sum, p) in sums.iter_mut().zip(part.chunks_exact(8)) {
            let w = word(p);
            other |= w ^ all_first;
            *sum = (sum.rotate_left(5) ^ w).wrapping_mul(MIX);
        }
    }
    // Different colors are different rows, though flat ones say nothing about movement.
    if other == 0 {
        return FLAT | first << 8;
    }
    let sum = sums.iter().fold(0u64, |all, s| {
        (all.rotate_left(5) ^ s ^ s >> 32).wrapping_mul(MIX)
    });
    sum & !0xff
}
const MIX: u64 = 0x517c_c1b7_2722_0a95;
fn is_flat(sum: u64) -> bool {
    sum & 0xff == FLAT
}

/// So many rows together are told apart, as single ones look too much alike in text.
const BLOCK: usize = 12;

/// What the block from each row on holds; None: nothing but empty rows.
fn blocks(rows: &[u64]) -> Vec<Option<u64>> {
    let far = MIX.wrapping_pow(BLOCK as u32);
    let (mut sum, mut drawn) = (0u64, 0);
    let mut out = Vec::with_capacity(rows.len());
    for (y, &s) in rows.iter().enumerate() {
        sum = sum.wrapping_mul(MIX).wrapping_add(s);
        drawn += !is_flat(s) as usize;
        if y >= BLOCK {
            sum = sum.wrapping_sub(rows[y - BLOCK].wrapping_mul(far));
            drawn -= !is_flat(rows[y - BLOCK]) as usize;
        }
        if y + 1 >= BLOCK {
            out.push((drawn > 0).then_some(sum));
        }
    }
    out
}

fn find(
    old: &Rows,
    new: &Rows,
    width: usize,
    rows: std::ops::Range<usize>,
    at: (usize, usize),
    last: Option<Area>,
) -> Option<Moved> {
    let columns = width / COLUMN;
    let here = (at.0 / COLUMN).min(columns.checked_sub(1)?);
    let column = |c: usize| {
        let bytes = c * COLUMN * 4..(c + 1) * COLUMN * 4;
        let all = |r: &Rows| {
            rows.clone()
                .map(|y| sum_up(&r.row(y)[bytes.clone()]))
                .collect()
        };
        Column {
            old: all(old),
            new: all(new),
        }
    };
    let n = rows.len();
    let all: Vec<Column> = (0..columns).map(column).collect();

    // Each changed block of rows asks where it was before.
    let mut votes = vec![0u32; 2 * n];
    let mut asked = 0;
    for c in all.iter().filter(|c| c.old != c.new) {
        let (old, new) = (blocks(&c.old), blocks(&c.new));
        let mut places: HashMap<u64, Option<usize>> = HashMap::new();
        for (y, &b) in old.iter().enumerate() {
            if let Some(b) = b {
                places.entry(b).and_modify(|p| *p = None).or_insert(Some(y));
            }
        }
        for (y, b) in new.iter().enumerate().filter(|(y, b)| **b != old[*y]) {
            match b.and_then(|b| places.get(&b)) {
                Some(Some(from)) => votes[from + n - y] += 1,
                // Those that were there twice can't tell.
                Some(None) => continue,
                None if b.is_none() => continue,
                None => {}
            }
            asked += 1;
        }
        if votes.iter().any(|&v| v >= ENOUGH) {
            break;
        }
    }
    let (best, &count) = votes.iter().enumerate().max_by_key(|(_, &v)| v)?;
    // The rows that came into view were nowhere before.
    if count < 8 || count * 5 < asked {
        return None;
    }
    let by = best as i32 - n as i32;
    let from = |y: usize| usize::try_from(y as i32 + by).ok().filter(|&y| y < n);

    // Up and down as far as rows moved, and came from.
    let hull = |cs: &[Column]| {
        let moved: Vec<usize> = (0..n)
            .filter(|&y| {
                cs.iter().any(|c| {
                    !is_flat(c.new[y])
                        && c.new[y] != c.old[y]
                        && from(y).is_some_and(|f| c.old[f] == c.new[y])
                })
            })
            .collect();
        let (top, bottom) = (*moved.first()? as i32, *moved.last()? as i32 + 1);
        let (top, bottom) = (top.min(top + by), bottom.max(bottom + by));
        Some((top.max(0) as usize..(bottom as usize).min(n), moved))
    };
    let (within, _) = hull(&all)?;

    // Sideways as far as nothing stayed that would have moved, but for a line or two.
    let stayed = |c: &Column, y: usize, within: &std::ops::Range<usize>| {
        let was = from(y).filter(|f| within.contains(f)).map(|f| c.old[f]);
        c.new[y] == c.old[y] && was.is_some_and(|was| was != c.new[y])
    };
    let judge = |c: &Column| {
        let (mut moved, mut still) = (0, 0);
        for y in within.clone() {
            let came = !is_flat(c.new[y]) && from(y).is_some_and(|f| c.old[f] == c.new[y]);
            moved += (came && c.new[y] != c.old[y]) as usize;
            still += stayed(c, y, &within) as usize;
        }
        (
            moved >= 4 && moved > still,
            still > moved + within.len() / 20,
        )
    };
    let mut run: Option<(usize, usize)> = None;
    // The pointer may be beside it, too, if nothing is there.
    let mut under = (here, here);
    let mut reach = |cs: &mut dyn Iterator<Item = usize>| {
        for c in cs {
            let (moves, stays) = judge(&all[c]);
            if stays {
                break;
            }
            under = (under.0.min(c), under.1.max(c));
            if moves {
                run = Some(run.map_or((c, c), |(l, r)| (l.min(c), r.max(c))));
            }
        }
    };
    reach(&mut (0..=here).rev());
    reach(&mut (here..columns));
    let (l, r) = run?;
    let (within, moved) = hull(&all[l..=r])?;
    let (top, bottom) = (rows.start + within.start, rows.start + within.end);

    // To the pixel, as something else may begin in the same column, or in the one next to it.
    let old_at = |x: usize, y: usize| old.at(x, rows.start + y);
    let new_at = |x: usize, y: usize| new.at(x, rows.start + y);
    let changed = |x: usize| moved.iter().any(|&y| old_at(x, y) != new_at(x, y));
    let along = |x: usize| {
        let other = |y: &&usize| from(**y).is_none_or(|f| old_at(x, f) != new_at(x, **y));
        moved.iter().filter(other).count() * 16 <= moved.len()
    };
    let further = |out: &mut dyn Iterator<Item = usize>| {
        out.take_while(|&x| along(x)).filter(|&x| changed(x)).last()
    };
    let (start, stop) = (l * COLUMN, (r + 1) * COLUMN);
    let left = further(&mut (start.saturating_sub(COLUMN)..start).rev())
        .or_else(|| (start..start + COLUMN).find(|&x| changed(x)))?;
    let right = further(&mut (stop..(stop + COLUMN).min(width)))
        .or_else(|| (stop - COLUMN..stop).rev().find(|&x| changed(x)))?
        + 1;

    // One picture shows only as much of the area as has something drawn in it. The last one
    // found is the same if nothing in it stayed.
    let area = [left, top, right, bottom];
    let same = |a: &Area| {
        let cells = (a[0].max(1).div_ceil(COLUMN)..(a[2] / COLUMN).min(columns))
            .flat_map(|c| (a[1].max(rows.start)..a[3].min(rows.end)).map(move |y| (c, y)));
        let within =
            a[1].max(rows.start) - rows.start..a[3].min(rows.end).max(rows.start) - rows.start;
        let (mut all_cells, mut still) = (0, 0);
        for (c, y) in cells {
            all_cells += 1;
            still += stayed(&all[c], y - rows.start, &within) as usize;
        }
        size(both(*a, area)) * 10 > size(area) * 8 && still * 40 < all_cells
    };
    let area = last.filter(same).map_or(area, |a| join(a, area));
    let [left, top, right, bottom] = area;
    let (l, r) = (left / COLUMN, ((right - 1) / COLUMN).min(columns - 1));

    let mut colors: HashMap<u64, usize> = HashMap::new();
    for c in &all[l..=r] {
        for s in &c.new[top.max(rows.start) - rows.start..bottom.min(rows.end) - rows.start] {
            if is_flat(*s) {
                *colors.entry(*s).or_default() += 1;
            }
        }
    }
    let background = colors.into_iter().max_by_key(|c| c.1);
    let background = background.map_or_else(|| new.at(left, top), |(s, _)| (s >> 8) as u32);
    Some(Moved {
        area,
        under: [under.0 * COLUMN, (under.1 + 1) * COLUMN],
        by,
        background,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const W: usize = 640;
    const H: usize = 400;

    /// A page seen from `offset` on in `area`; around it things that stay.
    fn screen(area: Area, offset: usize) -> Vec<u8> {
        let mut out = vec![255u8; W * H * 4];
        for y in 0..H {
            for x in 0..W {
                let inside = (area[0]..area[2]).contains(&x) && (area[1]..area[3]).contains(&y);
                let (line, seed) = if inside {
                    (y - area[1] + offset, 7)
                } else {
                    (y, 1009)
                };
                // Lines of text with white between them.
                let mix = |n: usize| (n ^ n >> 29).wrapping_mul(0x9e37_79b9_7f4a_7c15);
                let spot = mix(mix(mix(line + seed).wrapping_add(x / 3)));
                if line % 20 < 12 && spot >> 61 < 3 {
                    out[(y * W + x) * 4..][..3].copy_from_slice(&[40, 30, 20]);
                }
            }
        }
        out
    }
    fn rows(pixels: &[u8]) -> Rows<'_> {
        Rows {
            pixels,
            stride: W * 4,
            top: 0,
        }
    }

    #[test]
    fn finds_what_scrolled_and_how_far() {
        let area = [100, 60, 540, 360];
        for (from, to) in [(100, 153), (100, 60)] {
            let (a, b) = (screen(area, from), screen(area, to));
            let m = find(&rows(&a), &rows(&b), W, 0..H, (300, 200), None).unwrap();
            assert_eq!(m.by, to as i32 - from as i32);
            assert_eq!(m.background, 0xffffff);
            for (found, real) in m.area.iter().zip(area) {
                assert!(found.abs_diff(real) <= 20, "{:?}", m.area);
            }
            // The last one is the same, unless something in it stayed.
            let again = |last| find(&rows(&a), &rows(&b), W, 0..H, (300, 200), Some(last));
            assert_eq!(again(area).unwrap().area, area);
            assert_eq!(again([10, 10, 630, 390]).unwrap().area, m.area);
        }
    }

    #[test]
    fn other_changes_are_no_scrolling() {
        let area = [100, 60, 540, 360];
        let a = screen(area, 0);
        // Another page altogether.
        let b = screen(area, 5000);
        assert_eq!(find(&rows(&a), &rows(&b), W, 0..H, (300, 200), None), None);
        assert_eq!(find(&rows(&a), &rows(&a), W, 0..H, (300, 200), None), None);
        // The pointer is over something that stayed.
        let b = screen(area, 53);
        assert_eq!(find(&rows(&a), &rows(&b), W, 0..H, (20, 200), None), None);
    }

    #[test]
    fn learns_what_a_notch_is() {
        let ago = |ms| Instant::now() - Duration::from_millis(ms);
        let area = [0, 0, 100, 100];
        let mut f = Follower::new(None);
        // The wheel turned so long ago, the screen moved last then.
        let mut scroll = |notches: i32, turned: u64, rows: i64, moved: u64| {
            let mut t = Turned::next(f.seen, 1, 9, (0, 0), notches);
            t.when = ago(turned);
            f.look(Some(t));
            if rows != 0 {
                f.area = Some(area);
                f.rows = (rows, rows.unsigned_abs());
                f.moved_at = Some(ago(moved));
                f.waiting = f.waiting.filter(|_| turned < moved);
            }
            f.rest(Some(t)).map(|r| (r.n, r.learned.map(|l| l.1)))
        };
        assert_eq!(scroll(3, 500, 360, 400), Some((9, Some(120))));
        // Stopped by the end of the page.
        assert_eq!(scroll(-3, 500, -200, 400), Some((9, Some(120))));
        assert_eq!(scroll(-3, 200, -200, 400), Some((9, None)));
        assert_eq!(scroll(-1, 200, 0, 0), Some((9, None)));
        // Not over yet.
        assert_eq!(scroll(1, 20, 0, 0), None);
        assert_eq!(scroll(1, 500, 240, 20), None);
        // Something else moved it.
        assert_eq!(scroll(2, 500, -90, 400), Some((9, None)));
        assert_eq!(f.step([0, 2, 100, 100]), Some(120));
        assert_eq!(f.step([50, 0, 150, 100]), None);
        assert_eq!(f.rest(f.seen), None);
    }
}
