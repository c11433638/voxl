// The page itself, kept on this device: the installed app opens with it at once, instead of
// waiting for the server, and connects meanwhile. The service worker (sw.ts) hands it out
// and replaces it when the server has another one.
import { installed } from './app';

/** The cache's name, as in sw.ts. */
const KEPT = 'page';
/** A new page only replaces the open one right after it opened, before it is in use. */
const EARLY_MS = 10_000;

const can =
	installed &&
	window === window.top &&
	'serviceWorker' in navigator &&
	'caches' in window;

/** Signed out, or the page changed: the next opening asks the server. */
export async function dropPage() {
	if (can) await caches.delete(KEPT).catch(() => {});
}

/** A unique navigation skips both the installed app shell and the HTTP cache. */
export async function hardRefresh() {
	const url = new URL(location.href);
	const nonce = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) =>
		b.toString(16).padStart(2, '0')
	).join('');
	url.search += (url.search ? '&' : '?') + '_voxl_refresh=' + nonce;
	try {
		await (await caches.open(KEPT)).delete('./');
	} catch {
		// CacheStorage can be unavailable on HTTP or in private browsing.
	}
	location.replace(url.href);
}

/** Keeps the page from now on, unless it is already. Not before the page is connected, so
 * that only one that works is kept. */
export async function keepPage() {
	if (!can) return;
	try {
		await navigator.serviceWorker.register('sw.js');
		const cache = await caches.open(KEPT);
		if (!(await cache.match('./'))) await cache.add('./');
	} catch (e) {
		console.warn('[voxl] keeping the page', e);
	}
}

if (can) {
	let used = false;
	for (const type of ['pointerdown', 'keydown'])
		window.addEventListener(type, () => (used = true), {
			capture: true,
			once: true,
		});
	navigator.serviceWorker.addEventListener('message', (e) => {
		if (e.data === 'new page' && !used && performance.now() < EARLY_MS)
			location.reload();
	});
}
