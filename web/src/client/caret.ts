// Holding an iPhone's space bar moves the caret in the field it types into. Ours is
// hidden and only passes text on, so it is kept full of filler with the caret in the
// middle, and where the caret goes in there becomes arrow keys on the desktop.
const XK_LEFT = 0xff51,
	XK_UP = 0xff52,
	XK_RIGHT = 0xff53,
	XK_DOWN = 0xff54;

const FILLER = '.';
const ROWS = 5;
/** Width of a character in #kbd.roomy (index.html), a little less than it may be. */
const COLUMN_PX = 9.7;
/** The caret goes back to the middle this long after it moved. */
const REST_MS = 1200;
/** A selection in here is by accident (a long press can make one), if it stays. */
const SELECTED_MS = 250;
/** A longer jump at once is the system putting the caret somewhere, not a finger. */
const MAX_JUMP = 15;

/** Returns what puts filler and caret back, for after each input. */
export function setupCaret(
	kbd: HTMLTextAreaElement,
	press: (keysym: number) => void
) {
	kbd.classList.add('roomy');
	let columns = 0;
	let filler = '';
	let at = 0;
	let composing = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let selected: ReturnType<typeof setTimeout> | undefined;

	function rest() {
		clearTimeout(timer);
		const fit = Math.max(8, Math.floor(window.innerWidth / COLUMN_PX));
		if (fit !== columns) {
			columns = fit;
			filler = Array(ROWS).fill(FILLER.repeat(columns)).join('\n');
		}
		if (kbd.value !== filler) kbd.value = filler;
		at = (ROWS >> 1) * (columns + 1) + (columns >> 1);
		kbd.setSelectionRange(at, at);
	}
	function repeat(keysym: number, times: number) {
		for (let i = 0; i < times; i++) press(keysym);
	}
	function moved() {
		if (composing || document.activeElement !== kbd) return;
		clearTimeout(selected);
		if (kbd.selectionStart !== kbd.selectionEnd)
			selected = setTimeout(() => {
				if (!composing) rest();
			}, SELECTED_MS);
		if (!kbd.dataset.soft) return;
		const to = kbd.selectionStart;
		if (kbd.value !== filler || to !== kbd.selectionEnd || to === at) return;
		const line = columns + 1;
		const right = (to % line) - (at % line);
		const down = Math.floor(to / line) - Math.floor(at / line);
		at = to;
		clearTimeout(timer);
		timer = setTimeout(rest, REST_MS);
		if (Math.abs(right) > MAX_JUMP || Math.abs(down) > 1) return;
		repeat(down > 0 ? XK_DOWN : XK_UP, Math.abs(down));
		repeat(right > 0 ? XK_RIGHT : XK_LEFT, Math.abs(right));
	}
	kbd.addEventListener('compositionstart', () => {
		composing = true;
		clearTimeout(timer);
		clearTimeout(selected);
	});
	kbd.addEventListener('compositionend', () => {
		composing = false;
	});
	kbd.addEventListener('focus', rest);
	document.addEventListener('selectionchange', moved);
	rest();
	return rest;
}
