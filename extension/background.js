// Connects the browser's pages with voxl on this machine, at the address in voxl.json.
const RETRY_MS = 5_000;
const ALIVE_MS = 20_000;
/** How long the pages have to tell what they play. They know that at once, but some of them
 * are asleep. */
const FIND_MS = 400;

/** One for each page and frame. */
const ports = new Set();
let socket = null;

async function connect() {
	if (socket) return;
	const { address } = await (
		await fetch(chrome.runtime.getURL('voxl.json'))
	).json();
	if (socket) return;
	const mine = (socket = new WebSocket(address));
	mine.addEventListener('open', () =>
		say({ version: chrome.runtime.getManifest().version })
	);
	mine.addEventListener('message', (e) => void heard(JSON.parse(e.data)));
	mine.addEventListener('close', () => {
		if (socket === mine) socket = null;
		setTimeout(connect, RETRY_MS);
	});
}
const say = (what) =>
	socket?.readyState === 1 && socket.send(JSON.stringify(what));

let count = 0;
/** Who waits for a page's answer, by the question's number. */
const waiting = new Map();
/** voxl's numbers for what pages go on answering: the pieces of a video. */
const streams = new Map();
/** Where the video is that voxl uses. */
let chosen = null;

function ask(port, what, stream) {
	const id = ++count;
	if (stream !== undefined) {
		// The one before ends with this.
		streams.clear();
		streams.set(id, stream);
	}
	return new Promise((done) => {
		waiting.set(id, { port, done });
		port.postMessage({ ...what, id });
	});
}

async function find(what) {
	const late = new Promise((r) => setTimeout(r, FIND_MS));
	const all = await Promise.all(
		[...ports].map(async (port) => {
			const m = await Promise.race([ask(port, what), late]);
			return { port, answer: m?.answer };
		})
	);
	const [best] = all
		.filter((a) => a.answer?.score)
		.toSorted((a, b) => b.answer.score - a.answer.score);
	chosen = best?.port ?? null;
	return { answer: best?.answer.score ?? null };
}

/** A file of another server than the page's, which might not allow the page to read it. */
async function read({ url, from, to }) {
	const headers = from === undefined ? {} : { range: `bytes=${from}-${to}` };
	// A connection may just have ended.
	const r = await fetch(url, { headers }).catch(() => fetch(url, { headers }));
	const range = /(\d+)-\d+\/(\d+)$/.exec(r.headers.get('content-range') ?? '');
	const data = new Uint8Array(await r.arrayBuffer());
	return {
		answer: {
			status: r.status,
			type: r.headers.get('content-type'),
			start: range ? Number(range[1]) : 0,
			size: range ? Number(range[2]) : data.length,
		},
		data: data.toBase64(),
	};
}

function answer(what, id) {
	if (what.what === 'find') return find(what);
	const origin = chosen?.sender.origin;
	if (
		what.what === 'read' &&
		/^https?:/.test(what.url) &&
		new URL(what.url).origin !== origin
	)
		return read(what);
	if (!ports.has(chosen)) return { error: 'the page is gone' };
	return ask(chosen, what, what.what === 'pieces' ? id : undefined);
}

async function heard({ id, ...what }) {
	try {
		say({ ...(await answer(what, id)), id });
	} catch (err) {
		say({ id, error: String(err) });
	}
}

chrome.runtime.onConnect.addListener((port) => {
	ports.add(port);
	port.onDisconnect.addListener(() => {
		ports.delete(port);
		for (const [id, w] of waiting) {
			if (w.port !== port) continue;
			waiting.delete(id);
			w.done({ error: 'the page is gone' });
		}
	});
	port.onMessage.addListener((m) => {
		if (m.piece) {
			const id = streams.get(m.id);
			if (id !== undefined) say({ ...m, id });
			return;
		}
		waiting.get(m.id)?.done(m);
		waiting.delete(m.id);
	});
	void connect();
});

async function enter({ id }) {
	const target = { tabId: id, allFrames: true };
	await chrome.scripting.executeScript({
		target,
		files: ['page.js'],
		world: 'MAIN',
	});
	await chrome.scripting.executeScript({ target, files: ['bridge.js'] });
}

/** For pages that were there before the extension. */
async function enterAll() {
	const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
	await Promise.allSettled(tabs.map(enter));
}

// Messages keep this script going; an alarm starts it again.
setInterval(() => say({ alive: true }), ALIVE_MS);
chrome.alarms.create('connect', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => void connect());
chrome.runtime.onStartup.addListener(() => void connect());
chrome.runtime.onInstalled.addListener(() => {
	void connect();
	void enterAll();
});
