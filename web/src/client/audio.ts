// Desktop audio: the worker decodes Opus and posts PCM straight to the player worklet
// over a MessageChannel, so audio never waits on the main thread.
import type { App } from './app';
import { withVersion } from './app';

/** Seconds of silence after which other apps may be heard along again. */
const QUIET = 10;

/** iPhones (navigator.audioSession) take a page's sound for an extra, which the switch at
 * their side silences, unless it says that it is playing media. */
interface AudioSession {
	type: 'auto' | 'playback';
}

export type Audio = ReturnType<typeof createAudio>;

export function createAudio(app: App) {
	const { audioSession } = navigator as { audioSession?: AudioSession };
	let quiet = QUIET;
	let recording = false;
	/** Media stops the music of other apps, so only while there is something to hear. */
	function setType() {
		const type = quiet < QUIET && !recording ? 'playback' : 'auto';
		if (audioSession && audioSession.type !== type) audioSession.type = type;
	}

	let started = false;
	let ac: AudioContext | null = null;

	/** Starts (or resumes) playback; browsers only allow it after a user gesture. */
	async function start() {
		if (ac) {
			// Also 'interrupted': iPhones stop the sound for calls and other apps.
			if (ac.state !== 'running') ac.resume().catch(() => {});
			return;
		}
		if (started || typeof AudioDecoder === 'undefined') return;
		started = true;
		try {
			// Phones need the longer buffer: they are busy showing the picture.
			const phone = matchMedia('(pointer: coarse)').matches;
			ac = new AudioContext({
				latencyHint: phone ? 'balanced' : 'interactive',
				sampleRate: 48000,
			});
			await ac.audioWorklet.addModule(withVersion('audio.js'));
			const node = new AudioWorkletNode(ac, 'pcm-player', {
				outputChannelCount: [2],
			});
			node.connect(ac.destination);
			const ch = new MessageChannel();
			node.port.postMessage({ port: ch.port2 }, [ch.port2]);
			app.post({ t: 'audioPort', port: ch.port1 }, [ch.port1]);
			if (ac.state !== 'running') ac.resume().catch(() => {});
		} catch (err) {
			console.warn('[voxl] audio unavailable', err);
		}
	}
	// Not only the desktop unlocks sound: so do the toolbar and the settings. For a finger,
	// browsers count lifting it as the gesture, not putting it down.
	for (const type of [
		'pointerdown',
		'pointerup',
		'touchend',
		'click',
		'keydown',
	])
		window.addEventListener(type, () => void start(), {
			capture: true,
			passive: true,
		});
	document.addEventListener('visibilitychange', () => {
		if (!document.hidden) void start();
	});
	return {
		start,
		/** Once a second: whether there was any sound. */
		heard(any: boolean) {
			quiet = any ? 0 : quiet + 1;
			setType();
		},
		/** The microphone doesn't open while the page is playing media. */
		recording(on: boolean) {
			recording = on;
			setType();
		},
	};
}
