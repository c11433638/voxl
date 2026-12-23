// Pasting local files: upload them, then put them on the desktop's clipboard, so the
// paste shortcut that follows drops them into its file manager or a web page there.
import { notice } from './notice';
import { CHANGES, fileUrl, randomId, uploadFile } from './transfer';

/** Files up to this size together are recognized when pasted again. */
const MAX_HASHED = 64 << 20;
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

async function offer(paths: string[]): Promise<boolean> {
	const r = await fetch(fileUrl('clipboard'), {
		method: 'POST',
		headers: { ...CHANGES, 'Content-Type': 'application/json' },
		body: JSON.stringify(paths),
	});
	return r.ok;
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
	try {
		const key = await keyOf(files).catch(() => null);
		if (key && last?.key === key && (await offer(last.paths))) return true;
		const total = files.reduce((n, f) => n + f.size, 0);
		const paths: string[] = [];
		let before = 0;
		// The server clears this folder by itself. Two files in one paste can have the same
		// name; the server numbers those.
		const sub = `.voxl-clipboard/${randomId()}`;
		notice(`正在上传 ${files.length} 个文件…`, 0);
		// One after the other: they share one connection's bandwidth anyway.
		for (const f of files) {
			const start = before;
			// eslint-disable-next-line no-await-in-loop
			const saved = await uploadFile(f, {
				dir: into,
				sub,
				progress: (sent) => {
					const pct = Math.floor(((start + sent) / Math.max(1, total)) * 100);
					notice(`正在上传 ${files.length} 个文件… ${pct}%`, 0);
				},
			});
			paths.push(saved.path);
			before += f.size;
		}
		if (!(await offer(paths))) throw new Error('文件没能放进远端剪贴板');
		last = key ? { key, paths } : null;
		notice('文件已放进远端剪贴板。');
		return true;
	} catch (e) {
		notice(`粘贴文件失败:${e instanceof Error ? e.message : e}`, 8000);
		return false;
	}
}
