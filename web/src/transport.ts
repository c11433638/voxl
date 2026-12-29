// Reads on a WebTransport stream must be sequential.
/* oxlint-disable no-await-in-loop */
// Wire format shared with src/transport.rs. Reliable records are
// kind:u8, sequence:u32, size:u32, payload. All integers are big endian.
const CHUNK = 1100;
const GROUP = 8;
const view = (b: Uint8Array) =>
	new DataView(b.buffer, b.byteOffset, b.byteLength);

// Safari exposes the factory from the current WebTransport spec.
// Older implementations only expose the shared writable property.
function datagramWriter(
	d: WebTransportDatagramDuplexStream & {
		createWritable?(): WritableStream<Uint8Array>;
	}
) {
	const stream =
		typeof d.createWritable === 'function' ? d.createWritable() : d.writable;
	return stream.getWriter();
}

export class Fragments {
	chunks = new Map<number, Uint8Array>();
	repaired = 0;
	assemble(length: number, width = GROUP) {
		this.repaired = 0;
		const count = Math.ceil(length / CHUNK);
		if (this.chunks.size < count) return;
		const result = new Uint8Array(length);
		for (let g = 0; g < count; g += width) {
			let missing = -1;
			const end = Math.min(count, g + width);
			for (let i = g; i < end; i++) {
				const c = this.chunks.get(i);
				if (!c) {
					if (missing >= 0) return;
					missing = i;
				} else result.set(c, i * CHUNK);
			}
			if (missing < 0) continue;
			const parity = this.chunks.get(0x8000 + g / width);
			if (!parity) return;
			const fixed = parity.slice();
			for (let i = g; i < end; i++) {
				const c = this.chunks.get(i);
				if (c) for (let j = 0; j < c.length; j++) fixed[j] ^= c[j];
			}
			result.set(fixed.subarray(0, length - missing * CHUNK), missing * CHUNK);
			this.repaired++;
		}
		return result;
	}
}

interface Callbacks {
	video(b: Uint8Array): void;
	audio(b: Uint8Array): void;
	hello(s: string): void;
	send(s: string): void;
	failed(reason: string): void;
	recovery?: boolean;
	tcpRtt?(): number;
	mark?(id: number): void;
}
type RecordItem = {
	kind: number;
	id: number;
	data: Uint8Array;
	since: number;
	asked: number | null;
};

// Compare video send-to-ack times, including decoding and the TCP return
// trip. Ignore startup frames and isolated spikes. Probe TCP only when
// QUIC persistently exceeds the baseline, then recheck after a cooldown.
export class VideoTiming {
	private baseline = 0;
	private baselineAt = -Infinity;
	private expire(now: number) {
		if (now - this.baselineAt > 30000) {
			this.baseline = 0;
			this.tcpSamples = 0;
		}
	}
	private slow = 0;
	private slowMean = 0;
	private latest = 0;
	private start = 0;
	private trial = 0;
	private tcpSamples = 0;
	switched(now: number) {
		this.start = now;
		if (this.tcpSamples) this.trial = 0;
		this.latest = this.slow = this.tcpSamples = 0;
	}
	sample(now: number, quic: boolean, ack: number, count: number, tcp: number) {
		if (now - this.start < 2000 || !count || !ack || !tcp) return false;
		this.expire(now);
		if (!quic) {
			this.baselineAt = now;
			this.baseline = this.tcpSamples ? this.baseline * 0.75 + ack * 0.25 : ack;
			this.tcpSamples += count;
			return false;
		}
		if (now - this.latest > 2000) this.slow = 0;
		this.latest = now;
		const base = Math.max(tcp, this.baseline);
		if (ack > base + Math.max(90, base * 0.4)) {
			this.slow++;
			this.slowMean += (ack - this.slowMean) / this.slow;
		} else this.slow = Math.max(0, this.slow - 2);
		if (this.slow < 8) return false;
		this.trial = this.slowMean;
		this.slow = 0;
		return true;
	}
	preferTcp(now = performance.now()) {
		this.expire(now);
		return this.tcpSamples >= 12 && this.baseline + 60 < this.trial;
	}
}

export class MediaLink {
	get pending() {
		return this.queue.length;
	}

	private wt: WebTransport;
	private writer: WritableStreamDefaultWriter<Uint8Array>;
	private parts = new Map<number, Fragments>();
	private queue: RecordItem[] = [];
	private timer: ReturnType<typeof setInterval>;
	private readonly opened = performance.now();
	private last = this.opened;
	private recoveryAt: number | null = null;
	private smoothed = 0;
	private jitter = 0;
	private handshaking = true;
	private canPing = false;
	private ping = 0;
	private delivered = 0;
	private sound = 0;
	private mic = 0;
	private pointer = 0;
	private barrier = 0;
	private position = '';
	private finalMove?: ReturnType<typeof setTimeout>;
	private closed = false;
	active = false;
	rtt = 0;
	recovered = 0;
	retries = 0;

	constructor(
		origin: string,
		token: string,
		pin: number[] | null,
		private cb: Callbacks
	) {
		this.wt = new WebTransport(
			origin + '/voxl-wt',
			pin
				? {
						serverCertificateHashes: [
							{ algorithm: 'sha-256', value: new Uint8Array(pin) },
						],
					}
				: {}
		);
		try {
			this.writer = datagramWriter(this.wt.datagrams);
		} catch (error) {
			void this.wt.ready.catch(() => {});
			void this.wt.closed.catch(() => {});
			this.wt.close();
			throw error;
		}
		this.timer = setInterval(() => this.tick(), 15);
		this.wt.closed.then(
			() => this.fail('session-closed'),
			() => this.fail(this.handshaking ? 'handshake-error' : 'session-error')
		);
		void this.receive(token).catch(() =>
			this.fail(this.handshaking ? 'handshake-error' : 'stream-read')
		);
	}
	private async receive(token: string) {
		await this.wt.ready;
		this.handshaking = false;
		const stream = await this.wt.createBidirectionalStream();
		const send = stream.writable.getWriter();
		await send.write(new TextEncoder().encode(token));
		await send.close();
		if (this.closed) return;
		this.canPing = true;
		this.ping = performance.now();
		this.packet(5, Math.floor(this.ping));
		void this.datagrams().catch(() => this.fail('datagram-read'));
		const reader = stream.readable.getReader();
		let left: Uint8Array = new Uint8Array();
		async function read(n: number) {
			const out = new Uint8Array(n);
			let at = 0;
			while (at < n) {
				if (!left.length) {
					const r = await reader.read();
					if (r.done) throw new Error('end of stream');
					left = r.value;
				}
				const size = Math.min(n - at, left.length);
				out.set(left.subarray(0, size), at);
				left = left.subarray(size);
				at += size;
			}
			return out;
		}
		while (!this.closed) {
			const h = view(await read(9));
			const kind = h.getUint8(0),
				id = h.getUint32(1),
				size = h.getUint32(5);
			if (size > 16 * 1024 * 1024) return this.fail('large-record');
			const data = await read(size);
			if (this.closed) return;
			this.last = performance.now();
			// A reliable hello precedes a fresh keyframe. Discard blocked
			// stripes through its watermark, preserving newer UDP arrivals.
			if (kind === 3 && this.cb.recovery) {
				this.queue.length = 0;
				this.recoveryAt = null;
				this.delivered = id;
				for (const n of this.parts.keys()) if (n <= id) this.parts.delete(n);
			}
			if (kind === 2) {
				this.play(id, data);
				continue;
			}
			if (kind === 4) {
				this.repair(id, data);
				continue;
			} else {
				if (this.queue.length >= 128) return this.fail('media-backlog');
				this.queue.push({
					kind,
					id,
					data,
					since: performance.now(),
					asked: null,
				});
			}
			this.flush();
		}
	}
	// A TCP response may race parity, a reset or an older repair.
	// Only replace a requested descriptor still waiting for this stripe.
	repair(id: number, data: Uint8Array) {
		if (this.closed) return;
		const item = this.queue.find((i) => i.id === id && i.kind === 0);
		if (
			!item ||
			item.asked === null ||
			view(item.data).getUint32(0) !== data.length
		)
			return;
		item.kind = 1;
		item.data = data;
		this.flush();
	}
	private play(id: number, b: Uint8Array) {
		if (this.active && id > this.sound) {
			this.sound = id;
			this.cb.audio(b);
		}
	}
	private async datagrams() {
		const reader = this.wt.datagrams.readable.getReader();
		while (!this.closed) {
			const { done, value: b } = await reader.read();
			if (this.closed) return;
			if (done) return this.fail('datagram-end');
			this.last = performance.now();
			const id = view(b).getUint32(1);
			if (b[0] === 5) {
				this.rtt = (Math.floor(this.last) - id) >>> 0;
				const sample = Math.min(this.rtt, 2000);
				if (!this.smoothed) this.smoothed = sample;
				this.jitter += 0.25 * (Math.abs(sample - this.smoothed) - this.jitter);
				this.smoothed += 0.125 * (sample - this.smoothed);
			} else if (b[0] === 2) {
				b[4] = 2;
				this.play(id, b.subarray(4));
			} else if (b[0] === 1 && id > this.delivered) {
				if (this.parts.size >= 128 && !this.parts.has(id))
					return this.fail('fragment-backlog');
				const f = this.parts.get(id) ?? new Fragments();
				this.parts.set(id, f);
				f.chunks.set(view(b).getUint16(5), b.subarray(7));
				if (this.queue[0]?.id === id) this.flush();
			}
		}
	}
	// TCP wtStart follows every previous WebSocket video message. Earlier
	// QUIC arrivals must wait here or a P frame can precede its reference.
	start() {
		this.active = true;
		this.last = performance.now();
		this.flush();
	}
	private flush() {
		while (this.active && this.queue.length) {
			const { kind, id, data } = this.queue[0];
			if (kind === 5) this.cb.mark?.(id);
			else if (kind === 3) this.cb.hello(new TextDecoder().decode(data));
			else {
				const f = this.parts.get(id);
				const video =
					kind === 0
						? f?.assemble(view(data).getUint32(0), data[4] === 4 ? 4 : GROUP)
						: data;
				if (!video) return;
				this.recovered += f?.repaired ?? 0;
				this.delivered = id;
				this.parts.delete(id);
				this.cb.video(video);
			}
			this.queue.shift();
		}
	}
	private tick() {
		if (this.closed) return;
		const now = performance.now();
		const budget = this.smoothed + 4 * this.jitter;
		const idleLimit = Math.max(2400, Math.min(6000, 6 * budget));
		if (!this.active && now - this.opened > 7000)
			return this.fail('start-timeout');
		if (this.active && now - this.last > idleLimit)
			return this.fail('idle-timeout');
		// Retry the initial datagram too. A lost first ping must not
		// strand a session whose reliable handshake already completed.
		if (this.canPing && now - this.ping > 300) {
			this.ping = now;
			this.packet(5, Math.floor(now));
		}
		if (!this.active) return;
		if (this.recoveryAt !== null) {
			if (now - this.recoveryAt > idleLimit) return this.fail('reset-timeout');
			return;
		}
		// A TCP repair uses the control path in both directions.
		const repairRtt = this.cb.tcpRtt?.() || this.smoothed;
		const repairLimit = repairRtt
			? Math.max(250, Math.min(1500, 2 * repairRtt + 4 * this.jitter))
			: 650;
		for (const item of this.queue) {
			if (item.kind !== 0) continue;
			if (item.asked !== null) {
				// Only the head can block display. A later stripe may
				// already be complete while waiting for its predecessor.
				if (this.queue[0] === item && now - item.asked > repairLimit) {
					if (!this.cb.recovery) return this.fail('repair-timeout');
					this.recoveryAt = now;
					this.cb.send(
						'wtlog,repair-timeout,id=' +
							item.id +
							',wait=' +
							Math.round(now - item.asked) +
							',rtt=' +
							Math.round(repairRtt) +
							',queue=' +
							this.queue.length
					);
					this.cb.send('recover,' + item.id);
					return;
				}
				continue;
			}
			if (
				now - item.since <
				Math.max(12, Math.min(45, this.smoothed / 16 + this.jitter))
			)
				continue;
			const f = this.parts.get(item.id);
			const complete = f?.assemble(
				view(item.data).getUint32(0),
				item.data[4] === 4 ? 4 : GROUP
			);
			if (complete) {
				item.kind = 1;
				item.data = complete;
				continue;
			}
			item.asked = now;
			this.retries++;
			this.cb.send((this.cb.tcpRtt ? 'nack-tcp,' : 'nack,') + item.id);
		}
	}
	private packet(kind: number, id: number, body?: Uint8Array) {
		const b = new Uint8Array(5 + (body?.length ?? 0));
		b[0] = kind;
		view(b).setUint32(1, id);
		if (body) b.set(body, 5);
		void this.writer.write(b).catch(() => this.fail('datagram-write'));
	}
	microphone(b: Uint8Array) {
		if (
			!this.active ||
			b.length + 4 > this.wt.datagrams.maxDatagramSize ||
			(b[0] !== 18 && b[0] !== 19)
		)
			return false;
		this.packet(b[0], ++this.mic, b.subarray(1));
		return true;
	}
	// Always confirm the last absolute position reliably before a click,
	// drag boundary or idle period. Ignore late UDP copies on the server.
	input(s: string) {
		if (!this.active) return false;
		if (!s.startsWith('m,')) {
			this.confirm();
			if (/^(b|gr|ho|sp|s|r|k)(,|$)/.test(s)) {
				this.cb.send('mf,' + ++this.barrier + ',' + s);
				return true;
			}
			return false;
		}
		const [, x, y] = s.split(',').map(Number);
		const b = new Uint8Array(12);
		view(b).setUint32(8, this.barrier);
		view(b).setInt32(0, x);
		view(b).setInt32(4, y);
		this.packet(6, ++this.pointer, b);
		this.position = 'mm,' + this.pointer + ',' + x + ',' + y;
		clearTimeout(this.finalMove);
		this.finalMove = setTimeout(() => this.confirm(), 50);
		return true;
	}
	private confirm() {
		if (this.position) this.cb.send(this.position);
		this.position = '';
	}
	preferTcp() {
		this.fail('slow-video');
	}
	private fail(reason: string) {
		if (this.closed) return;
		this.confirm();
		this.close();
		const now = performance.now();
		this.cb.failed(
			reason +
				',age=' +
				Math.round(now - this.opened) +
				',idle=' +
				Math.round(now - this.last) +
				',rtt=' +
				this.rtt +
				',queue=' +
				this.queue.length +
				',nack=' +
				this.retries +
				',fec=' +
				this.recovered
		);
	}
	close(confirmPosition = false) {
		// Only wtEnd keeps the same WebSocket and input sequence.
		if (confirmPosition && !this.closed) this.confirm();
		this.active = false;
		this.closed = true;
		clearInterval(this.timer);
		clearTimeout(this.finalMove);
		this.wt.close();
	}
}

// A survey uses only the existing route measurement pass. It gets no
// desktop session, mouse input, or audio permissions.
export async function probeQuic(
	origin: string,
	pin: number[] | null,
	pass: string,
	proof: string
) {
	const wt = new WebTransport(
		origin + '/voxl-probe',
		pin
			? {
					serverCertificateHashes: [
						{ algorithm: 'sha-256', value: new Uint8Array(pin) },
					],
				}
			: {}
	);
	const timer = setTimeout(() => wt.close(), 3500);
	let interval: ReturnType<typeof setInterval> | undefined;
	void wt.closed.catch(() => {});
	try {
		await wt.ready;
		const writer = datagramWriter(wt.datagrams);
		const reader = wt.datagrams.readable.getReader();
		// This datagram or its answer may get lost, like any other.
		const ask = () =>
			void writer.write(new TextEncoder().encode(pass)).catch(() => {});
		interval = setInterval(ask, 300);
		ask();
		const hello = await reader.read();
		clearInterval(interval);
		if (hello.done || new TextDecoder().decode(hello.value) !== proof)
			return [];
		let sent = 0;
		const took: number[] = [];
		const ping = () => {
			const b = new Uint8Array(8);
			view(b).setFloat64(0, performance.now());
			void writer.write(b).catch(() => {});
			if (++sent === 6) clearInterval(interval);
		};
		interval = setInterval(ping, 120);
		ping();
		while (took.length < 6) {
			const r = await reader.read().catch(() => null);
			if (!r || r.done) break;
			// A second answer to the question.
			if (r.value.length !== 8) continue;
			took.push(performance.now() - view(r.value).getFloat64(0));
		}
		return took;
	} finally {
		clearInterval(interval);
		clearTimeout(timer);
		wt.close();
	}
}
