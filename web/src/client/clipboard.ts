// Clipboard from the desktop to the browser. Browsers only allow clipboard writes
// while the page has focus, so a pending write waits for the next interaction.
import { cmd } from '../protocol';
import type { App } from './app';

/** The desktop has this long to answer a copy. */
const COPY_MS = 3000;

export function createClipboard(app: App) {
	let last: string | null = null;
	/** Waits for the next text from the desktop. */
	let waiting: ((text: string) => void) | null = null;
	let pending: string | Blob | Record<string, Blob> | null = null;

	function flush() {
		if (
			pending === null ||
			!navigator.clipboard ||
			(app.inIframe && !document.hasFocus())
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
	window.addEventListener('focus', flush);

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
				last = text;
				app.send(cmd.clipboard(text));
			} catch {
				// Not allowed: what the desktop has is pasted.
			}
		},
		onRemoteText(text: string) {
			waiting?.(text);
			waiting = null;
			if (text === last) return;
			last = text;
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
			if (text && text === last) return;
			last = text;
			pending = {
				'text/html': new Blob([html], { type: 'text/html' }),
				'text/plain': new Blob([text], { type: 'text/plain' }),
			};
			flush();
		},
		/** Text the user pasted locally, so it isn't echoed back when the desktop reports it. */
		noteLocal(text: string) {
			last = text;
		},
	};
}

export type Clipboard = ReturnType<typeof createClipboard>;
