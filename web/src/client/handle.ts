// On phones the toolbar would cover the corner of the desktop, so it is put away behind a
// small handle at the right edge of the screen. A tap on that shows the toolbar until the
// desktop is touched or a button did its work; dragged, the handle moves along the edge.
import type { App } from './app';

/** localStorage key of the handle's place, from 0 (top) to 1 (bottom). */
const KEY = 'voxl-handle';
const SLOP = 6;

/** `done`: buttons after which the toolbar isn't needed any more. */
export function setupHandle(app: App, done: HTMLElement[]) {
	const { tools } = app;
	const handle = document.createElement('button');
	handle.id = 'tools-handle';
	handle.type = 'button';
	handle.title = '工具栏';
	handle.setAttribute('aria-label', '显示工具栏');
	handle.setAttribute('aria-controls', tools.id);

	let place = 0.7;
	try {
		const saved = parseFloat(localStorage.getItem(KEY) ?? '');
		if (saved >= 0 && saved <= 1) place = saved;
	} catch {}
	const put = () => handle.style.setProperty('--place', `${place}`);
	put();

	function open(on: boolean) {
		tools.classList.toggle('away', !on);
		handle.hidden = on;
	}
	open(false);

	let from: { y: number; place: number } | null = null;
	let dragged = false;
	handle.addEventListener('pointerdown', (e) => {
		// Leaves the focus, and with it the phone's keyboard, where it is.
		e.preventDefault();
		try {
			handle.setPointerCapture(e.pointerId);
		} catch {}
		from = { y: e.clientY, place };
		dragged = false;
	});
	handle.addEventListener('pointermove', (e) => {
		if (!from) return;
		const dy = e.clientY - from.y;
		if (!dragged && Math.abs(dy) <= SLOP) return;
		dragged = true;
		const room = Math.max(1, window.innerHeight - handle.offsetHeight);
		place = Math.max(0, Math.min(1, from.place + dy / room));
		put();
	});
	const end = () => {
		if (from && dragged)
			try {
				localStorage.setItem(KEY, place.toFixed(3));
			} catch {}
		from = null;
	};
	handle.addEventListener('pointerup', end);
	handle.addEventListener('pointercancel', end);
	handle.addEventListener('click', () => {
		if (!dragged) open(true);
		dragged = false;
	});

	for (const b of done) b.addEventListener('click', () => open(false));
	// The desktop, or the trackpad over it; not the panels the toolbar's buttons open.
	document.addEventListener(
		'pointerdown',
		(e) => {
			const t = e.target as Element;
			if (t === app.surface || t.id === 'pad' || t === document.body)
				open(false);
		},
		true
	);
	document.body.append(handle);
}
