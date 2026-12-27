// The toolbar of computers can be dragged anywhere, by its handle or any of its buttons, as
// it covers what is under it: the close button of a window, for one. This browser remembers
// the place, as distances from the nearest sides, which hold when the window changes size.
import type { App } from './app';

const KEY = 'voxl-toolbar';
/** A click may move this far (CSS px). */
const SLOP = 5;
/** What stays in view of it in a window that got smaller. */
const IN_VIEW = { x: 160, y: 40 };

interface Place {
	right: boolean;
	x: number;
	bottom: boolean;
	y: number;
}
/** At the top right, but not on the buttons of a maximized window. */
const FIRST: Place = { right: true, x: 160, bottom: false, y: 8 };

function saved(): Place | null {
	try {
		const p = JSON.parse(localStorage.getItem(KEY) ?? 'null');
		if (p?.x >= 0 && p.y >= 0)
			return { right: !!p.right, x: +p.x, bottom: !!p.bottom, y: +p.y };
	} catch {}
	return null;
}

export function setupMovable(app: App) {
	const { tools } = app;
	const handle = document.createElement('span');
	handle.className = 'grip';
	handle.title = '按住拖动,可以移到别处;双击回到原来的位置';
	tools.prepend(handle);

	function put(p: Place) {
		const x = `min(${p.x}px, calc(100% - ${IN_VIEW.x}px))`,
			y = `min(${p.y}px, calc(100% - ${IN_VIEW.y}px))`;
		tools.style.left = p.right ? 'auto' : x;
		tools.style.right = p.right ? x : 'auto';
		tools.style.top = p.bottom ? 'auto' : y;
		tools.style.bottom = p.bottom ? y : 'auto';
		// The menu opens upwards there.
		tools.classList.toggle('low', p.bottom);
	}
	function keep(p: Place | null) {
		put(p ?? FIRST);
		try {
			if (p) localStorage.setItem(KEY, JSON.stringify(p));
			else localStorage.removeItem(KEY);
		} catch {}
	}
	put(saved() ?? FIRST);

	let from: { x: number; y: number; box: DOMRect } | null = null;
	let dragged = false;
	/** Where it is while it is dragged there. */
	function at(e: PointerEvent): Place {
		const { x, y, box } = from!;
		const free = {
			x: Math.max(0, window.innerWidth - box.width),
			y: Math.max(0, window.innerHeight - box.height),
		};
		const left = Math.max(0, Math.min(free.x, box.left + e.clientX - x)),
			top = Math.max(0, Math.min(free.y, box.top + e.clientY - y));
		const right = left > free.x / 2,
			bottom = top > free.y / 2;
		return {
			right,
			x: Math.round(right ? free.x - left : left),
			bottom,
			y: Math.round(bottom ? free.y - top : top),
		};
	}
	function move(e: PointerEvent) {
		if (!from) return;
		// Let go outside of the window.
		if (!e.buttons) return end(e);
		if (!dragged) {
			if (Math.hypot(e.clientX - from.x, e.clientY - from.y) <= SLOP) return;
			dragged = true;
			tools.classList.add('dragged');
			try {
				tools.setPointerCapture(e.pointerId);
			} catch {}
		}
		e.stopPropagation();
		put(at(e));
	}
	function end(e: PointerEvent) {
		for (const type of ['pointermove', 'pointerup', 'pointercancel'] as const)
			window.removeEventListener(
				type,
				type === 'pointermove' ? move : end,
				true
			);
		if (from && dragged) {
			e.stopPropagation();
			keep(at(e));
			tools.classList.remove('dragged');
			// Pressing a button took the keys away from the desktop.
			app.kbd.focus({ preventScroll: true });
		}
		from = null;
	}
	// The buttons keep this event to themselves, so it is taken on its way to them. The mouse
	// is only captured once it drags: a click would miss its button otherwise.
	tools.addEventListener(
		'pointerdown',
		(e) => {
			dragged = false;
			if (e.button || (e.target as Element).closest('[role="listbox"]')) return;
			from = {
				x: e.clientX,
				y: e.clientY,
				box: tools.getBoundingClientRect(),
			};
			window.addEventListener('pointermove', move, true);
			window.addEventListener('pointerup', end, true);
			window.addEventListener('pointercancel', end, true);
		},
		true
	);
	tools.addEventListener(
		'click',
		(e) => {
			if (!dragged) return;
			dragged = false;
			e.stopPropagation();
			e.preventDefault();
		},
		true
	);
	// The keys stay with the desktop.
	handle.addEventListener('mousedown', (e) => e.preventDefault());
	handle.addEventListener('pointerdown', (e) => e.stopPropagation());
	handle.addEventListener('dblclick', () => keep(null));
}

/** Opens a panel beside the toolbar, wherever that is. */
export function placeBeside(tools: HTMLElement, panel: HTMLElement) {
	const GAP = 10,
		EDGE = 8;
	const r = tools.getBoundingClientRect();
	const { innerWidth: w, innerHeight: h } = window;
	const below = r.top + r.height / 2 < h / 2;
	const room = below ? h - r.bottom : r.top;
	panel.style.top = below ? `${r.bottom + GAP}px` : 'auto';
	panel.style.bottom = below ? 'auto' : `${h - r.top + GAP}px`;
	panel.style.maxHeight = `${room - GAP - EDGE}px`;
	const right = r.left + r.width / 2 > w / 2;
	const x = Math.min(
		Math.max(EDGE, right ? w - r.right : r.left),
		Math.max(EDGE, w - panel.offsetWidth - EDGE)
	);
	panel.style.left = right ? 'auto' : `${x}px`;
	panel.style.right = right ? `${x}px` : 'auto';
}
