// Going back as on an iPhone, while the page runs as an app: a swipe from the left edge
// of the screen (touch.ts) closes what is open over the desktop, else presses the mouse's
// back button there, which browsers and file managers know.
import { cmd } from '../protocol';
import type { App } from './app';
import { installed } from './app';
import { AXIS_RATIO, BACK_PX, EDGE } from './touch';

const BACK_BUTTON = 8;
const FORWARD_BUTTON = 9;
/** What lies over the desktop and gets the touches in its place. */
const PANELS = '#home, #files, #settings, #logins';

/** `closers` each close something and say whether it was open, topmost first. */
export function setupBack(app: App, closers: (() => boolean)[]) {
	if (installed) {
		// Keeps Safari's own gesture from going back to the login page instead.
		window.addEventListener(
			'touchstart',
			(e) => {
				const t = e.target as Element;
				const x = e.touches[0].clientX;
				if (
					(t === app.surface || t.id === 'pad') &&
					(x < EDGE || x > window.innerWidth - EDGE)
				)
					e.preventDefault();
			},
			{ passive: false }
		);
		let from: Touch | null = null;
		window.addEventListener(
			'touchstart',
			(e) => {
				const t = e.target as Element;
				const first = e.touches[0];
				from =
					e.touches.length === 1 && first.clientX < EDGE && t.closest(PANELS)
						? first
						: null;
				// Safari's gesture again.
				if (from && !t.closest('button, a, input, select, label'))
					e.preventDefault();
			},
			{ passive: false }
		);
		window.addEventListener('touchend', (e) => {
			if (!from) return;
			const dx = e.changedTouches[0].clientX - from.clientX;
			const dy = e.changedTouches[0].clientY - from.clientY;
			from = null;
			if (dx > BACK_PX && dx > AXIS_RATIO * Math.abs(dy))
				closers.some((close) => close());
		});
	}
	const press = (button: number) => {
		if (!app.desk.w) return;
		app.send(cmd.button(button, true));
		app.send(cmd.button(button, false));
	};
	return {
		back() {
			if (!closers.some((close) => close())) press(BACK_BUTTON);
		},
		/** The same from the right edge: the mouse's other button. */
		forward: () => press(FORWARD_BUTTON),
	};
}
