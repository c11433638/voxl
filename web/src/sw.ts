// The service worker: shows the desktop's notifications (src/push.rs), also while the page
// is closed, and opens the installed app with the page kept on the device (client/kept.ts).
interface Note {
	title: string;
	body: string;
	tag: string;
	/** The program it came from, if known. */
	from?: unknown;
}
// The page's types and a worker's can't be loaded together.
interface PushEvent extends Event {
	data: { json(): Note } | null;
	waitUntil(p: Promise<unknown>): void;
}
interface ClickEvent extends Event {
	notification: Notification;
	waitUntil(p: Promise<unknown>): void;
}
interface OpenEvent extends Event {
	request: Request;
	respondWith(r: Promise<Response>): void;
	waitUntil(p: Promise<unknown>): void;
}
interface Page {
	focus(): Promise<unknown>;
	postMessage(m: string): void;
}
const sw = self as unknown as {
	addEventListener(type: string, run: (e: never) => void): void;
	registration: ServiceWorkerRegistration;
	skipWaiting(): Promise<void>;
	clients: {
		matchAll(o: { type: 'window'; includeUncontrolled: true }): Promise<Page[]>;
		openWindow(url: string): Promise<unknown>;
	};
};

sw.addEventListener('install', () => void sw.skipWaiting());

/** The cache's name, as in client/kept.ts. */
const KEPT = 'page';
const HOME = new URL('./', location.href).href;

/** Asks the server whether the page is still the kept one; the next opening gets the new
 * one, and so does this one if it isn't in use yet. */
async function renew(old: Response) {
	const now = await fetch(HOME, { cache: 'no-cache' });
	if (now.status === 401) await caches.delete(KEPT);
	if (!now.ok || now.redirected) return;
	const copy = now.clone();
	const text = await now.text();
	if ((await old.text()) === text) return;
	// Signing out may have dropped it meanwhile.
	if (!(await caches.has(KEPT))) return;
	await (await caches.open(KEPT)).put(HOME, copy);
	// What a proxy on the way adds, different each time, doesn't make it a new page.
	const again = await fetch(HOME, { cache: 'no-cache' });
	if ((await again.text()) !== text) return;
	const pages = await sw.clients.matchAll({
		type: 'window',
		includeUncontrolled: true,
	});
	// eslint-disable-next-line unicorn/require-post-message-target-origin -- not a window
	for (const p of pages) p.postMessage('new page');
}
async function answer(e: OpenEvent) {
	const kept = await caches.match(HOME, { cacheName: KEPT }).catch(() => null);
	if (!kept) return fetch(e.request);
	e.waitUntil(renew(kept.clone()).catch(() => {}));
	return kept;
}
sw.addEventListener('fetch', (e: OpenEvent) => {
	const { mode, url, cache } = e.request;
	// Reloading always asks the server.
	if (mode === 'navigate' && url === HOME && cache === 'default')
		e.respondWith(answer(e));
});

sw.addEventListener('push', (e: PushEvent) => {
	let note: Note = { title: '远程桌面', body: '有新的通知', tag: '' };
	try {
		note = e.data?.json() ?? note;
	} catch {}
	const options: NotificationOptions = {
		body: note.body,
		icon: 'icon-192.png',
		data: note.from,
	};
	if (note.tag) options.tag = note.tag;
	// Phones take the permission away if a push shows nothing.
	e.waitUntil(sw.registration.showNotification(note.title, options));
});

async function open() {
	const pages = await sw.clients.matchAll({
		type: 'window',
		includeUncontrolled: true,
	});
	if (pages.length) await pages[0].focus();
	else await sw.clients.openWindow('./');
}
sw.addEventListener('notificationclick', (e: ClickEvent) => {
	e.notification.close();
	const from: unknown = e.notification.data;
	// The server brings the program's window to the front, whatever becomes of the page.
	const raise = from
		? fetch('push/open', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ from }),
			}).catch(() => {})
		: null;
	e.waitUntil(Promise.all([open(), raise]));
});
