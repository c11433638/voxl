// Keyboard, IME and paste input. Keys are sent as X keysyms; the server maps them to
// keycodes, so the browser's layout decides what each key types.
import { Bin, cmd } from '../protocol';
import type { App } from './app';
import { setupCaret } from './caret';
import type { Clipboard } from './clipboard';
import type { Typing } from './echo';
import { notice } from './notice';
import { pastedFiles, sendFiles } from './paste';
import { prefs } from './prefs';

const NAMED: Record<string, number> = {
	Backspace: 0xff08,
	Tab: 0xff09,
	Enter: 0xff0d,
	Escape: 0xff1b,
	Delete: 0xffff,
	Home: 0xff50,
	ArrowLeft: 0xff51,
	ArrowUp: 0xff52,
	ArrowRight: 0xff53,
	ArrowDown: 0xff54,
	PageUp: 0xff55,
	PageDown: 0xff56,
	End: 0xff57,
	Insert: 0xff63,
	CapsLock: 0xffe5,
	NumLock: 0xff7f,
	ScrollLock: 0xff14,
	Pause: 0xff13,
	PrintScreen: 0xff61,
	ContextMenu: 0xff67,
	AltGraph: 0xfe03,
	' ': 0x20,
};
for (let i = 1; i <= 24; i++) NAMED['F' + i] = 0xffbd + i;
const XK_BACKSPACE = 0xff08,
	XK_RETURN = 0xff0d,
	XK_DELETE = 0xffff;

// US QWERTY characters (plain, shifted) of the punctuation keys, by KeyboardEvent.code.
const QWERTY_PUNCT: Record<string, [string, string]> = {
	Backquote: ['`', '~'],
	Minus: ['-', '_'],
	Equal: ['=', '+'],
	BracketLeft: ['[', '{'],
	BracketRight: [']', '}'],
	Backslash: ['\\', '|'],
	Semicolon: [';', ':'],
	Quote: ["'", '"'],
	Comma: [',', '<'],
	Period: ['.', '>'],
	Slash: ['/', '?'],
};

/**
 * The key a shortcut names. With Control or Command held, a non-Latin layout reports
 * its own letters (Control+W arrives as "ц" in Russian), which desktop apps don't
 * match against their shortcuts; use the US QWERTY character of the physical key, as
 * native desktops do. Latin layouts and AltGr input are left alone.
 */
function shortcutKey(e: KeyboardEvent): string {
	const k = e.key;
	if (!(e.ctrlKey || e.metaKey) || e.getModifierState('AltGraph')) return k;
	if ([...k].length !== 1 || !/\p{L}/u.test(k) || /\p{Script=Latin}/u.test(k))
		return k;
	const letter = /^Key([A-Z])$/.exec(e.code)?.[1];
	if (letter) return e.shiftKey ? letter : letter.toLowerCase();
	return QWERTY_PUNCT[e.code]?.[e.shiftKey ? 1 : 0] ?? k;
}

/** Keysym of a printable character (Latin-1 directly, Unicode via 0x01000000 + code point). */
const charKeysym = (cp: number) =>
	(cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)
		? cp
		: 0x01000000 + cp;

/** Larger ones go as files (MAX_IMAGE in src/desktop.rs). */
const MAX_PNG = 14 << 20;
async function toPng(file: File): Promise<ArrayBuffer> {
	if (file.type === 'image/png') return file.arrayBuffer();
	const bmp = await createImageBitmap(file);
	const c = new OffscreenCanvas(bmp.width, bmp.height);
	c.getContext('2d')!.drawImage(bmp, 0, 0);
	return (await c.convertToBlob({ type: 'image/png' })).arrayBuffer();
}

export type Modifier = 'ctrl' | 'alt' | 'shift';
export type Keyboard = ReturnType<typeof setupKeyboard>;

export function setupKeyboard(
	app: App,
	clipboard: Clipboard,
	echo: Typing,
	onInteract: () => void
) {
	const { kbd, surface, send, isMac } = app;
	const XK_CONTROL_L = 0xffe3,
		XK_CONTROL_R = 0xffe4,
		XK_SUPER_L = 0xffeb,
		XK_SUPER_R = 0xffec;
	const BY_CODE: Record<string, number> = {
		ShiftLeft: 0xffe1,
		ShiftRight: 0xffe2,
		AltLeft: 0xffe9,
		AltRight: 0xffea,
		NumpadEnter: 0xff0d,
	};
	// The shortcut key is Command on a Mac and Control elsewhere. Linux desktops get
	// Control for a Mac viewer's Command; a Mac desktop gets Command for another
	// viewer's Control (and Control for its Windows/Super key).
	function modifierKeysym(code: string): number | undefined {
		const isCtrl = code.startsWith('Control');
		const isMeta = code.startsWith('Meta') || code.startsWith('OS');
		if (!isCtrl && !isMeta) return undefined;
		const right = code.endsWith('Right');
		const ctrl = right ? XK_CONTROL_R : XK_CONTROL_L;
		const sup = right ? XK_SUPER_R : XK_SUPER_L;
		if (app.remoteMac) return isMac === isCtrl ? ctrl : sup;
		if (isMac && code.startsWith('Meta')) return ctrl;
		return isCtrl ? ctrl : sup;
	}

	function keysymOf(e: KeyboardEvent): number {
		const mod = modifierKeysym(e.code);
		if (mod !== undefined) return mod;
		if (BY_CODE[e.code] !== undefined) {
			if (e.code === 'AltRight' && e.key === 'AltGraph') return 0xfe03;
			return BY_CODE[e.code];
		}
		const k = shortcutKey(e);
		if (NAMED[k] !== undefined) return NAMED[k];
		if (!k || k === 'Dead' || k === 'Unidentified' || k === 'Process') return 0;
		if ([...k].length !== 1) return 0;
		return charKeysym(k.codePointAt(0)!);
	}

	const down = new Map<string, number>(); // code -> keysym
	let pendingPaste: {
		code: string;
		ks: number;
		tap: boolean;
		timer: ReturnType<typeof setTimeout>;
	} | null = null;
	/** What a key does to the text, for echo.ts. */
	function foresee(e: KeyboardEvent) {
		const command =
			(e.ctrlKey || e.metaKey || e.altKey) && !e.getModifierState('AltGraph');
		if (command) echo.stop();
		else if ([...e.key].length === 1) echo.typed(e.key);
		else if (e.key === 'Backspace') echo.back();
		else if (!/^(Shift|CapsLock|AltGraph|NumLock)$/.test(e.key)) echo.stop();
	}
	const press = (code: string, ks: number) => {
		down.set(code, ks);
		send(cmd.key(ks, true));
	};
	const tap = (ks: number) => {
		send(cmd.key(ks, true));
		send(cmd.key(ks, false));
	};
	function release(code: string) {
		const ks = down.get(code);
		if (ks === undefined) return;
		down.delete(code);
		send(cmd.key(ks, false));
	}
	function releaseAll() {
		down.clear();
		send(cmd.releaseAll);
	}
	function flushPaste() {
		if (!pendingPaste) return;
		const p = pendingPaste;
		pendingPaste = null;
		clearTimeout(p.timer);
		if (p.tap) tap(p.ks);
		else press(p.code, p.ks);
	}

	const soft = matchMedia('(pointer: coarse)').matches;
	/** The phone's keyboard is locked to capitals. */
	let locked = false;
	/** Whether the text of this key arrives as input too, so the key itself must not type
	 * it. iPhones announce a single character picked from their Chinese keyboard, or its
	 * punctuation, as a key as well and insert it whether or not that is prevented; keys
	 * an input method handled (229) are the same on any system. */
	function comesAsInput(e: KeyboardEvent) {
		if (e.ctrlKey || e.metaKey || e.altKey) return false;
		if (e.keyCode === 229) return e.key === 'Enter' || [...e.key].length === 1;
		// Letters are left to the phone too: its shift key goes back after one only if that
		// one wasn't prevented.
		return soft && [...e.key].length === 1 && /[^ -~]|[a-z]/i.test(e.key);
	}
	/** Phones announce their keyboard's own shift key: down when it is switched on, up only
	 * when it is tapped off again. It must neither be prevented, which leaves the keyboard
	 * as it was, nor be held on the desktop. The characters come in the right case. */
	const isShift = (e: KeyboardEvent) =>
		soft && (e.key === 'Shift' || e.key === 'CapsLock');
	/** With a real keyboard, what shift does to keys that aren't characters. */
	const SHIFTED = /^(Arrow|Home$|End$|Page|Tab$|Insert$|Delete$|F\d)/;
	function onKeyDown(e: KeyboardEvent) {
		if (e.isComposing) return;
		onInteract();
		if (isShift(e)) {
			if (e.key === 'CapsLock') locked = true;
			return;
		}
		if (comesAsInput(e)) return;
		const ks = keysymOf(e);
		if (!ks) return;
		const accel = isMac ? e.metaKey : e.ctrlKey;
		// macOS sends no keyup for a key released while Command is held, so the desktop
		// would see it held until Command goes up and auto-repeat it (Command+V held for
		// a second pastes over and over). Send such keys as taps instead; the browser's
		// own repeats, which stop when the key is released, become further taps.
		const tapOnly =
			isMac &&
			e.metaKey &&
			!/^(Shift|Control|Alt|Meta|OS|CapsLock)/.test(e.code);
		const key = shortcutKey(e);
		foresee(e);
		if (accel && !e.altKey && (key === 'v' || key === 'V') && !e.repeat) {
			// Let the browser deliver a paste event to the hidden textarea first, so the
			// remote clipboard holds the local contents before the shortcut lands.
			pendingPaste = {
				code: e.code,
				ks,
				tap: tapOnly,
				timer: setTimeout(flushPaste, 150),
			};
			return;
		}
		e.preventDefault();
		if (soft && e.shiftKey && SHIFTED.test(e.key)) {
			chord(ks, ['shift']);
			return;
		}
		if (sticky.size && !/^(Shift|Control|Alt|Meta|OS)/.test(e.code)) {
			chord(ks, []);
			return;
		}
		if (tapOnly) {
			tap(ks);
			return;
		}
		const held = down.get(e.code);
		if (e.repeat && held !== undefined) {
			send(cmd.key(held, true));
			return;
		}
		// Without a code its release can't be told from another key's, and a key the desktop
		// believes held repeats.
		if (!e.code || e.code === 'Unidentified') tap(ks);
		else press(e.code, ks);
	}
	function onKeyUp(e: KeyboardEvent) {
		if (isShift(e)) {
			if (e.key === 'CapsLock') locked = false;
			return;
		}
		e.preventDefault();
		if (pendingPaste && pendingPaste.code === e.code) flushPaste();
		release(e.code);
		// macOS swallows keyups of keys released while Cmd is held.
		if (isMac && (e.code === 'MetaLeft' || e.code === 'MetaRight')) {
			for (const code of down.keys())
				if (!/^(Shift|Control|Alt|Meta)/.test(code)) release(code);
		}
	}
	for (const target of [kbd, surface]) {
		target.addEventListener('keydown', onKeyDown);
		target.addEventListener('keyup', onKeyUp);
	}

	// Listen on window, not kbd: WebKit dispatches paste to the node holding the DOM
	// selection rather than the focused element, and after the window regains focus
	// that can be the canvas while kbd has focus. A kbd-only listener then misses the
	// paste and the shortcut pastes the stale remote clipboard.
	window.addEventListener('paste', (e) => {
		const t = e.target;
		if (
			t !== kbd &&
			(t instanceof HTMLInputElement ||
				t instanceof HTMLTextAreaElement ||
				(t instanceof HTMLElement && t.isContentEditable))
		)
			return;
		e.preventDefault();
		echo.stop();
		const dt = e.clipboardData;
		const text = dt?.getData('text/plain');
		const html = dt?.getData('text/html');
		const { files, folders } = pastedFiles(dt);
		const image =
			files.length === 1 && !folders && files[0].type.startsWith('image/')
				? files[0]
				: null;
		// Copied files may come with their names as text (from Finder), and copied cells
		// or paragraphs with a picture of them: files win over the former, text over the
		// latter, which has HTML too.
		if (text && (!(files.length || folders) || (image && html))) {
			clipboard.noteLocal(text);
			send(html ? cmd.richClipboard(text, html) : cmd.clipboard(text));
			flushPaste();
			return;
		}
		/** Hold the paste shortcut until `ready` says the remote clipboard has it. */
		const paste = (ready: Promise<boolean>) => {
			const p = pendingPaste;
			if (p) clearTimeout(p.timer);
			pendingPaste = null;
			void (async () => {
				// Control is likely up by now, so the shortcut is sent whole. Without one
				// (the browser's Paste menu) the contents just wait on the clipboard.
				if ((await ready) && p)
					chord(p.ks, p.ks === 0x56 ? ['ctrl', 'shift'] : ['ctrl']);
			})();
		};
		if (image || files.length) clipboard.noteLocal(null);
		if (image) {
			paste(
				toPng(image).then(
					(png) => {
						// More than the desktop's clipboard takes in one go.
						if (png.byteLength > MAX_PNG) return sendFiles([image]);
						app.sendBin(Bin.ClipImageUp, new Uint8Array(png));
						return true;
					},
					(err) => {
						console.warn('[voxl] image paste failed', err);
						return false;
					}
				)
			);
		} else if (files.length) {
			if (folders) notice('文件夹不能直接粘贴,已跳过。请先压缩。');
			paste(sendFiles(files));
		} else if (folders) {
			notice('文件夹不能直接粘贴,请先压缩。');
			if (pendingPaste) clearTimeout(pendingPaste.timer);
			pendingPaste = null;
		} else flushPaste();
	});

	// Text that arrives without usable keydowns (IME, dead-key composition, mobile
	// keyboards, insertText) is typed as individual keysyms.
	function typeText(text: string) {
		for (const ch of text)
			tap(ch === '\n' ? XK_RETURN : charKeysym(ch.codePointAt(0)!));
	}
	const MODIFIERS: Record<Modifier, number> = {
		ctrl: XK_CONTROL_L,
		alt: 0xffe9,
		shift: 0xffe1,
	};
	/** Modifiers a phone's user tapped, for the next key. */
	const sticky = new Set<Modifier>();
	const stickyChanged: ((held: Set<Modifier>) => void)[] = [];
	const showSticky = () => stickyChanged.forEach((f) => f(sticky));
	/** Press a key with modifiers, on top of those held on the keyboard. */
	function chord(ks: number, mods: Modifier[]) {
		const held = new Set(down.values());
		const add = [...new Set([...mods, ...sticky])]
			.map((m) => MODIFIERS[m])
			.filter((m) => !held.has(m));
		if (add.includes(MODIFIERS.shift) && ks >= 0x61 && ks <= 0x7a) ks -= 0x20;
		for (const m of add) send(cmd.key(m, true));
		tap(ks);
		for (let i = add.length; i--;) send(cmd.key(add[i], false));
		sticky.clear();
		showSticky();
	}
	// Text from an input method. The server types it without touching the clipboard,
	// which also works in terminals; some apps only take it pasted.
	function commitText(text: string) {
		if (sticky.size && text.length === 1)
			chord(charKeysym(text.charCodeAt(0)), []);
		else if (/^[\x20-\x7e]$/.test(text) || app.remoteMac) {
			echo.typed(text);
			typeText(text);
		} else if (prefs.pasteIme) {
			echo.stop();
			clipboard.noteLocal(text);
			send(cmd.clipboard(text));
			// Not for terminals, where this pastes the selected text instead.
			chord(0xff63, ['shift']);
		} else {
			if (/[\n\t]/.test(text)) echo.stop();
			else echo.typed(text);
			send(cmd.text(text));
		}
	}
	const rest = soft
		? setupCaret(kbd, (ks) => chord(ks, []))
		: () => {
				kbd.value = '';
			};
	kbd.addEventListener('compositionend', (e) => {
		if (e.data) commitText(e.data);
		rest();
	});
	kbd.addEventListener('input', (e) => {
		const ie = e as InputEvent;
		if (ie.isComposing) return;
		// On-screen keyboards often deliver text and edits only as input events.
		if (ie.inputType === 'insertText' && ie.data) commitText(ie.data);
		else if (ie.inputType === 'deleteContentBackward') chord(XK_BACKSPACE, []);
		else if (ie.inputType === 'deleteContentForward') chord(XK_DELETE, []);
		else if (
			ie.inputType === 'insertLineBreak' ||
			ie.inputType === 'insertParagraph'
		)
			chord(XK_RETURN, []);
		// Putting the caret back may end the lock. A small letter says it is over, however
		// that came about.
		if (locked && ie.data && /[a-z]/.test(ie.data)) locked = false;
		if (!locked) rest();
	});

	// IME candidate window follows the hidden textarea, so keep the textarea
	// at the last click/tap point on the desktop instead of the corner.
	function placeKbd(x: number, y: number) {
		kbd.style.left = Math.max(0, Math.min(x, window.innerWidth - 220)) + 'px';
		kbd.style.top = Math.max(0, Math.min(y, window.innerHeight - 40)) + 'px';
		kbd.style.bottom = 'auto';
		kbd.style.width = '200px';
		kbd.style.height = '24px';
	}
	surface.addEventListener(
		'pointerdown',
		(e) => {
			// Under a finger it would make phones scroll the page to it.
			if (e.pointerType !== 'touch' && !soft) placeKbd(e.clientX, e.clientY);
		},
		{ capture: true }
	);

	window.addEventListener('blur', () => {
		echo.stop();
		releaseAll();
	});
	surface.addEventListener('pointerdown', echo.stop, { capture: true });
	surface.addEventListener('wheel', echo.stop, {
		capture: true,
		passive: true,
	});
	// A finger on the desktop must not raise the on-screen keyboard: only the toolbar's
	// keyboard button does (it sets kbd.dataset.soft). Mice and pens still focus it.
	let lastTouch = false;
	let touchedAt = -Infinity;
	surface.addEventListener(
		'pointerdown',
		(e) => {
			lastTouch = e.pointerType === 'touch';
			touchedAt = e.timeStamp;
		},
		{ capture: true }
	);
	// Once the phone's keyboard is put away, by its own button or the page's, touching the
	// desktop leaves it so. A touch on the desktop only borrows the focus: see below.
	const BORROWED_MS = 700;
	kbd.addEventListener('blur', (e) => {
		const borrowed =
			e.relatedTarget === surface || e.timeStamp - touchedAt < BORROWED_MS;
		if (!borrowed && !document.hidden) delete kbd.dataset.soft;
	});
	// The system may or may not bring the keyboard back along with the app.
	document.addEventListener('visibilitychange', () => {
		if (!document.hidden)
			setTimeout(() => {
				if (document.activeElement !== kbd) delete kbd.dataset.soft;
			}, BORROWED_MS);
	});
	surface.addEventListener('focus', () => {
		if (lastTouch && !kbd.dataset.soft && kbd.inputMode !== 'none') return;
		kbd.focus({ preventScroll: true });
	});
	if (!app.inIframe) kbd.focus({ preventScroll: true });

	return {
		releaseAll,
		chord,
		focus: () => kbd.focus({ preventScroll: true }),
		toggleSticky(m: Modifier) {
			if (!sticky.delete(m)) sticky.add(m);
			showSticky();
		},
		releaseSticky() {
			if (!sticky.size) return;
			sticky.clear();
			showSticky();
		},
		onSticky(f: (held: Set<Modifier>) => void) {
			stickyChanged.push(f);
		},
	};
}
