// What this browser remembers about how it uses the desktop.
export interface Prefs {
	/** Wheel and trackpad scrolling: speed, and direction. */
	speed: number;
	reverse: boolean;
	/** Send input method text through the desktop's clipboard instead of typing it. */
	pasteIme: boolean;
	/** The low-data picture: gray and coarser. */
	eco: boolean;
	sharp: boolean;
	/** Phones: bring up the keyboard when a tap goes into a text field. */
	autoKeyboard: boolean;
	/** Keep the desktop at the size of this browser's window. */
	follow: boolean;
	/** Percentage of the usual desktop size while following the window. */
	followPercent: number;
	/** Phones: a viewport percentage, fixed WxH, or legacy desktop multiplier. */
	phoneSize: string;
}

/** The key the first version of the wheel settings used; the rest joined them there. */
const KEY = 'voxl-wheel';
export const FOLLOW_PERCENTAGES = [100, 90, 80, 75, 67, 60, 50];
export const PHONE_PERCENTAGES = [75, 67, 60, 50, 40, 33, 25];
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
		eco: !!saved?.eco,
		sharp: !!saved?.sharp,
		autoKeyboard: saved?.autoKeyboard !== false,
		follow: !!saved?.follow,
		followPercent:
			FOLLOW_PERCENTAGES.find((n) => n === saved?.followPercent) ?? 100,
		phoneSize: ['80%', '90%', '100%'].includes(saved?.phoneSize ?? '')
			? '75%'
			: PHONE_PERCENTAGES.some((n) => saved?.phoneSize === n + '%') ||
				  /^(?:\d+x\d+|1|1\.25|1\.5|2)$/.test(saved?.phoneSize ?? '')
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
