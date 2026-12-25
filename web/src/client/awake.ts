// Keeps this device's screen on while the desktop plays a video or sound: a phone only
// sees that nobody touches it, and switches off.

/** Pictures a second from here on are a video, not a blinking cursor or a clock. */
const MOVING = 5;
/** Sound comes in packets of 20 ms, and none come while the desktop is silent. */
const SOUNDING = 25;
/** Seconds of playing before the screen is kept on, so a short sound doesn't count. */
const START = 4;
/** Seconds without playing until the phone may switch off: videos stop to load, too. */
const STOP = 15;

export function createAwake() {
	const wakeLock = navigator.wakeLock as WakeLock | undefined;
	let lock: WakeLockSentinel | null = null;
	let asking = false;
	let allowed = false;
	let on = false;
	/** Seconds in a row, going down again while the desktop does the opposite. */
	let playing = 0;
	let still = 0;

	/** Gets or gives back the lock, whichever is due. */
	async function update() {
		if (!wakeLock || asking) return;
		if (!on) {
			const old = lock;
			lock = null;
			await old?.release().catch(() => {});
			return;
		}
		// Hiding the page ends it.
		if (document.hidden || (lock && !lock.released)) return;
		asking = true;
		try {
			lock = await wakeLock.request('screen');
			allowed = true;
		} catch {
			// Not allowed now, such as in low power mode; the next second asks again.
		}
		asking = false;
		if (!on) void update();
	}

	// iPhones allow it only during a tap, but from then on always. The video may well start
	// long after the last one.
	async function allow() {
		if (!wakeLock || allowed || asking) return;
		asking = true;
		try {
			const first = await wakeLock.request('screen');
			allowed = true;
			await first.release();
		} catch {}
		asking = false;
		void update();
	}
	for (const type of ['touchend', 'click', 'keydown'])
		window.addEventListener(type, () => void allow(), {
			capture: true,
			passive: true,
		});
	document.addEventListener('visibilitychange', () => void update());

	return {
		/** Once a second: how many pictures and sound packets came per second. */
		seen(fps: number, sound: number) {
			if (fps >= MOVING || sound >= SOUNDING) {
				still = 0;
				if (++playing >= START) on = true;
			} else {
				playing = Math.max(0, playing - 1);
				if (++still >= STOP) on = false;
			}
			void update();
		},
	};
}
