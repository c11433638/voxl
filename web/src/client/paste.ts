// Pasting local files: upload them, then put them on the desktop's clipboard, so the
// paste shortcut that follows drops them into its file manager or a web page there.
import { notice, progressNotice } from './notice';
import { CHANGES, fileUrl, randomId, uploadFile } from './transfer';

/** Files up to this size together are recognized when pasted again. */
const MAX_HASHED = 64 << 20;
/** Small files don't fill the connection, so several of them go at the same time. */
const SMALL = 512 << 10;
const AT_ONCE = 6;
let last: { key: string; paths: string[] } | null = null;
/** The folder uploads go to, from the server's hello; null while uploads are off. */
let dir: string | null = null;

export function setPasteDir(d: string | null) {
	dir = d;
}

async function keyOf(files: File[]): Promise<string | null> {
	if (!crypto.subtle || files.reduce((n, f) => n + f.size, 0) > MAX_HASHED)
		return null;
	const parts = await Promise.all(
		files.map(async (f) => {
			const hash = await crypto.subtle.digest('SHA-256', await f.arrayBuffer());
			return [f.name, [...new Uint8Array(hash)]];
		})
	);
	return JSON.stringify(parts);
}

async function offer(paths: string[], tries = 5): Promise<boolean> {
	try {
		const r = await fetch(fileUrl('clipboard'), {
			method: 'POST',
			headers: { ...CHANGES, 'Content-Type': 'application/json' },
			body: JSON.stringify(paths),
			signal: AbortSignal.timeout(15000),
		});
		if (r.ok || r.status < 500 || tries <= 1) return r.ok;
	} catch (e) {
		if (tries <= 1) throw e;
	}
	await new Promise((done) => {
		setTimeout(done, 2000);
	});
	return offer(paths, tries - 1);
}

/** What a paste carries: files, and how many folders (which can't be read). */
export function pastedFiles(dt: DataTransfer | null) {
	const files: File[] = [];
	let folders = 0;
	for (const item of dt?.items ?? []) {
		if (item.kind !== 'file') continue;
		if (item.webkitGetAsEntry?.()?.isDirectory) {
			folders++;
			continue;
		}
		const f = item.getAsFile();
		if (f) files.push(f);
	}
	return { files, folders };
}

/** True once the files are on the desktop's clipboard. */
export async function sendFiles(files: File[]): Promise<boolean> {
	if (dir === null) {
		notice('服务器没有开启上传。');
		return false;
	}
	const into = dir;
	const stop = new AbortController();
	const show = progressNotice(() => {
		stop.abort();
		notice('已取消上传。');
	});
	try {
		const key = await keyOf(files).catch(() => null);
		if (key && last?.key === key && (await offer(last.paths))) return true;
		const total = files.reduce((n, f) => n + f.size, 0);
		const paths: string[] = [];
		const sent = files.map(() => 0);
		// The server clears this folder by itself. Two files in one paste can have the same
		// name; the server numbers those.
		const sub = `.voxl-clipboard/${randomId()}`;
		const what = `${files.length} 个文件`;
		const pct = () =>
			`${Math.floor((sent.reduce((n, s) => n + s, 0) / Math.max(1, total)) * 100)}%`;
		show(`正在上传 ${what}…`);
		const send = async (i: number) => {
			const saved = await uploadFile(files[i], {
				dir: into,
				newSub: () => sub,
				signal: stop.signal,
				progress: (n) => {
					sent[i] = n;
					if (!stop.signal.aborted) show(`正在上传 ${what}… ${pct()}`);
				},
				waiting: () => show(`网络中断,正在重连… 已传 ${pct()}`),
			});
			paths[i] = saved.path;
			sent[i] = files[i].size;
		};
		const all = files.map((_, i) => i);
		const small = all.filter((i) => files[i].size < SMALL);
		const worker = async () => {
			for (let i = small.shift(); i !== undefined; i = small.shift())
				// eslint-disable-next-line no-await-in-loop
				await send(i);
		};
		await Promise.all(Array.from({ length: AT_ONCE }, worker));
		// Large ones use several connections each.
		for (const i of all.filter((n) => files[n].size >= SMALL))
			// eslint-disable-next-line no-await-in-loop
			await send(i);
		if (stop.signal.aborted) return false;
		if (!(await offer(paths))) throw new Error('文件没能放进远端剪贴板');
		last = key ? { key, paths } : null;
		notice('文件已放进远端剪贴板。');
		return true;
	} catch (e) {
		if (stop.signal.aborted) return false;
		notice(`粘贴文件失败:${e instanceof Error ? e.message : e}`, 8000);
		return false;
	}
}
