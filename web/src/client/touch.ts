// Touch works as on a phone or tablet: tap = click, swipe = scroll, which glides on
// after a flick until it is touched, pinch = zoom the view in or out, long press = select the
// word, or more by moving on (selection.ts); where there is no text it is a right click, or,
// moved before letting go, a drag with the left button (moving windows). The content follows the fingers: one or two of them move a zoomed-in view,
// and scroll the desktop once the view reaches its edge. In the installed app a swipe from
// the left edge of the screen goes back (back.ts), and one from the right edge forward.
// Pulling a page down at its top reloads it (pull.ts).
//
// Trackpad mode (the toolbar's trackpad button) makes the screen work like a laptop's
// trackpad instead: one finger moves the cursor from where it is, farther the faster
// it moves; tap = click and two-finger tap = right click where the cursor is; press
// and hold, then move = drag. Two fingers scroll, and pinch works as above.
import { cmd } from '../protocol';
import type { Point } from '../protocol';
import type { App } from './app';
import { installed } from './app';
import type { Zoom } from './zoom';

const SLOP = 10;
const LONG_PRESS = 550;
/** A tap this soon (GTK's and Qt's double-click time) and this close (CSS px) after
 * the last one clicks the same spot, so double-taps double-click even though the
 * finger lands a little off. */
const MULTI_TAP_MS = 400;
const MULTI_TAP_PX = 24;
/** Trackpad mode: two fingers lifted this soon after landing, without moving, right click. */
const TWO_TAP_MS = 300;
/** Trackpad mode's pointer acceleration: the cursor moves (1 + ACCEL * speed) times as
 * far across the desktop on screen as the finger, speed in CSS px per ms, at most
 * MAX_GAIN times: slow moves are precise, fast ones cross the screen. */
const ACCEL = 0.8;
const MAX_GAIN = 3;

/** A flick's speed (CSS px per ms) is measured over its last VELOCITY_MS, and drops to
 * 1/e every GLIDE_MS until it is below MIN_SPEED. */
const VELOCITY_MS = 80;
const GLIDE_MS = 325;
const MIN_SPEED = 0.04;
/** The server turns 180 desktop pixels into a wheel click, for which Chromium scrolls 120:
 * this makes up for it, so the content keeps up with the finger. */
const FOLLOW = 180 / 120;
/** A swipe that starts this close (CSS px) to the side of the screen and goes this far
 * goes back. */
export const EDGE = 24;
export const BACK_PX = 60;
/** A swipe this much longer along one axis scrolls along that axis only. */
export const AXIS_RATIO = 2;

export interface Hooks {
	/** Move the remote pointer to a client (CSS pixel) position, to click there. */
	moveTo(x: number, y: number): void;
	/** Move it there to scroll what is under it. */
	scrollAt(x: number, y: number): void;
	/** Trackpad mode: move the remote pointer by (dx, dy) desktop pixels. */
	moveBy(dx: number, dy: number): void;
	/** Trackpad mode: send the cursor's position again, so a click lands on it. */
	point(): void;
	/** Go back, in what is open here or on the desktop. */
	back(): void;
	/** Go forward again on the desktop. */
	forward(): void;
	/** The second tap of two follows. */
	selecting(): void;
	/** A finger rests where the pointer is. The answer comes later: over text a word is
	 * selected and the left button down then. */
	hold(answer: (text: boolean) => void): void;
	/** A drag, a double tap or (`held`) a long press on text went from one place to another. */
	selected(from: Point, x: number, y: number, held: boolean): void;
	/** A finger pulls what is on the desktop down (pull.ts). */
	pull: {
		begin(): void;
		move(px: number): void;
		end(): boolean;
		stop(): void;
	};
	/** The left button was clicked by a tap at (x, y), in CSS pixels. */
	tapped(x: number, y: number): void;
	queueScroll(dx: number, dy: number): void;
	deskPerPx(): number;
	zoom: Zoom;
}

export function createTouch(app: App, hooks: Hooks) {
	const { send } = app;
	const pts = new Map<number, { x: number; y: number }>();
	let trackpad = false;
	/** 'held': a long press, a right click unless the finger moves before it lifts.
	 * 'asking': the same while it isn't known yet whether there is text under it.
	 * 'word': there was, and moving on selects more of it.
	 * 'two': two fingers down, not yet moved enough to tell a scroll from a pinch.
	 * 'move': trackpad mode, one finger moving the cursor. */
	let mode:
		| 'pending'
		| 'held'
		| 'asking'
		| 'word'
		| 'drag'
		| 'move'
		| 'back'
		| 'forward'
		| 'two'
		| 'scroll'
		| 'pinch'
		| 'done'
		| null = null;
	let start = { x: 0, y: 0 };
	let timer: ReturnType<typeof setTimeout> | undefined;
	let lastMid: [number, number] = [0, 0];
	let startMid: [number, number] = [0, 0];
	let startSpread = 0;
	let lastTap = { x: 0, y: 0, t: -Infinity };
	/** Trackpad mode: where the finger was, and when, at the last cursor move. */
	let last = { x: 0, y: 0, t: 0 };
	/** The scrolling fingers' latest positions, for the speed they leave with. */
	let trail: { x: number; y: number; t: number }[] = [];
	/** Which way the swipe scrolls the desktop (0 or 1 for each axis). */
	let axes = [1, 1];
	/** The frame a glide draws next. */
	let gliding = 0;
	/** This touch stopped a glide, so lifting it doesn't click. */
	let caught = false;
	/** The finger that rests while it is asked what is under it. */
	let resting: {
		x: number;
		y: number;
		moved: boolean;
		gone: boolean;
		dropped: boolean;
	} | null = null;
	/** When the second finger landed. */
	let twoAt = 0;
	const mid = (): [number, number] => {
		let x = 0,
			y = 0;
		for (const p of pts.values()) {
			x += p.x;
			y += p.y;
		}
		return [x / pts.size, y / pts.size];
	};
	/** Mean distance of the fingers from their centroid (half the gap for two). */
	const spread = () => {
		const [mx, my] = mid();
		let d = 0;
		for (const p of pts.values()) d += Math.hypot(p.x - mx, p.y - my);
		return d / pts.size;
	};
	/** Measure the gesture from where the fingers are now (they were added or lifted). */
	const rebase = () => {
		startMid = lastMid = mid();
		startSpread = spread();
		trail = [];
		if (mode === 'pinch') hooks.zoom.begin(...startMid, startSpread);
	};
	const click = (button: number) => {
		send(cmd.button(button, true));
		send(cmd.button(button, false));
	};
	/** Trackpad mode: move the cursor as far as the finger moved, more when it's fast. */
	function glide(p: { x: number; y: number }, t: number) {
		const dx = p.x - last.x,
			dy = p.y - last.y;
		const speed = Math.hypot(dx, dy) / Math.max(1, t - last.t);
		const k = hooks.deskPerPx() * Math.min(MAX_GAIN, 1 + ACCEL * speed);
		last = { x: p.x, y: p.y, t };
		hooks.moveBy(dx * k, dy * k);
	}

	/** Move the content by (dx, dy) CSS pixels: a zoomed-in view first, then the desktop's. */
	function scroll(dx: number, dy: number) {
		const [rx, ry] = hooks.zoom.pan(dx, dy);
		const k = hooks.deskPerPx() * FOLLOW;
		hooks.queueScroll(-rx * k * axes[0], -ry * k * axes[1]);
	}
	function beginScroll() {
		const [mx, my] = mid();
		const dx = Math.abs(mx - startMid[0]),
			dy = Math.abs(my - startMid[1]);
		axes = [dy > dx * AXIS_RATIO ? 0 : 1, dx > dy * AXIS_RATIO ? 0 : 1];
		mode = 'scroll';
		lastMid = [mx, my];
		trail = [];
	}
	function stopGlide() {
		cancelAnimationFrame(gliding);
		const was = gliding !== 0;
		gliding = 0;
		return was;
	}
	/** Keep scrolling with the speed the fingers left with, slowing down. */
	function flick(t: number) {
		trail = trail.filter((p) => t - p.t <= VELOCITY_MS);
		const from = trail[0],
			to = trail.at(-1);
		if (!from || !to || to.t - from.t < 10) return;
		let vx = (to.x - from.x) / (to.t - from.t),
			vy = (to.y - from.y) / (to.t - from.t);
		let before = performance.now();
		const step = (now: number) => {
			const dt = Math.max(0, now - before);
			before = now;
			const slower = Math.exp(-dt / GLIDE_MS);
			vx *= slower;
			vy *= slower;
			if (Math.hypot(vx, vy) < MIN_SPEED) {
				gliding = 0;
				return;
			}
			scroll(vx * dt, vy * dt);
			gliding = requestAnimationFrame(step);
		};
		gliding = requestAnimationFrame(step);
	}

	/** A finger was held still: a word gets selected where there is text. By the time that
	 * is known it may have moved, or be gone. */
	function rest() {
		const at = start;
		hooks.moveTo(at.x, at.y);
		const mine = { ...at, moved: false, gone: false, dropped: false };
		resting = mine;
		hooks.hold((text) => {
			resting = null;
			if (text && (mine.dropped || mine.gone)) {
				if (mine.moved) hooks.moveTo(mine.x, mine.y);
				send(cmd.button(1, false));
				if (mine.gone) hooks.selected(at, mine.x, mine.y, true);
				return;
			}
			if (mine.dropped) return;
			if (text) mode = 'word';
			else if (mine.moved) {
				hooks.moveTo(at.x, at.y);
				send(cmd.button(1, true));
				mode = 'drag';
			} else if (mine.gone) click(3);
			else mode = 'held';
			if (mine.moved) hooks.moveTo(mine.x, mine.y);
			if (mine.moved && mine.gone) {
				send(cmd.button(1, false));
				mode = pts.size ? 'done' : null;
			}
		});
	}

	function down(e: PointerEvent) {
		if (pts.size === 0) caught = false;
		if (stopGlide()) caught = true;
		try {
			app.surface.setPointerCapture(e.pointerId);
		} catch {}
		pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
		if (pts.size === 1) {
			mode = 'pending';
			start = { x: e.clientX, y: e.clientY };
			last = { ...start, t: e.timeStamp };
			rebase();
			timer = setTimeout(() => {
				if (mode !== 'pending') return;
				if (trackpad) {
					// Held still: press the button where the cursor is and drag from there.
					hooks.point();
					send(cmd.button(1, true));
					mode = 'drag';
				} else {
					mode = 'asking';
					rest();
				}
				navigator.vibrate?.(10);
			}, LONG_PRESS);
		} else {
			if (pts.size === 2) {
				clearTimeout(timer);
				hooks.pull.stop();
				if (resting) resting.dropped = true;
				if (mode === 'drag' || mode === 'word') send(cmd.button(1, false));
				mode = 'two';
				twoAt = e.timeStamp;
			}
			rebase();
		}
	}
	function move(e: PointerEvent) {
		const p = pts.get(e.pointerId);
		if (!p) return;
		p.x = e.clientX;
		p.y = e.clientY;
		const far = Math.hypot(p.x - start.x, p.y - start.y) > SLOP;
		if (mode === 'pending' && far) {
			clearTimeout(timer);
			const dx = p.x - start.x;
			if (trackpad) mode = 'move';
			else if (
				installed &&
				start.x < EDGE &&
				dx > AXIS_RATIO * Math.abs(p.y - start.y)
			)
				mode = 'back';
			else if (
				installed &&
				start.x > window.innerWidth - EDGE &&
				-dx > AXIS_RATIO * Math.abs(p.y - start.y)
			)
				mode = 'forward';
			else {
				hooks.scrollAt(start.x, start.y);
				if (p.y - start.y > AXIS_RATIO * Math.abs(dx)) hooks.pull.begin();
				beginScroll();
			}
		} else if (mode === 'asking' && resting && (far || resting.moved)) {
			Object.assign(resting, { x: p.x, y: p.y, moved: true });
		} else if (mode === 'held' && far) {
			mode = 'drag';
			hooks.moveTo(start.x, start.y);
			send(cmd.button(1, true));
		}
		if (mode === 'move' || (mode === 'drag' && trackpad)) glide(p, e.timeStamp);
		else if (mode === 'drag' || (mode === 'word' && far))
			hooks.moveTo(p.x, p.y);
		if (mode === 'two') {
			// A pinch changes the fingers' gap faster than it moves their centroid
			// (twice as fast with one finger still); a scroll moves them together.
			const [mx, my] = mid();
			const moved = Math.hypot(mx - startMid[0], my - startMid[1]);
			const gap = 2 * Math.abs(spread() - startSpread);
			if (gap > SLOP && gap > moved) {
				mode = 'pinch';
				rebase();
			} else if (moved > SLOP) {
				if (!trackpad) hooks.scrollAt(...startMid);
				beginScroll();
			}
		}
		if (mode === 'pinch') hooks.zoom.pinch(...mid(), spread());
		else if (mode === 'scroll') {
			const m = mid();
			scroll(m[0] - lastMid[0], m[1] - lastMid[1]);
			lastMid = m;
			if (pts.size === 1) hooks.pull.move(m[1] - start.y);
			trail.push({ x: m[0], y: m[1], t: e.timeStamp });
			if (trail.length > 32) trail.shift();
		}
	}
	function up(e: PointerEvent) {
		if (!pts.delete(e.pointerId)) return;
		if (mode === 'pending') {
			clearTimeout(timer);
			if (caught) {
				// It only stopped the content, as on a phone.
			} else if (trackpad) {
				// The cursor stays put between taps, so double-taps double-click.
				hooks.point();
				click(1);
				hooks.tapped(start.x, start.y);
			} else {
				const now = performance.now();
				const at =
					now - lastTap.t < MULTI_TAP_MS &&
					Math.hypot(start.x - lastTap.x, start.y - lastTap.y) < MULTI_TAP_PX
						? lastTap
						: start;
				const twice = at === lastTap;
				lastTap = { x: at.x, y: at.y, t: now };
				hooks.moveTo(at.x, at.y);
				if (twice) hooks.selecting();
				click(1);
				hooks.tapped(at.x, at.y);
				if (twice) hooks.selected(at, at.x, at.y, false);
			}
			mode = 'done';
		} else if (mode === 'asking') {
			if (resting) resting.gone = true;
			mode = 'done';
		} else if (mode === 'word') {
			send(cmd.button(1, false));
			hooks.selected(start, e.clientX, e.clientY, true);
			mode = 'done';
		} else if (mode === 'held') {
			hooks.moveTo(start.x, start.y);
			click(3);
			mode = 'done';
		} else if (mode === 'drag') {
			send(cmd.button(1, false));
			if (!trackpad) hooks.selected(start, e.clientX, e.clientY, false);
			mode = 'done';
		} else if (mode === 'back') {
			if (e.clientX - start.x > BACK_PX) hooks.back();
			mode = 'done';
		} else if (mode === 'forward') {
			if (start.x - e.clientX > BACK_PX) hooks.forward();
			mode = 'done';
		} else if (mode === 'move') mode = 'done';
		else if (
			mode === 'two' &&
			trackpad &&
			pts.size === 1 &&
			e.timeStamp - twoAt < TWO_TAP_MS
		) {
			hooks.point();
			click(3);
			mode = 'done';
		} else if (mode === 'scroll' && pts.size === 0) {
			if (!hooks.pull.end()) flick(e.timeStamp);
		} else if (mode === 'two' || mode === 'scroll' || mode === 'pinch') {
			if (pts.size > 1) rebase();
			else if (mode === 'two' || trackpad) {
				if (mode === 'scroll') flick(e.timeStamp);
				mode = 'done';
			} else {
				// The finger that stays goes on moving the content.
				mode = 'scroll';
				rebase();
			}
		}
		if (pts.size === 0) mode = null;
	}
	function cancel(e: PointerEvent) {
		clearTimeout(timer);
		hooks.pull.stop();
		if (resting) resting.dropped = true;
		if (mode === 'drag' || mode === 'word') send(cmd.button(1, false));
		pts.delete(e.pointerId);
		mode = pts.size ? 'done' : null;
	}
	/** Switch trackpad mode on or off, ending a gesture in progress. */
	function setTrackpad(on: boolean) {
		trackpad = on;
		clearTimeout(timer);
		stopGlide();
		if (resting) resting.dropped = true;
		if (mode === 'drag' || mode === 'word') send(cmd.button(1, false));
		mode = pts.size ? 'done' : null;
	}
	return { down, move, up, cancel, setTrackpad };
}
