// "Only the device in use": while another device has the desktop, this one keeps its last
// picture, without anything new. The next click, tap or key here takes over, and does
// nothing else.
import { cmd } from '../protocol';
import type { App } from './app';

const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);

export function createTurns(app: App, changed: (waits: boolean) => void) {
	const over = document.createElement('div');
	over.id = 'waits';
	over.hidden = true;
	const text = document.createElement('p');
	over.append(text);
	document.body.append(over);
	/** The key that took over, until it is let go. */
	let taking = '';

	/** This page is in use now: it was brought to the front, or clicked while it waited. */
	const use = () => app.post({ t: 'use' });
	function take() {
		text.textContent = '正在接过来…';
		use();
	}
	// At the end of the tap, so that no part of it reaches the desktop.
	over.addEventListener('click', take);
	over.addEventListener('contextmenu', (e) => e.preventDefault());
	const key = (e: KeyboardEvent) => {
		const down = e.type === 'keydown';
		if (over.hidden && e.code !== taking) return;
		if (down && over.hidden && !e.repeat) {
			taking = '';
			return;
		}
		e.preventDefault();
		e.stopImmediatePropagation();
		if (!down) taking = '';
		else if (!e.repeat && !MODIFIERS.has(e.key)) {
			taking = e.code;
			take();
		}
	};
	window.addEventListener('keydown', key, true);
	window.addEventListener('keyup', key, true);
	window.addEventListener('focus', use);
	document.addEventListener('visibilitychange', () => {
		if (!document.hidden) use();
	});

	return {
		/** From the server, also each time the page connects. */
		wait(on: boolean) {
			if (on === app.waits) return;
			// Nothing stays pressed.
			if (on) app.send(cmd.releaseAll);
			app.waits = on;
			text.textContent = '正在另一台设备上使用，点一下在这里继续';
			over.hidden = !on;
			changed(on);
		},
	};
}
