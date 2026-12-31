// Owns the WebSocket, decodes H.264 with WebCodecs and paints straight onto an
// OffscreenCanvas the moment each frame is decoded (no rAF queueing), or hands the
// frames to the page when it presents them through <video>.
import { Bin, cmd, parseVideoHeader, VIDEO_HEADER_BYTES } from './protocol';
import type {
	FromWorker,
	PcmChunk,
	Route,
	SoundReport,
	ServerMessage,
	Stats,
	Stripe,
	StripeFrame,
	ToWorker,
	VideoHeader,
} from './protocol';
import { MediaLink, VideoTiming } from './transport';
import { createChooser, socketUrl } from './routes';
import type { Chooser } from './routes';

declare const self: DedicatedWorkerGlobalScope;

const noDraw = /nodraw/.test(self.location.search);
let presentToMain = false;
let media: MediaLink | null = null;
let timing = new VideoTiming();
let probe = 0;
let sentAt = -Infinity;
let markedAt = Infinity;
let inputMs = 0;
let ackMs = 0;
let ackAt = -Infinity;
let ignoreAckUntil = 0;
let generation = 0;
function inputMark(id: number) {
	if (id === probe) markedAt = performance.now();
}
function switched() {
	const now = performance.now();
	timing.switched(now);
	resetStats(now);
	st.dropped = 0;
	generation++;
	ignoreAckUntil = now + 500;
	markedAt = Infinity;
	sentAt = ackAt = -Infinity;
	inputMs = ackMs = 0;
	probe++;
}
let retryMedia: ReturnType<typeof setTimeout> | undefined;
function retryLater() {
	clearTimeout(retryMedia);
	retryMedia = setTimeout(() => {
		if (!wantVideo || waits) {
			retryLater();
			return;
		}
		if (timing.preferTcp()) {
			retryMedia = setTimeout(() => {
				if (!media && wantVideo && !waits) send('wt,1');
				else if (!media) retryLater();
			}, 90000);
		} else if (!media) send('wt,1');
	}, 30000);
}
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
let here = true;
/** When the page was opened, brought to the front, clicked or typed in last. */
let inUse = performance.now();
/** It is another device's turn: nothing new comes. */
let waits = false;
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
/** More connections, made when the one in use may be dead: over the same way and, a little
 * later, over the next best. Whichever works first is kept: a network that only got stuck
 * needs no new one, and a dead one costs no waiting. */
const spares = new Set<WebSocket>();
let spareAt = 0;
const SPARE_MS = 5000;
const OTHER_MS = 700;
/** With another way to try, a connection may take this long. */
const SLOW_OPEN_MS = 1500;
/** The ways to the server, and which one each connection takes. */
let chooser: Chooser;
const over = new WeakMap<WebSocket, Route>();
/** A connection over a better way, to take the place of the one in use once it is open. */
let moving: WebSocket | null = null;
let moveTimer: ReturnType<typeof setTimeout> | undefined;
/** Not in the middle of something: a key held or typed on one connection and let go on the
 * other might arrive the other way round. */
const IDLE_MS = 800;
const MOVE_MS = 8000;
const GOODBYE_MS = 2000;
let used = 0;
const held = new Set<string>();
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
	generation: number;
	need: number;
	head: VideoHeader;
	got: StripeFrame[];
	t0: number;
}
let layout: Stripe[] = [];
const stripes: StripeState[] = [];
const frames = new Map<number, PendingFrame>();
/** Frame ids awaiting presentation, oldest first. */
const order: number[] = [];
/** The last frame shown whole, in the encoder's run it belongs to. */
let shown = -1;
let run: number | undefined;
/** A keyframe for another viewer, or for this one's new connection, is coarser than what is
 * on the screen already. If it shows nothing new, it waits here until it is sharp. */
const kept = new Map<number, StripeFrame>();
let keptAt = 0;
const KEEP_MS = 5000;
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

/** What the page sends to the desktop. */
function noteInput(command: string) {
	const [what, which, down] = command.split(',', 3);
	if (/^(b|k|t|s|sp|set)$/.test(what)) inUse = performance.now();
	if (what === 'r') held.clear();
	else if ((what === 'k' || what === 'b') && down === '1')
		held.add(what + which);
	else if (what === 'k' || what === 'b') held.delete(what + which);
	used = performance.now();
}
const idle = (ms: number) => !held.size && performance.now() - used > ms;

/** Connects over another way and goes over to it. */
function move(to: Route) {
	clearTimeout(moveTimer);
	if (moving || !wantSocket || !ws || over.get(ws)?.url === to.url) return;
	if (!idle(IDLE_MS)) {
		moveTimer = setTimeout(() => move(to), IDLE_MS);
		return;
	}
	const sock = dial(to);
	moving = sock;
	setTimeout(() => {
		if (sock !== moving) return;
		chooser.failed(to);
		dropMoving();
	}, MOVE_MS);
}
function dropMoving() {
	const sock = moving;
	moving = null;
	sock?.close();
}

/** A connection over `route`; the page's own address knows it by its cookie. */
function socket(route: Route, sound = false): WebSocket {
	const home = new URL(url);
	if (route.url === chooser.own.url) {
		if (sound) home.searchParams.set('sound', '1');
		return new WebSocket(home);
	}
	const page = home.searchParams.get('page') ?? '';
	const u = socketUrl(route, sound ? { page, sound: '1' } : { page });
	const ticket = chooser.ticket();
	return new WebSocket(u, ticket ? ['voxl', `ticket.${ticket}`] : []);
}

function connect() {
	if (!wantSocket || (ws && ws.readyState < WebSocket.CLOSING)) return;
	heard = performance.now();
	ws = dial(chooser.first());
}

function dial(route: Route): WebSocket {
	const sock = socket(route);
	over.set(sock, route);
	let opened = Infinity;
	sock.binaryType = 'arraybuffer';
	sock.addEventListener('open', () => {
		const planned = sock === moving;
		if (planned && !idle(IDLE_MS / 4)) {
			dropMoving();
			move(route);
			return;
		}
		if (planned || spares.has(sock)) {
			const dead = ws;
			const from = dead && over.get(dead);
			if (from && !planned && from.url !== route.url) chooser.stuck(from);
			closed(true, sock, planned);
			// It may take long to say goodbye. The server lets go of one that works itself,
			// once it knows this one: so there is always somebody to make pictures for.
			if (planned) setTimeout(() => dead?.close(), GOODBYE_MS);
			else dead?.close();
		}
		if (sock !== ws) return;
		chooser.opened(route);
		works();
		opened = heard;
		soonest = Infinity;
		post({ t: 'status', s: 'open' });
		send(cmd.used(performance.now() - inUse));
		send(cmd.video(wantVideo, here));
		connectSound();
	});
	sock.addEventListener('close', () => {
		const mine = spares.delete(sock) || sock === moving || sock === ws;
		if (mine && opened === Infinity) chooser.failed(route);
		if (sock === moving) moving = null;
		if (sock === ws) closed(performance.now() - opened > LASTED_MS);
	});
	sock.addEventListener('message', (e: MessageEvent<string | ArrayBuffer>) => {
		if (sock !== ws) return;
		heard = performance.now();
		if (typeof e.data === 'string') return onText(e.data);
		const b = new Uint8Array(e.data);
		switch (b[0]) {
			case Bin.Repair:
				if (b.length > 5)
					media?.repair(new DataView(e.data).getUint32(1), b.subarray(5));
				break;
			case Bin.Video:
				works();
				onVideo(b);
				break;
			case Bin.Audio:
				if (!waits && !muted && !media?.active) onAudio(b);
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

/** The connection is gone, and `next` takes its place if there is one. One that `worked` is
 * made anew at once: most often the phone cut it while the page was behind, and now someone
 * is waiting. */
function closed(
	worked: boolean,
	next: WebSocket | null = null,
	planned = false
) {
	clearTimeout(retryMedia);
	timing = new VideoTiming();
	st.rttMs = 0;
	switched();
	media?.close();
	media = null;
	const was = ws && over.get(ws);
	ws = next ?? [...spares][0] ?? moving;
	if (ws) spares.delete(ws);
	if (ws === moving) moving = null;
	heard = performance.now();
	// The server lets go of what this one held.
	held.clear();
	post({ t: 'status', s: 'closed', moving: planned });
	soundWs?.close();
	resetDecoder();
	if (ws) return;
	// Nor is there a reason to wait before trying another way.
	const other = was && chooser.first().url !== was.url;
	setTimeout(connect, worked || other ? 0 : RETRY_MS);
}

/** The connection in use does work. */
function works() {
	heard = performance.now();
	dropSpares();
}
function dropSpares() {
	const old = [...spares];
	spares.clear();
	for (const sock of old) sock.close();
}
/** It may not. */
function doubt() {
	const now = performance.now();
	if (!wantSocket || !ws || (spares.size && now - spareAt < SPARE_MS)) return;
	const route = over.get(ws)!;
	const other = chooser.other(route);
	const opening = ws.readyState === WebSocket.CONNECTING;
	dropSpares();
	spareAt = now;
	// One that is still being made only needs a rival.
	if (!opening || !other) spares.add(dial(route));
	if (!other) return;
	const go = () => {
		if (spareAt === now && (opening || spares.size)) spares.add(dial(other));
	};
	if (opening) go();
	else setTimeout(go, OTHER_MS);
}
setInterval(() => {
	if (!wantVideo || !ws) return;
	const silence = performance.now() - heard;
	if (silence > SILENT_MS) {
		const dead = ws;
		closed(true);
		dead.close();
		return;
	}
	// Long ways need longer: connecting takes four round trips.
	const slow =
		ws.readyState === WebSocket.CONNECTING && chooser.other(over.get(ws)!);
	const patience = Math.max(slow ? SLOW_OPEN_MS : DOUBT_MS, st.rttMs * 5);
	if (silence > Math.min(patience, SPARE_MS)) doubt();
}, 500);

function connectSound() {
	if (media?.active) {
		const on = wantAudio && !muted;
		send(cmd.audio(on));
		const old = soundWs;
		if (!on || old?.readyState !== WebSocket.OPEN) dropSoundWs();
		// It plays on until the server knows both.
		else setTimeout(() => old.send(cmd.audio(false)), 200);
		return;
	}
	if (!wantAudio || muted || ws?.readyState !== WebSocket.OPEN) return;
	if (soundWs && soundWs.readyState < WebSocket.CLOSING) return;
	const sock = socket(over.get(ws)!, true);
	soundWs = sock;
	sock.binaryType = 'arraybuffer';
	sock.addEventListener('open', () => {
		sock.send(cmd.audio(true));
		// After QUIC the sound went on over the main connection until here.
		if (soundWs === sock && !media?.active) send(cmd.audio(false));
	});
	sock.addEventListener('close', () => setTimeout(connectSound, 1000));
	sock.addEventListener('message', (e: MessageEvent<string | ArrayBuffer>) => {
		if (typeof e.data === 'string' || soundWs !== sock || waits) return;
		const b = new Uint8Array(e.data);
		if (b[0] === Bin.Audio) onAudio(b);
	});
}

/** The sound comes over QUIC now. */
function dropSoundWs() {
	const old = soundWs;
	soundWs = null;
	old?.close();
}

function onText(s: string) {
	let m: ServerMessage;
	try {
		m = JSON.parse(s);
	} catch {
		return;
	}
	if (m.t === 'wtOffer') {
		if (!ws || new URL(url).searchParams.get('transport') === 'tcp') return;
		const origin = new URL(over.get(ws)!.url).origin;
		if (typeof WebTransport === 'undefined') {
			if (m.origins.includes(origin)) send('wtlog,webtransport-unavailable');
			return;
		}
		chooser.quic(m.origins, m.pin);
		if (!m.origins.includes(origin) || media) return;
		try {
			media = new MediaLink(origin, m.token, m.pin, {
				video: (b) => {
					works();
					onVideo(b);
				},
				audio: (b) => {
					dropSoundWs();
					if (!waits && !muted) onAudio(b);
				},
				hello: onText,
				mark: inputMark,
				send,
				recovery: m.recovery,
				tcpRtt: m.tcpRepair ? () => st.rttMs : undefined,
				failed: (reason) => {
					send('wtlog,' + reason);
					post({ t: 'log', s: 'QUIC ' + reason });
					media = null;
					retryLater();
					send('wt,0');
					connectSound();
				},
			});
		} catch {
			retryLater();
			send('wtlog,constructor-error');
			send('wt,0');
		}
		return;
	}
	if (m.t === 'wtStart') {
		if (!media) {
			send('wt,0');
			return;
		}
		switched();
		media.start();
		connectSound();
		return;
	}
	if (m.t === 'wtEnd') {
		switched();
		retryLater();
		media?.close(true);
		media = null;
		resetDecoder();
		connectSound();
		return;
	}
	if (m.t === 'inputMark') {
		inputMark(m.id);
		return;
	}
	if (m.t === 'ping') {
		const now = performance.now();
		if (now >= ignoreAckUntil && m.samples && m.ack) {
			ackMs = m.ack;
			ackAt = now;
			if (
				wantVideo &&
				!waits &&
				timing.sample(now, !!media?.active, ackMs, m.samples, m.rtt)
			)
				media?.preferTcp();
		}
		send(cmd.pong(m.s));
		st.rttMs = m.rtt;
		chooser.rtt(m.rtt);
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
	if (m.t === 'wait' && waits !== m.on) {
		waits = m.on;
		if (!waits) chooser.again();
	}
	if (m.t === 'hello' && canvas) {
		if (canvas.width !== m.w || canvas.height !== m.h) {
			canvas.width = m.w;
			canvas.height = m.h;
		}
		ctx = get2dContext(canvas);
		layout = m.stripes && m.stripes.length ? m.stripes : [[0, m.h]];
		if (m.run === undefined || m.run !== run) shown = -1;
		run = m.run;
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
	release(false);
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

function show(parts: StripeFrame[], changed = true) {
	if (!presentToMain && changed && parts.length) post({ t: 'painted' });
	if (presentToMain)
		post(
			{ t: 'frames', parts, changed },
			parts.map((g) => g.frame)
		);
	else
		for (const g of parts) {
			if (ctx && !noDraw) ctx.drawImage(g.frame, 0, g.y);
			g.frame.close();
		}
}
/** Drops what is kept back, or shows it when nothing better came. */
function release(anyway: boolean) {
	if (anyway) show([...kept.values()]);
	else for (const g of kept.values()) g.frame.close();
	kept.clear();
}

/** Present every complete frame at the head of the queue. */
function flush() {
	while (order.length) {
		const id = order[0];
		const f = frames.get(id);
		if (f && f.got.length < f.need) return;
		order.shift();
		frames.delete(id);
		if (!f) continue;
		const { key, still, sharp, parts } = f.head;
		if (f.got.length) {
			if (key && still && shown >= id - still && !kept.size)
				keptAt = performance.now();
			else if (!kept.size) keptAt = 0;
			const late = performance.now() - keptAt > KEEP_MS;
			if (keptAt && still && !sharp && !late) {
				for (const g of f.got) {
					kept.get(g.i)?.frame.close();
					kept.set(g.i, g);
				}
			} else {
				for (const g of f.got) {
					kept.get(g.i)?.frame.close();
					kept.delete(g.i);
				}
				show([...kept.values(), ...f.got], !still || shown < id - still);
				if (!still && f.got.length === parts && f.t0 >= markedAt) {
					const elapsed = performance.now() - sentAt;
					inputMs = elapsed < 2000 ? Math.round(elapsed) : 0;
					markedAt = Infinity;
				}
				kept.clear();
			}
			if (f.got.length === parts) shown = id;
		}
		send(cmd.ack(id));
		if (f.generation === generation) {
			st.frames++;
			st.decodeMs += performance.now() - f.t0;
			st.pipeMs += f.head.pipe / 10;
		}
	}
}

function onVideo(b: Uint8Array) {
	const h = parseVideoHeader(b);
	const data = b.subarray(VIDEO_HEADER_BYTES);
	st.bytes += b.length;
	let f = frames.get(h.frame);
	if (!f) {
		f = { generation, need: h.parts, head: h, got: [], t0: performance.now() };
		frames.set(h.frame, f);
		order.push(h.frame);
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
	if (kept.size && performance.now() - keptAt > KEEP_MS) release(true);
	const now = performance.now();
	const dt = (now - st.lastReport) / 1000;
	if (dt < 0.2) return;
	const n = st.frames;
	const stats: Stats = {
		t: 'stats',
		transport: media?.active ? 'QUIC' : 'TCP',
		udpRttMs: media?.rtt ?? 0,
		ackMs: now - ackAt < 2000 ? ackMs : 0,
		inputMs: now - sentAt < 5000 ? inputMs : 0,
		pending: media?.pending ?? 0,
		recovered: media?.recovered ?? 0,
		retries: media?.retries ?? 0,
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
	resetStats(now);
}, 1000);

function resetStats(now: number) {
	st.frames = 0;
	st.bytes = 0;
	st.sound = 0;
	st.decodeMs = 0;
	st.pipeMs = 0;
	st.lastReport = now;
}

self.addEventListener('message', (e: MessageEvent<ToWorker>) => {
	const m = e.data;
	switch (m.t) {
		case 'init':
			canvas = m.canvas;
			url = m.url;
			presentToMain = m.presentToMain;
			ctx = get2dContext(canvas);
			chooser = createChooser({
				own: new URL('./', self.location.href).href,
				current: () =>
					ws?.readyState === WebSocket.OPEN ? over.get(ws)! : null,
				move,
				watching: () => wantVideo && wantSocket && !waits,
				report: post,
			});
			chooser.set(m.routes);
			connect();
			break;
		case 'routes':
			chooser.set(m);
			break;
		case 'measure':
			chooser.measure();
			break;
		case 'send':
			noteInput(m.d);
			if (!media?.input(m.d)) send(m.d);
			// Sample at most one click, scroll or keystroke at a time.
			if (
				/^(b|k|t|sp),/.test(m.d) &&
				wantVideo &&
				!waits &&
				performance.now() - sentAt > (inputMs ? 500 : 2000)
			) {
				sentAt = performance.now();
				inputMs = 0;
				markedAt = Infinity;
				send('mark,' + ++probe);
			}
			break;
		case 'sendBin':
			used = performance.now();
			if (
				!media?.microphone(new Uint8Array(m.d)) &&
				ws &&
				ws.readyState === WebSocket.OPEN
			)
				ws.send(m.d);
			break;
		case 'use':
			inUse = performance.now();
			send(cmd.used(0));
			break;
		case 'video':
			if (wantVideo !== m.on || here !== m.here) {
				const more = m.on && !wantVideo;
				wantVideo = m.on;
				here = m.here;
				if (more) {
					resetDecoder();
					// Also when it is still waiting to try again.
					connect();
					heard = performance.now();
					doubt();
					chooser.again();
				}
				send(cmd.video(m.on, m.here));
			}
			break;
		case 'audio':
			muted = !m.on;
			if (muted && !media?.active) {
				soundWs?.close();
				send(cmd.audio(false));
			} else connectSound();
			break;
		case 'connect':
			wantSocket = m.on;
			if (m.on) connect();
			else {
				clearTimeout(moveTimer);
				dropSpares();
				dropMoving();
				ws?.close();
			}
			break;
		case 'audioPort':
			audioPort = m.port;
			wantAudio = true;
			m.port.addEventListener('message', (r: MessageEvent<SoundReport>) => {
				if (media?.active) send(cmd.sound(r.data));
				else if (soundWs?.readyState === WebSocket.OPEN)
					soundWs.send(cmd.sound(r.data));
			});
			m.port.start();
			connectSound();
			break;
	}
});
self.addEventListener('online', () => {
	chooser?.again();
	if (chooser) connect();
});
(
	self.navigator as WorkerNavigator & { connection?: EventTarget }
).connection?.addEventListener('change', () => chooser?.again());
