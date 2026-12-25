// What phones have for switching programs: a floating button brings up the workspaces, cards
// of the open windows and the programs to start (src/home.rs). It can be dragged anywhere
// along the sides; the bottom of the screen is left to the iPhone's own swipes.
import type { App } from './app';
import { notice } from './notice';

interface Listed {
	windows: {
		id: number;
		title: string;
		name: string;
		/** Null for a window that shows on all of them. */
		workspace: number | null;
	}[];
	workspaces: number;
	/** The one that shows now. */
	workspace: number;
	apps: { id: string; name: string; common: boolean; icon: boolean }[];
}
type Act =
	| { activate: number }
	| { close: number }
	| { start: string }
	| { workspace: number };

/** How far a card has to be swiped up to close its window (CSS px). */
const CLOSE_PX = 90;
const SLOP = 8;
/** Between the button's highest and lowest place and the screen's edges, its own height
 * included (index.html has the same). */
const TOP = 56;
const BOTTOM = 128;

/** localStorage key of the button's place: the side, and from 0 (top) to 1 (bottom). */
const KEY = 'voxl-ball';

const query = (path: string, more: Record<string, string | number> = {}) => {
	const q = new URLSearchParams(location.search);
	for (const [k, v] of Object.entries(more)) q.set(k, `${v}`);
	return `home${path}?${q}`;
};

async function act(what: Act) {
	try {
		const r = await fetch(query('/act'), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(what),
		});
		if (!r.ok) throw new Error(await r.text());
	} catch (err) {
		console.warn('[voxl] home', err);
		notice(
			'start' in what ? '这个程序没能打开。' : '没能切换,窗口可能已经关闭。'
		);
	}
}

const make = (tag: string, name: string, text = '') => {
	const e = document.createElement(tag);
	e.className = name;
	e.textContent = text;
	return e;
};

/** An icon, or the first letter of the name where there is none. */
function icon(name: string, src: string | null) {
	const letter = make('span', 'h-icon', [...name][0]?.toUpperCase() ?? '');
	if (!src) return letter;
	const img = new Image();
	img.className = 'h-icon';
	img.alt = '';
	img.draggable = false;
	img.addEventListener('error', () => img.replaceWith(letter));
	img.src = src;
	return img;
}

/** Lets the button be dragged, after which it goes to the nearer side; a tap runs `tapped`. */
function setupBall(ball: HTMLElement, tapped: () => void) {
	let place = { left: false, y: 0.45 };
	try {
		const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null');
		if (saved?.y >= 0 && saved.y <= 1)
			place = { left: !!saved.left, y: saved.y };
	} catch {}
	const put = () => {
		ball.classList.toggle('left', place.left);
		ball.style.setProperty('--place', `${place.y}`);
	};
	put();

	let from: { x: number; y: number; box: DOMRect } | null = null;
	let dragged = false;
	ball.addEventListener('pointerdown', (e) => {
		// Leaves the focus where it is.
		e.preventDefault();
		try {
			ball.setPointerCapture(e.pointerId);
		} catch {}
		from = { x: e.clientX, y: e.clientY, box: ball.getBoundingClientRect() };
		dragged = false;
	});
	ball.addEventListener('pointermove', (e) => {
		if (!from) return;
		const dx = e.clientX - from.x;
		const dy = e.clientY - from.y;
		if (!dragged && Math.hypot(dx, dy) <= SLOP) return;
		dragged = true;
		ball.classList.add('dragged');
		ball.style.transform = `translate(${dx}px, ${dy}px)`;
	});
	const end = (e: PointerEvent) => {
		const start = from;
		from = null;
		ball.classList.remove('dragged');
		ball.style.transform = '';
		if (!start || !dragged || e.type === 'pointercancel') return;
		const y =
			(start.box.top + e.clientY - start.y - TOP) /
			(window.innerHeight - TOP - BOTTOM);
		const middle = start.box.left + start.box.width / 2 + e.clientX - start.x;
		place = {
			left: middle < window.innerWidth / 2,
			y: Math.max(0, Math.min(1, y)),
		};
		put();
		try {
			localStorage.setItem(KEY, JSON.stringify(place));
		} catch {}
	};
	ball.addEventListener('pointerup', end);
	ball.addEventListener('pointercancel', end);
	ball.addEventListener('click', () => {
		if (!dragged) tapped();
		dragged = false;
	});
}

export function setupHome(app: App) {
	const phone = matchMedia('(pointer: coarse)').matches;
	const ball = document.createElement('button');
	ball.id = 'home-ball';
	ball.type = 'button';
	ball.title = '切换程序';
	ball.setAttribute('aria-label', '切换程序');
	ball.hidden = true;
	ball.append(app.tools.querySelector('#home-btn svg')!.cloneNode(true));
	const sheet = document.createElement('section');
	sheet.id = 'home';
	sheet.hidden = true;
	const spaces = make('div', 'h-spaces');
	const cards = make('div', 'h-cards');
	const programs = make('div', 'h-apps');
	sheet.append(spaces, cards, programs);
	document.body.append(ball, sheet);
	let on = false;
	/** Counts openings, so a late answer to an earlier one is dropped. */
	let turn = 0;

	function close() {
		if (sheet.hidden) return false;
		sheet.hidden = true;
		ball.hidden = !on;
		turn++;
		return true;
	}

	/** Shows the desktop again right away; what was picked comes to the front there. */
	const pick = (what: Act) => {
		close();
		void act(what);
	};

	const empty = () => {
		if (!cards.childElementCount)
			cards.append(make('p', 'h-empty', '没有打开的窗口'));
	};

	function card(w: Listed['windows'][number]) {
		const c = document.createElement('button');
		c.type = 'button';
		c.className = 'h-card';
		const head = make('span', 'h-title');
		head.append(
			icon(w.name, query('/icon', { window: w.id })),
			make('span', 'h-name', w.title || w.name)
		);
		const view = make('span', 'h-view');
		const img = new Image();
		img.alt = '';
		img.draggable = false;
		// None of windows that are minimized or on another workspace.
		img.addEventListener('error', () =>
			img.replaceWith(icon(w.name, query('/icon', { window: w.id })))
		);
		img.src = query('/picture', { window: w.id, n: turn });
		view.append(img);
		c.append(head, view);

		// Sideways the browser scrolls the row; up is for the card.
		let from: { x: number; y: number } | null = null;
		let up = 0;
		let swiped = false;
		const settle = () => {
			from = null;
			up = 0;
			c.style.transform = c.style.opacity = '';
		};
		c.addEventListener('pointerdown', (e) => {
			from = { x: e.clientX, y: e.clientY };
			swiped = false;
		});
		c.addEventListener('pointermove', (e) => {
			if (!from) return;
			const dy = from.y - e.clientY;
			if (!swiped) {
				if (dy < SLOP || dy < Math.abs(e.clientX - from.x)) return;
				swiped = true;
				c.setPointerCapture(e.pointerId);
			}
			up = Math.max(0, dy);
			c.style.transform = `translateY(${-up}px)`;
			c.style.opacity = `${Math.max(0.2, 1 - up / 300)}`;
		});
		c.addEventListener('pointerup', () => {
			if (up > CLOSE_PX) {
				c.remove();
				empty();
				void act({ close: w.id });
			}
			settle();
		});
		c.addEventListener('pointercancel', settle);
		c.addEventListener('click', () => {
			if (!swiped) pick({ activate: w.id });
			swiped = false;
		});
		return c;
	}

	function program(a: Listed['apps'][number]) {
		const b = document.createElement('button');
		b.type = 'button';
		b.className = 'h-app';
		b.append(
			icon(a.name, a.icon ? query('/icon', { app: a.id }) : null),
			make('span', 'h-name', a.name)
		);
		b.addEventListener('click', () => pick({ start: a.id }));
		return b;
	}

	/** A button for each workspace, with how many windows are on it. */
	function space(n: number, list: Listed) {
		const b = document.createElement('button');
		b.type = 'button';
		b.className = 'h-space';
		const count = list.windows.filter((w) => w.workspace === n).length;
		b.append(
			`工作区 ${n + 1}`,
			make('span', 'h-count', count ? `${count} 个窗口` : '空')
		);
		b.setAttribute('aria-pressed', String(n === list.workspace));
		b.addEventListener('click', () =>
			n === list.workspace ? close() : pick({ workspace: n })
		);
		return b;
	}

	async function open() {
		if (!on || !sheet.hidden) return;
		const mine = ++turn;
		app.kbd.blur();
		sheet.hidden = false;
		ball.hidden = true;
		sheet.scrollTop = 0;
		cards.replaceChildren(make('p', 'h-empty', '正在读取…'));
		spaces.replaceChildren();
		let list: Listed;
		try {
			const r = await fetch(query(''));
			if (!r.ok) throw new Error(await r.text());
			list = await r.json();
		} catch {
			if (mine !== turn) return;
			close();
			notice('没能读取窗口列表,请检查网络后重试。');
			return;
		}
		if (mine !== turn) return;
		cards.replaceChildren(...list.windows.map(card));
		cards.scrollLeft = 0;
		if (list.workspaces > 1)
			spaces.replaceChildren(
				...Array.from({ length: list.workspaces }, (_, n) => space(n, list))
			);
		empty();
		const more = document.createElement('button');
		more.type = 'button';
		more.className = 'h-more';
		more.textContent = '全部程序';
		const others = list.apps.filter((a) => !a.common);
		more.addEventListener('click', () =>
			more.replaceWith(...others.map(program))
		);
		programs.replaceChildren(
			...list.apps.filter((a) => a.common).map(program),
			...(others.length ? [more] : [])
		);
	}

	sheet.addEventListener('click', (e) => {
		if (!(e.target as Element).closest('button')) close();
	});

	setupBall(ball, () => void open());

	return {
		open: () => void open(),
		close,
		/** From each hello: whether the server can do this. */
		setup(can: boolean) {
			on = can && phone && !app.readOnly;
			app.tools.classList.toggle('home', on);
			if (on) ball.hidden = !sheet.hidden;
			else {
				close();
				ball.hidden = true;
			}
		},
	};
}
