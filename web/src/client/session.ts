// The connection's life beyond the socket: disconnecting on request, after a while in the
// background or for another page, and signing this browser out.
import type { App } from './app';
import { installed } from './app';
import { dropPage } from './kept';
import { dropPasses } from './routes';

const BACKGROUND_MS = 5 * 60 * 1000;

export type Session = ReturnType<typeof createSession>;

export function createSession(app: App) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let state: 'on' | 'background' | 'off' = 'on';
	const over = document.createElement('div');
	over.id = 'paused';
	over.hidden = true;
	const text = document.createElement('p');
	const again = document.createElement('button');
	again.type = 'button';
	again.textContent = '重新连接';
	again.addEventListener('click', connect);
	over.append(text, again);
	document.body.append(over);

	// In one browser only the page in front stays connected: a second one would take half
	// the network and slow down the picture of both.
	let shared = false;
	const pages = new BroadcastChannel(`voxl ${location.pathname}`);
	const claim = () => {
		if (shared || app.inIframe || document.hidden) return;
		// eslint-disable-next-line unicorn/require-post-message-target-origin -- not a window
		pages.postMessage('mine');
	};
	pages.addEventListener('message', () => {
		if (shared || app.inIframe || state !== 'on') return;
		if (document.hidden) leave();
		else disconnect('已在另一个窗口打开。');
	});

	/** Until the page is looked at again. */
	function leave() {
		clearTimeout(timer);
		state = 'background';
		app.post({ t: 'connect', on: false });
	}
	function connect() {
		claim();
		state = 'on';
		over.hidden = true;
		app.post({ t: 'connect', on: true });
	}
	function disconnect(why = '已断开。远端桌面仍在运行。') {
		clearTimeout(timer);
		state = 'off';
		app.post({ t: 'connect', on: false });
		text.textContent = why;
		over.hidden = false;
		again.focus();
	}
	function watch() {
		clearTimeout(timer);
		if (!document.hidden) {
			if (state === 'background') connect();
			else if (state === 'on') claim();
			return;
		}
		if (state !== 'on') return;
		timer = setTimeout(() => {
			if (document.hidden) leave();
		}, BACKGROUND_MS);
	}
	document.addEventListener('visibilitychange', watch);
	watch();

	window.addEventListener(
		'keydown',
		(e) => {
			if (e.code !== 'KeyD' || !e.ctrlKey || !e.altKey || !e.shiftKey) return;
			if (e.metaKey || e.repeat || state !== 'on') return;
			e.preventDefault();
			e.stopImmediatePropagation();
			disconnect();
		},
		true
	);

	// Installed on the home screen, this device stays signed in: each start renews it.
	if (installed && !app.inIframe)
		void fetch('trust', { method: 'POST' }).catch(() => {});

	return {
		shared: (on: boolean) => {
			shared = on;
		},
		disconnect: () => disconnect(),
		/** Signed out elsewhere, or the week is over: the page itself shows the login. */
		async checkLogin() {
			if (state !== 'on') return;
			const r = await fetch(`stats${location.search}`, {
				cache: 'no-store',
			}).catch(() => null);
			if (r?.status !== 401) return;
			dropPasses();
			await dropPage();
			location.reload();
		},
		async forget() {
			const r = await fetch('logout', { method: 'POST' }).catch(() => null);
			if (!r?.ok) return false;
			dropPasses();
			await dropPage();
			// Without a sign-in link's password, which would sign in again.
			location.replace(location.pathname);
			return true;
		},
	};
}
