// What phones have instead of the toolbar: a floating button brings up a sheet with the
// toolbar's buttons, the workspaces, cards of the open windows and the programs to start
// (src/home.rs). It can be dragged anywhere along the sides; the bottom of the screen is
// left to the iPhone's own swipes.
import { roomPicker, rememberWorkspace } from './workspaces';
import type { App } from './app';
import { el } from './app';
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
	apps: { id: string; name: string; icon: boolean }[];
	/** The programs to show first, by id. */
	shortcuts: string[];
	/** Whether someone picked them; else they are the ones started most. */
	chosen: boolean;
}
type Act =
	| { activate: number }
	| { close: number }
	| { start: string }
	| { workspace: number }
	| { shortcuts: string[] };

/** How far a card has to be swiped up to close its window (CSS px). */
const CLOSE_PX = 90;
/** Less will do for a quick one (CSS px, and px per ms). */
const FLICK_PX = 30;
const FLICK_SPEED = 0.3;
const SLOP = 8;
/** Between the button's highest and lowest place and the screen's edges, its own height
 * included (index.html has the same). */
const TOP = 56;
const BOTTOM = 128;

/** What in the sheet ends its use: the cross, the toolbar's buttons and the displays. */
const DONE = '#home-close, .ib, .option';

/** localStorage key of the button's place: the side, and from 0 (top) to 1 (bottom). */
const KEY = 'voxl-ball';

const query = (path: string, more: Record<string, string | number> = {}) => {
	const q = new URLSearchParams(location.search);
	for (const [k, v] of Object.entries(more)) q.set(k, `${v}`);
	return `home${path}?${q}`;
};

/** Says whether it worked, and tells the person if not. */
async function act(what: Act) {
	try {
		const r = await fetch(query('/act'), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(what),
		});
		if (!r.ok) throw new Error(await r.text());
		return true;
	} catch (err) {
		console.warn('[voxl] home', err);
		notice(
			'start' in what
				? '这个程序没能打开。'
				: 'shortcuts' in what
					? '没能保存,请检查网络后重试。'
					: '没能切换,窗口可能已经关闭。'
		);
		return false;
	}
}

const make = (tag: string, name: string, text = '') => {
	const e = document.createElement(tag);
	e.className = name;
	e.textContent = text;
	return e;
};

/** The programs to show first, and the others. */
const split = ({ apps, shortcuts }: Listed) => [
	shortcuts.flatMap((id) => apps.filter((a) => a.id === id)),
	apps.filter((a) => !shortcuts.includes(a.id)),
];

/** A button as wide as the row lets it be. */
function wide(text: string, tapped: (b: HTMLElement) => void) {
	const b = document.createElement('button');
	b.type = 'button';
	b.className = 'h-wide';
	b.textContent = text;
	b.addEventListener('click', () => tapped(b));
	return b;
}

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
	const ball = el('home-ball');
	const sheet = el('home');
	const list = sheet.querySelector<HTMLElement>('.h-list')!;
	const spaces = make('div', 'h-spaces');
	const cards = make('div', 'h-cards');
	const programs = make('div', 'h-apps');
	const rooms = roomPicker(() => close());
	let count = 1;
	list.append(rooms.box, spaces, cards, programs);
	if (phone) {
		const header = sheet.querySelector('header')!;
		sheet.classList.add('phone-home');
		header.prepend(make('strong', 'h-heading', '快捷工具'));
		header.append(app.tools);
	}
	ball.hidden = !phone;
	/** Whether the server can switch windows; without, the sheet has just the tools. */
	let windows = false;
	/** Counts openings, so a late answer to an earlier one is dropped. */
	let turn = 0;

	function close() {
		if (sheet.hidden) return false;
		sheet.hidden = true;
		ball.hidden = !phone;
		if (!phone) app.kbd.focus({ preventScroll: true });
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

		// Swiped up, it closes the window. Not with pointer events: iPhones cancel those for
		// scrolling, even in a direction that touch-action forbids (WebKit bugs 203335 and
		// 232545). Of touches, they let a page take over only from the first move on.
		let from: { x: number; y: number; at: number } | null = null;
		let mine: boolean | null = null;
		let up = 0;
		const settle = () => {
			from = null;
			up = 0;
			c.style.transform = c.style.opacity = '';
		};
		c.addEventListener('touchstart', (e) => {
			const { clientX: x, clientY: y } = e.touches[0];
			if (e.touches.length === 1) from = { x, y, at: e.timeStamp };
			else settle();
			mine = null;
		});
		c.addEventListener(
			'touchmove',
			(e) => {
				if (!from) return;
				const dy = from.y - e.touches[0].clientY;
				mine ??= dy > Math.abs(e.touches[0].clientX - from.x);
				if (!mine) return;
				e.preventDefault();
				up = Math.max(0, dy);
				c.style.transform = `translateY(${-up}px)`;
				c.style.opacity = `${Math.max(0.2, 1 - up / 300)}`;
			},
			{ passive: false }
		);
		c.addEventListener('touchend', (e) => {
			if (from && mine) {
				// Of what was taken over, no click may follow.
				e.preventDefault();
				const speed = up / Math.max(1, e.timeStamp - from.at);
				if (up > CLOSE_PX || (up > FLICK_PX && speed > FLICK_SPEED)) {
					c.remove();
					empty();
					void act({ close: w.id });
				} else if (up <= SLOP) pick({ activate: w.id });
			}
			settle();
		});
		c.addEventListener('touchcancel', settle);
		c.addEventListener('click', () => pick({ activate: w.id }));
		return c;
	}

	function program(a: Listed['apps'][number], tapped: () => void) {
		const b = document.createElement('button');
		b.type = 'button';
		b.className = 'h-app';
		b.append(
			icon(a.name, a.icon ? query('/icon', { app: a.id }) : null),
			make('span', 'h-name', a.name)
		);
		b.addEventListener('click', tapped);
		return b;
	}

	/** The shortcuts, and buttons for the other programs and for picking the shortcuts. */
	function showPrograms(all: Listed) {
		const start = (a: Listed['apps'][number]) =>
			program(a, () => pick({ start: a.id }));
		const [first, others] = split(all);
		const row = make('div', 'h-row');
		if (others.length)
			row.append(
				wide('全部程序', (b) => {
					b.remove();
					programs.append(...others.map(start));
				})
			);
		row.append(wide('自定义', () => edit(all)));
		programs.replaceChildren(...first.map(start), row);
	}

	/** All programs, to pick the shortcuts from: tapped ones get numbers, in that order. */
	function edit(all: Listed) {
		list.classList.add('editing');
		list.scrollTop = 0;
		let picked = [...all.shortcuts];
		const apps = split(all).flat();
		const buttons = apps.map((a) =>
			program(a, () => {
				picked = picked.includes(a.id)
					? picked.filter((id) => id !== a.id)
					: [...picked, a.id];
				number();
			})
		);
		function number() {
			apps.forEach(({ id }, i) => {
				const n = picked.indexOf(id) + 1;
				buttons[i].setAttribute('aria-pressed', String(n > 0));
				buttons[i].dataset.n = `${n}`;
			});
		}
		number();
		const save = async (shortcuts: string[]) => {
			const mine = turn;
			if ((await act({ shortcuts })) && mine === turn) void fill();
		};
		const row = make('div', 'h-row');
		row.append(
			wide('按常用自动排', () => void save([])),
			wide('完成', () => {
				// Unchanged, they go on following what is started.
				if (`${picked}` === `${all.shortcuts}`) void fill();
				else void save(picked);
			})
		);
		const head = make('div', 'h-edit');
		head.append(
			make(
				'p',
				'',
				`点图标选中或取消,数字是顺序。${all.chosen ? '' : '现在按常用自动排。'}`
			),
			row
		);
		programs.replaceChildren(head, ...buttons);
	}

	/** A button for each workspace, with how many windows are on it. */
	function space(n: number, all: Listed) {
		const b = document.createElement('button');
		b.type = 'button';
		b.className = 'h-space';
		const total = all.windows.filter((w) => w.workspace === n).length;
		b.append(
			(count > 1 ? '虚拟桌面 ' : '工作区 ') + (n + 1),
			make('span', 'h-count', total ? `${total} 个窗口` : '空')
		);
		b.setAttribute('aria-pressed', String(n === all.workspace));
		b.addEventListener('click', () =>
			n === all.workspace ? close() : pick({ workspace: n })
		);
		return b;
	}

	/** The tools work at once and whatever comes of this. */
	async function fill() {
		const mine = ++turn;
		list.hidden = !windows;
		list.scrollTop = 0;
		list.classList.remove('editing');
		cards.replaceChildren(make('p', 'h-empty', '正在读取…'));
		spaces.replaceChildren();
		if (!windows) return;
		void rooms.refresh(count);
		let all: Listed;
		try {
			const r = await fetch(query(''));
			if (!r.ok) throw new Error(await r.text());
			all = await r.json();
		} catch {
			if (mine !== turn) return;
			cards.replaceChildren(
				make('p', 'h-empty', '没能读取窗口列表,请检查网络后重试。')
			);
			return;
		}
		if (mine !== turn) return;
		cards.replaceChildren(...all.windows.map(card));
		cards.scrollLeft = 0;
		spaces.classList.toggle('workspace-grid', count === 1);
		if (all.workspaces > 1)
			spaces.replaceChildren(
				...Array.from({ length: all.workspaces }, (_, n) => space(n, all))
			);
		empty();
		showPrograms(all);
	}

	// Empty places close it too, but not a near miss between the tools or while picking.
	sheet.addEventListener('click', (e) => {
		const t = e.target as Element;
		if (t.closest(DONE) || !t.closest('button, header, .editing,.room-picker'))
			close();
	});

	const switcher = el('windows-btn');
	const filter = document.createElement('input');
	filter.className = 'window-filter';
	filter.placeholder = '搜索窗口 · 回车切换 · Esc 返回';
	filter.ariaLabel = '搜索窗口';
	if (!phone) sheet.querySelector('header')!.prepend(filter);
	function matchWindows() {
		for (const item of cards.querySelectorAll<HTMLElement>('.h-card'))
			item.hidden = !(item.textContent ?? '')
				.toLowerCase()
				.includes(filter.value.trim().toLowerCase());
	}
	filter.addEventListener('input', matchWindows);
	sheet.addEventListener('keydown', (e) => {
		if (e.key === 'Escape') close();
		else if (e.target === filter && e.key === 'Enter' && !e.isComposing)
			cards.querySelector<HTMLButtonElement>('.h-card:not([hidden])')?.click();
	});
	switcher.addEventListener('click', () => {
		if (!windows || app.waits) return;
		sheet.hidden = false;
		filter.value = '';
		filter.focus();
		void fill().then(matchWindows);
	});
	setupBall(ball, () => {
		app.kbd.blur();
		sheet.hidden = false;
		ball.hidden = true;
		void fill();
	});

	return {
		/** From picking shortcuts back to the rest, from there to the desktop. */
		back() {
			if (sheet.hidden || !list.classList.contains('editing')) return close();
			void fill();
			return true;
		},
		/** From each hello: whether the server can do this. */
		setup(can: boolean, limit: number) {
			count = limit;
			if (limit > 1) rememberWorkspace();
			const had = windows;
			windows = can && !app.readOnly;
			switcher.hidden = phone || !windows;
			if (windows !== had && !sheet.hidden) void fill();
		},
	};
}
