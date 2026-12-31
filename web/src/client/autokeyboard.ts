// Phones bring up their keyboard when a tap on the desktop goes into a text field. The
// server finds that out (src/field.rs), but only after the tap, when iPhones no longer
// let a page open the keyboard. So the tap itself focuses the hidden input in a mode
// without keyboard, and the answer changes the mode or takes the focus away again. Where
// a tap went into a text field before, the mode changes without waiting for the answer,
// and the keyboard goes again should that be different this time.
import { cmd } from '../protocol';
import type { App } from './app';
import { prefs } from './prefs';

/** Without an answer by then, there is none. */
const ANSWER_MS = 4000;
/** The keyboard should have come up by then; else a button next to the tap offers it. */
const RAISED_MS = 550;
const OFFER_MS = 6000;

/** Text fields are remembered by where they were tapped; a tap this close (desktop
 * pixels) is taken to be in the same one. */
const NEAR_X = 200;
const NEAR_Y = 24;
const MAX_FIELDS = 8;

/** The keyboard takes this long to slide in. */
const SLIDE_MS = 1200;

let raisedAt = -Infinity;

/** Brings up the phone's keyboard, in a click or by changing the mode of the focused `kbd`. */
function raise(kbd: HTMLTextAreaElement) {
	raisedAt = performance.now();
	kbd.dataset.soft = '1';
	kbd.inputMode = 'text';
	kbd.focus({ preventScroll: true });
	// Android may leave an already focused input in keyboardless mode.
	try {
		(
			navigator as Navigator & { virtualKeyboard?: { show(): void } }
		).virtualKeyboard?.show();
	} catch {}
}

/** Brings up the phone's keyboard from a click on a button. */
export function raiseKeyboard(kbd: HTMLTextAreaElement) {
	// Focusing what has the focus already does nothing, even with the keyboard away.
	kbd.blur();
	raise(kbd);
}

/** Whether the phone's keyboard is up or on its way. */
export function keyboardIsUp(kbd: HTMLTextAreaElement) {
	if (document.activeElement !== kbd || !kbd.dataset.soft) return false;
	// The editing keys (softkeys.ts) show just as long as the keyboard does.
	const keys = document.getElementById('edit-keys');
	return (
		(keys !== null && !keys.hidden) || performance.now() - raisedAt < SLIDE_MS
	);
}

const isUp = () => {
	const vv = window.visualViewport;
	return (
		document.getElementById('edit-keys')?.hidden === false ||
		(!!vv && window.innerHeight - vv.height > 80)
	);
};

export function setupAutoKeyboard(app: App) {
	const { kbd } = app;
	const phone = matchMedia('(pointer: coarse)').matches;
	const offer = document.createElement('button');
	offer.id = 'keyboard-here';
	offer.type = 'button';
	offer.textContent = '打开键盘';
	offer.hidden = true;
	offer.addEventListener('click', () => {
		offer.hidden = true;
		raiseKeyboard(kbd);
	});
	document.body.append(offer);
	let tap = { n: 0, x: 0, y: 0 };
	/** Where the tap in question was on the desktop, until it is answered. */
	let asked: { x: number; y: number } | null = null;
	let fields: { x: number; y: number }[] = [];
	const near = (a: { x: number; y: number }, b: { x: number; y: number }) =>
		Math.abs(a.x - b.x) < NEAR_X && Math.abs(a.y - b.y) < NEAR_Y;
	const onDesktop = (x: number, y: number) => {
		const r = app.surface.getBoundingClientRect();
		return {
			x: ((x - r.left) * app.desk.w) / r.width,
			y: ((y - r.top) * app.desk.h) / r.height,
		};
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	/** The keyboard was brought up because the field is a remembered one. */
	let guessed = false;

	const later = (ms: number, run: () => void) => {
		clearTimeout(timer);
		timer = setTimeout(run, ms);
	};
	window.addEventListener(
		'pointerdown',
		(e) => {
			if (e.target !== offer) offer.hidden = true;
		},
		true
	);

	function giveUp() {
		asked = null;
		delete kbd.dataset.soft;
		kbd.blur();
		kbd.inputMode = '';
	}

	return {
		tapped(x: number, y: number) {
			if (!phone || !prefs.autoKeyboard || app.readOnly) return;
			if (keyboardIsUp(kbd) && isUp()) return;

			tap = { n: tap.n + 1, x, y };
			const at = onDesktop(x, y);
			// A second tap in a recognized input is a real user gesture.
			// Safari may reject focus if deferred until the network reply.
			guessed = fields.some((f) => near(f, at));
			if (guessed) raiseKeyboard(kbd);
			else {
				delete kbd.dataset.soft;
				kbd.inputMode = 'none';
				kbd.focus({ preventScroll: true });
			}
			asked = at;
			app.send(cmd.field(tap.n));
			later(ANSWER_MS, () => {
				if (kbd.inputMode === 'none') giveUp();
			});
		},
		answer(n: number, on: boolean, hint = false) {
			const at = asked;
			if (n !== tap.n || !at) return;
			clearTimeout(timer);

			fields = fields.filter((f) => !near(f, at));
			if (!on) {
				asked = null;
				// A button may have brought it up in the meantime.
				if (guessed || kbd.inputMode === 'none') giveUp();
				if (!hint) return;
			} else {
				asked = null;
				fields = [at, ...fields].slice(0, MAX_FIELDS);
				if (kbd.inputMode === 'none') raise(kbd);
			}
			later(on ? RAISED_MS : 0, () => {
				if (
					isUp() ||
					document.querySelector('dialog[open], #home:not([hidden])')
				)
					return;
				offer.style.left = `${Math.max(8, Math.min(tap.x - 45, window.innerWidth - 110))}px`;
				offer.style.top = `${Math.max(8, tap.y - 64)}px`;
				offer.hidden = false;
				later(OFFER_MS, () => {
					offer.hidden = true;
				});
			});
		},
	};
}
