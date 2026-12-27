// Scrolling that shows at once. The picture of what the wheel did takes a whole way to the
// desktop and back, so until it comes the page moves the last one along itself, in an
// overlay over what scrolls: which part of the desktop that is, and how far a notch goes
// there, the server sees in the pictures before (src/scroll.rs). What scrolled out of view
// is kept for scrolling back; the rows that were never seen stay empty until they come.
import { cmd, type Moved, type Rest, type Stripe } from '../protocol';
import type { App } from './app';
import { el } from './app';
import { prefs } from './prefs';

type Area = Moved['area'];

/** A wheel's notch in CSS pixels, as Chromium scrolls it: what a trackpad scrolls by. */
const NOTCH = 120;
/** The first notch goes out once a gesture came this far: waiting for a whole one would
 * leave small movements without an answer. */
const FIRST = 0.25;
/** Turned after a longer break (ms), it is another gesture. */
const PAUSE_MS = 250;
/** How fast the picture follows the wheel (ms). */
const EASE_MS = 40;
/** And how fast it goes on to the next whole notch once a trackpad's finger stopped. */
const SETTLE_MS = 90;
/** Programs answer within the way there and back and so long (ms), if the server doesn't say
 * earlier that nothing more comes. */
const ANSWER_MS = 700;
/** Nothing moved for so long (ms): done. */
const REST_MS = 200;
/** How much of the area may be empty, as its rows were never seen, and how many times its
 * height is kept. */
const AHEAD = 0.4;
const KEPT = 4;
/** Areas to remember. */
const KNOWN = 8;
/** Turns to remember. */
const TURNS = 200;

/** The notches a mouse's wheel turned; null: a trackpad. Browsers scale the pixels of a mouse,
 * but count its notches in 120ths. On Macs it is told only by odd fractions of a pixel, and
 * turned slowly gives just a few. */
function ofMouse(delta: number, wheel: number, isMac: boolean, scale: number) {
	if (!delta || !wheel) return null;
	if (!isMac)
		return Math.abs(delta) > 30 && wheel % 120 === 0 ? -wheel / 120 : null;
	const odd = Math.abs((delta * 3) / wheel);
	return Math.abs(odd - 1.000061) < 1e-5
		? Math.sign(delta) * Math.max(1, (Math.abs(delta) * scale) / NOTCH)
		: null;
}

/** Turns wheel events into notches, down and right positive, and says how much of the last
 * one down or up a trackpad's finger has yet to make up for. */
export function createNotches(isMac: boolean) {
	let last = 0;
	/** What was turned, and what of it went out. */
	const turned = [0, 0];
	const sent = [0, 0];
	return (e: WheelEvent, scale: number): [number, number, number] => {
		const old = e as WheelEvent & {
			wheelDeltaX?: number;
			wheelDeltaY?: number;
		};
		// Lines or pages: Firefox, for a mouse.
		const unit = e.deltaMode === 1 ? 1 / 3 : e.deltaMode === 2 ? 5 : 0;
		const fresh = e.timeStamp - last > PAUSE_MS;
		last = e.timeStamp;
		let owed = 0;
		const [dx, dy] = [
			[e.deltaX, old.wheelDeltaX ?? 0],
			[e.deltaY, old.wheelDeltaY ?? 0],
		].map(([delta, wheel], i) => {
			if (!delta) return 0;
			const mouse = unit ? delta * unit : ofMouse(delta, wheel, isMac, scale);
			const by =
				(mouse ?? (delta * scale) / NOTCH) *
				prefs.speed *
				(prefs.reverse ? -1 : 1);
			if (fresh || Math.sign(by) === -Math.sign(turned[i]))
				turned[i] = sent[i] = 0;
			turned[i] += by;
			const due = Math.floor(Math.abs(turned[i]) + 1 - FIRST);
			const more = Math.max(0, due - Math.abs(sent[i])) * Math.sign(by);
			sent[i] += more;
			if (i && mouse === null) owed = sent[i] - turned[i];
			return more;
		});
		return [dx, dy, owed];
	};
}

function context(c: HTMLCanvasElement, w: number, h: number) {
	c.width = w;
	c.height = h;
	return c.getContext('2d', { alpha: false })!;
}

const size = ([l, t, r, b]: Area) => Math.max(0, r - l) * Math.max(0, b - t);
const both = (a: Area, b: Area): Area => [
	Math.max(a[0], b[0]),
	Math.max(a[1], b[1]),
	Math.min(a[2], b[2]),
	Math.min(a[3], b[3]),
];
const overlap = (a: Area, b: Area) =>
	size(both(a, b)) / Math.max(size(a), size(b), 1);

export type Scroll = ReturnType<typeof createScroll>;

/** `paint` draws the picture on show, as the browser has it; `copies`: from now on `part`
 * should get the next ones. */
export function createScroll(
	app: App,
	paint: (to: CanvasRenderingContext2D, stripe: number) => void,
	copies: (on: boolean) => void
) {
	const overlay = el<HTMLCanvasElement>('scroll');
	/** The desktop as of the last picture, and what of the area was seen, a ring of rows. */
	const desk = document.createElement('canvas');
	const seen = document.createElement('canvas');
	let deskOn: CanvasRenderingContext2D | null = null;
	let seenOn: CanvasRenderingContext2D | null = null;
	let on: CanvasRenderingContext2D | null = null;
	let stripes: Stripe[] = [];
	/** The stripes that came since the overlay went up. */
	const came = new Set<number>();
	let changed = false;

	/** Where the wheel scrolled before, from where to where the pointer was for that, and how
	 * many rows a notch is there. `sure`: nothing was clicked since that could have put
	 * something else there. */
	let known: {
		area: Area;
		under: [number, number];
		step: number | null;
		sure: boolean;
	}[] = [];
	let area: Area | null = null;
	let background = '#fff';
	/** Rows from the start: where the last picture is, where the notches lead, and what is on
	 * show; `first` and `end` of the rows seen. */
	let at = 0;
	let goal = 0;
	/** Until the finger stops, no further than it went. */
	let held = 0;
	let shown = 0;
	let first = 0;
	let end = 0;
	/** The ends of the page, once met. */
	let top = -Infinity;
	let bottom = Infinity;
	/** All notches turned so far, and by the number of each turn. */
	let total = 0;
	let n = 0;
	const turns = new Map<number, number>();
	/** Where the picture was at rest last, and the notches that had led there. */
	let base = 0;
	let mark = 0;
	/** The way all since then were turned, NaN: both; nothing is on its way any more. */
	let way = 0;
	let quiet = true;
	/** How much of the last one the finger has yet to make up for. */
	let owed = 0;
	let turnedAt = -Infinity;
	let movedAt = -Infinity;
	let rtt = 200;
	let frame = 0;
	let drawnAt = 0;

	const find = (a: Area) => known.find((k) => overlap(k.area, a) > 0.8);
	/** What the wheel scrolls there: the innermost area, or else one beside it. */
	const under = (p: { x: number; y: number }) => {
		const level = known.filter((k) => p.y >= k.area[1] && p.y < k.area[3]);
		const beside = (l: number, r: number) => p.x >= l && p.x < r;
		const inside = level.filter((k) => beside(k.area[0], k.area[2]));
		if (!inside.length) return level.find((k) => beside(...k.under));
		return inside.reduce((a, b) => (size(b.area) < size(a.area) ? b : a));
	};
	const active = () => frame !== 0;
	const height = () => (area ? area[3] - area[1] : 0);

	/** Copy rows between the area on `desk` and the ring; `y` counts from the start. */
	function ring(
		y: number,
		rows: number,
		put: (at: number, from: number, n: number) => void
	) {
		const size = seen.height;
		for (let done = 0; done < rows;) {
			const place = (((y + done) % size) + size) % size;
			const n = Math.min(rows - done, size - place);
			put(place, done, n);
			done += n;
		}
	}

	/** Keep what the picture shows. */
	function keep() {
		if (!area || !seenOn) return;
		const [l, t, r] = area;
		const h = height();
		ring(at, h, (place, from, n) =>
			seenOn!.drawImage(desk, l, t + from, r - l, n, 0, place, r - l, n)
		);
		if (at > end || at + h < first) [first, end] = [at, at + h];
		else {
			first = Math.min(first, at);
			end = Math.max(end, at + h);
			// The ring is full: forget what is further away.
			if (end - first > seen.height) {
				if (end === at + h) first = end - seen.height;
				else end = first + seen.height;
			}
		}
	}

	function draw() {
		if (!area || !on) return;
		const w = area[2] - area[0];
		const h = height();
		const y = Math.round(shown);
		on.fillStyle = background;
		on.fillRect(0, 0, w, h);
		const from = Math.max(y, first);
		const rows = Math.min(y + h, end) - from;
		if (rows > 0)
			ring(from, rows, (place, done, n) =>
				on!.drawImage(seen, 0, place, w, n, 0, from - y + done, w, n)
			);
	}

	function lay(a: Area) {
		area = a;
		const [w, h] = [a[2] - a[0], height()];
		seenOn = context(seen, w, Math.ceil(h * KEPT));
		on = context(overlay, w, h);
		[first, end] = [at, at];
		changed = true;
		const percent = (v: number, all: number) => `${(v * 100) / all}%`;
		overlay.style.left = percent(a[0], app.desk.w);
		overlay.style.top = percent(a[1], app.desk.h);
		overlay.style.width = percent(w, app.desk.w);
		overlay.style.height = percent(h, app.desk.h);
	}

	function begin(a: Area) {
		if (!area || a.some((v, i) => v !== area![i])) lay(a);
		if (active()) return;
		if (desk.width !== app.desk.w || desk.height !== app.desk.h || !deskOn)
			deskOn = context(desk, app.desk.w, app.desk.h);
		came.clear();
		shown = at;
		drawnAt = performance.now();
		frame = requestAnimationFrame(tick);
		copies(true);
	}

	/** What is known where the picture is moved. */
	const here = () => (area ? find(area) : undefined);
	const within = (y: number) => Math.max(top, Math.min(bottom, y));

	/** Where the notches lead, as far as the page goes. */
	function aim(step: number) {
		let to = base + (total - mark) * step;
		// The picture may be further than expected.
		if (way > 0) to = Math.max(to, at);
		if (way < 0) to = Math.min(to, at);
		goal = within(to);
		held = within(to - owed * step);
	}

	/** Nothing is on its way. */
	function settle() {
		goal = held = base = at;
		mark = total;
		way = 0;
		quiet = true;
	}

	/** The picture shows all that the turns up to the `i`th did. */
	function arrived(i: number) {
		const then = turns.get(i);
		if (then === undefined || quiet) return;
		const step = here()?.step;
		if (step && active()) {
			// Less than the notches lead to: there it ends. A row or two are rounding.
			const missing = within(base + (then - mark) * step) - at;
			if (missing > 2) bottom = at;
			if (missing < -2) top = at;
		}
		if (i === n) return settle();
		base = at;
		mark = then;
		if (step && active()) aim(step);
	}

	function tick() {
		const now = performance.now();
		// The browser may still be about to show the latest one.
		stripes.forEach((_, i) => {
			if (came.has(i)) return;
			paint(deskOn!, i);
			changed = true;
		});
		if (changed) keep();
		changed = false;
		if (!quiet && now - Math.max(turnedAt, movedAt) > rtt + ANSWER_MS) {
			arrived(n);
		}
		const still = now - turnedAt > PAUSE_MS;
		const to = still ? goal : held;
		const ease = still && owed ? SETTLE_MS : EASE_MS;
		shown += (to - shown) * (1 - Math.exp((drawnAt - now) / ease));
		const far = height() * AHEAD;
		shown = Math.max(first - far, Math.min(end - height() + far, shown));
		if (Math.abs(to - shown) < 0.5) shown = to;
		drawnAt = now;
		draw();
		overlay.hidden = false;
		const last = Math.max(turnedAt, movedAt);
		if (shown === at && goal === at && now - last > REST_MS) finish();
		else frame = requestAnimationFrame(tick);
	}

	/** Back to the picture itself. */
	function finish() {
		cancelAnimationFrame(frame);
		frame = 0;
		copies(false);
		overlay.hidden = true;
		shown = at;
		settle();
	}

	/** Something else happens now, after which other things may be there. */
	function stop() {
		if (active()) finish();
		first = end = at;
		top = -Infinity;
		bottom = Infinity;
		for (const k of known) k.sure = false;
	}

	return {
		stop,
		/** The wheel was turned at `p` on the desktop, by whole notches, or a little less so
		 * far (see createNotches); `plain`: to scroll. */
		turned(
			[dx, dy, less]: [number, number, number],
			p: { x: number; y: number },
			plain: boolean
		) {
			const ahead = prefs.ahead && plain;
			if (ahead && dy) app.send(cmd.notchesAt(dx, dy, p.x, p.y, ++n));
			else if (dx || dy) app.send(cmd.notches(dx, dy));
			if (!ahead || !(dy || less)) return;
			turnedAt = performance.now();
			owed = less;
			if (dy) {
				if (quiet) settle();
				quiet = false;
				way = way && way !== Math.sign(dy) ? NaN : Math.sign(dy);
				total += dy;
				turns.set(n, total);
				if (turns.size > TURNS) turns.delete(n - TURNS);
			}
			const k = under(p);
			if (!k?.sure || !k.step) return;
			begin(k.area);
			aim(k.step);
		},
		/** The next picture shows that something moved, or nothing more comes. */
		heard(m: Moved | Rest) {
			let k = m.area && find(m.area);
			if (m.t === 'rest') {
				if (k && m.step) k.step = m.step;
				return arrived(m.n);
			}
			if (!k) {
				k = { area: m.area, under: m.under, step: null, sure: true };
				known.push(k);
			}
			// What lay in it isn't there any more.
			known = known
				.filter((o) => o === k || size(both(o.area, m.area)) < size(o.area) / 2)
				.slice(-KNOWN);
			k.area = m.area;
			k.under = m.under;
			k.step = m.step ?? k.step;
			k.sure = true;
			background = m.background;
			at += m.by;
			movedAt = performance.now();
			if (at > bottom) bottom = Infinity;
			if (at < top) top = -Infinity;
			if (active()) {
				if (m.area.some((v, i) => v !== area![i])) lay(m.area);
			} else if (k.step && prefs.ahead && !quiet) begin(m.area);
			if (quiet) settle();
			else if (k.step && active()) aim(k.step);
			else goal = held = at;
		},
		/** Part of a picture, before it is shown. */
		part(i: number, y: number, picture: VideoFrame) {
			if (!active()) return;
			deskOn!.drawImage(picture, 0, y);
			came.add(i);
			changed = true;
		},
		/** The desktop's size, or its parts, changed. */
		reset(list: Stripe[]) {
			stop();
			stripes = list;
			known = [];
			area = null;
		},
		setDelay(ms: number) {
			if (ms) rtt = ms;
		},
	};
}
