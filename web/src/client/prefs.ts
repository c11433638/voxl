// What this browser remembers about how it uses the desktop.
export interface Prefs {
	/** Wheel and trackpad scrolling: speed, and direction. */
	speed: number;
	reverse: boolean;
	/** Send input method text through the desktop's clipboard instead of typing it. */
	pasteIme: boolean;
	/** Computers: scroll the picture before the desktop's next one comes. */
	ahead: boolean;
	/** The low-data picture: gray and coarser. */
	eco: boolean;
	/** Phones: bring up the keyboard when a tap goes into a text field. */
	autoKeyboard: boolean;
	/** Keep the desktop at the size of this browser's window. */
	follow: boolean;
	/** Phones: the desktop's size (resize.ts), "1280x720" or how many times the usual one,
	 * which has the phone's shape and turns with it. */
	phoneSize: string;
}

/** The key the first version of the wheel settings used; the rest joined them there. */
const KEY = 'voxl-wheel';
export const SPEEDS = [0.5, 1, 2, 3];

function load(): Prefs {
	let saved: Partial<Prefs> | null = null;
	try {
		saved = JSON.parse(localStorage.getItem(KEY) || '{}');
	} catch {}
	return {
		speed: SPEEDS.find((s) => s === saved?.speed) ?? 1,
		reverse: !!saved?.reverse,
		pasteIme: !!saved?.pasteIme,
		ahead: saved?.ahead !== false,
		eco: !!saved?.eco,
		autoKeyboard: saved?.autoKeyboard !== false,
		follow: !!saved?.follow,
		phoneSize: /^\d+(x\d+|\.\d+)?$/.test(saved?.phoneSize ?? '')
			? saved!.phoneSize!
			: '1',
	};
}

export const prefs = load();

export function savePrefs(change: Partial<Prefs>) {
	Object.assign(prefs, change);
	try {
		localStorage.setItem(KEY, JSON.stringify(prefs));
	} catch {}
}
