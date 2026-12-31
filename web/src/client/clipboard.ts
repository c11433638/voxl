// Clipboard from the desktop to the browser. Browsers only allow clipboard writes
// while the page has focus, so a pending write waits for the next interaction.
import { cmd } from '../protocol';
import type { App } from './app';

/** The desktop has this long to answer a copy. */
const COPY_MS = 3000;
/** Text from here that the desktop reports so soon is an echo, not a copy made there. */
const ECHO_MS = 3000;

export function createClipboard(app: App) {
	/** The desktop's text, as far as it is known here. */
	let last: string | null = null;
	/** When text from here last went to the desktop. */
	let brought = -Infinity;
	const echo = (text: string) =>
		text === last && performance.now() - brought < ECHO_MS;
	/** Waits for the next text from the desktop. */
	let waiting: ((text: string) => void) | null = null;
	let pending: string | Blob | Record<string, Blob> | null = null;

	function flush() {
		if (
			pending === null ||
			!navigator.clipboard ||
			document.hidden ||
			!document.hasFocus()
		)
			return;
		void write(pending);
	}
	async function write(c: string | Blob | Record<string, Blob>) {
		try {
			if (typeof c === 'string') await navigator.clipboard.writeText(c);
			else if (typeof ClipboardItem !== 'undefined')
				await navigator.clipboard.write([
					new ClipboardItem(c instanceof Blob ? { 'image/png': c } : c),
				]);
			else return;
			if (pending === c) pending = null;
		} catch {
			// Not allowed right now (no focus); retried on the next interaction.
		}
	}
	/** The user pasted this text here (null: something else), so it isn't echoed back when
	 * the desktop reports it. */
	function noteLocal(text: string | null) {
		last = text;
		brought = performance.now();
		// Newer than what still waited to be written here.
		pending = null;
	}
	window.addEventListener('blur', () => {
		pending = null;
	});
	window.addEventListener('focus', () => {
		pending = null;
	});

	return {
		flush,
		/** In a tap on "copy": iPhones let a page write to the clipboard only then, but the
		 * text may follow. */
		expect() {
			if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write)
				return;
			const text = new Promise<Blob>((resolve, reject) => {
				waiting = (t) => resolve(new Blob([t], { type: 'text/plain' }));
				setTimeout(() => {
					// Nothing new: what the desktop had already, copied again.
					if (last) waiting?.(last);
					else reject(new Error('nothing was copied'));
				}, COPY_MS);
			});
			// Without a handler of its own it would count as an error nobody caught.
			text.catch(() => {});
			try {
				navigator.clipboard
					.write([new ClipboardItem({ 'text/plain': text })])
					.catch(() => {});
			} catch {
				// Some take no promises; the text is written at the next tap then.
			}
		},
		/** In a tap on "paste": puts this device's text on the desktop's clipboard. */
		async bring() {
			try {
				const text = await navigator.clipboard.readText();
				if (!text || text === last) return;
				noteLocal(text);
				app.send(cmd.clipboard(text));
			} catch {
				// Not allowed: what the desktop has is pasted.
			}
		},
		onRemoteText(text: string) {
			waiting?.(text);
			waiting = null;
			if (echo(text)) return;
			last = text;
			brought = -Infinity;
			pending = text;
			flush();
		},
		/** Clipboard image message: type byte, then PNG. */
		onRemoteImage(buf: ArrayBuffer) {
			last = null;
			pending = new Blob([new Uint8Array(buf, 1)], { type: 'image/png' });
			flush();
		},
		/** Rich text, with its plain version for places that take no HTML. */
		onRemoteHtml(html: string, plain: string | null) {
			const text =
				plain ??
				new DOMParser().parseFromString(html, 'text/html').body.textContent ??
				'';
			waiting?.(text);
			waiting = null;
			if (text && echo(text)) return;
			last = text;
			brought = -Infinity;
			pending = {
				'text/html': new Blob([html], { type: 'text/html' }),
				'text/plain': new Blob([text], { type: 'text/plain' }),
			};
			flush();
		},
		noteLocal,
	};
}

export type Clipboard = ReturnType<typeof createClipboard>;
