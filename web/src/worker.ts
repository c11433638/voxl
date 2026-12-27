// Owns the WebSocket, decodes H.264 with WebCodecs and paints straight onto an
// OffscreenCanvas the moment each frame is decoded (no rAF queueing), or hands the
// frames to the page when it presents them through <video>.
import { Bin, cmd, parseVideoHeader, VIDEO_HEADER_BYTES } from './protocol';
import type {
	Moved,
	Rest,
	FromWorker,
	PcmChunk,
	SoundReport,
	ServerMessage,
	Stats,
	Stripe,
	StripeFrame,
	ToWorker,
} from './protocol';

declare const self: DedicatedWorkerGlobalScope;

const noDraw = /nodraw/.test(self.location.search);
let presentToMain = false;
let copies = false;
let ws: WebSocket | null = null;
let url = '';
let canvas: OffscreenCanvas | null = null;
let ctx: OffscreenCanvasRenderingContext2D | null = null;
let audioDecoder: AudioDecoder | null = null;
let audioPort: MessagePort | null = null;
let audioTs = 0;
/** Sound comes over a connection of its own: on the other one it would wait behind the
 * picture whenever that is more than the network takes at once. */
let soundWs: WebSocket | null = null;
let wantVideo = true;
let wantAudio = false;
/** The phone plays it another way. */
let muted = false;
let wantSocket = true;
/** When the server last said anything; it does so twice a second at least. */
let heard = 0;
/** So long without a word, the connection may be dead, whatever the browser thinks. */
const DOUBT_MS = 2500;
/** And so long, it is. */
const SILENT_MS = 10_000;
/** A second connection, made when the first may be dead. Whichever works first is kept: a
 * network that only got stuck needs no new one, and a dead one costs no waiting. */
let spare: WebSocket | null = null;
let spareAt = 0;
const SPARE_MS = 5000;
/** The least time (ms, by both clocks) a ping of this connection took. */
let soonest = Infinity;
/** Later than that by so much, a ping is an old one that waited here: phones hold back what
 * came for a page behind, and may have cut its connection since. */
const LATE_MS = 1500;
const RETRY_MS = 1000;
/** A connection that held this long worked. */
const LASTED_MS = 5000;

// The screen arrives as independent H.264 stripes, one decoder each. A frame is a
// set of stripe updates sharing an id; frames are presented whole and in order.
interface StripeState {
	dec: VideoDecoder | null;
	codec: string | null;
	waitingKey: boolean;
	ts: number;
	/** Decoder timestamp -> frame id. */
	ids: Map<number, number>;
}
interface PendingFrame {
	need: number;
	got: StripeFrame[];
	t0: number;
}
let layout: Stripe[] = [];
const stripes: StripeState[] = [];
const frames = new Map<number, PendingFrame>();
/** Frame ids awaiting presentation, oldest first. */
const order: number[] = [];
let kfRequested = 0;
const st = {
	frames: 0,
	bytes: 0,
	sound: 0,
	decodeMs: 0,
	pipeMs: 0,
	rttMs: 0,
	lastReport: performance.now(),
	dropped: 0,
};

// Firefox throws if getContext('2d') is called twice on one canvas; reuse it.
// Fall back to default attrs if the ones below are rejected.
function get2dContext(
	c: OffscreenCanvas
): OffscreenCanvasRenderingContext2D | null {
	if (ctx) return ctx;
	try {
		return c.getContext('2d', { alpha: false, desynchronized: true });
	} catch {
		try {
			return c.getContext('2d');
		} catch {
			return null;
		}
	}
}

function send(s: string) {
	if (ws && ws.readyState === WebSocket.OPEN) ws.send(s);
}
function post(m: FromWorker, transfer: Transferable[] = []) {
	self.postMessage(m, transfer);
}

function connect() {
	if (!wantSocket || (ws && ws.readyState < WebSocket.CLOSING)) return;
	ws = dial();
}

function dial(): WebSocket {
	const sock = new WebSocket(url);
	let opened = Infinity;
	heard = performance.now();
	sock.binaryType = 'arraybuffer';
	sock.addEventListener('open', () => {
		if (sock === spare) {
			const dead = ws;
			closed(true);
			// It may take long to say goodbye.
			dead?.close();
		}
		if (sock !== ws) return;
		works();
		opened = heard;
		soonest = Infinity;
		post({ t: 'status', s: 'open' });
		send(cmd.video(wantVideo));
		connectSound();
	});
	sock.addEventListener('close', () => {
		if (sock === spare) spare = null;
		if (sock === ws) closed(performance.now() - opened > LASTED_MS);
	});
	sock.addEventListener('message', (e: MessageEvent<string | ArrayBuffer>) => {
		if (sock !== ws) return;
		heard = performance.now();
		if (typeof e.data === 'string') return onText(e.data);
		const b = new Uint8Array(e.data);
		switch (b[0]) {
			case Bin.Video:
				works();
				onVideo(b);
				break;
			case Bin.Cursor:
				post({ t: 'cursor', buf: e.data }, [e.data]);
				break;
			case Bin.ClipImage:
				post({ t: 'clipImage', buf: e.data }, [e.data]);
				break;
		}
	});
	return sock;
}

/** The connection is gone. One that `worked` is made anew at once: most often the phone cut
 * it while the page was behind, and now someone is waiting. */
function closed(worked: boolean) {
	ws = spare;
	spare = null;
	post({ t: 'status', s: 'closed' });
	soundWs?.close();
	resetDecoder();
	if (!ws) setTimeout(connect, worked ? 0 : RETRY_MS);
}

/** The connection in use does work. */
function works() {
	heard = performance.now();
	const other = spare;
	spare = null;
	other?.close();
}
/** It may not. */
function doubt() {
	const now = performance.now();
	if (!wantSocket || !ws || (spare && now - spareAt < SPARE_MS)) return;
	const [old, since] = [spare, heard];
	spareAt = now;
	spare = dial();
	heard = since;
	old?.close();
}
setInterval(() => {
	if (!wantVideo || !ws) return;
	const silence = performance.now() - heard;
	if (silence > SILENT_MS) {
		const dead = ws;
		closed(true);
		heard = performance.now();
		dead.close();
	} else if (silence > DOUBT_MS) doubt();
}, 500);

function connectSound() {
	if (!wantAudio || muted || ws?.readyState !== WebSocket.OPEN) return;
	if (soundWs && soundWs.readyState < WebSocket.CLOSING) return;
	const u = new URL(url);
	u.searchParams.set('sound', '1');
	const sock = new WebSocket(u);
	soundWs = sock;
	sock.binaryType = 'arraybuffer';
	sock.addEventListener('open', () => sock.send(cmd.audio(true)));
	sock.addEventListener('close', () => setTimeout(connectSound, 1000));
	sock.addEventListener('message', (e: MessageEvent<string | ArrayBuffer>) => {
		if (typeof e.data === 'string') return;
		const b = new Uint8Array(e.data);
		if (b[0] === Bin.Audio) onAudio(b);
	});
}

function onText(s: string) {
	let m: ServerMessage;
	try {
		m = JSON.parse(s);
	} catch {
		return;
	}
	if (m.t === 'ping') {
		send(cmd.pong(m.s));
		st.rttMs = m.rtt;
		const took = Date.now() - m.s / 1000;
		soonest = Math.min(soonest, took);
		if (took - soonest < LATE_MS) works();
		return;
	}
	if (m.t === 'close') {
		try {
			ws?.close();
		} catch {}
		return;
	}
	if (m.t === 'moved') {
		moves.push(m);
		return;
	}
	if (m.t === 'rest' && order.length) {
		// After the pictures before it.
		moves.push({ ...m, frame: order[order.length - 1] });
		return;
	}
	if (m.t === 'hello' && canvas) {
		if (canvas.width !== m.w || canvas.height !== m.h) {
			canvas.width = m.w;
			canvas.height = m.h;
		}
		ctx = get2dContext(canvas);
		layout = m.stripes && m.stripes.length ? m.stripes : [[0, m.h]];
		resetDecoder();
	}
	post(m);
}

function resetDecoder() {
	for (const sd of stripes)
		if (sd.dec && sd.dec.state !== 'closed') {
			try {
				sd.dec.close();
			} catch {}
		}
	stripes.length = 0;
	for (const f of frames.values()) for (const g of f.got) g.frame.close();
	frames.clear();
	order.length = 0;
	moves = [];
}

let kfTimer: ReturnType<typeof setTimeout> | undefined;
/** Asks for a keyframe, at most twice a second: the last request always goes out, as on a
 * still screen nothing else would come to repeat it. */
function requestKeyframe() {
	if (kfTimer !== undefined) return;
	const wait = kfRequested + 500 - performance.now();
	const ask = () => {
		kfTimer = undefined;
		kfRequested = performance.now();
		send(cmd.keyframe);
	};
	if (wait <= 0) ask();
	else kfTimer = setTimeout(ask, wait);
}

/** How long a decoder may sit on a picture. */
const STUCK_MS = 2000;
/** Times in a row the decoder produced nothing. Some phones' hardware ones never do, so
 * after the second the browser's own decodes for as long as the page is open. */
let stuck = 0;
let software = false;
/** Starts over when the oldest frame is not coming: nothing after it would be shown. */
function checkStuck() {
	const f = wantVideo && order.length ? frames.get(order[0]) : undefined;
	if (!f || performance.now() - f.t0 < STUCK_MS) return;
	stuck++;
	if (stuck > 1) software = true;
	post({ t: 'log', s: `decoder stuck (${stuck}), starting over` });
	resetDecoder();
	requestKeyframe();
}

const hex2 = (x: number) => x.toString(16).padStart(2, '0');

/** avc1.PPCCLL from the first SPS in an Annex-B keyframe. */
function codecFromSps(d: Uint8Array): string | null {
	for (let i = 0; i + 4 < d.length; i++) {
		if (
			d[i] === 0 &&
			d[i + 1] === 0 &&
			d[i + 2] === 1 &&
			(d[i + 3] & 0x1f) === 7
		) {
			return 'avc1.' + hex2(d[i + 4]) + hex2(d[i + 5]) + hex2(d[i + 6]);
		}
	}
	return null;
}

function stripeState(i: number): StripeState {
	return (
		stripes[i] ||
		(stripes[i] = {
			dec: null,
			codec: null,
			waitingKey: true,
			ts: 0,
			ids: new Map(),
		})
	);
}

function makeDecoder(i: number, codec: string): VideoDecoder {
	const sd = stripeState(i);
	const dec = new VideoDecoder({
		output: (frame) => {
			const id = sd.ids.get(frame.timestamp);
			// Pictures come out in order, so earlier ones still missing were lost. Frames
			// must not wait for them: they would hold back all that follow, for good.
			for (const [ts, lost] of sd.ids) {
				if (ts > frame.timestamp) break;
				sd.ids.delete(ts);
				const l = ts < frame.timestamp ? frames.get(lost) : undefined;
				if (l) l.need--;
			}
			const f = id === undefined ? undefined : frames.get(id);
			if (!f) {
				frame.close();
				flush();
				return;
			}
			stuck = 0;
			f.got.push({ i, y: layout[i] ? layout[i][0] : 0, frame });
			flush();
		},
		error: (e) => {
			post({ t: 'log', s: `stripe ${i} decoder error: ${e.message}` });
			resetDecoder();
			requestKeyframe();
		},
	});
	dec.configure({
		codec,
		optimizeForLatency: true,
		hardwareAcceleration: software ? 'prefer-software' : 'no-preference',
	});
	return dec;
}

/** What scrolled in pictures that are yet to come. */
let moves: (Moved | (Rest & { frame: number }))[] = [];

/** Present every complete frame at the head of the queue. */
function flush() {
	while (order.length) {
		const id = order[0];
		const f = frames.get(id);
		if (f && f.got.length < f.need) return;
		order.shift();
		frames.delete(id);
		if (!f) continue;
		const now = moves.filter((m) => m.frame <= id);
		moves = moves.filter((m) => m.frame > id);
		if (copies || (now.length && !presentToMain)) {
			const parts = copies
				? f.got.map((g) => ({ ...g, frame: g.frame.clone() }))
				: [];
			post(
				{ t: 'copies', parts, moves: now },
				parts.map((p) => p.frame)
			);
		}
		if (presentToMain)
			post(
				{ t: 'frames', parts: f.got, moves: now },
				f.got.map((g) => g.frame)
			);
		else
			for (const g of f.got) {
				if (ctx && !noDraw) ctx.drawImage(g.frame, 0, g.y);
				g.frame.close();
			}
		send(cmd.ack(id));
		st.frames++;
		st.decodeMs += performance.now() - f.t0;
	}
}

function onVideo(b: Uint8Array) {
	const h = parseVideoHeader(b);
	const data = b.subarray(VIDEO_HEADER_BYTES);
	st.bytes += b.length;
	let f = frames.get(h.frame);
	if (!f) {
		f = { need: h.parts, got: [], t0: performance.now() };
		frames.set(h.frame, f);
		order.push(h.frame);
		st.pipeMs += h.pipe / 10;
	}
	const sd = stripeState(h.stripe);
	if (sd.waitingKey && !h.key) {
		f.need--;
		st.dropped++;
		requestKeyframe();
		flush();
		return;
	}
	if (h.key) {
		const codec = codecFromSps(data) || 'avc1.640034';
		if (!sd.dec || sd.dec.state === 'closed' || codec !== sd.codec) {
			if (sd.dec && sd.dec.state !== 'closed') {
				try {
					sd.dec.close();
				} catch {}
			}
			sd.codec = codec;
			sd.ids.clear();
			try {
				sd.dec = makeDecoder(h.stripe, codec);
			} catch (e) {
				post({ t: 'log', s: 'configure failed ' + e });
				f.need--;
				flush();
				return;
			}
		}
		sd.waitingKey = false;
	}
	const ts = ++sd.ts;
	sd.ids.set(ts, h.frame);
	try {
		sd.dec!.decode(
			new EncodedVideoChunk({
				type: h.key ? 'key' : 'delta',
				timestamp: ts,
				data,
			})
		);
	} catch (e) {
		post({ t: 'log', s: 'decode threw ' + e });
		resetDecoder();
		requestKeyframe();
	}
}

function onAudio(b: Uint8Array) {
	if (b.length >= 2) st.sound++;
	const port = audioPort;
	if (!port || typeof AudioDecoder === 'undefined') return;
	if (b.length < 2) {
		// Silence from here on, once what is being decoded has been played.
		if (audioDecoder?.state === 'configured')
			audioDecoder.flush().then(
				() => port.postMessage(null),
				() => {}
			);
		return;
	}
	if (!audioDecoder) {
		audioDecoder = new AudioDecoder({
			output: (ad) => {
				const n = ad.numberOfFrames;
				const chunk: PcmChunk = {
					l: new Float32Array(n),
					r: new Float32Array(n),
				};
				ad.copyTo(chunk.l, { planeIndex: 0, format: 'f32-planar' });
				if (ad.numberOfChannels > 1)
					ad.copyTo(chunk.r, { planeIndex: 1, format: 'f32-planar' });
				else chunk.r.set(chunk.l);
				ad.close();
				port.postMessage(chunk, [chunk.l.buffer, chunk.r.buffer]);
			},
			error: () => {
				audioDecoder = null;
			},
		});
		audioDecoder.configure({
			codec: 'opus',
			sampleRate: 48000,
			numberOfChannels: 2,
		});
	}
	audioTs += 20000;
	try {
		audioDecoder.decode(
			new EncodedAudioChunk({
				type: 'key',
				timestamp: audioTs,
				data: b.subarray(1),
			})
		);
	} catch {}
}

setInterval(() => {
	checkStuck();
	const now = performance.now();
	const dt = (now - st.lastReport) / 1000;
	const n = st.frames;
	const stats: Stats = {
		t: 'stats',
		fps: n / dt,
		sound: st.sound / dt,
		kbps: (st.bytes * 8) / 1000 / dt,
		decodeMs: n ? st.decodeMs / n : 0,
		pipeMs: n ? st.pipeMs / n : 0,
		rttMs: st.rttMs,
		codec: stripes[0]?.codec ?? null,
		stripes: layout.length,
		dropped: st.dropped,
		queue: order.length,
	};
	post(stats);
	st.frames = 0;
	st.bytes = 0;
	st.sound = 0;
	st.decodeMs = 0;
	st.pipeMs = 0;
	st.lastReport = now;
}, 1000);

self.addEventListener('message', (e: MessageEvent<ToWorker>) => {
	const m = e.data;
	switch (m.t) {
		case 'init':
			canvas = m.canvas;
			url = m.url;
			presentToMain = m.presentToMain;
			ctx = get2dContext(canvas);
			connect();
			break;
		case 'send':
			send(m.d);
			break;
		case 'sendBin':
			if (ws && ws.readyState === WebSocket.OPEN) ws.send(m.d);
			break;
		case 'video':
			if (wantVideo !== m.on) {
				wantVideo = m.on;
				if (m.on) {
					resetDecoder();
					// Also when it is still waiting to try again.
					connect();
					heard = performance.now();
					doubt();
				}
				send(cmd.video(m.on));
			}
			break;
		case 'audio':
			muted = !m.on;
			if (muted) soundWs?.close();
			else connectSound();
			break;
		case 'connect':
			wantSocket = m.on;
			if (m.on) connect();
			else {
				spare?.close();
				ws?.close();
			}
			break;
		case 'copies':
			copies = m.on;
			break;
		case 'audioPort':
			audioPort = m.port;
			wantAudio = true;
			m.port.addEventListener('message', (r: MessageEvent<SoundReport>) => {
				if (soundWs?.readyState === WebSocket.OPEN)
					soundWs.send(cmd.sound(r.data));
			});
			m.port.start();
			connectSound();
			break;
	}
});
