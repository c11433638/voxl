// Jitter-buffered PCM player. Receives planar Float32 [L, R] chunks on a MessagePort.
//
// How much sound is kept back follows the network: a gap makes it more, by as long as it
// lasted, a long time without one makes it less. Playing a little slower or faster gets it
// there, also when a held-up connection delivers all at once, so nothing is cut out.
import type { PcmChunk, SoundReport } from '../protocol';

const RATE = 48000;
const ms = (n: number) => (n * RATE) / 1000;
const CAP = RATE * 4;
const MIN = ms(80);
const MAX = ms(600);
/** Without a gap for this long, less is kept back, as far as the lowest fill allows. */
const CALM = RATE * 20;
/** More than this beyond the target is cut out: playing it faster would take too long. */
const EXCESS = ms(1200);
/** Too little to hear as a change of pitch. */
const FASTER = 1.03;
const SLOWER = 0.97;
/** Samples to fade over where the sound stops and starts, so that doesn't click. */
const FADE = 96;
const REPORT = RATE * 10;

class PcmPlayer extends AudioWorkletProcessor {
	private l = new Float32Array(CAP);
	private r = new Float32Array(CAP);
	/** Read position; between samples while playing faster. */
	private rd = 0;
	private wr = 0;
	private fill = 0;
	private target = MIN;
	private priming = true;
	/** How much to wait for before playing. */
	private enough = MIN;
	/** Samples since a gap began, until more sound comes. */
	private waited = -1;
	/** The desktop went silent: running out is no gap. */
	private quiet = true;
	private gain = 0;
	private rate = 1;
	private steady = false;
	/** Samples since the last gap or change of target, and the lowest fill in that time. */
	private calm = 0;
	private low = Infinity;
	private gaps = 0;
	private sinceReport = 0;
	private worker: MessagePort | null = null;

	constructor() {
		super();
		this.port.addEventListener(
			'message',
			(e: MessageEvent<{ port?: MessagePort }>) => {
				const port = e.data.port;
				if (!port) return;
				this.worker = port;
				port.addEventListener('message', (m: MessageEvent<PcmChunk | null>) => {
					if (m.data) this.push(m.data);
					else this.quiet = true;
				});
				// Unlike assigning onmessage, addEventListener doesn't start a port.
				port.start();
			}
		);
		this.port.start();
	}

	private push({ l, r }: PcmChunk) {
		this.quiet = false;
		if (this.waited >= 0) {
			this.target = Math.min(MAX, this.target + this.waited + ms(30));
			this.waited = -1;
		}
		for (let i = 0; i < l.length; i++) {
			this.l[this.wr] = l[i];
			this.r[this.wr] = r ? r[i] : l[i];
			this.wr = (this.wr + 1) % CAP;
		}
		this.fill += l.length;
		if (this.fill > this.target + EXCESS) {
			const drop = Math.floor(this.fill - this.target);
			this.rd = (this.rd + drop) % CAP;
			this.fill -= drop;
			this.gain = 0;
		}
	}

	private adapt(n: number) {
		this.calm += n;
		this.low = Math.min(this.low, this.fill);
		if (this.calm < CALM) return;
		// Some of the lowest fill was never needed.
		this.target = Math.max(MIN, this.target - Math.max(0, this.low - MIN) / 2);
		this.calm = 0;
		this.low = Infinity;
	}

	private ranOut() {
		this.priming = true;
		this.rate = 1;
		this.enough = this.target;
		if (this.quiet) return;
		this.gaps++;
		this.waited = 0;
		this.calm = 0;
		this.low = Infinity;
	}

	private report(n: number) {
		this.sinceReport += n;
		if (this.sinceReport < REPORT) return;
		this.sinceReport = 0;
		if (!this.gaps) return;
		const report: SoundReport = {
			gaps: this.gaps,
			ms: Math.round((this.target * 1000) / RATE),
		};
		this.worker?.postMessage(report);
		this.gaps = 0;
	}

	process(_: Float32Array[][], outputs: Float32Array[][]) {
		const out = outputs[0];
		const n = out[0].length;
		this.report(n);
		if (this.priming) {
			// The end of a sound may be shorter than what is kept back.
			if (this.fill < this.enough && !(this.quiet && this.fill > n * 2)) {
				if (this.waited >= 0) this.waited += n;
				return true;
			}
			this.priming = false;
			this.gain = 0;
		}
		if (this.fill > this.target + ms(60)) this.rate = FASTER;
		else if (this.fill < this.target * 0.6) this.rate = SLOWER;
		this.steady =
			this.rate > 1
				? this.fill <= this.target + ms(10)
				: this.fill >= this.target * 0.9;
		const need = n * this.rate + 1;
		// The last bit fades out.
		const last = this.fill < need * 2;
		for (let i = 0; i < n; i++) {
			if (this.fill < 2) {
				this.ranOut();
				return true;
			}
			const goal = last ? 0 : 1;
			if (this.gain < goal) this.gain = Math.min(1, this.gain + 1 / FADE);
			else if (this.gain > goal) this.gain = Math.max(0, this.gain - 1 / FADE);
			const a = Math.floor(this.rd);
			const b = (a + 1) % CAP;
			const f = this.rd - a;
			out[0][i] = (this.l[a] * (1 - f) + this.l[b] * f) * this.gain;
			if (out[1]) out[1][i] = (this.r[a] * (1 - f) + this.r[b] * f) * this.gain;
			this.rd = (this.rd + this.rate) % CAP;
			this.fill -= this.rate;
			// Back to normal where that is a whole sample, to pass them on as they are.
			if (this.steady && this.rate !== 1) {
				const whole = Math.round(this.rd);
				if (Math.abs(whole - this.rd) < 0.02) {
					this.rd = whole % CAP;
					this.fill = Math.round(this.fill);
					this.rate = 1;
				}
			}
		}
		if (last) {
			// More may have come by the next call; it then starts anew.
			if (this.fill < need) this.ranOut();
		} else this.adapt(n);
		return true;
	}
}
registerProcessor('pcm-player', PcmPlayer);
