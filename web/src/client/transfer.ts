// Uploading a file in pieces: proxies limit the size of a request (Cloudflare to 100 MB).
// When the connection breaks, the server says how much arrived and the upload goes on from
// there, also when the same file is uploaded again later, even after a reload. All but
// small files go over several connections at once (lanes.ts), where those get through.
import { LaneRefused, sendOverLanes } from './lanes';
import { explain } from './reasons';

// The password from a sign-in link (/?token=...), passed on as the socket gets it.
const token = new URLSearchParams(location.search).get('token');
export const fileUrl = (op: string, q: Record<string, string> = {}) =>
	`files/${op}?${new URLSearchParams(token ? { ...q, token } : q)}`;
/** The server wants this on requests that change something (see UPLOAD_HEADER there). */
export const CHANGES = { 'X-Voxl-Upload': '1' };

/** Pieces get smaller after an interruption, as a proxy may hold on to an unfinished one. */
const PIECE = 8 << 20;
const MIN_PIECE = 1 << 20;
/** Opening lanes takes longer than it saves for smaller files. */
const LANES_FROM = 512 << 10;
/** A connection on which nothing moves for this long is taken for dead. */
const STALL_MS = 25000;
/** Between tries, at most; and how long to go on without anything arriving. */
const MAX_WAIT_MS = 10000;
const GIVE_UP_MS = 10 * 60 * 1000;
const GAVE_UP = '网络一直不通,再传一次同一个文件会从断点继续';

export interface Saved {
	/** Where the file ended up in the shared folder: its name may have changed. */
	path: string;
	dropReceipt?: string;
}
export interface UploadOptions {
	/** The folder to upload into, and the file's folder inside the upload. */
	dir: string;
	sub?: string;
	batch?: string | null;
	signal?: AbortSignal;
	progress?(sent: number): void;
	/** The connection broke with `sent` bytes there; it is being tried again. */
	waiting?(sent: number): void;
}
/** An error the server explained, not worth trying again. */
class Refused extends Error {}

/** Waits, but not once there is a network again, the page is looked at again, or the
 * upload is cancelled. */
export const pause = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((done) => {
		const seen = () => {
			if (!document.hidden) end();
		};
		const timer = setTimeout(end, ms);
		function end() {
			clearTimeout(timer);
			window.removeEventListener('online', end);
			document.removeEventListener('visibilitychange', seen);
			signal?.removeEventListener('abort', end);
			done();
		}
		window.addEventListener('online', end);
		document.addEventListener('visibilitychange', seen);
		signal?.addEventListener('abort', end);
	});

/** The server's answer to a request about an upload: how much it has, or the file. */
type Reply = Partial<Saved> & { offset?: number; error?: string };

function put(
	url: string,
	body: Blob,
	o: UploadOptions,
	progress: (sent: number) => void
): Promise<Reply> {
	return new Promise((done, fail) => {
		const xhr = new XMLHttpRequest();
		const abort = () => xhr.abort();
		let stall: ReturnType<typeof setTimeout> | undefined;
		const moving = () => {
			clearTimeout(stall);
			stall = setTimeout(abort, STALL_MS);
		};
		o.signal?.addEventListener('abort', abort);
		xhr.open('PUT', url);
		xhr.setRequestHeader('X-Voxl-Upload', '1');
		if (o.batch) xhr.setRequestHeader('X-Voxl-Drop-Batch', o.batch);
		xhr.upload.addEventListener('progress', (e) => {
			moving();
			progress(e.loaded);
		});
		xhr.addEventListener('loadend', () => {
			clearTimeout(stall);
			o.signal?.removeEventListener('abort', abort);
			let reply: Reply = {};
			try {
				reply = JSON.parse(xhr.responseText);
			} catch {}
			if (xhr.status === 200) done(reply);
			else fail(problem(xhr.status, reply));
		});
		moving();
		xhr.send(body);
	});
}

function problem(status: number, reply: Reply): Error {
	// 409: out of step with the server, which asking it puts right. A proxy that lost the
	// server answers 5xx, and may ask for patience, without voxl's explanation.
	const passing =
		status < 400 ||
		status === 409 ||
		reply.error === 'upload interrupted' ||
		(!reply.error && (status >= 500 || [408, 425, 429].includes(status)));
	if (passing) return new Error('连接中断');
	return new Refused(
		reply.error ? explain(reply.error) : `上传失败(${status})`
	);
}

/** 32 random hex digits. */
export const randomId = () =>
	[...crypto.getRandomValues(new Uint8Array(16))]
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');

/** Uploads that were interrupted, to go on with when the same file comes again. */
interface Unfinished {
	id: string;
	/** Sent over lanes, which the server collects in another way. */
	lanes?: boolean;
	sub: string;
	at: number;
}
const UNFINISHED_KEY =
	'voxl-uploads' + (location.pathname === '/' ? '' : location.pathname);
/** The server keeps the pieces a little longer. */
const UNFINISHED_MS = 20 * 3600 * 1000;

/** Those this page is busy with. */
const running = new Set<string>();

function unfinished(): Record<string, Unfinished> {
	try {
		const all: Record<string, Unfinished> = JSON.parse(
			localStorage.getItem(UNFINISHED_KEY) || '{}'
		);
		return Object.fromEntries(
			Object.entries(all).filter(([, u]) => Date.now() - u.at < UNFINISHED_MS)
		);
	} catch {
		return {};
	}
}
function remember(key: string, u: Unfinished | null) {
	const all = unfinished();
	if (u) all[key] = u;
	else delete all[key];
	try {
		localStorage.setItem(UNFINISHED_KEY, JSON.stringify(all));
	} catch {}
}

/** Has the server drop the pieces, once it can be reached; it would in a day anyway. */
async function discard(where: Record<string, string>, tries = 20) {
	try {
		const r = await fetch(fileUrl('upload', where), {
			method: 'DELETE',
			headers: CHANGES,
		});
		if (r.status < 500) return;
	} catch {}
	if (tries <= 1) return;
	await pause(MAX_WAIT_MS);
	await discard(where, tries - 1);
}

/** `newSub` makes up the folder for a file that isn't gone on with. */
export async function uploadFile(
	f: File,
	o: UploadOptions & { newSub?: () => string }
): Promise<Saved> {
	const key = JSON.stringify([
		o.dir,
		o.newSub ? null : (o.sub ?? ''),
		f.name,
		f.size,
		f.lastModified,
	]);
	// The same file twice at once: the second goes its own way.
	const before = o.batch || running.has(key) ? undefined : unfinished()[key];
	const u = before ?? {
		id: randomId(),
		sub: o.newSub?.() ?? o.sub ?? '',
		at: Date.now(),
		lanes: f.size >= LANES_FROM,
	};
	const where: Record<string, string> = { path: o.dir, name: f.name, id: u.id };
	if (u.sub) where.sub = u.sub;
	if (o.batch) where.batch = o.batch;

	/** Whether it is known how much the server has. */
	let inStep = !before;

	/** What the server has of the file. */
	async function ask(): Promise<Reply> {
		const stop = new AbortController();
		const abort = () => stop.abort();
		const timer = setTimeout(abort, STALL_MS);
		o.signal?.addEventListener('abort', abort);
		try {
			const r = await fetch(fileUrl('upload', where), {
				headers: CHANGES,
				cache: 'no-store',
				signal: stop.signal,
			});
			const reply: Reply = await r.json().catch(() => ({}));
			if (!r.ok) throw problem(r.status, reply);
			return reply;
		} finally {
			clearTimeout(timer);
			o.signal?.removeEventListener('abort', abort);
		}
	}

	/** Null if only plain requests get through to the server. */
	async function overLanes(): Promise<Saved | null> {
		const url = new URL(fileUrl('lane', where), location.href);
		url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
		url.searchParams.set('total', `${f.size}`);
		const signal = o.signal ?? new AbortController().signal;
		let sent = 0;
		let failures = 0;
		let moved = Date.now();
		/* eslint-disable no-await-in-loop */
		for (;;) {
			if (signal.aborted) throw new Error('已取消');
			const lanes = sendOverLanes<Saved>(f, url, {
				signal,
				progress: (n) => o.progress?.((sent = n)),
				moved: () => {
					moved = Date.now();
					failures = 0;
				},
			});
			try {
				return await lanes.reply;
			} catch (e) {
				if (signal.aborted) continue;
				if (e instanceof LaneRefused) throw new Refused(e.message);
				if (!lanes.opened()) {
					// The network, or something in between that has no WebSockets?
					const there = await ask().catch((err) => {
						if (err instanceof Refused) throw err;
						return null;
					});
					if (there && sent === 0) return null;
				}
				if (Date.now() - moved > GIVE_UP_MS)
					throw new Error(GAVE_UP, { cause: e });
				o.waiting?.(sent);
				await pause(Math.min(MAX_WAIT_MS, 500 * 2 ** failures++), signal);
				// As below.
				if (document.hidden) moved = Date.now();
			}
		}
		/* eslint-enable no-await-in-loop */
	}

	async function run(): Promise<Saved> {
		let offset = 0;
		let size = PIECE;
		let failures = 0;
		let best = 0;
		let moved = Date.now();
		// One piece after the other: each needs the one before.
		/* eslint-disable no-await-in-loop */
		for (;;) {
			if (o.signal?.aborted) throw new Error('已取消');
			try {
				let reply: Reply;
				if (inStep) {
					const at = offset;
					const body = f.slice(at, at + size);
					const q = { ...where, offset: `${at}`, total: `${f.size}` };
					reply = await put(fileUrl('upload', q), body, o, (sent) =>
						o.progress?.(at + Math.min(sent, body.size))
					);
					size = Math.min(PIECE, size * 2);
				} else reply = await ask();
				if (reply.path !== undefined) return reply as Saved;
				// Something else answered in the server's place.
				if (typeof reply.offset !== 'number') throw new Error('连接中断');
				// A full file without a name: its last piece must come again.
				offset =
					reply.offset < f.size
						? reply.offset
						: Math.max(0, f.size - MIN_PIECE);
				inStep = true;
				if (offset > best) {
					best = offset;
					moved = Date.now();
					failures = 0;
				}
				o.progress?.(offset);
			} catch (e) {
				if (o.signal?.aborted) continue;
				if (e instanceof Refused) throw e;
				// After a broken piece the server may well have more than before.
				if (!inStep && Date.now() - moved > GIVE_UP_MS)
					throw new Error(GAVE_UP, { cause: e });
				inStep = false;
				size = Math.max(MIN_PIECE, size >> 2);
				o.waiting?.(offset);
				await pause(Math.min(MAX_WAIT_MS, 500 * 2 ** failures++), o.signal);
				// Time in the background, where phones stop everything, doesn't count.
				if (document.hidden) moved = Date.now();
			}
		}
		/* eslint-enable no-await-in-loop */
	}

	running.add(key);
	remember(key, u);
	try {
		let saved = u.lanes ? await overLanes() : null;
		if (!saved) {
			if (u.lanes) {
				void discard({ ...where });
				inStep = true;
				u.lanes = false;
				where.id = u.id = randomId();
				remember(key, u);
			}
			saved = await run();
		}
		remember(key, null);
		return saved;
	} catch (e) {
		// Kept for another try only if the network was the problem.
		if (o.signal?.aborted || e instanceof Refused) {
			remember(key, null);
			void discard(where);
		}
		throw e;
	} finally {
		running.delete(key);
	}
}
