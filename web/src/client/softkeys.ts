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

export function setupSoftKeys(app: App, keyboard: Keyboard) {
	const { kbd, surface } = app;
	const bar = document.createElement('div');
	bar.id = 'edit-keys';
	bar.hidden = true;
	const button = (label: string, run: () => void) => {
		const b = document.createElement('button');
		b.type = 'button';
		b.textContent = label;
		// Keeps the focus, and so the phone's keyboard, where it is.
		b.addEventListener('pointerdown', (e) => e.preventDefault());
		b.addEventListener('click', run);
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
	button('收起键盘', () => kbd.blur());
	document.body.append(bar);

	// Where the finger last was on the desktop: most likely where the text goes.
	let touchY: number | null = null;
	let full = window.innerHeight;
	surface.addEventListener(
		'pointerdown',
		(e) => {
			touchY = e.pointerType === 'touch' ? e.clientY : null;
		},
		{ capture: true }
	);
	function sync() {
		const vv = window.visualViewport;
		const focused = document.activeElement === kbd && !!kbd.dataset.soft;
		if (!focused) full = window.innerHeight;
		const bottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
		const open = focused && full - bottom > 80;
		const opened = open && bar.hidden;
		bar.hidden = !open;
		if (!open) {
			surface.style.translate = '';
			keyboard.releaseSticky();
			return;
		}
		bar.style.top = `${bottom - bar.offsetHeight}px`;
		if (opened && touchY !== null) {
			const room = bottom - bar.offsetHeight - 48;
			surface.style.translate = `0 ${Math.min(0, room - touchY)}px`;
		}
	}
	kbd.addEventListener('focus', sync);
	kbd.addEventListener('blur', () => setTimeout(sync, 50));
	window.visualViewport?.addEventListener('resize', sync);
	window.visualViewport?.addEventListener('scroll', sync);
}
