// What the page's modules share: the worker, the main elements and the desktop geometry.
import type { ToWorker } from '../protocol';

export interface App {
	worker: Worker;
	/** Send a text command (see `cmd` in protocol.ts). */
	send(command: string): void;
	/** Send a binary message: `type` byte, then `bytes`. */
	sendBin(type: number, bytes: Uint8Array): void;
	post(m: ToWorker, transfer?: Transferable[]): void;
	surface: HTMLElement;
	/** Hidden textarea that receives keyboard, IME and paste input. */
	kbd: HTMLTextAreaElement;
	tools: HTMLElement;
	isMac: boolean;
	/** The desktop is a Mac (from the server's hello). */
	remoteMac: boolean;
	/** The server only shows the desktop (--read-only), from the server's hello. */
	readOnly: boolean;
	/** Another device is in use, and only that one gets anything (turns.ts). */
	waits: boolean;
	inIframe: boolean;
	/** Desktop size in pixels; 0 until the server says hello. */
	desk: { w: number; h: number };
	/** On-screen CSS pixels per desktop pixel, before any pinch zoom (zoom.ts). */
	view: { scale: number };
}

// Strip the one-time reload parameter before passing the query to other endpoints.
const cleanSearch = location.search.replace(
	/[?&]_voxl_refresh=[a-f0-9]{16}$/,
	''
);
export const forcedReload = cleanSearch !== location.search;
if (forcedReload)
	history.replaceState(
		history.state,
		'',
		location.pathname + cleanSearch + location.hash
	);

/** The page was opened from the home screen, as an app. */
export const installed =
	!!(navigator as Navigator & { standalone?: boolean }).standalone ||
	matchMedia('(display-mode: standalone)').matches;

/** The version of the page's files, from this script's own address (src/page.rs). */
const version = /[?&]v=(\w+)/.exec(
	(document.currentScript as HTMLScriptElement | null)?.src ?? ''
)?.[1];
/** The address of another of them, under which the browser may keep it for good. */
export function withVersion(file: string): string {
	return version
		? `${file}${file.includes('?') ? '&' : '?'}v=${version}`
		: file;
}

export function el<T extends HTMLElement = HTMLElement>(id: string): T {
	const e = document.getElementById(id);
	if (!e) throw new Error(`voxl: #${id} is missing from index.html`);
	return e as T;
}
