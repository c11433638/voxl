// Editing keys above the phone's own keyboard, which lacks them, and moving the desktop
// up while that keyboard covers it.
import type { App } from './app';
import type { Keyboard, Modifier } from './keyboard';

type Key = [label: string, keysym: number, mod?: Modifier];
const KEYS: Key[] = [
	['Ctrl+A', 0x61, 'ctrl'],
	['Ctrl+X', 0x78, 'ctrl'],
	['Ctrl+C', 0x63, 'ctrl'],
	['Ctrl+V', 0x76, 'ctrl'],
	['Shift+←', 0xff51, 'shift'],
	['Esc', 0xff1b],
	['Tab', 0xff09],
	['Ctrl', 0, 'ctrl'],
	['Alt', 0, 'alt'],
	['Shift', 0, 'shift'],
	['←', 0xff51],
	['↓', 0xff54],
	['↑', 0xff52],
	['→', 0xff53],
	['Home', 0xff50],
	['End', 0xff57],
	['PgUp', 0xff55],
	['PgDn', 0xff56],
	['Del', 0xffff],
];

/** Room (CSS px) to leave below the place being typed into. */
const MARGIN = 48;

/** `depth`: how far down the desktop (0 to 1) the last click was, null before one. */
export function setupSoftKeys(
	app: App,
	keyboard: Keyboard,
	depth: () => number | null
) {
	const { kbd, surface } = app;
	const bar = document.createElement('div');
	bar.id = 'edit-keys';
	bar.hidden = true;
	const button = (label: string, run: () => void) => {
		const b = document.createElement('button');
		b.type = 'button';
		b.textContent = label;
		// Keeps the focus, and so the phone's keyboard, where it is.
		b.addEventListener('mousedown', (e) => e.preventDefault());
		// Some mobile browsers synthesize a focus-changing mouse tap after
		// pointerup. Consume only taps, leaving horizontal scrolling native.
		let tap = false;
		b.addEventListener('pointerdown', (e) => {
			e.preventDefault();
			tap = e.isPrimary && e.pointerType === 'touch';
		});
		b.addEventListener('pointercancel', () => {
			tap = false;
		});
		b.addEventListener(
			'touchend',
			(e) => {
				if (!tap || !e.cancelable || e.touches.length) return;
				tap = false;
				e.preventDefault();
				b.click();
			},
			{ passive: false }
		);
		b.addEventListener('click', () => {
			run();
			if (run !== putAway) {
				kbd.dataset.soft = '1';
				kbd.focus({ preventScroll: true });
			}
		});
		bar.append(b);
		return b;
	};
	for (const [label, keysym, mod] of KEYS) {
		if (keysym) {
			button(label, () => keyboard.chord(keysym, mod ? [mod] : []));
			continue;
		}
		// Held for the next key, from this bar or the phone's keyboard.
		const b = button(label, () => keyboard.toggleSticky(mod!));
		keyboard.onSticky((held) => {
			b.classList.toggle('on', held.has(mod!));
			b.setAttribute('aria-pressed', String(held.has(mod!)));
		});
	}
	const putAway = () => {
		delete kbd.dataset.soft;
		kbd.blur();
	};
	button('收起键盘', putAway);
	document.body.append(bar);

	// In fullscreen Android lays its keyboard over the page and the viewport keeps its
	// size; only this API, where there is one, says how much is covered.
	const { virtualKeyboard } = navigator as Navigator & {
		virtualKeyboard?: EventTarget & {
			overlaysContent: boolean;
			boundingRect: DOMRect;
		};
	};
	const fullscreen = matchMedia('(display-mode: fullscreen)');
	function overlay() {
		if (virtualKeyboard) virtualKeyboard.overlaysContent = fullscreen.matches;
	}
	overlay();
	fullscreen.addEventListener('change', overlay);

	/** The window's height without the keyboard. */
	let full = window.innerHeight;
	let width = window.innerWidth;
	/** How far the desktop is moved, in CSS pixels (0 or less). */
	let shift = 0;
	function move(to: number) {
		shift = to;
		surface.style.translate = to ? `0 ${to}px` : '';
	}
	/** Keeps what is being typed into, most likely where the last click was, between the
	 * top of the window and `room`. */
	function reveal(room: number) {
		const r = surface.getBoundingClientRect();
		const at = depth();
		// Nothing clicked yet: rather the bottom, where chats and terminals have their input.
		const y =
			at === null
				? Math.min(r.bottom - shift, full) - MARGIN
				: r.top - shift + at * r.height;
		if (y + shift < 0 || y + shift > room) move(Math.min(0, room - y));
	}
	function sync() {
		const vv = window.visualViewport;
		const focused = document.activeElement === kbd && !!kbd.dataset.soft;
		if (!focused || width !== window.innerWidth) full = window.innerHeight;
		width = window.innerWidth;
		const bottom = Math.min(
			vv ? vv.offsetTop + vv.height : window.innerHeight,
			full - (virtualKeyboard?.boundingRect.height ?? 0)
		);
		const open = focused && full - bottom > 80;
		bar.hidden = !open;
		if (!open) {
			move(0);
			keyboard.releaseSticky();
			return;
		}
		const top = bottom - bar.offsetHeight;
		bar.style.top = `${top}px`;
		// Again whenever the keyboard grows, as it does for its suggestions.
		reveal(top - MARGIN);
	}
	kbd.addEventListener('focus', sync);
	kbd.addEventListener('blur', () => setTimeout(sync, 50));
	window.visualViewport?.addEventListener('resize', sync);
	window.visualViewport?.addEventListener('scroll', sync);
	virtualKeyboard?.addEventListener('geometrychange', sync);
	/** Puts the phone's keyboard away; says whether it was up. */
	return () => {
		const was = !bar.hidden;
		if (was) putAway();
		return was;
	};
}
