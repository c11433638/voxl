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
	url: string;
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
const here = (page: Page) => new URL('./', page.url).href === HOME;
const room = /\/w\/([2-8])\/$/.exec(HOME)?.[1];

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
	for (const p of pages.filter(here)) p.postMessage('new page');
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
	if (note.tag) options.tag = HOME + note.tag;
	if (room) note.title = '工作区 ' + room + ' · ' + note.title;
	// Phones take the permission away if a push shows nothing.
	e.waitUntil(sw.registration.showNotification(note.title, options));
});

async function open(terminal?: string) {
	const pages = await sw.clients.matchAll({
		type: 'window',
		includeUncontrolled: true,
	});
	const page = pages.find(here);
	if (page) {
		await page.focus();
		// eslint-disable-next-line unicorn/require-post-message-target-origin -- ServiceWorker Client
		if (terminal) page.postMessage('terminal:' + terminal);
	} else {
		const url = new URL(HOME);
		if (!room) url.searchParams.set('workspace', '1');
		if (terminal) url.hash = 'terminal-' + terminal;
		await sw.clients.openWindow(url.href);
	}
}
sw.addEventListener('notificationclick', (e: ClickEvent) => {
	e.notification.close();
	const from: unknown = e.notification.data;
	const terminal = e.notification.data?.terminal;
	if (Number.isInteger(terminal) && terminal >= 1 && terminal <= 6) {
		const id = e.notification.data.id;
		e.waitUntil(
			open(
				String(terminal) +
					(typeof id === 'string' && /^[0-9]+-[0-9]+-\$[0-9]+$/.test(id)
						? ':' + id
						: '')
			)
		);
		return;
	}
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
