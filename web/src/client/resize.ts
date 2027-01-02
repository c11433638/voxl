// Dynamic resolution: ask the server for a desktop that matches this window, so it
// can follow the window at a chosen percentage. Sent on connect and, debounced, when
// the window changes size (sidebar drags, fullscreen, rotating a tablet).
import { cmd } from '../protocol';
import type { App } from './app';
import { PHONE_PERCENTAGES, prefs, savePrefs } from './prefs';

const DEBOUNCE_MS = 250;
/** So long after asking, a new size is still the one asked for. */
const CLAIM_MS = 5000;
/** Touch screens with a side up to this (CSS px) are phones. */
const PHONE_SIDE = 600;
/** Apps need some room: many windows can't get narrower than about 500 pixels. */
const MIN_DESK_SIDE = 640;

export function createResize(app: App) {
	let scale = 0;
	/** Only phones resize the desktop; their windows are too small for one shown 1:1. */
	let phoneOnly = false;
	let connected = false;
	/** This viewer was the last to choose the desktop's size, when, and what it was then. */
	let mine = true;
	let claimed = 0;
	let seen = '';
	/** Why the desktop's size is another's business for now. */
	const held = new Set<string>();
	const isPhone =
		matchMedia('(pointer: coarse)').matches &&
		Math.min(screen.width, screen.height) <= PHONE_SIDE;
	/** The window's height without the on-screen keyboard, at its width. */
	let full = { w: 0, h: 0 };
	/** The keyboard was up at this width. */
	let typed = false;
	let last = '';
	let timer: ReturnType<typeof setTimeout> | undefined;
	// ?scale= overrides the server's desktop-pixels-per-CSS-pixel (e.g. 2 for sharper text).
	const override = Number(new URLSearchParams(location.search).get('scale'));

	function measure() {
		const typing = !!app.kbd.dataset.soft;
		if (full.w !== window.innerWidth) typed = false;
		typed ||= typing;
		if (full.w !== window.innerWidth || !typed || (!isPhone && !typing)) {
			full = { w: window.innerWidth, h: window.innerHeight };
			// Turned with the keyboard up, which took most of the height.
			const side = Math.min(screen.width, screen.height);
			if (isPhone && typing && full.h < side * 0.7) full.h = side;
		}
		// Phones may report less height while the keyboard is up, and iPhones even after.
		else full.h = Math.max(full.h, window.innerHeight);
	}
	function fitting(phoneSize = prefs.phoneSize): [w: number, h: number] {
		let s = override > 0 ? override : scale;
		if (isPhone) {
			if (phoneOnly && phoneSize.includes('x')) {
				const [w, h] = phoneSize.split('x').map(Number);
				return [w, h];
			}
			const base = override > 0 ? override : window.devicePixelRatio || 1;
			const percent = phoneSize.endsWith('%') ? parseInt(phoneSize, 10) : 75;
			// Linux phone mode accepts smaller desktops than regular resize mode.
			const minimum = phoneOnly
				? 240 / Math.min(full.w, full.h)
				: Math.max(640 / full.w, 480 / full.h);
			s = Math.max((base * percent) / 100, minimum);
		} else if (prefs.followPercent < 100) {
			// Stop shrinking both axes together at the server's minimum.
			s = Math.min(
				s,
				Math.max((s * prefs.followPercent) / 100, 640 / full.w, 480 / full.h)
			);
		}
		return [Math.round(full.w * s), Math.round(full.h * s)];
	}
	/** Convert saved desktop multipliers once, using the closest achievable width. */
	function migratePhoneSize() {
		const multiplier = Number(prefs.phoneSize);
		if (
			!isPhone ||
			!multiplier ||
			!scale ||
			!window.innerWidth ||
			!window.innerHeight
		)
			return;
		measure();
		const base = override > 0 ? override : scale;
		const oldScale = phoneOnly
			? multiplier * Math.max(base, MIN_DESK_SIDE / Math.min(full.w, full.h))
			: base;
		const width = full.w * oldScale;
		const distance = (n: number) => Math.abs(fitting(n + '%')[0] - width);
		const nearest = PHONE_PERCENTAGES.reduce((best, n) =>
			distance(n) <= distance(best) ? n : best
		);
		savePrefs({ phoneSize: nearest + '%' });
	}
	function send() {
		if (document.querySelector('dialog.local-sheet[open]')) return;
		if (held.size || !scale || !window.innerWidth || !window.innerHeight)
			return;
		if (phoneOnly && !isPhone && !prefs.follow) return;
		measure();
		migratePhoneSize();
		const [w, h] = fitting();
		const key = `${w},${h}`;
		if (key === last) return;
		last = key;
		app.send(phoneOnly && !isPhone ? cmd.resolution(w, h) : cmd.resize(w, h));
	}

	/** From each hello: whether the server resizes (and at what scale). */
	function setup(cfg: { scale: number; phone?: boolean } | undefined) {
		scale = cfg?.scale ?? 0;
		phoneOnly = !!cfg?.phone;
		migratePhoneSize();
		// Everyone gets a hello when the desktop changes size. Answering those would make
		// a phone and a desktop browser undo each other's change forever.
		const size = `${app.desk.w}x${app.desk.h}`;
		if (connected && size !== seen)
			mine = performance.now() - claimed < CLAIM_MS;
		seen = size;
		if (phoneOnly && connected) return;
		connected = true;
		// Nor does connecting again, which happens by itself, take it from another viewer.
		if (!phoneOnly || mine) claim();
	}
	/** This viewer starts using the desktop: give it the size it wants. */
	function claim() {
		if (held.size) return;
		last = '';
		mine = true;
		claimed = performance.now();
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
		isPhone,
		setup,
		claim,
		/** Whether this viewer may pick the desktop's size. */
		canPick: () => phoneOnly,
		canFollow: () => scale > 0,
		/** Preview a phone option using the same calculation as send(). */
		size(phoneSize: string): [w: number, h: number] {
			measure();
			const [w, h] = fitting(phoneSize);
			// As the server rounds it (src/screen.rs).
			return [w & ~7, h & ~1];
		},
		/** A phone picks one (see Prefs). */
		pickPhone(phoneSize: string) {
			savePrefs({ phoneSize });
			claim();
		},
		/** Picks a size, or null to follow this window. */
		pick(
			size: [w: number, h: number] | null,
			followPercent = prefs.followPercent
		) {
			savePrefs({ follow: !size, followPercent });
			mine = true;
			claimed = performance.now();
			if (size) app.send(cmd.resolution(...size));
			else claim();
		},
		closed() {
			connected = false;
		},
		/** While a video plays in the phone's player, however the phone is held, or while it
		 * is another device's turn. */
		hold(why: 'player' | 'turn' | 'terminal', on: boolean) {
			if (held.has(why) === on) return;
			if (on) held.add(why);
			else held.delete(why);
			if (!on && connected) claim();
		},
	};
}
