// The service worker: shows the desktop's notifications (src/push.rs), also while the page
// is closed. It does nothing else; the page always comes from the server.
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
interface Page {
	focus(): Promise<unknown>;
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
