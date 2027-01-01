import { projects } from './projects';
import { composer, terminalWindow } from './terminal-tools';
import { el, withVersion, type App } from './app';
import { button } from './local';
import { workspace } from './workspaces';
import { notice } from './notice';

interface Entry {
	slot: number;
	id: string;
	name: string;
	program: string;
	project: string;
	activity: string;
	busy: boolean;
	result: [number, number] | null;
}
function terminalTitle(item: Entry) {
	return item.name || [item.program, item.project].filter(Boolean).join(' · ');
}
interface Term {
	cols: number;
	rows: number;
	open(node: HTMLElement): void;
	focus(): void;
	reset(): void;
	dispose(): void;
	write(d: Uint8Array): void;
	loadAddon(addon: unknown): void;
	onData(send: (s: string) => void): void;
	onResize(resize: () => void): void;
	getSelection(): string;
	paste(text: string): void;
	buffer: {
		active: {
			baseY: number;
			viewportY: number;
			cursorY: number;
			getLine(
				y: number
			): { translateToString(trim: boolean): string } | undefined;
		};
	};
}
interface Library {
	Terminal: new (opts: object) => Term;
	FitAddon: new () => { fit(): void };
	SearchAddon: new () => { findNext(s: string): boolean };
}
let loading: Promise<Library> | undefined;
function load() {
	return (loading ??= new Promise<Library>((resolve, reject) => {
		const script = document.createElement('script');
		script.src = withVersion('terminal.js');
		script.addEventListener('load', () =>
			resolve((window as unknown as { voxlTerm: Library }).voxlTerm)
		);
		script.addEventListener('error', () => {
			loading = undefined;
			reject(new Error('terminal.js'));
		});
		document.head.append(script);
	}));
}

// Receive committed text directly from the platform IME. The terminal
// renderer's own helper must not process these events a second time.
function phoneInput(
	send: (text: string) => void,
	paste: (text: string) => void
) {
	const input = document.createElement('textarea');
	input.className = 'term-ime';
	input.ariaLabel = '终端输入';
	input.tabIndex = -1;
	input.rows = 1;
	input.autocomplete = 'off';
	input.autocapitalize = 'off';
	input.spellcheck = false;
	input.setAttribute('autocorrect', 'off');
	input.enterKeyHint = 'enter';
	// A nonempty field lets soft keyboards report Backspace at the prompt.
	const marker = '\u200b';
	const reset = () => {
		input.value = marker;
		input.setSelectionRange(1, 1);
	};
	let composing = false;
	let commit: ReturnType<typeof setTimeout> | undefined;
	function finish() {
		clearTimeout(commit);
		commit = undefined;
		const text = input.value.replace(/^\u200b/, '');
		if (text) send(text.replace(/\r?\n/g, '\r'));
		reset();
	}
	input.addEventListener('focus', reset);
	input.addEventListener('compositionstart', () => {
		if (commit) finish();
		composing = true;
	});
	input.addEventListener('compositionend', (e) => {
		composing = false;
		// Safari and Android disagree on whether the final input event
		// precedes compositionend. Consume the committed value only once.
		const value = e.data;
		commit = setTimeout(() => {
			if (value && (!input.value || input.value === marker))
				input.value = value;
			finish();
		}, 0);
	});
	// Send a direct Latin keystroke before layout or autocorrection. IMEs
	// keep the editable buffer until they commit a candidate.
	input.addEventListener('beforeinput', (e) => {
		const ev = e as InputEvent;
		if (
			!composing &&
			!commit &&
			!ev.isComposing &&
			e.cancelable &&
			ev.inputType === 'insertText' &&
			ev.data &&
			/^[ -~]$/.test(ev.data)
		) {
			e.preventDefault();
			send(ev.data);
		}
	});
	input.addEventListener('input', (e) => {
		const ev = e as InputEvent;
		if (composing || ev.isComposing) return;
		if (ev.inputType === 'deleteContentBackward') {
			send('\x7f');
			reset();
		} else if (ev.inputType === 'deleteContentForward') {
			send('\x1b[3~');
			reset();
		} else finish();
	});
	input.addEventListener('keydown', (e) => {
		if (composing || e.isComposing || e.keyCode === 229) return;
		if (e.ctrlKey && e.key.toLowerCase() === 'v') return;
		if (commit) finish();
		const keys: Record<string, string> = {
			Enter: '\r',
			Backspace: '\x7f',
			Tab: '\t',
			Escape: '\x1b',
			ArrowUp: '\x1b[A',
			ArrowDown: '\x1b[B',
			ArrowRight: '\x1b[C',
			ArrowLeft: '\x1b[D',
			PageUp: '\x1b[5~',
			PageDown: '\x1b[6~',
		};
		const key =
			keys[e.key] ??
			(e.ctrlKey && /^[a-z]$/i.test(e.key)
				? String.fromCharCode(e.key.toUpperCase().charCodeAt(0) - 64)
				: '');
		if (key) {
			e.preventDefault();
			send(key);
		}
	});
	input.addEventListener('paste', (e) => {
		if (!e.clipboardData) return;
		e.preventDefault();
		paste(e.clipboardData.getData('text/plain'));
	});
	return input;
}

export function setupTerminal(
	app: Pick<App, 'desk' | 'waits'>,
	page: string,
	standalone = false
) {
	const trigger = el<HTMLButtonElement>('terminal-btn');
	const mobile = matchMedia('(pointer: coarse)').matches;
	const vk = (
		navigator as Navigator & {
			virtualKeyboard?: EventTarget & { boundingRect: DOMRect };
		}
	).virtualKeyboard;
	// Warm the bundle on intent, before the user picks the terminal.
	const warm = () => {
		if (!trigger.hidden) void load().catch(() => {});
	};
	trigger.addEventListener('pointerenter', warm);
	trigger.addEventListener('pointerdown', warm);
	el('home-ball').addEventListener('pointerdown', warm);
	const base = new URL(workspace === 1 ? './' : '../../', location.href);
	const key = 'voxl-term:' + base.pathname;
	const d = document.createElement('dialog');
	d.id = 'native-terminal';
	const nav = document.createElement('header');
	const tabs = document.createElement('nav');
	const stage = document.createElement('section');
	const bar = document.createElement('footer');
	const status = document.createElement('span');
	status.setAttribute('role', 'status');
	const search = document.createElement('input');
	search.placeholder = '搜索';
	search.ariaLabel = '搜索终端';
	const auto = document.createElement('input');
	auto.type = 'checkbox';
	const label = document.createElement('label');
	label.append(auto, '自动提醒');
	label.title =
		'本页连接期间，离开终端后提醒长任务完成、失败和可能需要确认的提示';
	const slots = new Map<number, ReturnType<typeof create>>();
	let uploadRoot: string | null = null;
	const editor = composer(
		d,
		() => slots.get(current),
		status,
		() => uploadRoot
	);
	const floating = terminalWindow(d, key);
	let current = 1,
		restore = false;
	try {
		auto.checked = localStorage.getItem(key + 'notify') === '1';
		restore = sessionStorage.getItem(key + 'open') === '1';
		current =
			Number(sessionStorage.getItem(key) ?? localStorage.getItem(key)) || 1;
	} catch {}
	const notification = /^#terminal-([1-6])(?::([0-9]+-[0-9]+-\$[0-9]+))?$/.exec(
		location.hash
	);
	if (notification) {
		current = Number(notification[1]);
		restore = true;
		history.replaceState(
			history.state,
			'',
			location.pathname + location.search
		);
	}
	if (!Number.isInteger(current) || current < 1 || current > 6) current = 1;
	function remember() {
		try {
			localStorage.setItem(key, String(current));
			sessionStorage.setItem(key, String(current));
			sessionStorage.setItem(key + 'open', d.open ? '1' : '0');
		} catch {}
	}
	function report(n: number, what: string) {
		const tab = slots.get(n);
		const item = items.find((e) => e.slot === n);
		if (!item) return;
		if (tab) tab.state.textContent = what;
		if (current === n) status.textContent = what;
		if (
			!auto.checked ||
			(current === n && d.open && document.hasFocus() && !document.hidden)
		)
			return;
		buttons.get(item.id)?.classList.add('unread');
		trigger.classList.add('unread');
		const message = '终端 ' + n + ' · ' + what;
		if (!document.hidden && !d.open) notice(message);
		if (!('Notification' in window) || Notification.permission !== 'granted')
			return;
		try {
			const note = new Notification('Voxl', { body: message, tag: key + n });
			note.addEventListener('click', () => {
				window.focus();
				void show(n, { id: item.id });
				note.close();
			});
		} catch {
			void navigator.serviceWorker
				?.register('sw.js')
				.then((reg) =>
					reg?.showNotification('Voxl', {
						body: message,
						tag: key + n,
						data: { terminal: n, id: item.id },
					})
				)
				.catch(() => {});
		}
	}
	auto.addEventListener('change', async () => {
		try {
			localStorage.setItem(key + 'notify', auto.checked ? '1' : '0');
		} catch {}
		if (
			auto.checked &&
			'Notification' in window &&
			Notification.permission === 'default'
		)
			await Notification.requestPermission();
		status.textContent = auto.checked
			? '离开终端后提醒，页面需保持连接'
			: '已关闭提醒';
	});
	function create(n: number, lib: Library, id: string) {
		const btn = buttons.get(id)!;
		const state = document.createElement('span');
		const host = document.createElement('div');
		const live = document.createElement('div');
		const history = document.createElement('pre');
		history.className = 'term-history';
		live.className = 'term-live';
		host.append(live, history);
		stage.append(host);
		const term = new lib.Terminal({
			fontSize: mobile ? 14 : 15,
			fontFamily: 'ui-monospace, Menlo, Consolas, monospace',
			cursorBlink: true,
			scrollback: 6000,
			theme: {
				background: '#0d131d',
				foreground: '#e0e7f0',
				cursor: '#6edbc4',
			},
		});
		const fit = new lib.FitAddon(),
			find = new lib.SearchAddon();
		term.loadAddon(fit);
		term.loadAddon(find);
		term.open(live);
		if (mobile) {
			const field = live.querySelector('textarea');
			if (field) {
				field.readOnly = true;
				field.inputMode = 'none';
				field.tabIndex = -1;
			}
		}
		let socket: WebSocket | undefined,
			retry: ReturnType<typeof setTimeout> | undefined;
		let ending = false,
			endOnAttach = false;
		let ended = false,
			started = pending(id),
			output = 0,
			prompted = false,
			promptStart = 0,
			attempts = 0;
		// Keep tmux history above the live screen for local scrolling.
		let dirty = true,
			requested = -Infinity;
		function fetchHistory() {
			if (
				!dirty ||
				socket?.readyState !== WebSocket.OPEN ||
				host.scrollTop < -1 ||
				performance.now() - requested < 350
			)
				return;
			requested = performance.now();
			dirty = false;
			socket.send('history');
		}
		// xterm consumes wheel events even when tmux owns scrollback.
		// Route swipes and wheel deltas here before they reach the renderer.
		let paging = false,
			mode = '',
			wheelSum = 0,
			lastWheel = 0;
		let pendingScroll = 0,
			pendingAt = 0;
		let col = 1,
			wheelRow = 1,
			queued = 0,
			timer: ReturnType<typeof setTimeout> | undefined;
		function resetWheel() {
			clearTimeout(timer);
			timer = undefined;
			queued = wheelSum = 0;
		}
		function flushWheel() {
			timer = undefined;
			if (
				queued &&
				d.open &&
				!host.hidden &&
				!app.waits &&
				socket?.readyState === WebSocket.OPEN
			) {
				socket.send(
					'wheel ' +
						JSON.stringify([queued, mode === 'lines' ? 0 : col, wheelRow])
				);
			}
			queued = 0;
		}
		function wheelPosition(point: MouseEvent | Touch) {
			const rect = (
				live.querySelector('.xterm-screen') ?? live
			).getBoundingClientRect();
			col = Math.max(
				1,
				Math.min(
					term.cols,
					1 +
						Math.floor(
							((point.clientX - rect.left) * term.cols) / (rect.width || 1)
						)
				)
			);
			wheelRow = Math.max(
				1,
				Math.min(
					term.rows,
					1 +
						Math.floor(
							((point.clientY - rect.top) * term.rows) / (rect.height || 1)
						)
				)
			);
		}
		function scrollByPixels(delta: number) {
			if (paging) {
				const now = performance.now();
				if (now - lastWheel > 250 || Math.sign(delta) !== Math.sign(wheelSum))
					wheelSum = 0;
				lastWheel = now;
				wheelSum += delta;
				// Only fall back to page keys when the application has no
				// wheel or line scrolling support.
				if (mode === 'paging') {
					if (Math.abs(wheelSum) >= Math.max(240, host.clientHeight)) {
						send(wheelSum < 0 ? '\x1b[5~' : '\x1b[6~');
						wheelSum = 0;
					}
					return;
				}
				const unit = mode === 'lines' ? 20 : 60;
				const steps = Math.trunc(wheelSum / unit);
				if (!steps) return;
				wheelSum -= steps * unit;
				queued = Math.max(-12, Math.min(12, queued + steps));
				if (timer === undefined) timer = setTimeout(flushWheel, 24);
				return;
			}
			if (host.scrollHeight <= host.clientHeight && delta < 0) {
				pendingAt = performance.now();
				pendingScroll = Math.max(-host.clientHeight, pendingScroll + delta);
				fetchHistory();
				return;
			}
			host.scrollTop += delta;
		}
		host.addEventListener(
			'wheel',
			(e) => {
				if (e.ctrlKey || !e.deltaY) return;
				e.preventDefault();
				e.stopPropagation();
				fetchHistory();
				wheelPosition(e);
				// Chrome reports a wheel notch as 100 or 120 pixels, Firefox
				// typically reports three lines. Keep small trackpad deltas.
				const amount = Math.abs(e.deltaY);
				const pixels =
					e.deltaMode === 1
						? e.deltaY * 20
						: e.deltaMode === 2
							? e.deltaY * host.clientHeight
							: amount >= 80 && amount <= 125
								? Math.sign(e.deltaY) * 60
								: e.deltaY;
				scrollByPixels(pixels);
			},
			{ capture: true, passive: false }
		);
		// xterm ignores pointer events on phones. Hit-test the displayed cursor
		// row, which can move independently of the bottom of the terminal.
		function inInputRow(y: number) {
			if (!mobile || host.scrollTop < -1 || ended || ending) return false;
			const buffer = term.buffer.active;
			const index = buffer.baseY + buffer.cursorY - buffer.viewportY;
			const row = live.querySelector('.xterm-rows')?.children[index];
			if (!row) return false;
			const box = row.getBoundingClientRect();
			const pad = Math.min(6, box.height / 3);
			return box.height > 0 && y >= box.top - pad && y <= box.bottom + pad;
		}
		let tap: { x: number; y: number; time: number } | undefined;
		let finger: { y: number; time: number } | undefined;
		let velocity = 0,
			inertia = 0;
		host.addEventListener(
			'touchstart',
			(e) => {
				cancelAnimationFrame(inertia);
				velocity = 0;
				wheelSum = 0;
				const t = e.touches[0];
				finger =
					e.touches.length === 1
						? { y: t.clientY, time: e.timeStamp }
						: undefined;
				if (finger) wheelPosition(t);
				tap =
					finger && inInputRow(t.clientY)
						? { x: t.clientX, y: t.clientY, time: e.timeStamp }
						: undefined;
				fetchHistory();
			},
			{ capture: true, passive: true }
		);
		host.addEventListener(
			'touchmove',
			(e) => {
				if (!finger || e.touches.length !== 1) return;
				const t = e.touches[0];
				if (tap) {
					if (Math.hypot(t.clientX - tap.x, t.clientY - tap.y) < 8) return;
					tap = undefined;
				}
				const dy = finger.y - t.clientY;
				if (Math.abs(dy) < 2) return;
				if (e.cancelable) e.preventDefault();
				e.stopPropagation();
				velocity = Math.max(
					-55,
					Math.min(55, (dy * 16) / Math.max(8, e.timeStamp - finger.time))
				);
				finger.y = t.clientY;
				finger.time = e.timeStamp;
				scrollByPixels(dy);
			},
			{ capture: true, passive: false }
		);
		host.addEventListener('touchcancel', () => {
			tap = undefined;
			finger = undefined;
		});
		host.addEventListener(
			'touchend',
			(e) => {
				if (!finger) return;
				const start = tap;
				tap = undefined;
				const t = e.changedTouches[0];
				if (
					start &&
					current === n &&
					!e.touches.length &&
					e.timeStamp - start.time < 450 &&
					Math.hypot(t.clientX - start.x, t.clientY - start.y) < 8 &&
					inInputRow(t.clientY)
				) {
					finger = undefined;
					// Focus inside the gesture and suppress the synthetic click
					// that would otherwise move focus back to the output.
					if (e.cancelable) e.preventDefault();
					focusTerminal();
					return;
				}
				const coast = !paging && e.timeStamp - finger.time < 80;
				finger = undefined;
				function step() {
					if (!d.open || host.hidden || paging || Math.abs(velocity) < 1)
						return;
					const before = host.scrollTop;
					host.scrollTop += velocity;
					velocity *= 0.9;
					if (host.scrollTop !== before) inertia = requestAnimationFrame(step);
				}
				if (coast) inertia = requestAnimationFrame(step);
			},
			{ passive: false }
		);
		host.addEventListener(
			'scroll',
			() => {
				if (current === n) latest.hidden = host.scrollTop > -4;
			},
			{ passive: true }
		);
		function bottom() {
			pendingScroll = 0;
			cancelAnimationFrame(inertia);
			host.scrollTo({ top: 0, behavior: 'instant' });
			latest.hidden = true;
			if (dirty) changed();
		}
		let historyTimer: ReturnType<typeof setTimeout> | undefined;
		function changed() {
			dirty = true;
			if (host.hidden || !d.open) return;
			// Schedule after the last burst, not the first chunk. A timer that
			// fires during a burst would otherwise leave the pane stale.
			clearTimeout(historyTimer);
			historyTimer = setTimeout(() => {
				historyTimer = undefined;
				if (d.open && !host.hidden) fetchHistory();
			}, 380);
		}
		function info(text: string) {
			state.textContent = text;
			if (n === current) status.textContent = text;
		}
		function send(text: string) {
			if (socket?.readyState !== WebSocket.OPEN || app.waits || !app.desk.w)
				return;
			if (host.scrollTop < -1 && !text.startsWith('\x1b[')) bottom();
			if (text.includes('\r') || text.includes('\n')) {
				started = auto.checked ? Date.now() + offset : 0;
				pending(id, started);
				const b = term.buffer.active;
				promptStart = b.baseY + b.cursorY;
				prompted = false;
			}
			const bytes = new TextEncoder().encode(text);
			for (let i = 0; i < bytes.length; i += 65536)
				socket.send(bytes.subarray(i, i + 65536));
		}
		// Keep any late composition events tied to the originating session.
		const ime = mobile ? phoneInput(send, (text) => term.paste(text)) : null;
		if (ime) d.append(ime);
		term.onData(send);
		term.onResize(() => {
			if (socket?.readyState === WebSocket.OPEN)
				socket.send(JSON.stringify([term.cols, term.rows]));
		});
		let outstanding: { token: string; done: (ok: boolean) => void } | undefined;
		function receipt() {
			return new Promise<boolean>((resolve) => {
				if (socket?.readyState !== WebSocket.OPEN || outstanding || app.waits) {
					resolve(false);
					return;
				}
				const token = 'ack ' + crypto.randomUUID();
				const timeout = setTimeout(() => {
					if (outstanding?.token === token) outstanding.done(false);
				}, 10000);
				outstanding = {
					token,
					done(ok) {
						clearTimeout(timeout);
						outstanding = undefined;
						resolve(ok);
					},
				};
				socket.send(token);
			});
		}
		function stop() {
			resetWheel();
			outstanding?.done(false);
			endOnAttach = false;
			ending = false;
			clearTimeout(retry);
			clearTimeout(historyTimer);
			historyTimer = undefined;
			const old = socket;
			socket = undefined;
			old?.close();
		}
		function connect() {
			if (socket || ended || app.waits || !app.desk.w || trigger.hidden) return;
			clearTimeout(retry);
			info('正在连接…');
			const url = new URL('terminal', location.href);
			url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
			url.search = new URLSearchParams({
				page,
				standalone: String(standalone),
				slot: String(n),
				id,
				cols: String(term.cols),
				rows: String(term.rows),
			}).toString();
			const ws = (socket = new WebSocket(url));
			ws.binaryType = 'arraybuffer';
			ws.addEventListener('open', () => {
				if (socket !== ws) return;
				attempts = 0;
				term.reset();
				history.textContent = '';
				resetWheel();
				mode = '';
				paging = false;
				pendingScroll = 0;
				dirty = true;
				requested = -Infinity;
				changed();
				btn.classList.add('running');
				info('已连接');
			});
			ws.addEventListener('message', ({ data }) => {
				if (socket !== ws) return;
				if (data instanceof ArrayBuffer) {
					if (endOnAttach) {
						endOnAttach = false;
						ending = true;
						ws.send('end-session');
						return;
					}
					output = Date.now();
					const bytes = new Uint8Array(data);
					// Echoing a key does not require fetching the pane history.
					if (bytes.includes(10) || bytes.length > 128) changed();
					term.write(bytes);
					return;
				}
				if (typeof data !== 'string') return;
				if (data === outstanding?.token) {
					outstanding.done(true);
					return;
				}
				if (
					['paging', 'wheel', 'lines'].includes(data) ||
					data.startsWith('history ')
				) {
					const next = data.startsWith('history ') ? '' : data;
					if (next !== mode) resetWheel();
					mode = next;
					paging = !!mode;
					history.textContent = paging ? '' : data.slice(8);
					if (pendingScroll && d.open && !host.hidden) {
						const delta = pendingScroll;
						pendingScroll = 0;
						if (
							performance.now() - pendingAt < 800 &&
							(paging || history.textContent)
						)
							scrollByPixels(delta);
					}
					return;
				}
				if (data === 'end-failed') {
					ending = false;
					info('结束失败，请重试');
					return;
				}
				if (data === 'ended' || data === 'error') {
					btn.classList.remove('running');
					socket = undefined;
					outstanding?.done(false);
					ws.close();
					ended = true;
					info(
						data === 'ended' ? '会话已结束，点 ＋ 新建' : '启动失败，点编号重试'
					);
					const finish = ending;
					if (data === 'ended')
						void refresh().then((result) => {
							if (result < 0 || !finish || !d.open || current !== n) return;
							if (items.length) void show(items[0].slot, { id: items[0].id });
							else d.close();
							return undefined;
						});
					ending = false;
					return;
				}
				if (!data.startsWith('status ')) return;
				const [code, elapsed] = data.slice(7).split(' ').map(Number);
				if (started && (code !== 0 || elapsed >= 10000))
					report(n, code ? '命令失败，退出码 ' + code : '长任务已完成');
				started = 0;
				pending(id, 0);
				prompted = false;
			});
			ws.addEventListener('close', () => {
				if (socket !== ws) return;
				endOnAttach = false;
				socket = undefined;
				outstanding?.done(false);
				if (ended) return;
				if (ending) {
					ending = false;
					ended = true;
					btn.classList.remove('running');
					info('连接已断开，点编号重新连接');
					return;
				}
				info('等待重连…');
				retry = setTimeout(
					connect,
					Math.min(10000, 800 * 2 ** Math.min(4, attempts++))
				);
			});
		}
		function check() {
			if (socket?.readyState !== WebSocket.OPEN) return;
			if (auto.checked && started) socket.send('status');
			if (!items.find((e) => e.id === id)?.busy && !started) {
				prompted = false;
				return;
			}
			if (prompted || Date.now() - output < 1800) return;
			const b = term.buffer.active;
			const line = b.baseY + b.cursorY;
			const text = [line - 2, line - 1, line, line + 1]
				.filter((i) => i >= Math.min(promptStart, line))
				.map((i) => b.getLine(i)?.translateToString(true) ?? '')
				.join(' ');
			if (
				/\[y\/n\]|\(y\/n\)|allow once|yes, proceed|do you want to|press enter to|是否继续|请确认|是否允许|等待确认/i.test(
					text
				)
			) {
				prompted = true;
				report(n, '可能需要确认输入');
			}
		}
		function activate() {
			host.hidden = false;
			fit.fit();
			latest.hidden = host.scrollTop > -4;
			if (ended) {
				ended = false;
				started = 0;
			}
			connect();
			if (!mobile) term.focus();
			fetchHistory();
		}
		return {
			host,
			ime,
			receipt,
			connected: () =>
				!app.waits &&
				!!app.desk.w &&
				socket?.readyState === WebSocket.OPEN &&
				!ending,
			id,
			waiting: () => prompted,
			update(item: Entry) {
				if (started && item.result && complete(item, item.result)) {
					started = 0;
					prompted = false;
				}
			},
			end() {
				if (socket?.readyState === WebSocket.CONNECTING) {
					endOnAttach = true;
					return;
				}
				if (socket?.readyState !== WebSocket.OPEN || ended || ending) return;
				ending = true;
				info('正在结束…');
				socket.send('end-session');
			},
			bottom,
			btn,
			state,
			term,
			find,
			fit,
			stop,
			connect,
			activate,
			check,
			send,
		};
	}
	let items: Entry[] = [];
	let offset = 0;
	const buttons = new Map<string, HTMLButtonElement>();
	const add = button('＋', () => void show(0));
	add.ariaLabel = '新建终端';
	add.title = '新建终端';
	const menu = document.createElement('dialog');
	menu.className = 'term-menu';
	d.append(menu);
	function edit(item: Entry) {
		const title = document.createElement('strong');
		title.textContent = '终端 ' + item.slot + ' ' + item.name;
		menu.replaceChildren(
			title,
			button('重命名', () => {
				menu.close();
				const name = prompt(
					'终端名称（最多 24 个字，留空自动命名）',
					item.name
				);
				if (name !== null)
					void refresh({ action: 'rename', id: item.id, name });
			}),
			button('结束终端', () => {
				menu.close();
				if (
					confirm(
						'结束终端 ' +
							item.slot +
							'？其中运行的任务会停止，其他连接也会断开。'
					)
				)
					void show(item.slot, { id: item.id, closing: true });
			}),
			button('取消', () => menu.close())
		);
		if (!menu.open) menu.showModal();
	}
	function makeTab(item: Entry) {
		const b = button(String(item.slot), () => {
			if (!menu.open) void show(item.slot, { id: item.id });
		});
		b.ariaLabel = '终端 ' + item.slot;
		const open = () => {
			const live = items.find((e) => e.id === item.id);
			if (live && !menu.open) edit(live);
		};
		b.addEventListener('contextmenu', (e) => {
			e.preventDefault();
			open();
		});
		let hold: ReturnType<typeof setTimeout> | undefined;
		b.addEventListener('pointerdown', (e) => {
			if (e.pointerType === 'touch') hold = setTimeout(open, 550);
		});
		for (const event of ['pointerup', 'pointercancel', 'pointerleave'])
			b.addEventListener(event, () => clearTimeout(hold));
		buttons.set(item.id, b);
		return b;
	}
	const overview = el<HTMLButtonElement>('terminal-overview');
	const panel = document.createElement('dialog');
	panel.id = 'terminal-tasks';
	const heading = document.createElement('strong');
	heading.textContent = '全部工作区 · 终端任务';
	const list = document.createElement('div');
	const empty = document.createElement('p');
	empty.textContent = '正在读取…';
	const newTask = button('＋ 新建终端', () => {
		panel.close();
		void show(0);
	});
	const more = button('项目', () =>
		projects(panel, key, (config) => {
			panel.close();
			void show(0, { project: config });
		})
	);
	const direct = button('纯终端 ↗', () =>
		location.assign(new URL('cli', base))
	);
	panel.append(
		heading,
		list,
		empty,
		newTask,
		more,
		...(standalone ? [] : [direct]),
		button('关闭', () => panel.close())
	);
	document.body.append(panel);
	overview.addEventListener('click', () => {
		if (app.waits || !app.desk.w) return;
		panel.showModal();
		void refresh().then((ok) => {
			if (ok < 0) {
				empty.hidden = false;
				empty.textContent = '读取失败，请重试';
			}
			return undefined;
		});
	});
	function activity(item: Entry) {
		if (item.busy)
			return (
				item.activity || (slots.get(item.slot)?.waiting() ? '待确认' : '运行中')
			);
		if (item.result?.[0]) return '失败';
		return item.result && Date.now() + offset - item.result[1] < 15000
			? '完成'
			: '就绪';
	}
	function drawTasks() {
		if (!panel.open) return;
		empty.hidden = !!items.length;
		empty.textContent = '暂无终端';
		newTask.disabled = items.length >= 6;
		for (const node of Array.from(list.children))
			if (!items.some((i) => i.id === (node as HTMLElement).dataset.id))
				node.remove();
		items.forEach((item, i) => {
			let row = list.children[i] as HTMLButtonElement | undefined;
			if (row?.dataset.id !== item.id) {
				row = button('', () => {
					panel.close();
					void show(item.slot, { id: item.id });
				});
				row.dataset.id = item.id;
				row.append(
					document.createElement('strong'),
					document.createElement('span')
				);
				list.insertBefore(row, list.children[i] ?? null);
			}
			row.firstElementChild!.textContent =
				item.slot + '  ' + terminalTitle(item);
			row.lastElementChild!.textContent = activity(item);
			row.dataset.state = activity(item);
		});
	}
	function render() {
		drawTasks();
		const nodes = items.map((item) => {
			const b = buttons.get(item.id) ?? makeTab(item);
			const state = activity(item);
			const text =
				item.slot +
				' ' +
				terminalTitle(item) +
				(state === '就绪' ? '' : ' · ' + state);
			if (b.textContent !== text) b.textContent = text;
			b.dataset.state = state;
			b.title = state + ' · 长按或右键管理';
			b.setAttribute('aria-pressed', String(item.slot === current));
			return b;
		});
		if (items.length < 6) nodes.push(add);
		if (
			nodes.length !== tabs.children.length ||
			nodes.some((b, i) => tabs.children[i] !== b)
		)
			tabs.replaceChildren(...nodes);
	}
	let polling = false,
		lastPoll = 0;
	let queue = Promise.resolve();
	function refresh(body = { action: 'list' } as Record<string, string>) {
		const result = queue
			.then(async () => {
				const response = await fetch(new URL('terminals', base), {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'X-Voxl-Terminal': '1',
					},
					body: JSON.stringify(body),
					signal: AbortSignal.timeout(8000),
				});
				if (!response.ok) throw new Error(String(response.status));
				const data: {
					items: Entry[];
					uploadRoot: string | null;
					selected: number | null;
					now: number;
				} = await response.json();
				offset = data.now - Date.now();
				items = data.items;
				uploadRoot = data.uploadRoot;
				for (const [id, b] of buttons) {
					if (items.some((e) => e.id === id)) continue;
					b.remove();
					buttons.delete(id);
					for (const [n, slot] of slots)
						if (slot.id === id) {
							slot.stop();
							slot.term.dispose();
							editor.forget(id);
							slot.ime?.remove();
							slot.host.remove();
							slots.delete(n);
							if (current === n) status.textContent = '会话已结束，点 ＋ 新建';
						}
				}
				render();
				for (const item of items) {
					const slot = slots.get(item.slot);
					if (slot) slot.update(item);
					else if (auto.checked && pending(item.id) && item.result)
						complete(item, item.result);
				}
				return data.selected ?? 0;
			})
			.catch((e) => {
				status.textContent =
					body.action === 'project'
						? '项目启动失败，请检查目录和终端数量'
						: e.message === '400'
							? '名称最多 24 字，不含 # 或分号'
							: '终端列表更新失败，请重试';
				return -1;
			});
		queue = result.then(() => undefined);
		return result;
	}
	function pending(id: string, time?: number) {
		try {
			if (time === 0) sessionStorage.removeItem(key + id);
			else if (time !== undefined)
				sessionStorage.setItem(key + id, String(time));
			return Number(sessionStorage.getItem(key + id));
		} catch {
			return 0;
		}
	}
	function complete(item: Entry, [code, time]: [number, number]) {
		const start = pending(item.id);
		if (!start || time < start) return false;
		pending(item.id, 0);
		if (code || time - start >= 10000)
			report(item.slot, code ? '命令失败，退出码 ' + code : '长任务已完成');
		return true;
	}
	let revision = 0,
		creating = false;
	async function show(
		n: number,
		{
			id,
			closing,
			project,
		}: { id?: string; closing?: boolean; project?: Record<string, string> } = {}
	) {
		if (trigger.hidden || app.waits || !app.desk.w) return;
		if (!n && creating) return;
		const rev = ++revision;
		if (!d.open) {
			if (d.classList.contains('floating')) d.show();
			else d.showModal();
			resize();
		}
		status.textContent = '正在加载…';
		if (!n) creating = true;
		const selected = await refresh(
			project ?? {
				action: !n ? 'create' : id ? 'list' : 'ensure',
			}
		);
		if (!n) creating = false;
		if (rev !== revision || selected < 0 || !d.open || app.waits) return;
		// A different browser may have closed and reused this number.
		const item = id
			? items.find((e) => e.id === id && e.slot === n)
			: (items.find((e) => e.slot === (selected || n)) ??
				(selected ? undefined : items[0]));
		if (!item) {
			status.textContent = '目标会话已结束，请重新选择';
			return;
		}
		n = item.slot;
		if (current !== n) {
			editor.hide();
			slots.get(current)?.ime?.blur();
		}
		current = n;
		end.textContent = '结束 ' + n;
		remember();
		let lib: Library;
		try {
			lib = await load();
		} catch {
			status.textContent = '加载失败，请重试';
			return;
		}
		if (!d.open || rev !== revision || app.waits || !buttons.has(item.id))
			return;
		for (const slot of slots.values()) slot.host.hidden = true;
		if (!slots.has(n)) slots.set(n, create(n, lib, item.id));
		const active = slots.get(n)!;
		active.btn.classList.remove('unread');
		trigger.classList.toggle(
			'unread',
			[...buttons.values()].some((b) => b.classList.contains('unread'))
		);
		render();
		active.btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
		status.textContent = active.state.textContent;
		active.activate();
		if (closing) active.end();
	}
	let fitTimer: ReturnType<typeof setTimeout> | undefined;
	let frame = 0;
	function resize() {
		if (!d.open) return;
		if (d.classList.contains('floating')) {
			floating.layout();
			return;
		}
		const v = window.visualViewport;
		const top = v?.offsetTop ?? 0;
		const bottom = Math.min(
			top + (v?.height ?? innerHeight),
			innerHeight - (vk?.boundingRect.height ?? 0)
		);
		d.style.height = Math.max(0, bottom - top) + 'px';
		d.style.top = top + 'px';
	}
	function layout() {
		if (!frame && d.open)
			frame = requestAnimationFrame(() => {
				frame = 0;
				resize();
			});
	}
	window.visualViewport?.addEventListener('resize', layout);
	window.visualViewport?.addEventListener('scroll', layout);
	vk?.addEventListener('geometrychange', layout);
	new ResizeObserver(() => {
		// Avoid resizing the PTY for every frame of a keyboard animation.
		clearTimeout(fitTimer);
		if (d.open)
			fitTimer = setTimeout(
				() => {
					if (d.open) slots.get(current)?.fit.fit();
				},
				mobile ? 100 : 32
			);
	}).observe(stage);
	const latest = button('回到底部 ↓', () => slots.get(current)?.bottom());
	latest.hidden = true;
	latest.className = 'term-bottom';
	stage.append(latest);
	function focusTerminal() {
		const slot = slots.get(current);
		if (!slot) return;
		const ime = slot.ime;
		if (!ime) {
			slot.term.focus();
			return;
		}
		if (document.activeElement === ime) {
			if (
				(vk?.boundingRect.height ?? 0) > 0 ||
				(window.visualViewport?.height ?? innerHeight) < innerHeight - 80
			)
				return;
			ime.blur();
		}
		ime.focus({ preventScroll: true });
	}
	bar.addEventListener('mousedown', (e) => {
		if ((e.target as Element).closest('button')) e.preventDefault();
	});
	search.addEventListener('keydown', (e) => {
		if (e.key === 'Enter' && search.value)
			status.textContent = slots.get(current)?.find.findNext(search.value)
				? '已定位'
				: '未找到';
	});
	const close = button('收起', () => d.close());
	const end = button('结束 ' + current, () => {
		const slot = slots.get(current);
		if (!slot?.connected()) {
			notice('当前终端未连接');
			return;
		}
		if (
			confirm(
				'结束终端 ' + current + '？其中运行的任务会停止，其他连接也会断开。'
			)
		)
			slot.end();
	});
	end.className = 'term-end';
	nav.append(
		floating.drag,
		tabs,
		label,
		...(mobile ? [] : [floating.toggle]),
		end,
		close
	);
	const keyButton = (name: string, value: string) =>
		button(name, () => {
			const slot = slots.get(current);
			slot?.send(value);
			if (!mobile) slot?.term.focus();
		});
	bar.append(
		status,
		...(mobile ? [button('键盘', focusTerminal)] : []),
		editor.write,
		editor.image,
		search,
		button('复制', async () => {
			const selection = window.getSelection();
			const text =
				(selection?.anchorNode &&
					stage.contains(selection.anchorNode) &&
					selection.toString()) ||
				slots.get(current)?.term.getSelection();
			if (!text) {
				status.textContent = '请先选中文字';
				return;
			}
			try {
				await navigator.clipboard.writeText(text);
				status.textContent = '已复制';
			} catch {
				status.textContent = '未授权复制';
			}
		}),
		button('粘贴', async () => {
			const slot = slots.get(current);
			try {
				const text = await navigator.clipboard.readText();
				if (slot === slots.get(current) && d.open) slot?.term.paste(text);
			} catch {
				status.textContent = '请使用系统粘贴';
			}
		}),
		keyButton('PgUp', '\x1b[5~'),
		keyButton('PgDn', '\x1b[6~'),
		keyButton('Esc', '\x1b'),
		keyButton('Tab', '\t'),
		keyButton('Ctrl+C', '\x03'),
		...(mobile ? [keyButton('Shift+←', '\x1b[1;2D')] : []),
		keyButton('←', '\x1b[D'),
		keyButton('↑', '\x1b[A'),
		keyButton('↓', '\x1b[B'),
		keyButton('→', '\x1b[C')
	);
	d.append(nav, stage, editor.box, bar);
	document.body.append(d);
	d.addEventListener('cancel', (e) => e.preventDefault());
	d.addEventListener('close', () => {
		if (d.open) return;
		editor.hide();
		remember();
		if (!auto.checked) for (const slot of slots.values()) slot.stop();
	});
	d.addEventListener(
		'keydown',
		(e) => {
			if (editor.box.contains(e.target as Node)) return;
			if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
				e.preventDefault();
				search.focus();
				search.select();
			}
			if (e.target === search && e.key === 'Escape') focusTerminal();
		},
		true
	);
	trigger.addEventListener('click', () => void show(current));
	navigator.serviceWorker?.addEventListener('message', (e) => {
		if (typeof e.data !== 'string') return;
		const match = /^terminal:([1-6])(?::([0-9]+-[0-9]+-\$[0-9]+))?$/.exec(
			e.data
		);
		if (match) void show(Number(match[1]), match[2] ? { id: match[2] } : {});
	});
	setInterval(() => {
		if (
			!trigger.hidden &&
			!app.waits &&
			app.desk.w &&
			!polling &&
			Date.now() - lastPoll >=
				(document.hidden
					? 14000
					: items.some((e) => e.busy || pending(e.id))
						? 1500
						: d.open || panel.open
							? 4000
							: 12000) &&
			(d.open || panel.open || auto.checked)
		) {
			lastPoll = Date.now();
			polling = true;
			void refresh().finally(() => {
				polling = false;
			});
		}
		for (const slot of slots.values()) slot.check();
	}, 2100);
	function pause() {
		panel.close();
		for (const slot of slots.values()) slot.stop();
		if (d.open) d.close();
	}
	return {
		pause,
		setup(on: boolean, upload: boolean) {
			overview.hidden = !on;
			editor.enable(upload);
			trigger.hidden = !on;
			if (!on) {
				pause();
				return;
			}
			if (restore) {
				restore = false;
				void show(current, notification?.[2] ? { id: notification[2] } : {});
			}
			if (d.open || auto.checked)
				for (const slot of slots.values()) slot.connect();
		},
	};
}
