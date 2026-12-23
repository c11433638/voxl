// Clipboard from the desktop to the browser. Browsers only allow clipboard writes
// while the page has focus, so a pending write waits for the next interaction.
import type { App } from './app';

export function createClipboard(app: App) {
	let last: string | null = null;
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
		onRemoteText(text: string) {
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
