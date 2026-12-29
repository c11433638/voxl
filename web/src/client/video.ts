// Presenting decoded frames and fitting the desktop to the window.
import { cmd, type Stripe, type StripeFrame } from '../protocol';
import type { App } from './app';

interface StripeOut {
	video: HTMLVideoElement;
	track: MediaStreamTrack;
	writer: WritableStreamDefaultWriter<VideoFrame>;
	writing: boolean;
	since: number;
	next: VideoFrame | null;
}

/**
 * Prefer handing decoded frames to a <video> via MediaStreamTrackGenerator: the
 * compositor scans YUV out directly instead of rasterizing into a 2D canvas. One
 * <video> per encoded stripe, stacked; the worker hands over every stripe of a frame
 * in one message so they are written to their tracks together.
 */
// At most one write in flight per track; a newer frame replaces a waiting one.
function write(o: StripeOut, frame: VideoFrame, broken: () => void) {
	if (o.writing) {
		o.next?.close();
		o.next = frame;
		return;
	}
	o.writing = true;
	o.since = performance.now();
	o.writer
		.write(frame)
		.catch(() => {
			// A track the browser ended takes no more frames.
			frame.close();
			broken();
		})
		.finally(() => {
			o.writing = false;
			const next = o.next;
			if (next) {
				o.next = null;
				write(o, next, broken);
			}
		});
}

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

export function createVideo(
	app: App,
	canvas: HTMLCanvasElement,
	useVideo: boolean,
	onLayout: () => void
) {
	let outs: StripeOut[] = [];
	let stripes: Stripe[] = [[0, 1]];
	if (useVideo) canvas.style.display = 'none';

	function build(list: Stripe[]) {
		stripes = list;
		for (const o of outs) o.video.remove();
		outs = [];
		if (!useVideo) return;
		for (const [y, h] of list) {
			const gen = new MediaStreamTrackGenerator({ kind: 'video' });
			const video = document.createElement('video');
			video.className = 'stripe';
			video.muted = true;
			video.autoplay = true;
			video.playsInline = true;
			video.disablePictureInPicture = true;
			video.style.top = `${(y / app.desk.h) * 100}%`;
			video.style.height = `${(h / app.desk.h) * 100}%`;
			video.srcObject = new MediaStream([gen]);
			app.surface.appendChild(video);
			video.play().catch(() => {});
			outs.push({
				video,
				track: gen,
				writer: gen.writable.getWriter(),
				writing: false,
				since: 0,
				next: null,
			});
		}
	}

	let built = '';
	/** From each hello. What shows the picture stays if the picture's shape does: a new
	 * connection, over another way for example, then leaves no gap. */
	function setup(list: Stripe[]) {
		const shape = JSON.stringify([app.desk.w, app.desk.h, list]);
		const now = performance.now();
		const works = outs.every(
			(o) =>
				o.track.readyState === 'live' && !(o.writing && now - o.since > 1000)
		);
		if (shape === built && works) return;
		built = shape;
		build(list);
	}

	let rebuilt = 0;
	/** New tracks and a whole picture for them, when the old ones stopped working. */
	function rebuild() {
		const now = performance.now();
		if (now - rebuilt < 2000) return;
		rebuilt = now;
		build(stripes);
		app.send(cmd.keyframe);
	}
	/** After the page was hidden: browsers may have paused or ended the videos. */
	function resume() {
		const now = performance.now();
		if (outs.some((o) => o.track.readyState === 'ended')) rebuild();
		else if (outs.some((o) => o.writing && now - o.since > 1000)) rebuild();
		else
			for (const o of outs) if (o.video.paused) o.video.play().catch(() => {});
	}

	function present(parts: StripeFrame[]) {
		if (outs.some((o) => o.track.readyState === 'ended')) rebuild();
		for (const p of parts) {
			const o = outs[p.i];
			if (o) write(o, p.frame, () => o === outs[p.i] && rebuild());
			else p.frame.close();
		}
	}

	function layout() {
		const { w: dw, h: dh } = app.desk;
		if (!dw) return;
		const vw = window.innerWidth,
			vh = window.innerHeight;
		const dpr = window.devicePixelRatio || 1;
		// Snap the height so every stripe boundary lands on a whole device pixel;
		// otherwise the stacked stripe layers show hairline seams.
		const q = dh / stripes.reduce((g, [y]) => gcd(g, y), dh);
		const devH = Math.max(
			q,
			Math.floor(((Math.min(vw / dw, vh / dh) || 1) * dh * dpr) / q) * q
		);
		app.view.scale = devH / dpr / dh;
		app.surface.style.width = `${dw * app.view.scale}px`;
		app.surface.style.height = `${dh * app.view.scale}px`;
		onLayout();
	}

	return { setup, present, layout, resume };
}
