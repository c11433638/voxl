// Dynamic resolution: ask the server for a desktop that matches this window, so it
// is shown 1:1 instead of being scaled down. Sent on connect and, debounced, when
// the window changes size (sidebar drags, fullscreen, rotating a tablet).
import { cmd } from '../protocol';
import type { App } from './app';
import { prefs, savePrefs } from './prefs';

const DEBOUNCE_MS = 250;
/** Touch screens with a side up to this (CSS px) are phones. */
const PHONE_SIDE = 600;
/** Apps need some room: many windows can't get narrower than about 500 pixels. */
const MIN_DESK_SIDE = 640;

export function createResize(app: App) {
	let scale = 0;
	/** Only phones resize the desktop; their windows are too small for one shown 1:1. */
	let phoneOnly = false;
	let connected = false;
	/** The desktop's size is another's business for now. */
	let held = false;
	const isPhone =
		matchMedia('(pointer: coarse)').matches &&
		Math.min(screen.width, screen.height) <= PHONE_SIDE;
	/** The window's height without the on-screen keyboard, at its width. */
	let full = { w: 0, h: 0 };
	let last = '';
	let timer: ReturnType<typeof setTimeout> | undefined;
	// ?scale= overrides the server's desktop-pixels-per-CSS-pixel (e.g. 2 for sharper text).
	const override = Number(new URLSearchParams(location.search).get('scale'));

	function send() {
		if (held || !scale || !window.innerWidth || !window.innerHeight) return;
		if (phoneOnly && !isPhone && !prefs.follow) return;
		if (full.w !== window.innerWidth || (!isPhone && !app.kbd.dataset.soft))
			full = { w: window.innerWidth, h: window.innerHeight };
		// Phones may report less height while the keyboard is up, and iPhones even after.
		else full.h = Math.max(full.h, window.innerHeight);
		let s = override > 0 ? override : scale;
		if (phoneOnly && isPhone)
			s = Math.max(s, MIN_DESK_SIDE / Math.min(full.w, full.h));
		const w = Math.round(full.w * s);
		const h = Math.round(full.h * s);
		const key = `${w},${h}`;
		if (key === last) return;
		last = key;
		app.send(phoneOnly && !isPhone ? cmd.resolution(w, h) : cmd.resize(w, h));
	}

	/** From each hello: whether the server resizes (and at what scale). */
	function setup(cfg: { scale: number; phone?: boolean } | undefined) {
		scale = cfg?.scale ?? 0;
		phoneOnly = !!cfg?.phone;
		// Everyone gets a hello when the desktop changes size. Answering those would make
		// a phone and a desktop browser undo each other's change forever.
		if (phoneOnly && connected) return;
		connected = true;
		claim();
	}
	/** This viewer starts using the desktop: give it the size it wants. */
	function claim() {
		last = '';
		if (phoneOnly && !isPhone && !prefs.follow) app.send(cmd.phoneDone);
		else send();
	}
	document.addEventListener('visibilitychange', () => {
		if (!document.hidden && phoneOnly && connected) claim();
	});

	window.addEventListener('resize', () => {
		clearTimeout(timer);
		timer = setTimeout(send, DEBOUNCE_MS);
	});
	return {
		setup,
		/** Whether this viewer may pick the desktop's size: phones get one that fits. */
		canPick: () => phoneOnly && !isPhone,
		/** Picks a size, or null to follow this window. */
		pick(size: [w: number, h: number] | null) {
			savePrefs({ follow: !size });
			if (size) app.send(cmd.resolution(...size));
			else claim();
		},
		closed() {
			connected = false;
		},
		/** While a video plays in the phone's player, however the phone is held. */
		hold(on: boolean) {
			if (held === on) return;
			held = on;
			if (!on && connected) claim();
		},
	};
}
