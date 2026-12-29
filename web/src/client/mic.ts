// Microphone: capture -> Opus (WebCodecs) -> server, which feeds the VM's microphone.
import { Bin, cmd } from '../protocol';
import type { App } from './app';
import { el, withVersion } from './app';
import type { Audio } from './audio';
import { notice } from './notice';

const RATE = 48000;
/** How long the microphone waits for a broken connection to come back. */
const RECONNECT_MS = 30_000;

export function createMic(app: App, sound: Audio) {
	const btn = el<HTMLButtonElement>('mic-btn');
	let on = false;
	let starting = false;
	let generation = 0;
	let giveUp: number | undefined;
	let stream: MediaStream | null = null;
	let ctx: AudioContext | null = null;
	let enc: AudioEncoder | null = null;
	let ts = 0;

	function show() {
		btn.classList.toggle('on', on);
		btn.setAttribute('aria-pressed', String(on));
		if (!btn.classList.contains('err'))
			btn.title = on ? '关闭麦克风' : '打开麦克风';
		// While the mic is live the toolbar stays up as a recording indicator.
		app.tools.classList.toggle('mic-on', on);
	}

	function setup(enabled: boolean) {
		const available = enabled && !!navigator.mediaDevices?.getUserMedia;
		app.tools.classList.toggle('mic', available);
		if (!available) stop();
		clearTimeout(giveUp);
		// To the server, a new connection is a new viewer.
		if (on) app.send(cmd.mic(true));
	}

	/** The connection broke: a short interruption doesn't end the microphone. */
	function closed() {
		if (document.hidden) stop();
		clearTimeout(giveUp);
		if (on) giveUp = window.setTimeout(stop, RECONNECT_MS);
	}

	async function opusEncoder(): Promise<AudioEncoder | null> {
		if (typeof AudioEncoder === 'undefined') return null;
		const base: AudioEncoderConfig = {
			codec: 'opus',
			sampleRate: RATE,
			numberOfChannels: 1,
			bitrate: 32000,
		};
		const voip = {
			...base,
			opus: { frameDuration: 20000, application: 'voip' },
		} as AudioEncoderConfig;
		// Try the VoIP-tuned config first, then the plain one, in order.
		for (const config of [voip, base]) {
			try {
				// oxlint-disable-next-line no-await-in-loop
				if (!(await AudioEncoder.isConfigSupported(config)).supported) continue;
				const e = new AudioEncoder({
					output: (chunk) => {
						const b = new Uint8Array(chunk.byteLength);
						chunk.copyTo(b);
						app.sendBin(Bin.MicOpus, b);
					},
					error: (err) => console.warn('[voxl] microphone encoder', err),
				});
				e.configure(config);
				return e;
			} catch {}
		}
		return null;
	}

	function onChunk(f: Float32Array<ArrayBuffer>) {
		if (!on) return;
		if (enc && enc.state === 'configured') {
			const data = new AudioData({
				format: 'f32-planar',
				sampleRate: RATE,
				numberOfFrames: f.length,
				numberOfChannels: 1,
				timestamp: ts,
				data: f,
			});
			ts += 20000;
			enc.encode(data);
			data.close();
		} else {
			// No WebCodecs audio encoder (older Safari/Firefox): send 16-bit PCM, at a third
			// of the rate, which is plenty for speech and all that a phone's network takes.
			const pcm = new Int16Array(f.length / 3);
			for (let i = 0; i < pcm.length; i++) {
				const s = (f[3 * i] + f[3 * i + 1] + f[3 * i + 2]) / 3;
				pcm[i] = Math.max(-1, Math.min(1, s)) * 32767;
			}
			app.sendBin(Bin.MicPcm, new Uint8Array(pcm.buffer));
		}
	}

	async function start() {
		// Its permission question may still be open.
		if (starting || app.waits || app.readOnly) return;
		const attempt = ++generation;
		starting = true;
		sound.recording(true);
		btn.classList.remove('err');
		try {
			const acquired = await navigator.mediaDevices.getUserMedia({
				audio: {
					channelCount: 1,
					echoCancellation: true,
					noiseSuppression: true,
					autoGainControl: true,
				},
			});
			if (attempt !== generation) {
				acquired.getTracks().forEach((t) => t.stop());
				return;
			}
			stream = acquired;
			// Unplugged, or its permission was taken back.
			stream.getAudioTracks()[0].addEventListener('ended', stop);
			ctx = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' });
			await ctx.audioWorklet.addModule(withVersion('mic.js'));
			if (attempt !== generation) return;
			const encoder = await opusEncoder();
			if (attempt !== generation) {
				encoder?.close();
				return;
			}
			enc = encoder;
			const node = new AudioWorkletNode(ctx, 'mic-capture', {
				numberOfInputs: 1,
				numberOfOutputs: 0,
				channelCount: 1,
				channelCountMode: 'explicit',
			});
			node.port.addEventListener(
				'message',
				(e: MessageEvent<Float32Array<ArrayBuffer>>) => onChunk(e.data)
			);
			node.port.start();
			ctx.createMediaStreamSource(stream).connect(node);
			if (ctx.state !== 'running') await ctx.resume();
			if (attempt !== generation) return;
			on = true;
			app.send(cmd.mic(true));
		} catch (err) {
			if (attempt !== generation) return;
			console.warn('[voxl] microphone unavailable', err);
			stop();
			btn.classList.add('err');
			btn.title =
				err instanceof DOMException && err.name === 'NotAllowedError'
					? '麦克风权限被拒绝,请在浏览器里允许'
					: '没有可用的麦克风';
			// Phones have put the button out of sight again (home.ts).
			if (app.tools.classList.contains('touch')) notice(`${btn.title}。`);
		} finally {
			starting = false;
		}
		// iPhones interrupt the sound when the microphone goes on or off.
		void sound.start();
		show();
	}

	function stop() {
		generation++;
		clearTimeout(giveUp);
		const live = !!stream;
		if (on) app.send(cmd.mic(false));
		on = false;
		stream?.getTracks().forEach((t) => t.stop());
		ctx?.close().catch(() => {});
		if (enc && enc.state !== 'closed') {
			try {
				enc.close();
			} catch {}
		}
		stream = null;
		ctx = null;
		enc = null;
		sound.recording(false);
		if (live) void sound.start();
		show();
	}

	btn.addEventListener('click', () => (on ? stop() : start()));
	document.addEventListener('visibilitychange', () => {
		// iPhones interrupt it for calls and other apps.
		if (!document.hidden && on) ctx?.resume().catch(() => {});
	});
	return { setup, stop, closed };
}
