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
	// The secondary desktop registers a fixed, read-only host in its own
	// browser profile. The original desktop uses the packaged endpoint.
	const local = await chrome.runtime
		.sendNativeMessage('org.voxl.workspace', {})
		.catch(() => null);
	if (local && !local.address) {
		setTimeout(connect, RETRY_MS);
		return;
	}
	const { address } =
		local ?? (await (await fetch(chrome.runtime.getURL('voxl.json'))).json());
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
	if (what.what === 'generation') return generation(what.ref);
	if (what.what === 'foregroundImage') return images('', true);
	if (what.what === 'images') return images(what.key ?? '');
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

// Only resolve handles issued for visible images in the focused tab. No URL is
// accepted from a viewer. Keep the handle in the extension's isolated world.
async function pageImages(key, probe) {
	if (!document.hasFocus() || document.hidden) return null;
	// oxlint-disable-next-line unicorn/consistent-function-scoping -- serialized by executeScript
	const visible = (img) => {
		const r = img.getBoundingClientRect();
		return (
			img.complete &&
			img.naturalWidth &&
			r.width >= 24 &&
			r.height >= 24 &&
			r.bottom > 0 &&
			r.right > 0 &&
			r.top < innerHeight &&
			r.left < innerWidth &&
			img.checkVisibility({ opacityProperty: true, visibilityProperty: true })
		);
	};
	if (!key) {
		// Use the rendered, clipped rectangle (including CSS zoom), not the
		// intrinsic size. A thumbnail behind a viewer can be much larger.
		const candidates = [...document.images]
			.filter(visible)
			.map((img) => {
				const r = img.getBoundingClientRect();
				const x = Math.max(0, r.left),
					y = Math.max(0, r.top);
				const w = Math.min(innerWidth, r.right) - x,
					h = Math.min(innerHeight, r.bottom) - y;
				return { img, x, y, w, h, area: w * h };
			})
			.toSorted((a, b) => b.area - a.area);
		const front = candidates.find(({ img, x, y, w, h, area }) => {
			if (area < innerWidth * innerHeight * 0.04 || Math.min(w, h) < 80)
				return false;
			let layer = img.closest(
				'dialog[open],[aria-modal="true"],[role="dialog"],:fullscreen,:popover-open'
			);
			for (let e = img; !layer && e && e !== document.body; e = e.parentElement)
				if (
					getComputedStyle(e).position === 'fixed' &&
					!e.querySelector('video')
				)
					layer = e;
			// Some viewers handle dragging on a transparent layer above the
			// photo, or disable pointer events on the photo itself.
			const target =
				getComputedStyle(img).pointerEvents === 'none'
					? img.parentElement
					: img;
			let hits = 0,
				covers = 0;
			for (const dx of [0.25, 0.5, 0.75])
				for (const dy of [0.25, 0.5, 0.75]) {
					const stack = document.elementsFromPoint(x + w * dx, y + h * dy);
					// A fixed, non-interactive image can sit directly over the player.
					if (target !== img && layer === img && stack.includes(target)) {
						hits++;
						continue;
					}
					const first = stack.find(
						(e) => e === target || e.matches('img,video,iframe')
					);
					if (
						first !== target ||
						(layer && !layer.contains(stack[0]) && !stack[0]?.contains(img))
					)
						continue;
					hits++;
					if (stack.some((e) => e.matches('video,iframe'))) covers++;
				}
			return hits >= 5 && (layer || covers >= 2);
		});
		// Probing must not invalidate handles in an already open gallery.
		if (probe) return { answer: !!front };
		if (front)
			candidates.unshift(...candidates.splice(candidates.indexOf(front), 1));
		const visibleImages = candidates.slice(0, 40).map((c) => c.img);
		const handles = new Map();
		globalThis.voxlImages = handles;
		return {
			answer: visibleImages.map((img) => {
				const id = crypto.randomUUID();
				handles.set(id, { img, url: img.currentSrc });
				return {
					id,
					w: img.naturalWidth,
					h: img.naturalHeight,
					label: img.alt.slice(0, 64),
				};
			}),
		};
	}
	const entry = globalThis.voxlImages?.get(key);
	if (!entry || !visible(entry.img) || entry.img.currentSrc !== entry.url)
		return null;
	const url = entry.url;
	if (!/^(https?:|blob:|data:image\/)/i.test(url)) return null;
	const response = await fetch(url, { cache: 'force-cache' }).catch(() => null);
	if (!response) return /^https?:/i.test(url) ? { remote: url } : null;
	if (!response.ok || Number(response.headers.get('Content-Length')) > 16777216)
		return null;
	const blob = await response.blob();
	if (blob.size > 16777216) return null;
	return {
		answer: blob.type,
		data: new Uint8Array(await blob.arrayBuffer()).toBase64(),
	};
}

async function images(key, probe = false) {
	const [tab] = await chrome.tabs.query({
		active: true,
		lastFocusedWindow: true,
	});
	if (!tab) return { error: 'no active tab' };
	const [frame] = await chrome.scripting.executeScript({
		target: { tabId: tab.id },
		func: pageImages,
		args: [key, probe],
	});
	const hit = frame?.result;
	if (!hit) return { error: 'no visible image' };
	if (!hit.remote) return hit;
	const r = await fetch(hit.remote, {
		credentials: 'omit',
		cache: 'force-cache',
		redirect: 'error',
	});
	if (
		!r.ok ||
		!r.headers.get('content-type')?.startsWith('image/') ||
		Number(r.headers.get('content-length')) > 16777216
	)
		return { error: 'image unavailable' };
	const blob = await r.blob();
	if (blob.size > 16777216) return { error: 'image too large' };
	return {
		answer: blob.type,
		data: new Uint8Array(await blob.arrayBuffer()).toBase64(),
	};
}

// Bind a reminder to the exact document. Never transmit prompts or answers.
async function generation(ref) {
	const tabId =
		ref?.tabId ??
		(await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id;
	if (!tabId) return { error: 'no tab' };
	const [frame] = await chrome.scripting.executeScript({
		target: ref ? { tabId, documentIds: [ref.documentId] } : { tabId },
		args: [!ref],
		func: (initial) => {
			if (initial && !document.hasFocus()) return null;
			return [...document.querySelectorAll('button,[role="button"]')].some(
				(b) =>
					b.checkVisibility() &&
					(b.dataset.testid === 'stop-button' ||
						/^(stop (generating|streaming|response|answering)|停止(生成|回答|响应|输出))/i.test(
							b.getAttribute('aria-label') || b.title || b.textContent.trim()
						))
			);
		},
	});
	if (frame?.result == null || (!ref && !frame.result))
		return { error: 'not generating' };
	return {
		answer: ref ? frame.result : { tabId, documentId: frame.documentId },
	};
}
