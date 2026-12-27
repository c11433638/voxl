// Wire protocol between the browser and the server (src/server.rs), and the messages
// the page and its worker exchange. One WebSocket carries everything: binary messages
// start with a type byte, text messages are JSON from the server and short
// comma-separated commands from the client.

/** Type byte of binary messages. */
export const Bin = {
	/** Server: H.264 stripe update (16-byte header, then Annex-B). */
	Video: 0x01,
	/** Server: Opus desktop audio. */
	Audio: 0x02,
	/** Server: cursor image (RGBA). */
	Cursor: 0x03,
	/** Server: clipboard image (PNG). */
	ClipImage: 0x04,
	/** Client: clipboard image (PNG). */
	ClipImageUp: 0x11,
	/** Client: microphone Opus packet. */
	MicOpus: 0x12,
	/** Client: microphone PCM (s16le mono 16 kHz). */
	MicPcm: 0x13,
} as const;

/** A horizontal band of the screen encoded as its own H.264 stream: [y, height]. */
export type Stripe = [y: number, h: number];

export interface FilesConfig {
	drop?: boolean;
	upload: boolean;
	download: boolean;
	/** Folder (relative to the shared root) the panel opens and uploads into. */
	dir: string;
}

export interface Hello {
	t: 'hello';
	w: number;
	h: number;
	/** The server's platform: 'linux' (X11) or 'macos'. */
	os?: string;
	audio: boolean;
	mic?: boolean;
	stripes?: Stripe[];
	files?: FilesConfig;
	/** The server only shows the desktop: the viewer cannot send input. */
	readOnly?: boolean;
	/** It can only be scrolled by whole notches. */
	notches?: boolean;
	/** Dynamic resolution: desktop pixels per CSS pixel of the viewer's window; `phone`:
	 * only phones resize the desktop. */
	resize?: { scale: number; phone?: boolean };
	tuning?: Tuning;
	/** The server's key for push notifications, if it has them. */
	push?: string;
	/** The server lists windows and programs, for phones to switch between. */
	home?: boolean;
	/** The server can stream a video of the desktop to a phone's own player. */
	watch?: boolean;
	/** macOS: one shared display, selected by its CoreGraphics ID. */
	displays?: { selected: number; available: { id: number; name: string }[] };
}

/** Picture and sound settings, shared by all viewers (see tuning.rs). */
export interface TuningValues {
	fps: number;
	crf: number;
	stillCrf: number;
	maxKbps: number;
	minKbps: number;
	threads: number;
	audioKbps: number;
}
export interface Tuning {
	now: TuningValues;
	/** What the server was started with. */
	defaults: TuningValues;
	maxThreads: number;
}

/** A place on the desktop, in its pixels. */
export interface Point {
	x: number;
	y: number;
}
/** One end of selected text: the middle of its line, and how high that is. */
export interface End extends Point {
	height: number;
}
/** What the drag or double tap `n` selected. */
export interface Selected {
	t: 'selected';
	n: number;
	on: boolean;
	terminal: boolean;
	/** Its beginning and end, if the server could see them. */
	ends: [End, End] | null;
}

/** What the wheel did (scroll.ts), as `frame` shows it, in desktop pixels. */
export interface Moved {
	t: 'moved';
	frame: number;
	/** Left, top, right, bottom. */
	area: [number, number, number, number];
	/** From where to where the pointer may be for that. */
	under: [number, number];
	/** Rows up, or down if negative. */
	by: number;
	/** How many rows a notch is there, if that is known. */
	step: number | null;
	background: string;
}
/** Nothing moves any more. */
export interface Rest {
	t: 'rest';
	/** The last turn that the desktop had seen by then. */
	n: number;
	/** How many rows a notch turned out to be there, if that is new. */
	area: Moved['area'] | null;
	step: number | null;
}

/** JSON text messages from the server. */
export type ServerMessage =
	| Hello
	/** `rtt`: the round trip lately in ms, 0 = not known yet. */
	| { t: 'ping'; s: number; rtt: number }
	| { t: 'clip'; d: string }
	| { t: 'clipFiles'; d: { path: string; dir: boolean }[] }
	| { t: 'clipHtml'; d: string; text: string | null }
	| { t: 'mic'; on: boolean }
	/** Whether tap `n` went into a text field. */
	| { t: 'field'; n: number; on: boolean }
	| Selected
	/** Whether `hold` or `grip` found text, so that the button is down now. */
	| { t: 'pressed'; n: number; on: boolean }
	/** Whether the page being pulled down is at its top. */
	| { t: 'pull'; on: boolean }
	| Moved
	| Rest
	| { t: 'close' };

/** Text commands to the server. */
export const cmd = {
	ack: (frame: number) => `a,${frame}`,
	move: (x: number, y: number) => `m,${x},${y}`,
	button: (button: number, down: boolean) => `b,${button},${down ? 1 : 0}`,
	/** Turn the wheel by whole notches; with the pointer's place and a
	 * number, the server says what moved. */
	notches: (dx: number, dy: number) => `s,${dx},${dy}`,
	notchesAt: (dx: number, dy: number, x: number, y: number, n: number) =>
		`s,${dx},${dy},${Math.round(x)},${Math.round(y)},${n}`,
	/** Scroll in desktop pixels; the server turns it into smooth scrolling or wheel clicks. */
	scroll: (dx: number, dy: number) => `sp,${dx.toFixed(1)},${dy.toFixed(1)}`,
	key: (keysym: number, down: boolean) => `k,${keysym},${down ? 1 : 0}`,
	/** Ask whether the click just sent went into a text field. */
	field: (n: number) => `fi,${n}`,
	/** Ask what the drag or double click between these heights selected. */
	selected: (n: number, from: number, to: number) => `se,${n},${from},${to}`,
	/** Before the second tap of two: the server looks what it changes. */
	unselected: 'sb',
	/** Select the word under the pointer, if there is text, and keep the button down. */
	hold: (n: number) => `ho,${n}`,
	/** Take hold of the selection's end at `moving`; `from`: it was made from the other. */
	grip: (n: number, fixed: Point, moving: Point, from: boolean) =>
		`gr,${n},${fixed.x},${fixed.y},${moving.x},${moving.y},${from ? 1 : 0}`,
	letGo: 'gr,0',
	/** Pulling a page down: 0 begins, 1 asks whether it is at its top, 2 reloads it then. */
	pull: (step: 0 | 1 | 2) => `pu,${step}`,
	releaseAll: 'r',
	clipboard: (text: string) => `c,${text}`,
	richClipboard: (text: string, html: string) =>
		`ch,${JSON.stringify({ t: text, h: html })}`,
	/** Text to type as it is, from an input method. */
	text: (text: string) => `t,${text}`,
	/** The low-data picture (gray, coarser) on or off. */
	eco: (on: boolean) => `eco,${on ? 1 : 0}`,
	/** A desktop browser took over: undo the size a phone gave the desktop. */
	phoneDone: 'pd',
	/** A desktop browser picks the desktop's size, where phones may change it too. */
	resolution: (w: number, h: number) => `res,${w},${h}`,
	/** Change shared settings; null for the server's defaults. */
	tune: (change: Partial<TuningValues> | null) =>
		`set,${JSON.stringify(change)}`,
	video: (on: boolean) => `v,${on ? 1 : 0}`,
	audio: (on: boolean) => `au,${on ? 1 : 0}`,
	/** How the sound played, for the server's log. */
	sound: (r: SoundReport) => `so,${r.gaps},${r.ms}`,
	mic: (on: boolean) => `mi,${on ? 1 : 0}`,
	/** Ask for a desktop of this size (dynamic resolution). */
	resize: (w: number, h: number) => `sz,${w},${h}`,
	/** For the server's log: a phone's page was off its place by so many pixels. */
	crooked: (by: number[]) => `of,${by.join()}`,
	display: (id: number) => `ds,${id}`,
	keyframe: 'kf',
	pong: (sent: number) => `po,${sent}`,
} as const;

/** Header of a video message (after the type byte). */
export interface VideoHeader {
	key: boolean;
	frame: number;
	/** Server-side pipeline time (capture to send), in 0.1 ms. */
	pipe: number;
	stripe: number;
	/** Stripe updates that make up this frame. */
	parts: number;
}

export function parseVideoHeader(b: Uint8Array): VideoHeader {
	const u32 = (i: number) =>
		((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
	return {
		key: (b[1] & 1) === 1,
		frame: u32(2),
		pipe: u32(6),
		stripe: b[10],
		parts: b[12],
	};
}
export const VIDEO_HEADER_BYTES = 16;

// ---- page <-> worker ----

export interface StripeFrame {
	i: number;
	y: number;
	frame: VideoFrame;
}

export interface Stats {
	t: 'stats';
	fps: number;
	/** Sound packets a second; none while the desktop is silent. */
	sound: number;
	kbps: number;
	decodeMs: number;
	pipeMs: number;
	/** The network's round trip in ms, 0 = not known yet. */
	rttMs: number;
	codec: string | null;
	stripes: number;
	dropped: number;
	queue: number;
}

/** Worker -> page. Server messages other than ping and close are forwarded as is. */
export type FromWorker =
	/** A picture, and what scrolled in it. */
	| { t: 'frames'; parts: StripeFrame[]; moves: (Moved | Rest)[] }
	/** The same, of what the worker presents itself. */
	| { t: 'copies'; parts: StripeFrame[]; moves: (Moved | Rest)[] }
	| { t: 'status'; s: 'open' | 'closed' }
	| { t: 'cursor'; buf: ArrayBuffer }
	| { t: 'clipImage'; buf: ArrayBuffer }
	| { t: 'log'; s: string }
	| Stats
	| Exclude<ServerMessage, { t: 'ping' } | { t: 'close' } | Moved>;

/** Page -> worker. */
export type ToWorker =
	| { t: 'init'; canvas: OffscreenCanvas; url: string; presentToMain: boolean }
	| { t: 'send'; d: string }
	| { t: 'sendBin'; d: ArrayBuffer }
	| { t: 'video'; on: boolean }
	/** Send copies of the pictures, too. */
	| { t: 'copies'; on: boolean }
	/** Take the desktop's sound, once there is something to play it with. */
	| { t: 'audio'; on: boolean }
	/** Connect, or close the socket and stay disconnected. */
	| { t: 'connect'; on: boolean }
	| { t: 'audioPort'; port: MessagePort };

/** Desktop audio worklet -> worker: gaps in the last seconds, and how much sound it keeps
 * back now (ms). */
export interface SoundReport {
	gaps: number;
	ms: number;
}
/** Worker -> desktop audio worklet: one decoded chunk, planar; null once it is silent. */
export interface PcmChunk {
	l: Float32Array;
	r: Float32Array;
}
