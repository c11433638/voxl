// A large upload over several connections at once (see src/lanes.rs): on a long path that
// loses packets, one alone gets little through. Each lane sends chunks of the file, and
// takes over what a broken or slow one had.
import { explain } from './reasons';

/** The same as in src/lanes.rs. */
const CHUNK = 64 << 10;
const LANES = 6;
/** Chunks a lane may have on the way. More only while they arrive quickly: what waits in
 * line is sent even after cancelling, and holds up everything else on a slow network. */
const FIRST_WINDOW = 4;
const MIN_WINDOW = 2;
const MAX_WINDOW = 12;
const QUICK_MS = 1000;
/** A lane that gets nothing through for this long is taken for dead. */
const STALL_MS = 30000;
/** Near the end, what a lane has had for this long is sent on another one as well. */
const SLOW_MS = 4000;

export interface LaneEvents {
	signal: AbortSignal;
	progress(sent: number): void;
	/** Something arrived. */
	moved(): void;
}

/** What the server says: what it has, that it got a chunk, the file's name, or an error. */
interface Said {
	have?: string;
	got?: number;
	path?: string;
	error?: string;
}

/** An error the server explained. */
export class LaneRefused extends Error {}

/**
 * Sends what the server doesn't have yet; the answer is the server's reply for the whole
 * file. Fails once all lanes are broken: `opened` tells whether any worked.
 */
export function sendOverLanes<T>(
	f: File,
	url: URL,
	o: LaneEvents
): { reply: Promise<T>; opened(): boolean } {
	const count = Math.ceil(f.size / CHUNK);
	const sizeOf = (i: number) => Math.min(CHUNK, f.size - i * CHUNK);
	const here = new Uint8Array(count);
	/** When a chunk was last sent; 0 if it isn't on the way. */
	const sentAt = new Float64Array(count);
	let next = 0;
	let sent = 0;
	let known = false;
	let losses = 0;
	const lanes = new Set<WebSocket>();
	let settle: { done(r: T): void; fail(e?: Error): void } | null = null;

	const reply = new Promise<T>((done, fail) => {
		settle = { done, fail };
	});
	function finish(end: { reply?: T; error?: Error }) {
		if (!settle) return;
		const { done, fail } = settle;
		settle = null;
		o.signal.removeEventListener('abort', cancel);
		for (const ws of lanes) ws.close();
		lanes.clear();
		if (end.reply) done(end.reply);
		else fail(end.error);
	}
	const cancel = () => finish({ error: new Error('已取消') });
	o.signal.addEventListener('abort', cancel);

	const got = (i: number) => {
		if (here[i]) return;
		here[i] = 1;
		sent += sizeOf(i);
	};
	/** A chunk to send: one nobody has, or else one another lane is slow with. */
	function pick(mine: Set<number>): number | null {
		while (next < count && (here[next] || sentAt[next])) next++;
		if (next < count) return next;
		const old = performance.now() - SLOW_MS;
		let slowest: number | null = null;
		for (let i = 0; i < count; i++) {
			if (here[i] || mine.has(i)) continue;
			if (!sentAt[i]) return i;
			if (sentAt[i] < old && (slowest === null || sentAt[i] < sentAt[slowest]))
				slowest = i;
		}
		return slowest;
	}

	function open() {
		const ws = new WebSocket(url);
		ws.binaryType = 'arraybuffer';
		lanes.add(ws);
		const mine = new Set<number>();
		let room = FIRST_WINDOW;
		let ready = false;
		let stall: ReturnType<typeof setTimeout> | undefined;
		const lost = () => {
			if (!lanes.delete(ws)) return;
			clearTimeout(stall);
			clearInterval(idle);
			ws.close();
			for (const i of mine) {
				if (here[i]) continue;
				sentAt[i] = 0;
				next = Math.min(next, i);
			}
			if (!lanes.size) finish({ error: new Error('连接中断') });
			else {
				for (const refill of refills) refill();
				// One in its place, less eagerly if they keep breaking.
				setTimeout(
					() => {
						if (settle && lanes.size && next < count) open();
					},
					Math.min(15000, 1000 * ++losses)
				);
			}
		};
		const moving = () => {
			clearTimeout(stall);
			stall = setTimeout(lost, STALL_MS);
		};
		moving();

		async function fill() {
			// eslint-disable-next-line no-unmodified-loop-condition
			while (ready && lanes.has(ws) && mine.size < room) {
				const i = pick(mine);
				if (i === null) return;
				mine.add(i);
				sentAt[i] = performance.now();
				const msg = new Uint8Array(sizeOf(i) + 4);
				new DataView(msg.buffer).setUint32(0, i, true);
				try {
					const part = f.slice(i * CHUNK, i * CHUNK + sizeOf(i));
					// eslint-disable-next-line no-await-in-loop
					msg.set(new Uint8Array(await part.arrayBuffer()), 4);
				} catch {
					return finish({ error: new LaneRefused('无法读取这个文件') });
				}
				if (ws.readyState !== WebSocket.OPEN) return;
				ws.send(msg);
			}
		}
		const refill = () => void fill();
		refills.add(refill);
		// Looks for slow ones to take over.
		const idle = setInterval(refill, 1000);

		ws.addEventListener('message', (e) => {
			if (!lanes.has(ws)) return;
			moving();
			o.moved();
			const m: Said = JSON.parse(e.data);
			if (m.error !== undefined)
				return finish({ error: new LaneRefused(explain(m.error)) });
			if (m.path !== undefined) return finish({ reply: m as T });
			if (m.have !== undefined) {
				for (let i = 0; i < count; i++) if (m.have[i] === '1') got(i);
				ready = true;
				if (!known) {
					known = true;
					// The first one is enough for what is left of a small file.
					const chunks = Math.ceil((f.size - sent) / CHUNK);
					const more = Math.ceil(chunks / FIRST_WINDOW) - 1;
					for (let n = Math.min(LANES - 1, more); n > 0; n--) open();
				}
			}
			if (m.got !== undefined) {
				got(m.got);
				mine.delete(m.got);
				const took = performance.now() - sentAt[m.got];
				if (took < QUICK_MS) room = Math.min(MAX_WINDOW, room + 1);
				else if (took > 2 * QUICK_MS) room = Math.max(MIN_WINDOW, room - 1);
			}
			o.progress(sent);
			refill();
		});
		ws.addEventListener('close', () => {
			refills.delete(refill);
			clearTimeout(stall);
			clearInterval(idle);
			lost();
		});
		ws.addEventListener('error', lost);
	}
	const refills = new Set<() => void>();
	if (o.signal.aborted) cancel();
	else open();
	return { reply, opened: () => known };
}
