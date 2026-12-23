// The connection's life beyond the socket: disconnecting on request or after a while in
// the background, and signing this browser out.
import type { App } from './app';
import { installed } from './app';

const BACKGROUND_MS = 5 * 60 * 1000;

export type Session = ReturnType<typeof createSession>;

export function createSession(app: App) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let state: 'on' | 'background' | 'off' = 'on';
	const over = document.createElement('div');
	over.id = 'paused';
	over.hidden = true;
	const text = document.createElement('p');
	text.textContent = '已断开。远端桌面仍在运行。';
	const again = document.createElement('button');
	again.type = 'button';
	again.textContent = '重新连接';
	again.addEventListener('click', connect);
	over.append(text, again);
	document.body.append(over);

	function connect() {
		state = 'on';
		over.hidden = true;
		app.post({ t: 'connect', on: true });
	}
	function disconnect() {
		clearTimeout(timer);
		state = 'off';
		app.post({ t: 'connect', on: false });
		over.hidden = false;
		again.focus();
	}
	function watch() {
		clearTimeout(timer);
		if (!document.hidden) {
			if (state === 'background') connect();
			return;
		}
		if (state !== 'on') return;
		timer = setTimeout(() => {
			if (!document.hidden) return;
			state = 'background';
			app.post({ t: 'connect', on: false });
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
		disconnect,
		/** Signed out elsewhere, or the week is over: the page itself shows the login. */
		async checkLogin() {
			if (state !== 'on') return;
			const r = await fetch(`stats${location.search}`, {
				cache: 'no-store',
			}).catch(() => null);
			if (r?.status === 401) location.reload();
		},
		async forget() {
			const r = await fetch('logout', { method: 'POST' }).catch(() => null);
			// Without a sign-in link's password, which would sign in again.
			if (r?.ok) location.replace(location.pathname);
			return !!r?.ok;
		},
	};
}
