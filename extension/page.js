// Runs within every page, as the page's own scripts do and before them: finds the video that
// plays, and where its file is, and reads that as the page would (Telegram's come from within
// the page alone). For players that put a video together from pieces (Media Source
// Extensions), as YouTube's does, it hands on those pieces. Answers bridge.js.
// oxlint-disable unicorn/consistent-function-scoping -- the page must not see any of this
(() => {
	/** So many of the last playlists are compared with a video. */
	const LOOKED_AT = 24;
	/** Pieces kept of one track of a video (bytes). */
	const KEPT = 120e6;
	/** Seconds that may be missing between two pieces, or at the end. */
	const GAP = 0.35;
	const END = 0.6;
	/** The page gets more of a video when it is told to be there. When it has brought
	 * nothing for so long, it is told in other ways, but not for ever. */
	const MORE_MS = 700;
	const NEXT_MS = 1500;
	const PLAY_MS = 2000;
	const AGAIN_MS = 4000;
	const TRIES = 4;
	/** The height of good pictures, and how far others go before those (seconds). */
	const GOOD = 720;
	const SOON = 9;
	const GOOD_MS = 6000;
	/** voxl goes on so far before the end of what it was given last (seconds). */
	const BACK = 3.5;

	const { fetch } = window;

	/** Playlists (HLS) that the page has loaded. */
	const lists = [];
	try {
		new PerformanceObserver((seen) => {
			for (const { name } of seen.getEntries())
				if (/\.m3u8(\?|$)/.test(name) && !lists.includes(name))
					lists.push(name);
			if (lists.length > 400) lists.splice(0, 100);
		}).observe({ type: 'resource', buffered: true });
	} catch {}

	// Pieces of MP4 files: boxes within boxes, each with its length and its name.

	const bytes = (d) =>
		ArrayBuffer.isView(d)
			? new Uint8Array(d.buffer, d.byteOffset, d.byteLength)
			: new Uint8Array(d);
	const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
	function join(...parts) {
		const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
		let at = 0;
		for (const p of parts) {
			all.set(p, at);
			at += p.length;
		}
		return all;
	}

	/** The boxes in `b`: name, all of the box, what is in it. */
	function* boxes(b) {
		const v = view(b);
		let at = 0;
		while (at + 8 <= b.length) {
			let size = v.getUint32(at);
			let head = 8;
			if (size === 1 && at + 16 <= b.length) {
				size = Number(v.getBigUint64(at + 8));
				head = 16;
			}
			if (size < head || at + size > b.length) return;
			const name = String.fromCharCode(...b.subarray(at + 4, at + 8));
			yield {
				name,
				all: b.subarray(at, at + size),
				inside: b.subarray(at + head, at + size),
				end: at + size,
			};
			at += size;
		}
	}
	const box = (b, ...path) =>
		path.reduce(
			(in_, name) =>
				in_ && [...boxes(in_)].find((x) => x.name === name)?.inside,
			b
		);

	/** The pictures of a video, or its sound, as the page has got them. */
	class Track {
		/** What a file begins with; it changes with the quality. */
		init = null;
		/** { from, to, init, data }, in the order they came. */
		pieces = [];
		#size = 0;
		#rest = new Uint8Array(0);
		#first = null;
		#moof = null;
		#scale = 1;
		#each = 0;
		constructor(mime) {
			this.mime = mime;
			this.sound = mime.startsWith('audio/');
		}
		/** What came last won't go on. */
		cut() {
			this.#rest = new Uint8Array(0);
			this.#moof = null;
		}
		push(data, offset) {
			const b = join(this.#rest, data);
			let done = 0;
			for (const { name, all, inside, end } of boxes(b)) {
				done = end;
				if (name === 'ftyp') this.#first = all.slice();
				else if (name === 'moov') this.#begin(inside, all);
				else if (name === 'moof') this.#moof = all.slice();
				else if (name === 'mdat' && this.#moof && this.init) {
					this.#add(this.#moof, all, offset);
					this.#moof = null;
				}
			}
			this.#rest = b.slice(done);
		}
		#begin(moov, all) {
			const mdhd = box(moov, 'trak', 'mdia', 'mdhd');
			const tkhd = box(moov, 'trak', 'tkhd');
			const trex = box(moov, 'mvex', 'trex');
			if (!mdhd || !tkhd) return;
			this.#scale = view(mdhd).getUint32(mdhd[0] === 1 ? 20 : 12);
			this.#each = trex ? view(trex).getUint32(12) : 0;
			const data = join(this.#first ?? new Uint8Array(0), all);
			// Most come again after every jump.
			const same =
				this.init?.data.length === data.length &&
				this.init.data.every((x, i) => x === data[i]);
			if (same) return;
			const v = view(tkhd);
			const side = (at) => v.getUint32(tkhd.length - at) / 65_536;
			const height = Math.min(side(8), side(4));
			this.init = { data, height, good: this.sound || height >= GOOD };
		}
		#add(moof, mdat, offset) {
			const traf = box(moof, 'moof', 'traf');
			const tfdt = traf && box(traf, 'tfdt');
			const tfhd = traf && box(traf, 'tfhd');
			if (!tfdt || !tfhd) return;
			const v = view(tfdt);
			const long = tfdt[0] === 1;
			const begin = long ? Number(v.getBigUint64(4)) : v.getUint32(4);
			const from = begin / this.#scale + offset;
			if (offset) {
				// The page's own shift, which nobody else knows of.
				const to = Math.max(0, Math.round(from * this.#scale));
				if (long) v.setBigUint64(4, BigInt(to));
				else v.setUint32(4, to);
			}
			let each = this.#each;
			let flags = view(tfhd).getUint32(0) & 0xff_ff_ff;
			if (flags & 8)
				each = view(tfhd).getUint32(
					8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0)
				);
			let time = 0;
			for (const { name, inside } of boxes(traf)) {
				if (name !== 'trun') continue;
				const t = view(inside);
				flags = t.getUint32(0) & 0xff_ff_ff;
				const n = t.getUint32(4);
				if (!(flags & 0x1_00)) {
					time += n * each;
					continue;
				}
				let at = 8 + (flags & 1 ? 4 : 0) + (flags & 4 ? 4 : 0);
				const step =
					[0x1_00, 0x2_00, 0x4_00, 0x8_00].filter((f) => flags & f).length * 4;
				for (let i = 0; i < n; i++, at += step) time += t.getUint32(at);
			}
			const { init } = this;
			const old = this.pieces.findIndex(
				(p) => p.init === init && Math.abs(p.from - from) < 0.01
			);
			if (old >= 0) this.#size -= this.pieces.splice(old, 1)[0].data.length;
			const data = join(moof, mdat);
			this.pieces.push({ from, to: from + time / this.#scale, init, data });
			this.#size += data.length;
			while (this.#size > KEPT) this.#size -= this.pieces.shift().data.length;
			given?.();
		}
	}

	/** The media sources by their addresses, and what is known of them. */
	const sources = new Map();
	const known = new WeakMap();
	const about = (source) => {
		if (!known.has(source)) known.set(source, { tracks: [], ended: false });
		return known.get(source);
	};
	/** Does what a function of the page's does, and then `also`, which must not disturb it. */
	function follow(of, name, also) {
		const own = of[name];
		of[name] = function (...args) {
			const done = own.apply(this, args);
			try {
				also.call(this, done, ...args);
			} catch (err) {
				console.debug('[voxl]', err);
			}
			return done;
		};
	}
	if (window.MediaSource && window.SourceBuffer) {
		const track = new WeakMap();
		const { MediaSource: M, SourceBuffer: B } = window;
		follow(M.prototype, 'addSourceBuffer', function (buffer, mime) {
			const t = new Track(String(mime));
			about(this).tracks.push(t);
			track.set(buffer, t);
		});
		follow(M.prototype, 'endOfStream', function () {
			about(this).ended = true;
		});
		follow(URL, 'createObjectURL', (url, of) => {
			if (!(of instanceof M)) return;
			if (sources.size > 40) sources.delete(sources.keys().next().value);
			sources.set(url, new WeakRef(of));
		});
		const { appendBuffer } = B.prototype;
		B.prototype.appendBuffer = function (data) {
			const t = track.get(this);
			// Before the page may use its memory for something else.
			const copy = t && /\/mp4/.test(t.mime) && bytes(data).slice();
			const offset = this.timestampOffset;
			appendBuffer.call(this, data);
			try {
				if (copy) t.push(copy, offset);
			} catch (err) {
				console.debug('[voxl]', err);
			}
		};
		follow(B.prototype, 'abort', function () {
			track.get(this)?.cut();
		});
		if (/(^|\.)youtube(-nocookie)?\.com$/.test(location.hostname)) {
			// It has all its videos as MP4 too, the only kind that is understood here.
			const can = M.isTypeSupported;
			M.isTypeSupported = (type) =>
				!/webm|av01|vp0?9/i.test(type) && can.call(M, type);
			// Nor would a worker's pieces come by here.
			try {
				Object.defineProperty(M, 'canConstructInDedicatedWorker', {
					value: false,
				});
			} catch {}
		}
	}
	const sourceOf = (video) => {
		const source = sources.get(video.currentSrc)?.deref() ?? video.srcObject;
		return source && known.get(source);
	};

	/** The last file read that is only in the page's memory. */
	let blob = null;
	const whole = async (url) => {
		if (blob?.url !== url)
			blob = { url, data: await (await fetch(url)).blob() };
		return blob.data;
	};

	/** How long the videos of playlists are, by their addresses. */
	const lengths = new Map();
	const read = async (url) => (await fetch(url)).text();
	async function lengthOf(url) {
		let text = await read(url);
		const one = /^#EXT-X-STREAM-INF:.*\n(?:#.*\n)*(.+)$/m.exec(text)?.[1];
		// All qualities last as long.
		if (one) text = await read(new URL(one.trim(), url));
		const pieces = [...text.matchAll(/^#EXTINF:([\d.]+)/gm)];
		const length = pieces.reduce((all, [, s]) => all + Number(s), 0);
		return { url, all: !!one, length };
	}
	/** The playlist that is as long as the video: the one with all qualities, if there is. */
	async function asLong(video) {
		const all = await Promise.all(
			lists.slice(-LOOKED_AT).map((l) => {
				if (!lengths.has(l))
					lengths.set(
						l,
						lengthOf(l).catch(() => null)
					);
				return lengths.get(l);
			})
		);
		const same = all.filter(
			(k) => k && Math.abs(k.length - video.duration) < 0.5
		);
		return (same.findLast((k) => k.all) ?? same.at(-1))?.url;
	}

	/** Where all of a video is: a file, a playlist, or in pieces that come by here. */
	async function place(video) {
		// X: a video's number is in the addresses of its picture and of its playlists. The one
		// in the topmost folder has all qualities.
		const number = /_video(?:_thumb)?\/(\d{10,})\//.exec(video.poster)?.[1];
		const [list] = lists
			.filter((l) => number && l.includes(`/${number}/`))
			.map((l) => ({ url: l, depth: new URL(l).pathname.split('/').length }))
			.toSorted((a, b) => a.depth - b.depth);
		if (list) return { kind: 'list', url: list.url };
		const url = video.currentSrc;
		if (/^https?:/.test(url))
			return { kind: /\.m3u8(\?|$)/.test(url) ? 'list' : 'file', url };
		const source = sourceOf(video);
		if (!source && url && (await whole(url).catch(() => null)))
			return { kind: 'file', url };
		if (lists.length) {
			const same = await asLong(video);
			if (same) return { kind: 'list', url: same };
		}
		const { tracks = [] } = source ?? {};
		const good = tracks.length && tracks.every((t) => t.init);
		if (good && !video.mediaKeys && Number.isFinite(video.duration))
			return { kind: 'pieces', url: null };
		const why = `${location.hostname}, ${url ? url.split(':')[0] : 'no address'}, ${lists.length} playlists, ${number ? 'a number' : 'no number'}, tracks: ${tracks.map((t) => t.mime + (t.init ? '' : ' (unknown)')).join(' + ') || 'none'}`;
		return { kind: 'none', url: null, why };
	}

	/** The one that plays, with sound, in plain view; and how sure that is. */
	function best() {
		let most = 0;
		let found = null;
		if (document.visibilityState !== 'visible') return [found, most];
		for (const v of document.querySelectorAll('video')) {
			const r = v.getBoundingClientRect();
			const w = Math.min(r.right, innerWidth) - Math.max(r.left, 0);
			const h = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
			if (v.readyState < 1 || w < 40 || h < 40) continue;
			const score = w * h * (v.paused ? 1 : 1e4) * (v.muted ? 1 : 1e2);
			if (score > most) [most, found] = [score, v];
		}
		// Windows behind others count as visible too.
		return [found, document.hasFocus() ? most * 1e3 : most];
	}

	/** The video in use. */
	let current = null;
	/** Hands on what has come, if somebody wants that. */
	let given = null;
	/** How far the pieces are wanted (seconds). */
	let until = 0;
	let quiet = () => {};

	/** Hands on the pieces of the video from a time on, until `until`, in order and with
	 * nothing missing, and has the page get what it hasn't yet. */
	function hand(from, say) {
		quiet();
		let video = current;
		const { duration } = video;
		let source = sourceOf(video);
		const tracks = source.tracks.map((of) => ({
			of,
			n: of.sound ? 1 : 0,
			next: from,
			init: null,
			done: false,
		}));
		const began = performance.now();
		let last = began - MORE_MS;
		let asked = 0;
		let tries = 0;
		// Small windows get small pictures.
		const player = document.querySelector('#movie_player');
		const levels = player?.getAvailableQualityLevels?.() ?? [];
		const better =
			levels.includes('hd720') &&
			!tracks.every((t) => t.of.init.good) &&
			!!player.setPlaybackQualityRange;
		if (better) player.setPlaybackQualityRange('hd720', 'hd720');
		const fits = (t, p) => {
			if (p.from > t.next + GAP || p.to <= t.next + 0.02) return false;
			return !t.init || p.init === t.init;
		};
		const find = (t) =>
			t.of.pieces.findLast((p) => fits(t, p) && p.init.good) ??
			t.of.pieces.findLast((p) => fits(t, p));
		const covers = (at) => (p) => p.from <= at && p.to > at;
		/** The page went over to another quality, and has more of that. */
		const left = ({ of: { pieces }, init, next }) =>
			pieces
				.slice(pieces.findLastIndex((p) => p.init === init) + 1)
				.some(covers(next + 0.02));
		/** There is more of a good one to go on with. */
		const bettered = ({ of: { pieces }, init, next }) =>
			!init.good &&
			next > from + SOON &&
			pieces.some((p) => p.init.good && covers(next - BACK)(p));
		const note = (text) => say({ track: 0, note: text });
		/** For voxl's log, as nobody sees the page then. */
		const state = () => {
			const { buffered: b, currentTime, readyState, paused, seeking } = video;
			const has = Array.from(
				{ length: b.length },
				(_, i) => `${b.start(i).toFixed(1)}-${b.end(i).toFixed(1)}`
			);
			const got = tracks.map(({ of: { pieces }, next }) => {
				const p = pieces.at(-1);
				const newest = p ? `${p.from.toFixed(1)}-${p.to.toFixed(1)}` : 'none';
				return `${next.toFixed(1)} wanted, ${pieces.length} pieces, the last ${newest}`;
			});
			return `at ${currentTime.toFixed(1)}, ready ${readyState}, ${paused ? 'paused' : 'playing'}${seeking ? ', seeking' : ''}, player ${player?.getPlayerState?.()}, buffered ${has.join(' ') || 'nothing'}; ${got.join('; ')}`;
		};
		/** The page may put another video, or another source of it, in the place of this. */
		const renew = () => {
			const v = video.isConnected ? video : (best()[0] ?? video);
			const s = sourceOf(v);
			if (!s || s === source || s.tracks.length < tracks.length) return;
			if (!s.tracks.every((t) => t.init)) return;
			current = v;
			[video, source] = [v, s];
			for (const t of tracks)
				t.of = s.tracks.find((of) => of.sound === t.of.sound) ?? t.of;
			note('it began anew');
		};
		/** Ends the playing without sound. */
		let rest = () => {};
		const play = () => {
			rest();
			const v = video;
			const { muted } = v;
			v.muted = true;
			v.play().catch(() => {});
			rest = () => {
				v.pause();
				v.muted = muted;
				rest = () => {};
			};
		};
		const go = (to) => {
			// YouTube may not follow when others move its video.
			if (player?.seekTo && tries === 2) player.seekTo(to, true);
			else video.currentTime = to;
		};
		const give = () => {
			renew();
			for (const t of tracks) {
				let p;
				while (!t.done && (p = find(t))) {
					const poor = better && !p.init.good && t.next > from + SOON;
					if (poor && performance.now() - began < GOOD_MS) break;
					if (!t.init) {
						t.init = p.init;
						say({ track: t.n }, p.init.data);
					}
					t.next = p.to;
					last = performance.now();
					if (tries > 1)
						note(`more came ${Math.round(last - asked)} ms after try ${tries}`);
					tries = 0;
					say({ track: t.n, to: p.to }, p.data);
				}
				const end = duration - END;
				if (t.next < end - (source.ended ? 3 : 0) || t.done) continue;
				t.done = true;
				say({ track: t.n, end: true });
			}
			// It goes on in another quality: voxl has to begin anew with that.
			const cut = tracks.some(
				(t) => !t.done && t.init && (left(t) || bettered(t))
			);
			if (!cut) return;
			for (const t of tracks) {
				if (!t.done) say({ track: t.n, end: true, cut: t.next });
				t.done = true;
			}
		};
		const more = () => {
			give();
			const open = tracks.filter((t) => !t.done);
			if (!open.length) return quiet();
			const now = performance.now();
			const at = Math.min(...open.map((t) => t.next));
			if (at >= until) return rest();
			const wait = [MORE_MS, NEXT_MS, PLAY_MS][tries] ?? AGAIN_MS;
			if (now - (tries ? asked : last) < wait || tries > TRIES) return;
			tries++;
			asked = now;
			if (tries > 1 || at === from) note(`try ${tries}: ${state()}`);
			if (tries > TRIES) return rest();
			// The page is somewhere else, or thinks that it has enough.
			const to = at > from ? Math.max(from, at - 1) : from;
			const there = Math.abs(video.currentTime - to) < 0.5;
			go(there && tries !== 2 ? to + 0.4 : to);
			if (tries > 2) play();
		};
		const timer = setInterval(more, 200);
		given = give;
		quiet = () => {
			clearInterval(timer);
			rest();
			given = null;
			quiet = () => {};
		};
		more();
		const heights = tracks.map((t) => t.init?.height ?? 'none yet').join('+');
		const all = tracks.map(({ of: { pieces } }) =>
			Math.round(pieces.reduce((n, p) => n + p.to - p.from, 0))
		);
		const age = Math.round(performance.now() / 1000);
		return `${heights} of ${levels.join(' ') || 'unknown'}; ${all.join('+')} s in all, ${age} s after it was opened`;
	}

	const does = {
		find() {
			const [v, score] = best();
			if (!v) return null;
			quiet();
			current = v;
			return { score };
		},
		async place() {
			const v = current;
			return {
				...(await place(v)),
				at: v.currentTime,
				length: Number.isFinite(v.duration) ? v.duration : 0,
				playing: !v.paused && !v.ended,
				loop: v.loop,
			};
		},
		go({ to, play }) {
			quiet();
			if (to !== undefined) current.currentTime = to;
			if (play) current.play().catch(() => {});
			else current.pause();
		},
		/** Has pieces from a time on come, until another. */
		pieces({ from, to }, say) {
			until = to;
			const quality = hand(from, say);
			return { quality, sound: sourceOf(current).tracks.some((t) => t.sound) };
		},
		until({ to }) {
			until = to;
		},
		async read({ url, from, to }) {
			if (url.startsWith('blob:')) {
				const all = await whole(url);
				const data = new Uint8Array(
					await all.slice(from, to + 1).arrayBuffer()
				);
				return {
					status: 206,
					type: all.type,
					size: all.size,
					start: from,
					data,
				};
			}
			const r = await fetch(url, { headers: { range: `bytes=${from}-${to}` } });
			const range = /(\d+)-\d+\/(\d+)$/.exec(
				r.headers.get('content-range') ?? ''
			);
			const data = new Uint8Array(await r.arrayBuffer());
			return {
				status: r.status,
				type: r.headers.get('content-type'),
				start: range ? Number(range[1]) : 0,
				size: range ? Number(range[2]) : data.length,
				data,
			};
		},
	};

	addEventListener(
		'message',
		function first(e) {
			if (e.source !== window || e.data !== 'voxl' || !e.ports[0]) return;
			e.stopImmediatePropagation();
			removeEventListener('message', first, true);
			const [port] = e.ports;
			port.addEventListener(
				'message',
				async ({ data: { id, what, ...rest } }) => {
					const say = (piece, data) => port.postMessage({ id, piece, data });
					try {
						const { data, ...answer } = (await does[what](rest, say)) ?? {};
						port.postMessage({ id, answer, data });
					} catch (err) {
						port.postMessage({ id, error: String(err) });
					}
				}
			);
			port.start();
		},
		true
	);
})();
