import { setupRelay } from './relay';
// Main thread: layout, input capture, cursor, clipboard, files, microphone and audio.
// Video decode/paint and the socket live in the worker (worker.ts).
import { restoreWorkspace } from './workspaces';
import { cmd } from '../protocol';
import type { FromWorker, ToWorker } from '../protocol';
import type { App } from './app';
import { el, withVersion } from './app';
import { setupAutoKeyboard } from './autokeyboard';
import { setupBack } from './back';
import { createAudio } from './audio';
import { createAwake } from './awake';
import { createClipboard } from './clipboard';
import { createCursor } from './cursor';
import { createFiles } from './files';
import { setupKeyboard } from './keyboard';
import { setupHome } from './home';
import { keepPage } from './kept';
import { createMic } from './mic';
import { setupPull } from './pull';
import { createPush } from './push';
import { setupPointer } from './pointer';
import { offerFiles } from './notice';
import { setPasteDir } from './paste';
import { prefs } from './prefs';
import { createResize } from './resize';
import { setupSelection } from './selection';
import { createRoutes } from './routes';
import { createSession } from './session';
import { setupSettings } from './settings';
import { setupSoftKeys } from './softkeys';
import { setupToolbar } from './toolbar';
import { setupUpright } from './upright';
import { createVideo } from './video';
import { setupTerminal } from './terminal';
import { createTurns } from './turns';
import { createWatch } from './watch';
import { createZoom } from './zoom';

/**
 * Commands a read-only viewer sends: acks, video and audio on/off, keyframe requests
 * and ping replies. Anything else would act on the desktop (input, clipboard,
 * microphone, resizing). The server accepts only these from read-only viewers too
 * (READ_ONLY_COMMANDS in server.rs), so a page that ignores the hello flag cannot
 * drive the desktop either; this keeps it from sending what would be dropped.
 */
const READ_ONLY_COMMANDS = new Set(['a', 'v', 'hi', 'au', 'so', 'kf', 'po']);

function blocksInput(app: App, command: string): boolean {
	return (
		(app.readOnly ||
			(app.waits && command !== cmd.mic(false)) ||
			!app.desk.w) &&
		!READ_ONLY_COMMANDS.has(command.split(',')[0])
	);
}

function main() {
	const canvas = el<HTMLCanvasElement>('screen');
	const statusEl = el('status');
	const statsEl = el('stats');
	const params = new URLSearchParams(location.search);
	window.fps = 0;
	window.voxlStats = {};

	// Browsers only offer WebCodecs on HTTPS pages and localhost, so a page opened over
	// plain HTTP from another machine can't decode the stream whatever the browser.
	if (!window.isSecureContext) {
		statusEl.textContent =
			'需要用 HTTPS 或 localhost 打开:浏览器只在安全页面上解码视频。请改用 HTTPS 地址,或转发端口后打开 localhost。';
		return;
	}
	if (!('VideoDecoder' in window) || !canvas.transferControlToOffscreen) {
		statusEl.textContent =
			'这个浏览器不支持 WebCodecs/OffscreenCanvas,请更新或换一个浏览器。';
		return;
	}

	const wsUrl = new URL('ws', location.href);
	wsUrl.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
	wsUrl.search = location.search;
	// Both of the page's connections (worker.ts) carry it, so the server knows them as one.
	wsUrl.searchParams.set('page', Math.random().toString(36).slice(2));
	const worker = new Worker(withVersion('worker.js' + location.search));
	const post = (m: ToWorker, transfer: Transferable[] = []) =>
		worker.postMessage(m, transfer);
	const app: App = {
		worker,
		post,
		send: (d) => {
			if (!blocksInput(app, d)) post({ t: 'send', d });
		},
		sendBin: (type, bytes) => {
			// The server drops every binary message from read-only viewers.
			if (app.readOnly || app.waits || !app.desk.w) return;
			const msg = new Uint8Array(bytes.byteLength + 1);
			msg[0] = type;
			msg.set(bytes, 1);
			post({ t: 'sendBin', d: msg.buffer }, [msg.buffer]);
		},
		surface: el('surface'),
		kbd: el<HTMLTextAreaElement>('kbd'),
		tools: el('tools'),
		isMac: /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent),
		remoteMac: false,
		readOnly: false,
		waits: false,
		inIframe: window !== window.top,
		desk: { w: 0, h: 0 },
		view: { scale: 1 },
	};

	const cursor = createCursor(app);
	const zoom = createZoom(app);
	const useVideo =
		params.get('present') !== 'canvas' &&
		typeof MediaStreamTrackGenerator !== 'undefined';
	const video = createVideo(app, canvas, useVideo, () => {
		cursor.apply();
		zoom.fit();
	});
	const clipboard = createClipboard(app);
	const relay = setupRelay();
	const audio = createAudio(app);
	// Browsers only allow audio and clipboard writes after a user gesture.
	const onInteract = () => {
		audio.start();
		clipboard.flush();
	};
	const pull = setupPull(app);
	const pointer = setupPointer(app, zoom, onInteract, {
		back: () => swipes.back(),
		forward: () => swipes.forward(),
		tapped: (x, y) => {
			autoKeyboard.tapped(x, y);
			files.checkChooser();
		},
		selecting: () => selection.begin(),
		hold: (answer) => selection.hold(answer),
		selected: (from, x, y, held) => selection.ended(from, x, y, held),
		pull,
	});
	const keyboard = setupKeyboard(app, clipboard, onInteract);
	const session = createSession(app);
	const routes = createRoutes(post);
	const resize = createResize(app);
	if (resize.isPhone) setupUpright(app);
	const push = createPush();
	const settings = setupSettings(app, keyboard, session, resize, push, routes);
	const hideKeyboard = setupSoftKeys(app, keyboard, pointer.depth);
	const home = setupHome(app);
	const terminal = setupTerminal(app, wsUrl.searchParams.get('page')!);
	let reconnect: ReturnType<typeof setTimeout> | undefined;
	let connected = false;
	const selection = setupSelection(app, keyboard, clipboard);
	const updateDisplays = setupToolbar(app, video.layout, pointer.setTrackpad);
	const files = createFiles(app);
	const mic = createMic(app, audio);
	const awake = createAwake();
	let pictures = true;
	const watch = createWatch(app, (show, sound) => {
		pictures = show;
		updateVisibility();
		post({ t: 'audio', on: sound });
		resize.hold('player', watch.active());
	});
	const turns = createTurns(app, (waits) => {
		resize.hold('turn', waits);
		settings.windows.claim();
		settings.layer.changed();
		if (waits) {
			mic.stop();
			terminal.pause();
		}
		// Typing goes to the desktop at once; a phone would bring up its keyboard.
		else if (matchMedia('(pointer: fine)').matches) keyboard.focus();
	});
	const autoKeyboard = setupAutoKeyboard(app);
	const swipes = setupBack(app, [
		home.back,
		settings.close,
		hideKeyboard,
		files.close,
	]);

	const offscreen = canvas.transferControlToOffscreen();
	post(
		{
			t: 'init',
			canvas: offscreen,
			url: wsUrl.href,
			presentToMain: useVideo,
			routes: routes.first(),
		},
		[offscreen]
	);

	// Stop video when nobody can see it.
	let videoOn: boolean | null = null;
	let wasHere = false;
	function updateVisibility(force = false) {
		const seen =
			!document.hidden && window.innerWidth > 0 && window.innerHeight > 0;
		const on =
			pictures &&
			seen &&
			!document.querySelector('#native-terminal[open]:not(.floating)');
		const here = seen || watch.active();
		if (on !== videoOn || here !== wasHere || force) {
			videoOn = on;
			wasHere = here;
			post({ t: 'video', on, here });
		}
	}
	document.addEventListener('visibilitychange', () => {
		updateVisibility();
		if (document.hidden) app.send(cmd.releaseAll);
		else video.resume();
	});
	window.addEventListener('resize', () => {
		video.layout();
		updateVisibility();
	});
	new MutationObserver(() => {
		resize.hold(
			'terminal',
			!!document.querySelector('#native-terminal[open]:not(.floating)')
		);
		updateVisibility();
	}).observe(el('native-terminal'), {
		attributes: true,
		attributeFilter: ['open', 'class'],
	});
	updateVisibility();

	worker.addEventListener('message', (e: MessageEvent<FromWorker>) => {
		const m = e.data;
		switch (m.t) {
			case 'painted':
				settings.layer.changed();
				break;
			case 'frames':
				if (m.changed) settings.layer.changed();
				video.present(m.parts);
				break;
			case 'hello':
				app.desk.w = m.w;
				app.desk.h = m.h;
				app.remoteMac = m.os === 'macos';
				app.readOnly = !!m.readOnly;
				app.tools.classList.toggle('read-only', app.readOnly);
				video.setup(m.stripes && m.stripes.length ? m.stripes : [[0, m.h]]);
				video.layout();
				files.setup(m.files);
				setPasteDir(m.files?.upload ? m.files.dir : null);
				if (prefs.eco) app.send(cmd.eco(true));
				mic.setup(!!m.mic && !app.readOnly);
				updateDisplays(m.displays);
				resize.setup(m.resize);
				push.setup(m.push);
				home.setup(!!m.home, m.workspaces ?? 1);
				session.shared(!!m.workspaces);
				relay(!!m.relay && !app.readOnly);
				terminal.setup(!!m.terminal && !app.readOnly, !!m.files?.upload);
				watch.setup(!!m.watch, !!m.home && !!m.files?.download);
				selection.setup(!!m.home);
				settings.setReadOnly(app.readOnly);
				settings.desktop(!!m.home);
				settings.layer.changed();
				settings.setPush(!!m.push);
				settings.setSize(m.w, m.h);
				settings.setTuning(app.readOnly ? undefined : m.tuning, m.audio);
				connected = true;
				clearTimeout(reconnect);
				reconnect = undefined;
				statusEl.classList.remove('reconnecting');
				statusEl.style.display = 'none';
				void keepPage();
				break;
			case 'status':
				if (m.s === 'closed') {
					app.desk.w = 0;
					mic.closed();
					resize.closed();
					settings.layer.reset();
					settings.windows.closed();
					// Going over to another way takes a moment only.
					if (m.moving) break;
					void session.checkLogin();
					if (!reconnect)
						reconnect = setTimeout(
							() => {
								statusEl.classList.toggle('reconnecting', connected);
								statusEl.style.display = '';
								statusEl.textContent = navigator.onLine
									? '正在重新连接…'
									: '网络已断开，等待恢复…';
							},
							connected ? 650 : 0
						);
				}
				if (m.s === 'open') updateVisibility(true);
				break;
			case 'ways':
				routes.show(m);
				break;
			case 'cursor':
				cursor.set(m.buf);
				break;
			case 'clip':
				clipboard.onRemoteText(m.d);
				break;
			case 'clipHtml':
				clipboard.onRemoteHtml(m.d, m.text);
				break;
			case 'clipFiles':
				offerFiles(m.d, files.downloadCopied);
				break;
			case 'clipImage':
				clipboard.onRemoteImage(m.buf);
				break;
			case 'chooser':
				files.offerChooser(m.window, m.save);
				break;
			case 'field':
				autoKeyboard.answer(m.n, m.on, m.hint);
				break;
			case 'selected':
				selection.answer(m);
				break;
			case 'pressed':
				selection.pressed(m.n, m.on);
				break;
			case 'pull':
				pull.answer(m.on);
				break;
			case 'mic':
				if (!m.on) mic.stop();
				break;
			case 'wait':
				turns.wait(m.on);
				break;
			case 'stats':
				window.fps = Math.round(m.fps);
				window.voxlStats = m;
				awake.seen(m.fps, m.sound);
				settings.setDelay(m);
				// Also while the phone plays it instead, whose player would be silenced too.
				audio.heard(m.sound > 0 || watch.active());
				if (params.has('stats')) {
					statsEl.style.display = 'block';
					statsEl.textContent =
						`${m.transport} ${(m.transport === 'QUIC' ? m.udpRttMs : m.rttMs) || '–'} ms · FEC ${m.recovered} · NACK ${m.retries}\n` +
						`${m.fps.toFixed(1)} fps  ${(m.kbps / 1000).toFixed(2)} Mbps\n` +
						`decode ${m.decodeMs.toFixed(1)} ms  server ${m.pipeMs.toFixed(1)} ms\n${m.codec || ''} q=${m.queue} net=${m.pending}\nACK ${m.ackMs || '–'} ms · input→frame ${m.inputMs || '–'} ms`;
				}
				break;
			case 'log':
				console.warn('[voxl]', m.s);
				break;
		}
	});

	// Autoplay may be allowed (iframe allow="autoplay"); try right away.
	audio.start();
}

async function cli() {
	const page = document.createElement('main');
	page.className = 'cli-page';
	const title = document.createElement('strong');
	title.textContent = 'Voxl · 终端';
	const link = document.createElement('a');
	link.href = './';
	link.textContent = '打开远程桌面 ↗';
	const info = document.createElement('p');
	info.textContent = '正在读取终端…';
	const relay = setupRelay();
	const terminal = setupTerminal(
		{ desk: { w: 1, h: 1 }, waits: false },
		'cli',
		true
	);
	page.append(
		title,
		el('terminal-btn'),
		el('terminal-overview'),
		el('relay-btn'),
		info,
		link
	);
	for (const child of Array.from(document.body.children))
		if (child.tagName !== 'DIALOG' && child instanceof HTMLElement)
			child.hidden = true;
	document.body.append(page);
	document.body.style.background = '#0d131d';
	try {
		const response = await fetch('terminals', {
			method: 'POST',
			headers: { 'X-Voxl-Terminal': '1', 'Content-Type': 'application/json' },
			body: JSON.stringify({ action: 'list' }),
		});
		if (!response.ok) throw new Error();
		const data = await response.json();
		relay(!!data.relay);
		if (data.exclusive) {
			info.textContent = '当前仅允许正在使用的桌面控制终端，请从桌面进入。';
			return;
		}
		info.textContent = '仅连接终端，不加载桌面视频和音频。';
		terminal.setup(true, !!data.uploadRoot);
		if (!el<HTMLDialogElement>('native-terminal').open)
			el('terminal-overview').click();
	} catch {
		info.textContent = '终端不可用，请检查登录和终端设置。';
	}
}
if (location.pathname.endsWith('/cli')) void cli();
else void restoreWorkspace().then((moving) => (moving ? undefined : main()));
