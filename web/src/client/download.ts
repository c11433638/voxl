// Downloads, and how they are getting on, in the files panel. The browser's own display is at
// the edge of its window, and out of sight in an app's window or in full screen.
//
// On iPhones a page opened from the home screen can't download: a click on a link does
// nothing there, or leads to a preview without a way back (WebKit bugs 275288, 290847). The
// page fetches the file itself then, and hands it to the system's share sheet to be saved.
import { explain } from './reasons';
import { bar, newRow, rowButton, size, status } from './rows';
import { fileUrl, pause, randomId } from './transfer';

export interface Wanted {
	/** `clip-download`: a file on the desktop's clipboard, by its whole path. */
	op: 'download' | 'clip-download' | 'browser-download';
	path: string;
	name: string;
	dir: boolean;
}
/** What the server says about a download (src/sending.rs); nothing if it didn't begin. */
interface Report {
	state?: 'going' | 'done' | 'broken' | 'refused';
	sent: number;
	total: number | null;
	error?: string;
}

const onIphone = !!(navigator as Navigator & { standalone?: boolean })
	.standalone;
/** The page of an iPhone may not hold more than this. */
const MOST = 700 << 20;
/** Nothing arrived for this long: the connection is dead. */
const STALL_MS = 25000;
const TRIES = 8;
/** A browser that hasn't asked for a file by then may not do it at all. */
const SLOW_MS = 8000;
const SIGN_IN = '登录已过期,请刷新页面重新登录';

/** The type tells the share sheet what it can do, such as saving to the photos. */
const TYPES: Record<string, string> = {
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	png: 'image/png',
	gif: 'image/gif',
	webp: 'image/webp',
	heic: 'image/heic',
	svg: 'image/svg+xml',
	mp4: 'video/mp4',
	m4v: 'video/x-m4v',
	mov: 'video/quicktime',
	mp3: 'audio/mpeg',
	m4a: 'audio/mp4',
	wav: 'audio/wav',
	pdf: 'application/pdf',
	zip: 'application/zip',
	txt: 'text/plain',
	md: 'text/plain',
	csv: 'text/csv',
	html: 'text/html',
	json: 'application/json',
};
const typeOf = (name: string) =>
	TYPES[name.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream';

/** An error with words for people, not worth trying again. */
class Refused extends Error {}

function click(href: string, name: string) {
	const a = document.createElement('a');
	a.href = href;
	a.download = name;
	document.body.append(a);
	a.click();
	a.remove();
}

/** Fetches a file, going on where it stopped when the network breaks. */
async function fetchFile(
	w: Wanted,
	name: string,
	signal: AbortSignal,
	progress: (got: number, total: number) => void,
	waiting: () => void
): Promise<File> {
	// Blobs may be kept outside of the page's memory, unlike the pieces.
	let blobs: Blob[] = [];
	let got = 0;
	let tag = '';
	async function attempt() {
		const stop = new AbortController();
		const end = () => stop.abort();
		signal.addEventListener('abort', end);
		let stall: ReturnType<typeof setTimeout> | undefined;
		const moving = () => {
			clearTimeout(stall);
			stall = setTimeout(end, STALL_MS);
		};
		let pieces: Uint8Array<ArrayBuffer>[] = [];
		let held = 0;
		const keep = () => {
			if (held) blobs.push(new Blob(pieces));
			pieces = [];
			held = 0;
		};
		try {
			moving();
			const r = await fetch(fileUrl(w.op, { path: w.path }), {
				cache: 'no-store',
				signal: stop.signal,
				headers: got && tag ? { Range: `bytes=${got}-`, 'If-Range': tag } : {},
			});
			if (r.status === 401) throw new Refused(SIGN_IN);
			if (r.status >= 400 && r.status < 500) {
				const d = await r.json().catch(() => null);
				throw new Refused(explain(d?.error));
			}
			if (!r.ok || !r.body) throw new Error(`status ${r.status}`);
			if (r.status === 206) {
				const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
					r.headers.get('Content-Range') ?? ''
				);
				if (
					!got ||
					!tag ||
					tag !== r.headers.get('ETag') ||
					!range ||
					Number(range[1]) !== got ||
					Number(range[2]) + 1 !== Number(range[3]) ||
					Number(range[3]) <= got
				)
					throw new Refused('断点续传信息不一致，请重新下载');
			} else {
				blobs = [];
				got = 0;
			}
			tag = r.headers.get('ETag') ?? '';
			const rest = Number(r.headers.get('Content-Length'));
			const total =
				r.status === 206
					? Number(r.headers.get('Content-Range')!.split('/')[1])
					: rest || 0;
			const reader = r.body.getReader();
			for (;;) {
				if (onIphone && Math.max(total, got) > MOST)
					throw new Refused('文件太大,请用 Safari 打开远程桌面再下载');
				// eslint-disable-next-line no-await-in-loop -- consume the stream in order with backpressure.
				const { done, value } = await reader.read();
				if (done) break;
				moving();
				pieces.push(value);
				got += value.length;
				held += value.length;
				if (held > 8 << 20) keep();
				progress(got, total);
			}
			if (total && got !== total) throw new Error('cut short');
			keep();
			return new File(blobs, name, { type: typeOf(name) });
		} catch (e) {
			stop.abort();
			keep();
			throw e;
		} finally {
			clearTimeout(stall);
			signal.removeEventListener('abort', end);
		}
	}
	let highWater = 0,
		tries = 0;
	for (;;) {
		signal.throwIfAborted();
		try {
			// eslint-disable-next-line no-await-in-loop -- the next request resumes this attempt.
			return await attempt();
		} catch (e) {
			if (signal.aborted || e instanceof Refused) throw e;
			// A server may ignore Range and send the same prefix on every retry.
			if (got > highWater) {
				highWater = got;
				tries = 0;
			}
			if (++tries > TRIES)
				throw new Refused('网络一直不通,请稍后再试', { cause: e });
			waiting();
			// eslint-disable-next-line no-await-in-loop -- back off before retrying.
			await pause(Math.min(500 * 2 ** tries, 10000), signal);
		}
	}
}

/** `area` gets a row for each download; `show` brings it into view. */
export function createDownloads(area: HTMLElement, show: () => void) {
	/** Those under way: a second click on the same file is most likely a double click. */
	const going = new Map<string, HTMLElement>();

	function start(w: Wanted) {
		show();
		const key = `${w.op} ${w.path}`;
		if (going.has(key)) return;
		const name = w.dir ? `${w.name}.zip` : w.name;
		const row = newRow(area, name, '正在开始…');
		row.classList.add('dl');
		going.set(key, row);
		const over = () => {
			if (going.get(key) === row) going.delete(key);
		};
		const close = () => {
			over();
			row.remove();
		};
		const finished = (text: string) => {
			over();
			row.querySelectorAll('button').forEach((b) => b.remove());
			status(row, text, 'done');
			setTimeout(close, 8000);
		};
		const failed = (text: string) => {
			over();
			row.querySelectorAll('button').forEach((b) => b.remove());
			status(row, text, 'err');
			rowButton(row, 'f-do', '重试', () => {
				close();
				start(w);
			});
			rowButton(row, 'f-do plain', '关闭', close);
		};
		const how = (sent: number, total: number | null) => {
			bar(row, total ? sent / total : 0);
			row.classList.toggle('endless', !total);
			status(
				row,
				total
					? `${Math.floor((sent / total) * 100)}%,共 ${size(total)}`
					: `${w.dir ? '正在打包,' : ''}已下载 ${size(sent)}`
			);
		};

		/** By the browser itself; the server tells how far it is. */
		async function byBrowser() {
			const id = randomId();
			click(fileUrl(w.op, { path: w.path, id }), '');
			const since = performance.now();
			let seen = false;
			let other: HTMLButtonElement | null = null;
			let instead = false;
			let lastReply = since;
			async function poll() {
				await pause(seen ? 1000 : 400);
				if (instead || !row.isConnected) return;
				const r = await fetch(fileUrl('download-state', { id }), {
					signal: AbortSignal.timeout(SLOW_MS),
					cache: 'no-store',
				}).catch(() => null);
				if (instead) return;
				if (r?.status === 401) return failed(SIGN_IN);
				// A server without it.
				if (r?.status === 404) return finished('已交给浏览器下载');
				const s: Report | null = r?.ok
					? await r.json().catch(() => null)
					: null;
				if (instead || !row.isConnected) return;
				if (!s) {
					if (performance.now() - lastReply > STALL_MS)
						return finished('无法获取进度，请查看浏览器下载记录');
					return true;
				}
				lastReply = performance.now();
				if (s.state) {
					seen = true;
					other?.remove();
					other = null;
				}
				if (s.state === 'going') how(s.sent, s.total);
				else if (s.state === 'done')
					return finished('已下载,在浏览器的下载文件夹里');
				else if (s.state === 'refused') return failed(explain(s.error));
				// Also a server that was restarted meanwhile.
				else if (s.state === 'broken' || seen)
					return failed('下载中断了,或者在浏览器里被取消了');
				else if (!other && performance.now() - since > SLOW_MS) {
					status(row, '浏览器还没有开始下载,看看它是不是在等你允许');
					other = rowButton(row, 'f-do', '换一种方式', () => {
						instead = true;
						other?.remove();
						void byPage();
					});
				}
				return true;
			}
			for (;;) {
				// eslint-disable-next-line no-await-in-loop -- never overlap progress requests.
				if (!(await poll())) return;
			}
		}

		/** By the page. */
		async function byPage() {
			const stop = new AbortController();
			const cancel = rowButton(row, 'f-do plain', '取消', () => {
				stop.abort();
				close();
			});
			let file: File;
			try {
				file = await fetchFile(w, name, stop.signal, how, () =>
					status(row, '网络中断,正在重连…')
				);
			} catch (e) {
				if (!stop.signal.aborted)
					failed(e instanceof Refused ? e.message : '下载失败');
				return;
			}
			cancel.remove();
			bar(row, 1);
			row.classList.remove('endless');
			if (onIphone && navigator.canShare?.({ files: [file] }))
				return offer(file);
			const url = URL.createObjectURL(file);
			click(url, name);
			setTimeout(() => URL.revokeObjectURL(url), 60000);
			finished('已下载,在浏览器的下载文件夹里');
		}

		/** Saves with the share sheet. That only opens right after a tap, and the first one is
		 * too long ago unless the file was small. */
		function offer(file: File) {
			over();
			const text = `已下载 ${size(file.size)},点“保存”选择存到哪里`;
			let open = false;
			const save = async () => {
				if (open) return;
				open = true;
				try {
					await navigator.share({ files: [file] });
					finished('完成');
				} catch (e) {
					// Closed without choosing anything, or no tap lately: the button stays.
					const why = (e as DOMException).name;
					status(
						row,
						why === 'AbortError' || why === 'NotAllowedError'
							? text
							: '保存菜单没能打开,请再点一次“保存”'
					);
				} finally {
					open = false;
				}
			};
			status(row, text);
			row.classList.add('ready');
			rowButton(row, 'f-do', '保存', () => void save());
			rowButton(row, 'f-do plain', '关闭', close);
			if (navigator.userActivation?.isActive) void save();
		}

		void (onIphone ? byPage() : byBrowser());
	}
	return start;
}
