// Shows typed letters right away, where the desktop will draw them, until its own picture
// of them comes: on a long way that takes a good part of a second. The server says where the
// caret went after each key (src/echo.rs), and from the first letters of a run of typing the
// page learns the font's size. Only typing at the end of a line is foreseen.
//
// Nothing is shown until the desktop has drawn two different letters differently since the
// last click, Enter or the like. So a password never shows: its field draws nothing or the
// same dot for each letter.
import { cmd, type Echo } from '../protocol';
import type { App } from './app';
import { prefs } from './prefs';

/** A key the desktop hasn't been seen to answer: letters, or null for Backspace. */
interface Op {
	n: number;
	text: string | null;
	at: number;
}
/** A letter the desktop drew, or will. */
interface Letter {
	ch: string;
	x: number;
	width: number;
}
/** What the desktop drew of some letters: how wide they are, and their ink against the
 * caret's top and its left edge before. */
interface Sample {
	text: string;
	advance: number;
	top: number;
	bottom: number;
	left: number;
	right: number;
	cover: number;
	/** How high the caret is. */
	line: number;
}

/** Without an answer for so long, or some round trips, the guess was wrong. */
const PATIENCE_MS = 700;
/** Keep clear of what stands to the right. */
const MARGIN = 6;
/** Text is measured at this size. */
const EM = 100;
/** What desktops use, by what computers have. */
const FAMILIES = [
	'Arial, "Liberation Sans", "PingFang SC", "Microsoft YaHei", sans-serif',
	'Menlo, Consolas, "DejaVu Sans Mono", monospace',
];

const context = document.createElement('canvas').getContext('2d')!;
const letters = (text: string) => [...text].length;
/** The width of a text, and that of its ink, how far that reaches above the baseline and
 * below; all for a font of 1 px. */
function ink(text: string, family: string) {
	context.font = `${EM}px ${family}`;
	const m = context.measureText(text);
	return {
		width: m.width / EM,
		ascent: m.actualBoundingBoxAscent / EM,
		descent: m.actualBoundingBoxDescent / EM,
		wide: (m.actualBoundingBoxLeft + m.actualBoundingBoxRight) / EM,
	};
}
const median = (v: number[]) => v.sort((a, b) => a - b)[v.length >> 1];

export type Typing = ReturnType<typeof createEcho>;

export function createEcho(app: App) {
	const canvas = document.createElement('canvas');
	canvas.id = 'echo';
	canvas.hidden = true;
	app.surface.append(canvas);

	let n = 0;
	/** Answers to earlier keys no longer count: they belong to another place, or come late
	 * from a connection that broke off. */
	let answered = 0;
	let rtt = 0;
	let ops: Op[] = [];
	/** Where the desktop's caret was last seen, and the letters before it since. */
	let caret: Echo | null = null;
	let drawn: Letter[] = [];
	let samples: Sample[] = [];
	/** The letters are drawn as they are typed: no dots. */
	let plain = false;
	/** Something other than the letters came: nothing is shown until the next run. */
	let masked = false;
	let font = { family: FAMILIES[0], size: 0, baseline: 0 };
	let timer: ReturnType<typeof setTimeout> | undefined;

	/** The caret may be anywhere now. */
	function stop() {
		if (!n) return;
		if (caret || ops.length || masked) app.send(cmd.typed(0));
		answered = n + 1;
		ops = [];
		caret = null;
		forgetLine();
		settle();
	}

	function key(text: string | null) {
		if (!prefs.echo || app.readOnly) return;
		ops.push({ n: ++n, text, at: performance.now() });
		// Before the key itself.
		app.send(cmd.typed(n));
		settle();
	}

	/** How wide the desktop draws a letter. */
	function widthOf(ch: string) {
		const seen = samples.findLast((s) => s.text === ch);
		if (seen) return seen.advance;
		return ink(ch, font.family).width * font.size;
	}

	/** The line's end after the first `count` keys. */
	function foresee(count: number): Letter[] | null {
		const line = [...drawn];
		for (const { text } of ops.slice(0, count)) {
			if (text === null) {
				if (!line.pop()) return null;
				continue;
			}
			for (const ch of text) {
				const last = line.at(-1);
				const x = last ? last.x + last.width : start();
				line.push({ ch, x, width: widthOf(ch) });
			}
		}
		return line;
	}
	const start = () => drawn[0]?.x ?? caret!.area[0];
	const end = (line: Letter[]) => {
		const last = line.at(-1);
		return last ? last.x + last.width : start();
	};

	/** The desktop drew keys up to `m.n`, or some of them. */
	function answer(m: Echo) {
		if ((!ops.length && !caret) || m.n < answered) return;
		answered = m.n;
		const old = caret;
		const [x, top, , bottom] = m.area;
		const maybe = ops.filter((op) => op.n <= m.n).length;
		const sameLine = old && old.area[1] === top && old.area[3] === bottom;
		if (!old || !sameLine) {
			// The first letters, or a new line.
			const done = ops.splice(0, maybe);
			forgetLine();
			caret = m;
			if (m.from !== null) add(done, m.from, m);
			return settle();
		}
		// A blink, or the only key that was pressed.
		let count = x === old.area[0] ? 0 : maybe;
		if (count > 1 && font.size) {
			let best = Infinity;
			for (let k = 1; k <= maybe; k++) {
				const line = foresee(k);
				const off = line ? Math.abs(end(line) - x) : Infinity;
				if (off < best) [best, count] = [off, k];
			}
		}
		const line = foresee(count);
		// An app that put in more than was typed, say.
		if (!line || Math.abs(end(line) - x) > (bottom - top) * 0.7) return stop();
		const done = ops.splice(0, count);
		caret = m;
		if (!add(done, old.area[0], m)) {
			// Spread what the guess was off by.
			drawn = line;
			const last = drawn.at(-1);
			if (last) last.width = x - last.x;
		}
		settle();
	}
	function forgetLine() {
		drawn = [];
		samples = [];
		plain = masked = false;
		font.size = 0;
	}

	/** The desktop drew what these keys typed, from `x` on. */
	function add(done: Op[], x: number, m: Echo): boolean {
		const advance = m.area[0] - x;
		if (advance <= 0 || !done.length || done.some((op) => op.text === null))
			return false;
		const text = done.map((op) => op.text).join('');
		const widths = [...text].map((ch) => ink(ch, font.family).width);
		const all = widths.reduce((a, b) => a + b, 0);
		let left = x;
		for (const [i, ch] of [...text].entries()) {
			const width = (widths[i] / all) * advance;
			drawn.push({ ch, x: left, width });
			left += width;
		}
		const box = m.ink ?? [0, 0, 0, 0];
		const [wide, high] = [box[2] - box[0], box[3] - box[1]];
		if (!text.trim()) {
			// The letter before may reach over a bit.
			if (wide > 2 && high > 2) masked = true;
		} else if (!m.ink) masked = true;
		else {
			samples.push({
				text,
				advance,
				top: box[1] - m.area[1],
				bottom: box[3] - m.area[1],
				left: box[0] - x,
				right: box[2] - x,
				cover: m.cover ?? 100,
				line: m.area[3] - m.area[1],
			});
			if (samples.length > 60) samples.shift();
			learn();
		}
		return true;
	}

	/** Which font, how big, and whether these are the letters at all. */
	function learn() {
		const fits = FAMILIES.map((family) => {
			const text = samples.map((s) => ({ ...s, ...ink(s.text, family) }));
			const sizes = text.map((s) => s.advance / s.width);
			const size = median([...sizes]);
			// The letters' height must fit the same size as their width.
			const off = text.reduce(
				(sum, s, i) =>
					sum +
					Math.abs(sizes[i] / size - 1) +
					Math.abs((s.bottom - s.top) / (s.ascent + s.descent) / size - 1),
				0
			);
			return { family, size, off };
		});
		const best = fits[1].off < fits[0].off ? fits[1] : fits[0];
		const inks = samples.map((s) => {
			const t = ink(s.text, best.family);
			return {
				...s,
				ascent: t.ascent * best.size,
				descent: t.descent * best.size,
				wide: t.wide * best.size,
			};
		});
		font = {
			family: best.family,
			size: best.size,
			baseline: median(
				inks.map((i) => (i.top + i.ascent + i.bottom - i.descent) / 2)
			),
		};
		/** Two letters differ where they should: in height, depth or width. */
		const tells = (seen: number, due: number) =>
			Math.abs(due) >= 1.2 && Math.abs(seen) >= 2 && seen * due > 0;
		/** High, not solid, and as high for their width as such letters are. */
		const isText = (s: (typeof inks)[number]) =>
			s.bottom - s.top >= 0.58 * s.line &&
			s.cover < (letters(s.text) > 1 ? 50 : 60) &&
			Math.abs((s.bottom - s.top) / (s.ascent + s.descent) - 1) < 0.2;
		plain ||=
			inks.some(isText) ||
			inks.some((a, i) =>
				inks
					.slice(0, i)
					.some(
						(b) =>
							letters(a.text) === 1 &&
							letters(b.text) === 1 &&
							a.text !== b.text &&
							(tells(b.top - a.top, a.ascent - b.ascent) ||
								tells(a.bottom - b.bottom, a.descent - b.descent) ||
								tells(a.right - a.left - (b.right - b.left), a.wide - b.wide))
					)
			);
	}

	function settle() {
		clearTimeout(timer);
		if (ops.length) {
			const due = ops[0].at + PATIENCE_MS + 2 * rtt;
			timer = setTimeout(stop, due - performance.now());
		}
		draw();
	}

	function draw() {
		const line =
			caret && plain && !masked && ops.length ? foresee(ops.length) : null;
		if (!line || !caret) {
			canvas.hidden = true;
			return;
		}
		// What stays of the letters that are in the picture already.
		let same = 0;
		while (same < drawn.length && line[same] === drawn[same]) same++;
		const [cx, top, right, bottom] = caret.area;
		const from = same < drawn.length ? drawn[same].x : cx;
		const to = end(line);
		const wide = right - cx;
		if (
			to + wide + MARGIN > right + caret.room ||
			(!line.length && !drawn.length)
		) {
			canvas.hidden = true;
			return;
		}
		// Letters may reach beyond the caret's height a bit.
		const pad = Math.ceil((bottom - top) / 4);
		const box = {
			x: Math.floor(from) - 1,
			y: top - pad,
			w: Math.ceil(Math.max(to + wide, right) - from) + 3,
			h: bottom - top + 2 * pad,
		};
		const scale = app.view.scale * (window.devicePixelRatio || 1);
		canvas.width = Math.round(box.w * scale);
		canvas.height = Math.round(box.h * scale);
		Object.assign(canvas.style, {
			left: `${(box.x / app.desk.w) * 100}%`,
			top: `${(box.y / app.desk.h) * 100}%`,
			width: `${(box.w / app.desk.w) * 100}%`,
			height: `${(box.h / app.desk.h) * 100}%`,
		});
		const c = canvas.getContext('2d')!;
		c.setTransform(scale, 0, 0, scale, -box.x * scale, -box.y * scale);
		// Over the old caret and letters that go, and over what the picture may have already.
		c.fillStyle = caret.background;
		c.fillRect(from, top, Math.max(to, right) - from, bottom - top);
		c.fillStyle = caret.color;
		c.fillRect(Math.round(to), top, wide, bottom - top);
		c.fillStyle = caret.text ?? textColor;
		c.font = `${font.size}px ${font.family}`;
		for (const l of line.slice(same))
			c.fillText(l.ch, l.x, top + font.baseline);
		canvas.hidden = false;
	}
	let textColor = '#000';

	return {
		/** Letters are about to be sent. */
		typed(text: string) {
			key(text);
		},
		back() {
			key(null);
		},
		stop,
		setDelay(ms: number) {
			rtt = ms;
		},
		/** From the server, along with the picture. */
		answer(m: Echo) {
			if (m.text) textColor = m.text;
			// The picture shows a moment later.
			requestAnimationFrame(() => requestAnimationFrame(() => answer(m)));
		},
	};
}
