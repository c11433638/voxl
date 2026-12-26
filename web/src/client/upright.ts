// Keeps the page of an iPhone where it belongs. After turning an installed app, its page may
// stay scrolled by the height of the status bar: it is still painted in its place, but
// touches count for places that far off until it is scrolled back. Its size may be a former
// one, too, when the window says that it changed, and nothing is said once it is right.
import { cmd } from '../protocol';
import type { App } from './app';

/** How long after turning, and how often, it is looked after. */
const SETTLE_MS = 1500;
const EVERY_MS = 100;
/** With less than this part of the screen's height left, a keyboard takes the rest. */
const KEYBOARD_LEAVES = 0.72;
/** A keyboard needs about this long to show up. */
const KEYBOARD_MS = 1000;

const size = () => `${window.innerWidth}x${window.innerHeight}`;

export function setupUpright(app: App) {
	const vv = window.visualViewport;
	const root = document.documentElement;
	let known = size();
	let until = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	/** Tries to put it back since it was last in its place. */
	let tries = 0;

	/** When a field was last entered. */
	let entered = -Infinity;
	document.addEventListener('focusin', () => {
		entered = performance.now();
	});

	/** Phones move the page for a field being typed into, and rightly so. */
	function typing() {
		const at = document.activeElement;
		if (!(at instanceof HTMLInputElement || at instanceof HTMLTextAreaElement))
			return false;
		if (at === app.kbd && !app.kbd.dataset.soft) return false;
		if (performance.now() - entered < KEYBOARD_MS) return true;
		const short = Math.min(screen.width, screen.height);
		const side =
			window.innerWidth > short * 1.2
				? short
				: Math.max(screen.width, screen.height);
		return !!vv && vv.height * vv.scale < side * KEYBOARD_LEAVES;
	}
	/** How far off it is, each place that may tell. */
	function off() {
		const zoomed = !!vv && Math.abs(vv.scale - 1) > 0.01;
		return [
			window.scrollY,
			window.scrollX,
			!vv || zoomed ? 0 : vv.offsetTop,
			!vv || zoomed ? 0 : vv.offsetLeft,
			zoomed ? 0 : document.body.getBoundingClientRect().top,
		].map(Math.round);
	}
	function back() {
		window.scrollTo(0, 0);
		root.scrollTop = document.body.scrollTop = 0;
	}
	function straighten() {
		if (typing()) return;
		const by = off();
		if (!by.some(Boolean)) {
			tries = 0;
			return;
		}
		if (++tries === 1) app.send(cmd.crooked(by));
		if (tries > 20) return;
		back();
		// Where it is said to be may be right already, and going there does nothing then.
		if (tries < 3) return;
		root.style.height = 'calc(100% + 1px)';
		window.scrollTo(0, 1);
		requestAnimationFrame(() => {
			root.style.height = '';
			back();
		});
	}
	function look() {
		clearTimeout(timer);
		straighten();
		if (size() !== known) window.dispatchEvent(new Event('resize'));
		if (performance.now() < until) timer = setTimeout(look, EVERY_MS);
	}
	function settle() {
		until = performance.now() + SETTLE_MS;
		tries = 0;
		look();
	}
	window.addEventListener('resize', () => {
		if (size() === known) return;
		known = size();
		settle();
	});
	screen.orientation?.addEventListener('change', settle);
	window.addEventListener('orientationchange', settle);
	document.addEventListener('visibilitychange', () => {
		if (!document.hidden) settle();
	});
	// The keyboard went away.
	document.addEventListener('focusout', () => setTimeout(settle, 300));
	// Whatever else moved it: at the latest, the next touch finds it in its place.
	window.addEventListener('touchend', straighten, { passive: true });
}
