// Pulling a page down at its top reloads it, as in a phone's browser. Whether the page is
// at its top the server tells from the picture (src/gesture.rs), after the finger has
// moved some way; from then on a circle follows the finger.
import { cmd } from '../protocol';
import type { App } from './app';

/** Pulled this far (CSS px): ask; and reload when let go. */
const ASK_PX = 60;
const RELOAD_PX = 150;

export function setupPull(app: App) {
	const mark = document.createElement('div');
	mark.id = 'pull';
	mark.hidden = true;
	mark.textContent = '↻';
	document.body.append(mark);
	let state: 'off' | 'began' | 'asked' | 'top' = 'off';
	let far = 0;

	function draw() {
		if (state !== 'top') return;
		const part = Math.min(1, far / RELOAD_PX);
		mark.hidden = false;
		mark.classList.toggle('ready', part === 1);
		mark.style.transform = `translate(-50%, ${part * 72}px) rotate(${part * 270}deg)`;
		mark.style.opacity = `${0.3 + part * 0.7}`;
	}
	function stop() {
		state = 'off';
		mark.hidden = true;
		mark.classList.remove('going');
	}

	return {
		/** A finger starts moving down; before anything scrolls. */
		begin() {
			// A zoomed-in view moves itself first.
			if (app.readOnly || app.surface.style.transform) return;
			stop();
			state = 'began';
			far = 0;
			app.send(cmd.pull(0));
		},
		/** It is `px` below where it started. */
		move(px: number) {
			far = Math.max(0, px);
			if (state === 'began' && far > ASK_PX) {
				state = 'asked';
				app.send(cmd.pull(1));
			}
			draw();
		},
		answer(top: boolean) {
			if (state !== 'asked') return;
			state = top ? 'top' : 'off';
			draw();
		},
		/** The finger was lifted; says whether that reloads the page. */
		end() {
			const go = state === 'top' && far >= RELOAD_PX;
			if (!go) {
				stop();
				return false;
			}
			app.send(cmd.pull(2));
			state = 'off';
			mark.classList.add('going');
			setTimeout(stop, 900);
			return true;
		},
		stop,
	};
}
