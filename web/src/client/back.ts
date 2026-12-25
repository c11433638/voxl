// Going back as on an iPhone, while the page runs as an app: a swipe from the left edge
// of the screen (touch.ts) closes what is open over the desktop, else presses the mouse's
// back button there, which browsers and file managers know.
import { cmd } from '../protocol';
import type { App } from './app';
import { installed } from './app';
import { EDGE } from './touch';

const BACK_BUTTON = 8;
const FORWARD_BUTTON = 9;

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
