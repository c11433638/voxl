// Selecting text on a phone as phones do it: a long press on text selects the word there
// (touch.ts, src/gesture.rs), carets at both ends of the selection can be dragged, and a
// menu offers to copy, paste and so on. It comes up after a double tap, too.
import { cmd } from '../protocol';
import type { End, Point, Selected } from '../protocol';
import type { App } from './app';
import type { Clipboard } from './clipboard';
import type { Keyboard, Modifier } from './keyboard';

/** Sizes in CSS px: the menu's, and what a caret's knob takes above or below the text. */
const MENU = { width: 264, height: 44 };
const KNOB = 26;
/** The server says by then whether there is text. */
const ANSWER_MS = 1200;
const RIGHT = 3;

export function setupSelection(
	app: App,
	keyboard: Keyboard,
	clipboard: Clipboard
) {
	const menu = document.createElement('div');
	menu.id = 'selection';
	menu.hidden = true;
	const carets = (['start', 'end'] as const).map((side) => {
		const c = document.createElement('div');
		c.className = `caret ${side}`;
		c.hidden = true;
		return c;
	});
	let can = false;
	/** The question about what was selected: where that ended (CSS px). `held`: after a
	 * long press, which brings up the menu also where there was nothing to select. */
	let asked = { n: 0, x: 0, y: 0, held: false };
	let mods: Modifier[] = ['ctrl'];
	let ends: [End, End] | null = null;
	/** The end the selection was made from, if it was one of the carets here. */
	let base: 0 | 1 | null = null;
	/** Waits for the server to press the button. */
	let press: { n: number; answer: (on: boolean) => void } | null = null;
	let presses = 0;

	const toPage = (p: Point) => {
		const r = app.surface.getBoundingClientRect();
		const k = r.width / app.desk.w;
		return { x: r.left + p.x * k, y: r.top + p.y * k, k };
	};
	const toDesk = (x: number, y: number): Point => {
		const r = app.surface.getBoundingClientRect();
		const k = app.desk.w / r.width;
		return { x: Math.round((x - r.left) * k), y: Math.round((y - r.top) * k) };
	};

	function hide() {
		menu.hidden = true;
		for (const c of carets) c.hidden = true;
	}

	/** Puts a caret where its end of the selection is. */
	function put(i: number, end: End) {
		const { x, y, k } = toPage(end);
		const c = carets[i];
		c.style.left = `${x}px`;
		c.style.top = `${y - (end.height * k) / 2}px`;
		c.style.setProperty('--line', `${end.height * k}px`);
		c.hidden = false;
	}

	function show() {
		let { x, y } = asked;
		let above = 30;
		let below = 40;
		if (ends) {
			const [a, b] = ends.map(toPage);
			ends.forEach((end, i) => put(i, end));
			x = a.y === b.y ? (a.x + b.x) / 2 : window.innerWidth / 2;
			y = a.y;
			above = (ends[0].height * a.k) / 2 + KNOB;
			below = b.y - a.y + (ends[1].height * b.k) / 2 + KNOB;
		}
		const left = Math.min(
			x - MENU.width / 2,
			window.innerWidth - MENU.width - 8
		);
		menu.style.left = `${Math.max(8, left)}px`;
		let top = y - above - MENU.height;
		// No room above, then below, then over the text.
		if (top < 8) top = y + below;
		top = Math.min(top, window.innerHeight - MENU.height - 40);
		menu.style.top = `${top}px`;
		menu.hidden = false;
	}

	const add = (text: string, run: () => unknown) => {
		const b = document.createElement('button');
		b.type = 'button';
		b.textContent = text;
		// Keeps the focus, and with it the phone's keyboard, where it is.
		b.addEventListener('pointerdown', (e) => e.preventDefault());
		b.addEventListener('click', () => {
			hide();
			run();
		});
		menu.append(b);
	};
	add('拷贝', () => {
		// First, while the tap still allows writing to this device's clipboard.
		clipboard.expect();
		keyboard.chord(0x63, mods);
	});
	add('粘贴', async () => {
		await clipboard.bring();
		keyboard.chord(0x76, mods);
	});
	add('全选', () => {
		keyboard.chord(0x61, mods);
		// Its ends are out of sight, mostly; the menu is wanted again.
		ends = null;
		show();
	});
	add('更多', () => {
		// The desktop's own menu, for what is selected.
		const at = ends
			? { x: ends[0].x + 3, y: ends[0].y }
			: toDesk(asked.x, asked.y);
		app.send(cmd.move(at.x, at.y));
		app.send(cmd.button(RIGHT, true));
		app.send(cmd.button(RIGHT, false));
	});
	document.body.append(menu, ...carets);

	// What is touched next is meant for the desktop, whose selection ends with it.
	window.addEventListener(
		'pointerdown',
		(e) => {
			const t = e.target as Element;
			if (menu.contains(t) || carets.some((c) => c.contains(t))) return;
			hide();
			asked.n++;
		},
		true
	);
	window.addEventListener('resize', hide);

	/** Asks the server to press the button; without an answer in time, it didn't. */
	function ask(command: (n: number) => string, answer: (on: boolean) => void) {
		const n = ++presses;
		press = { n, answer };
		app.send(command(n));
		setTimeout(() => {
			if (press?.n !== n) return;
			press = null;
			answer(false);
		}, ANSWER_MS);
	}

	/** `from`: where on the desktop the drag to (x, y) began. */
	const question = (from: Point, x: number, y: number, held: boolean) => {
		asked = { n: asked.n + 1, x, y, held };
		app.send(
			cmd.selected(asked.n, Math.max(0, from.y), Math.max(0, toDesk(x, y).y))
		);
	};

	carets.forEach((c, i) => {
		/** Where the finger is, and how far that is from the caret. */
		let finger: { x: number; y: number; dx: number; dy: number } | null = null;
		let state: 'none' | 'asked' | 'down' = 'none';
		const place = () => toDesk(finger!.x + finger!.dx, finger!.y + finger!.dy);
		const follow = () => {
			if (!finger || !ends) return;
			const at = place();
			put(i, { ...at, height: ends[i].height });
			if (state === 'down') app.send(cmd.move(at.x, at.y));
		};
		function done() {
			if (!finger) return;
			const x = finger.x + finger.dx;
			const y = finger.y + finger.dy;
			follow();
			app.send(cmd.letGo);
			state = 'none';
			finger = null;
			question(ends![i === 0 ? 1 : 0], x, y, true);
		}
		c.addEventListener('pointerdown', (e) => {
			e.preventDefault();
			if (!ends || state !== 'none') return;
			c.setPointerCapture(e.pointerId);
			const at = toPage(ends[i]);
			finger = {
				x: e.clientX,
				y: e.clientY,
				dx: at.x - e.clientX,
				dy: at.y - e.clientY,
			};
			menu.hidden = true;
			state = 'asked';
			const other = i === 0 ? 1 : 0;
			// Just inside the selection, which rounds to its very ends. Zutty doesn't round,
			// and leaves out the letter where the selection ends.
			const inside = (n: 0 | 1) => ({
				x: ends![n].x + (n === 0 || mods.length > 1 ? 1 : -1),
				y: ends![n].y,
			});
			ask(
				(n) => cmd.grip(n, inside(other), inside(i as 0 | 1), base === other),
				(on) => {
					if (!on) {
						state = 'none';
						finger = null;
						show();
						return;
					}
					base = other;
					const lifted = state === 'none';
					state = 'down';
					if (lifted) done();
					else follow();
				}
			);
		});
		c.addEventListener('pointermove', (e) => {
			if (!finger || state === 'none') return;
			finger.x = e.clientX;
			finger.y = e.clientY;
			follow();
		});
		const up = () => {
			if (state === 'down') done();
			// The answer finds that the finger is gone.
			else if (state === 'asked') state = 'none';
		};
		c.addEventListener('pointerup', up);
		c.addEventListener('pointercancel', up);
	});

	return {
		/** From each hello: whether the server can do this. */
		setup(on: boolean) {
			can = on && !app.readOnly;
			hide();
		},
		/** A second tap follows, which may select a word. */
		begin() {
			if (can) app.send(cmd.unselected);
		},
		/** A finger rests where the pointer is: over text the server selects the word there
		 * and keeps the button down. */
		hold(answer: (on: boolean) => void) {
			if (can) ask(cmd.hold, answer);
			else answer(false);
		},
		pressed(n: number, on: boolean) {
			if (press?.n === n) {
				const { answer } = press;
				press = null;
				answer(on);
			} else if (on) app.send(cmd.letGo);
		},
		/** A drag, double tap or long press between these places ended, in CSS pixels. */
		ended(from: Point, x: number, y: number, held: boolean) {
			if (!can) return;
			base = null;
			ends = null;
			question(toDesk(from.x, from.y), x, y, held);
		},
		answer(m: Selected) {
			if (m.n !== asked.n || !(m.on || asked.held)) return;
			if (m.on) mods = m.terminal ? ['ctrl', 'shift'] : ['ctrl'];
			const old = ends;
			if (m.on || !ends) ends = m.ends;
			if (old && ends && base !== null) {
				// The end that stayed is the same place, though it may be the other one now.
				const o = old[base];
				const off = ends.map(
					(e) => Math.abs(e.x - o.x) + 9 * Math.abs(e.y - o.y)
				);
				base = off[0] <= off[1] ? 0 : 1;
			}
			show();
			if (!ends) for (const c of carets) c.hidden = true;
		},
	};
}
