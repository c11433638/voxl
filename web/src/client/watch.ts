// Videos of the desktop in the local browser's player: the server makes a live stream of the
// part of the screen where one plays (src/watch.rs), a few seconds behind. Meanwhile the
// page itself takes neither pictures nor sound.
//
// iPhones open their player on the whole screen only within a tap, and only for a video
// that is there already. The stream takes some seconds to begin, so the player opens with a
// short clip (waiting.ts), which the stream then takes the place of.
//
// When the server knows how long the video is, the stream has all of it, and the player its
// usual bar: the desktop's video goes where the player goes.
import type { App } from './app';
import { el, withVersion } from './app';
import { notice } from './notice';
import { gallery } from './local';
import { WAITING } from './waiting';

/** What iPhones add to videos. */
interface PhoneVideo extends HTMLVideoElement {
	webkitDisplayingFullscreen?: boolean;
	webkitEnterFullscreen?(): void;
	webkitExitFullscreen?(): void;
	webkitPresentationMode?: 'inline' | 'fullscreen' | 'picture-in-picture';
}

/** The server ends a stream that nobody asks for, as while the player is paused; and it
 * knows when the desktop went on to another video. */
const STAY_MS = 5_000;
/** A player that can't get on with a whole video by then gets a live stream of it. */
const START_MS = 15_000;
/** So close to its end, a video is played out before the next one (seconds). */
const REST = 10;
/** By then the player is on the whole screen, if the phone lets it. */
const OPEN_MS = 1500;
/** The player gets nothing else to do while it opens. */
const OPENING_MS = 500;
/** What ends the whole screen so soon after the stream came is that, and no finger. */
const SWAP_MS = 1500;

/** The server's answer to `stay`. */
interface Still {
	/** The desktop went on to another video. */
	changed: boolean;
	playing: boolean;
}

const HLS = 'application/vnd.apple.mpegurl';

// The vendored ESM build is fetched only for a player that needs Media Source.
interface HlsPlayer {
	attachMedia(video: HTMLVideoElement): void;
	loadSource(url: string): void;
	destroy(): void;
	on(
		event: string,
		callback: (event: string, data: { fatal: boolean; details: string }) => void
	): void;
}
interface HlsModule {
	default: {
		new (options: {
			startPosition: number;
			enableWorker: boolean;
			backBufferLength: number;
		}): HlsPlayer;
		Events: { ERROR: string };
	};
}
const loadHls = (): Promise<HlsModule> => import(withVersion('./hls.js'));

const token = () =>
	Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
		b.toString(16).padStart(2, '0')
	).join('');

const ask = (what: 'start' | 'stay' | 'stop' | 'note', body: string) =>
	fetch(`watch/${what}${location.search}`, {
		method: 'POST',
		body,
		keepalive: true,
	});

function player(): PhoneVideo {
	const v = document.createElement('video');
	v.controls = true;
	return v;
}

function control(label: string, tapped: () => void) {
	const b = document.createElement('button');
	b.type = 'button';
	b.textContent = label;
	b.addEventListener('click', tapped);
	return b;
}

/** `changed` hears whether the page is to show pictures, and to play sound. */
export function createWatch(
	app: App,
	changed: (pictures: boolean, sound: boolean) => void
) {
	const button = el<HTMLButtonElement>('watch-btn');
	/** The same for all streams from one tap on, for it keeps what that has allowed it. */
	let video = player();
	/** It has been the player already. */
	let used = false;
	const touch = matchMedia('(pointer: coarse)').matches;
	const native = !!video.canPlayType(HLS);
	// Chromium may advertise HLS without supporting all of our TS playlists.
	const mse =
		typeof MediaSource !== 'undefined' &&
		MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E, mp4a.40.2"');
	const useMse = mse && (!native || (!touch && !video.webkitEnterFullscreen));

	let end: (() => void) | null = null;

	const over = document.createElement('div');
	over.id = 'watching';
	over.hidden = true;
	const text = document.createElement('p');
	const whole = control('全屏播放', () => {
		if (video.paused) void video.play().catch(() => {});
		enter('button');
	});
	const back = control('回到桌面', () => end?.());
	const row = document.createElement('div');
	const pip = control('画中画', () => {
		void video
			.requestPictureInPicture()
			.catch(() => notice('当前无法进入画中画。'));
	});
	pip.hidden = true;
	const photos = control('查看原图', () => {
		end?.();
		void gallery(begin);
	});
	row.append(whole, pip, photos, back);
	over.append(video, text, row);
	document.body.append(over);

	const isWhole = () =>
		!!video.webkitDisplayingFullscreen || document.fullscreenElement === video;
	const isSmall = () =>
		document.pictureInPictureElement === video ||
		video.webkitPresentationMode === 'picture-in-picture';

	/** For the server's log: nobody sees a phone's console. */
	const note = (what: string) => {
		console.info('[voxl] watch', what);
		void ask('note', what).catch(() => {});
	};

	const state = () => {
		const {
			buffered: b,
			currentTime: t,
			videoWidth: w,
			videoHeight: h,
		} = video;
		const more = b.length ? b.end(b.length - 1) - t : 0;
		return `${w}x${h}, at ${t.toFixed(0)} s, ${more.toFixed(0)} s in hand, ready ${video.readyState}, network ${video.networkState}`;
	};

	function enter(when: string) {
		if (isWhole()) return;
		if (!touch && when !== 'button') return;
		if ((!touch || !video.webkitEnterFullscreen) && video.requestFullscreen) {
			if (when === 'button' || when === 'tap')
				void video.requestFullscreen().catch(() => (whole.hidden = false));
			return;
		}
		try {
			video.webkitEnterFullscreen?.();
		} catch (err) {
			const { name } = err as Error;
			note(`not on the whole screen (${when}): ${name}, ${state()}`);
		}
	}

	/** Has the clip ready, for `begin` to open the player with. */
	function prepare() {
		if (end || video.src === WAITING) return;
		if (used) {
			// One that was put away while it opened never gets to the whole screen again, and
			// plays without a picture.
			const next = player();
			video.replaceWith(next);
			video = next;
			used = false;
		}
		video.preload = 'auto';
		video.src = WAITING;
		video.load();
	}

	/** Has to be called in a tap. */
	function begin() {
		end?.();
		prepare();
		used = true;
		const events = new AbortController();
		const { signal } = events;
		const tapped = performance.now();
		const seconds = () => ((performance.now() - tapped) / 1000).toFixed(1);
		let of = '';
		/** The stream has taken the clip's place, and plays. */
		let streaming = false;
		let hls: HlsPlayer | undefined;
		let since = 0;
		let live = false;
		/** Where a whole video begins (seconds); null in a live stream. */
		let from: number | null = null;
		end = () => {
			const at =
				live && from !== null ? ` ${video.currentTime.toFixed(1)}` : '';
			end = null;
			events.abort();
			clearInterval(stay);
			if (document.pictureInPictureElement === video)
				void document.exitPictureInPicture().catch(() => {});
			if (document.fullscreenElement === video)
				void document.exitFullscreen().catch(() => {});
			else if (isWhole()) video.webkitExitFullscreen?.();
			hls?.destroy();
			video.pause();
			video.removeAttribute('src');
			video.load();
			over.hidden = true;
			void ask('stop', of + at).catch(() => {});
			changed(true, true);
			if (!touch && !app.waits) app.kbd.focus({ preventScroll: true });
		};
		const failed = (why: unknown) => {
			if (signal.aborted) return;
			note(`failed: ${String(why)}, ${state()}`);
			// Not while it opens.
			void opened.then(() => signal.aborted || end?.());
			notice('没能用本机播放器打开。请先让视频在桌面上播放,再试一次。', 8000);
		};
		const on = (name: string, heard: () => void) =>
			video.addEventListener(name, heard, { signal });
		const play = () =>
			void video.play().catch((err: unknown) => {
				const { name } = err as Error;
				if (name === 'NotAllowedError') note('not allowed to play');
				else if (name !== 'AbortError' && streaming) failed(err);
			});

		const opened = new Promise<void>((done) => {
			if (!touch) return done();
			const soon = () => setTimeout(done, OPENING_MS);
			on('webkitbeginfullscreen', soon);
			on('fullscreenchange', soon);
			// Not every one opens.
			setTimeout(soon, OPENING_MS);
		});
		/** Has the server make a stream of what plays now, and the player take it. */
		const open = async (how = '') => {
			const mine = token();
			const list = `watch/${mine}/live.m3u8`;
			of = mine;
			streaming = false;
			hls?.destroy();
			hls = undefined;
			pip.hidden = true;
			live = false;
			from = null;
			try {
				const answers = Promise.all([
					useMse ? loadHls() : undefined,
					ask('start', mine + how),
					// Answered once there is enough to play.
					fetch(list, { signal }),
				]);
				answers.catch(() => {});
				await opened;
				if (signal.aborted || of !== mine) return;
				// The player waits by itself for the list, which saves a round trip.
				if (!useMse) {
					streaming = true;
					since = performance.now();
					video.src = list;
					play();
				}
				const [module, started, r] = await answers;
				const answer = await r.text();
				const at = /TIME-OFFSET=([\d.]+)/.exec(answer);
				if (signal.aborted || of !== mine) return;
				if (!started.ok || !r.ok)
					return failed(`${started.status} ${r.status}`);
				from = at && Number(at[1]);
				if (module) {
					const Hls = module.default;
					const engine = new Hls({
						startPosition: from ?? -1,
						enableWorker: false,
						backBufferLength: 30,
					});
					hls = engine;
					engine.on(Hls.Events.ERROR, (_, error) => {
						if (error.fatal && !signal.aborted && of === mine)
							stuck(error.details);
					});
					streaming = true;
					since = performance.now();
					engine.attachMedia(video);
					engine.loadSource(list);
					play();
				}
			} catch (err) {
				if (of === mine) failed(err);
				return;
			}
			setTimeout(() => {
				if (!signal.aborted && of === mine && !live) stuck('does not start');
			}, START_MS);
		};
		const stuck = (why: string) => {
			if (from === null) return failed(why);
			note(`live instead: ${why}, ${state()}`);
			void open(' live');
		};
		/** Goes on with what the desktop plays now, if that is something else. */
		const follow = async () => {
			const mine = of;
			const r = await ask('stay', mine);
			const still = r.ok && ((await r.json()) as Still);
			if (signal.aborted || of !== mine || !live) return;
			if (!still) end?.();
			else if (still.changed) {
				const rest = video.duration - video.currentTime;
				if (video.ended || rest > REST) void open();
			} else if (video.ended && still.playing) {
				// It is one that repeats.
				video.currentTime = 0;
				play();
			}
		};
		const stay = setInterval(() => void follow().catch(() => {}), STAY_MS);

		const mode = () => {
			// In a small window over the desktop, which goes on below it.
			over.hidden = isSmall();
			changed(isSmall(), false);
			whole.hidden = isWhole();
		};
		const left = () => {
			const swapping = streaming && performance.now() - since < SWAP_MS;
			// The small window begins with this as well.
			setTimeout(() => {
				if (signal.aborted) return;
				mode();
				if (!touch || isSmall() || isWhole()) return;
				// Put away by hand, unless the change to the stream did it.
				if (swapping) note('left the whole screen for the stream');
				else end?.();
			}, 300);
		};
		on('enterpictureinpicture', mode);
		on('leavepictureinpicture', () => {
			mode();
			if (!touch) video.focus();
		});
		on('webkitbeginfullscreen', () => {
			note(
				`opened after ${seconds()} s with the ${streaming ? 'stream' : 'clip'}`
			);
			mode();
		});
		on('webkitendfullscreen', left);
		on('webkitpresentationmodechanged', () =>
			video.webkitPresentationMode === 'inline' ? left() : mode()
		);
		on('fullscreenchange', () => (isWhole() ? mode() : left()));
		on('loadedmetadata', () => {
			enter(streaming ? 'stream' : 'clip');
			// Most start there by themselves.
			if (
				streaming &&
				from !== null &&
				Math.abs(video.currentTime - from) > 1.5
			)
				video.currentTime = from;
		});
		on('playing', () => {
			if (!streaming || live) return;
			live = true;
			pip.hidden = touch || !document.pictureInPictureEnabled;
			const after = seconds();
			text.textContent = '';
			enter('playing');
			setTimeout(() => {
				if (signal.aborted) return;
				mode();
				const how = isWhole() ? 'on the whole screen' : 'within the page';
				note(`plays ${how} after ${after} s, ${state()}`);
			}, OPEN_MS);
		});
		// Without the clip, the player has to do with the stream.
		on('error', () => {
			if (streaming) stuck(`${video.error?.code} ${video.error?.message}`);
		});
		on('ended', () => {
			if (live && from === null) end?.();
			else void follow().catch(() => {});
		});

		text.textContent = '正在接上桌面的视频,要等几秒…';
		over.hidden = false;
		whole.hidden = touch;
		if (!touch) {
			video.focus();
			over.addEventListener(
				'keydown',
				(e) => {
					if (e.key === 'Escape' && !isWhole()) end?.();
				},
				{ signal }
			);
		}
		window.addEventListener('pagehide', () => end?.(), { signal });
		play();
		enter('tap');
		changed(false, false);

		void open();
	}
	const able = native || mse;
	let can = false,
		images = false;
	// Prime the phone player and check the page while the toolbar opens. A
	// synchronous play from the subsequent tap preserves iOS user activation.
	let checked = 0,
		playing: boolean | undefined;
	let pending: Promise<boolean> | undefined;
	function probe() {
		if (pending) return pending;
		playing = undefined;
		pending = fetch('watch/detect' + location.search, {
			method: 'POST',
			signal: AbortSignal.timeout(1800),
		})
			.then(async (r) => r.ok && (await r.json()) === true)
			.catch(() => false)
			.then((found) => {
				checked = performance.now();
				playing = found;
				pending = undefined;
				return found;
			});
		return pending;
	}
	el('home-ball').addEventListener('click', () => {
		if (can) prepare();
		if (can && images && !end) void probe();
	});
	button.addEventListener('click', async (e) => {
		if (button.disabled || app.waits || app.readOnly) return;
		if (!can || (e.shiftKey && images)) {
			void gallery(can ? begin : undefined);
			return;
		}
		if (!images || end) {
			begin();
			return;
		}
		const cached =
			touch && performance.now() - checked < 2500 ? playing : undefined;
		button.disabled = true;
		const found = cached ?? (await probe());
		button.disabled = false;
		checked = 0;
		playing = undefined;
		if (!app.desk.w || app.waits || app.readOnly || document.hidden) return;
		if (found) begin();
		else void gallery(begin);
	});
	return {
		setup(server: boolean, pictures: boolean) {
			can = server && able && !app.readOnly;
			images = pictures && !app.readOnly;
			photos.hidden = !images;
			app.tools.classList.toggle('watch', can || images);
		},
		/** The local player is open, or about to be. */
		active: () => !!end,
	};
}
