// Files panel: the shared folder as a tree (tree.ts), downloads from it (download.ts), and
// uploads of files and folders with the buttons or by dropping them anywhere on the page.
// Uses the server's /files HTTP API.
import type { FilesConfig } from '../protocol';
import type { App } from './app';
import { el } from './app';
import { createDownloads } from './download';
import { bar, newRow, rowButton, size, status } from './rows';
import { CHANGES, fileUrl, uploadFile } from './transfer';
import { createTree, label } from './tree';

/** A file to upload, with its folder inside the upload ('' for a plain file). */
interface Picked {
	f: File;
	sub: string;
}
/** A dropped or picked folder: one progress row for all its files. */
interface Group {
	name: string;
	row: HTMLElement;
	files: number;
	bytes: number;
	done: number;
	sent: number;
	failed: number;
}
interface DropBatch {
	remaining: number;
	saved: number;
	failed: number;
	receipts: string[];
	dir: string;
	id: string | null;
}
interface Upload {
	f: File;
	sub: string;
	dir: string;
	row: HTMLElement;
	group?: Group;
	batch?: DropBatch;
	stop: AbortController;
}

const api = fileUrl;
const hasFiles = (e: DragEvent) =>
	!!e.dataTransfer && [...e.dataTransfer.types].includes('Files');

/** Every entry of a dropped folder: readEntries returns at most ~100 per call. */
async function readAll(
	reader: FileSystemDirectoryReader
): Promise<FileSystemEntry[]> {
	const batch = await new Promise<FileSystemEntry[]>((res, rej) =>
		reader.readEntries(res, rej)
	).catch(() => [] as FileSystemEntry[]);
	return batch.length ? [...batch, ...(await readAll(reader))] : [];
}

/** All files under a dropped entry, with their folder paths relative to its parent. */
async function walk(entry: FileSystemEntry): Promise<Picked[]> {
	if (entry.isFile) {
		const f = await new Promise<File>((res, rej) =>
			(entry as FileSystemFileEntry).file(res, rej)
		).catch(() => null);
		const sub = entry.fullPath
			.split('/')
			.filter(Boolean)
			.slice(0, -1)
			.join('/');
		return f ? [{ f, sub }] : [];
	}
	if (!entry.isDirectory) return [];
	const children = await readAll(
		(entry as FileSystemDirectoryEntry).createReader()
	);
	return (await Promise.all(children.map(walk))).flat();
}

const WAITING = '等待中…';

export function createFiles(app: App) {
	const panel = el('files');
	const uploads = el('files-uploads');
	const input = el<HTMLInputElement>('files-input');
	const dirInput = el<HTMLInputElement>('files-input-dir');
	const drop = el('drop');
	const dropDir = el('drop-dir');
	const dropTitle = drop.querySelector('b')!;
	const dropToast = el('drop-toast');
	let toastTimer: ReturnType<typeof setTimeout> | undefined;
	function notifyDrop(text: string, ttl = 0) {
		clearTimeout(toastTimer);
		dropToast.textContent = text;
		dropToast.hidden = false;
		if (ttl)
			toastTimer = setTimeout(() => {
				dropToast.hidden = true;
			}, ttl);
	}
	const uploadBtn = el('files-upload');
	const uploadDirBtn = el('files-upload-dir');
	const footer = panel.querySelector('footer')!;

	let cfg: FilesConfig | null = null;
	let poll: ReturnType<typeof setInterval> | undefined;
	const download = createDownloads(uploads, open);
	const tree = createTree({
		list: el('files-list'),
		crumbs: el('files-crumbs'),
		config: () => cfg,
		download: (path, name, dir) =>
			download({ op: 'download', path, name, dir }),
		trash,
		moved: () => {
			dropDir.textContent = label(tree.cwd());
		},
	});

	function setup(f: FilesConfig | undefined) {
		cfg = f && (f.upload || f.download) ? f : null;
		app.tools.classList.toggle('files', !!cfg);
		if (!cfg) {
			close();
			return;
		}
		tree.begin(cfg.dir || '');
		uploadBtn.style.display = cfg.upload ? '' : 'none';
		uploadDirBtn.style.display = cfg.upload ? '' : 'none';
		footer.textContent = [
			// Phones have nothing to drag from.
			cfg.upload &&
				!matchMedia('(pointer: coarse)').matches &&
				'把文件或文件夹拖到画面任意位置,就会上传到这里。',
			cfg.download && '点文件即可下载;文件夹会打包成 zip 下载。',
		]
			.filter(Boolean)
			.join('');
	}
	function open() {
		if (!cfg || panel.classList.contains('open')) return;
		panel.classList.add('open');
		void tree.load();
		clearInterval(poll);
		// Pick up files that appear in the VM (e.g. browser downloads) while open.
		poll = setInterval(() => {
			if (!document.hidden) void tree.load(true);
		}, 3000);
	}
	/** Says whether it was open. */
	function close() {
		const was = panel.classList.contains('open');
		panel.classList.remove('open');
		clearInterval(poll);
		poll = undefined;
		return was;
	}

	/** Asks in the panel's footer, then moves the file to the desktop's trash. */
	function trash(path: string, name: string) {
		const ask = document.createElement('div');
		ask.className = 'f-ask';
		const text = document.createElement('span');
		text.textContent = `把“${name}”移到垃圾桶?`;
		const yes = document.createElement('button');
		yes.type = 'button';
		yes.textContent = '移到垃圾桶';
		const no = document.createElement('button');
		no.type = 'button';
		no.textContent = '取消';
		no.addEventListener('click', () => ask.remove());
		yes.addEventListener('click', async () => {
			yes.disabled = true;
			const r = await fetch(api('trash'), {
				method: 'POST',
				headers: { ...CHANGES, 'Content-Type': 'application/json' },
				body: JSON.stringify({ path }),
			}).catch(() => null);
			if (r?.ok) ask.remove();
			else {
				text.textContent = `没能移动“${name}”。`;
				yes.remove();
			}
			void tree.load(true);
		});
		ask.append(text, yes, no);
		panel.querySelector('.f-ask')?.remove();
		footer.before(ask);
		no.focus();
	}

	// Uploads run one at a time, each to the folder that was open when it was added.
	// A folder gets one row for all of its files.
	const queue: Upload[] = [];
	let busy = false;
	const dropHeaders = {
		'Content-Type': 'application/json',
		'X-Voxl-Upload': '1',
	};
	async function dropUpload(
		picked: Picked[],
		point: { x: number; y: number },
		dir: string
	) {
		if (!picked.length) return;
		notifyDrop(`正在上传到 ${label(dir)}…`);
		const batch: DropBatch = {
			id: null,
			dir,
			remaining: picked.length,
			saved: 0,
			failed: 0,
			receipts: [],
		};
		// Resolve the receiver at release, before uploading any bytes.
		if (picked.length <= 256) {
			try {
				const response = await fetch(api('drop/start', {}), {
					method: 'POST',
					headers: dropHeaders,
					body: JSON.stringify(point),
					signal: AbortSignal.timeout(3000),
				});
				if (response.ok) batch.id = (await response.json()).batch ?? null;
			} catch {
				/* Still save the files normally. */
			}
		}
		upload(picked, batch);
	}
	function upload(picked: Picked[], batch?: DropBatch) {
		if (!cfg?.upload) return;
		if (!batch) open();
		const groups = new Map<string, Group>();
		const stops = new Map<Group, AbortController>();
		for (const { f, sub } of picked) {
			const top = sub.split('/')[0];
			let group = top ? groups.get(top) : undefined;
			if (top && !group) {
				group = {
					name: top,
					row: newRow(uploads, top, WAITING),
					files: 0,
					bytes: 0,
					done: 0,
					sent: 0,
					failed: 0,
				};
				groups.set(top, group);
			}
			let stop = group && stops.get(group);
			if (!stop) {
				stop = new AbortController();
				if (group) stops.set(group, stop);
			}
			if (group) {
				group.files++;
				group.bytes += f.size;
			}
			queue.push({
				f,
				sub,
				dir: batch?.dir ?? tree.cwd(),
				batch,
				row: group?.row ?? newRow(uploads, f.name, WAITING),
				group,
				stop,
			});
		}
		for (const g of groups.values()) groupStatus(g);
		for (const { row, stop } of queue) {
			if (row.querySelector('.f-cancel')) continue;
			rowButton(row, 'f-cancel', '取消', () => {
				stop.abort();
				row.remove();
			});
		}
		void pump();
	}
	function groupStatus(g: Group, current = 0) {
		const pct = g.bytes ? ((g.sent + current) / g.bytes) * 100 : 100;
		bar(g.row, pct / 100);
		const n = `${g.done}/${g.files} 个文件`;
		status(g.row, `${n} · ${Math.floor(pct)}%,共 ${size(g.bytes)}`);
	}
	function groupFinished(g: Group, dir: string) {
		if (g.done + g.failed < g.files) return;
		if (g.failed)
			status(g.row, `${g.files} 个文件中有 ${g.failed} 个上传失败`, 'err');
		else {
			status(g.row, `已上传到 ${label(dir)}`, 'done');
			setTimeout(() => g.row.remove(), 6000);
		}
	}
	async function finishDrop(batch: DropBatch) {
		const failures = batch.failed ? ` · ${batch.failed} 个上传失败` : '';
		const saved = `${batch.saved} 个已保存到 ${label(batch.dir)}`;
		let dropped = false;
		if (batch.id) {
			try {
				const response = await fetch(api('drop', {}), {
					method: 'POST',
					headers: dropHeaders,
					body: JSON.stringify({ batch: batch.id, receipts: batch.receipts }),
				});
				dropped = response.ok && (await response.json()).dropped;
			} catch {
				/* The uploads are still available in Files. */
			}
		}
		const result = dropped
			? `已放进应用:${batch.receipts.length} 个`
			: '应用没有确认收到';
		notifyDrop(
			batch.saved
				? `${result} · ${saved}${failures}`
				: `${batch.failed} 个上传失败`,
			6000
		);
	}
	async function pump() {
		const u = busy ? undefined : queue.shift();
		if (!u) return;
		busy = true;
		const g = u.group;
		let receipt: string | undefined;
		let ok = false;
		try {
			const d = await uploadFile(u.f, {
				dir: u.dir,
				sub: u.sub,
				batch: u.batch?.id,
				signal: u.stop.signal,
				progress(sent) {
					if (g) return groupStatus(g, sent);
					const pct = u.f.size ? (sent / u.f.size) * 100 : 100;
					bar(u.row, pct / 100);
					status(u.row, `${Math.floor(pct)}%,共 ${size(u.f.size)}`);
				},
				waiting: () => status(u.row, '网络中断,正在重连…'),
			});
			ok = true;
			receipt = d.dropReceipt;
			if (g) {
				g.done++;
				g.sent += u.f.size;
				groupStatus(g);
			} else {
				const saved = (d.path || '').split('/').pop();
				if (saved && saved !== u.f.name)
					u.row.querySelector('.f-name')!.textContent = saved;
				status(u.row, `已上传到 ${label(u.dir)}`, 'done');
				setTimeout(() => u.row.remove(), 6000);
			}
			void tree.load(true);
		} catch (e) {
			if (g) g.failed++;
			else if (!u.stop.signal.aborted)
				status(u.row, e instanceof Error ? e.message : '上传失败', 'err');
		}
		if (g) groupFinished(g, u.dir);
		if (u.batch) {
			if (ok) u.batch.saved++;
			else u.batch.failed++;
			if (receipt) u.batch.receipts.push(receipt);
			if (--u.batch.remaining === 0) void finishDrop(u.batch);
		}
		busy = false;
		void pump();
	}

	el('files-btn').addEventListener('click', () =>
		panel.classList.contains('open') ? close() : open()
	);
	el('files-close').addEventListener('click', close);
	el('files-refresh').addEventListener('click', () => void tree.load());
	uploadBtn.addEventListener('click', () => input.click());
	uploadDirBtn.addEventListener('click', () => dirInput.click());
	input.addEventListener('change', () => {
		upload([...(input.files ?? [])].map((f) => ({ f, sub: '' })));
		input.value = '';
	});
	dirInput.addEventListener('change', () => {
		// webkitRelativePath is "Folder/sub/file.txt".
		upload(
			[...(dirInput.files ?? [])].map((f) => ({
				f,
				sub: f.webkitRelativePath.split('/').slice(0, -1).join('/'),
			}))
		);
		dirInput.value = '';
	});
	// Esc closes the panel unless the remote screen has focus (it goes to the desktop then).
	document.addEventListener('keydown', (e) => {
		if (e.key === 'Escape' && e.target !== app.kbd && e.target !== app.surface)
			close();
	});

	// Always swallow dropped files: otherwise the browser navigates away to open them.
	let depth = 0;
	function dropPoint(e: DragEvent) {
		if (
			!cfg?.drop ||
			app.readOnly ||
			panel.classList.contains('open') ||
			!app.desk.w ||
			!app.desk.h
		)
			return;
		const r = app.surface.getBoundingClientRect();
		if (
			!r.width ||
			!r.height ||
			e.clientX < r.left ||
			e.clientX >= r.right ||
			e.clientY < r.top ||
			e.clientY >= r.bottom
		)
			return;
		return {
			x: Math.floor(((e.clientX - r.left) * app.desk.w) / r.width),
			y: Math.floor(((e.clientY - r.top) * app.desk.h) / r.height),
		};
	}
	function dropHint(e: DragEvent) {
		const direct = !!dropPoint(e);
		drop.classList.toggle('passthrough', direct);
		dropTitle.textContent = direct ? '松开即可放进应用' : '松开即可上传';
		dropDir.textContent = label(direct ? cfg!.dir : tree.cwd());
	}
	window.addEventListener('dragenter', (e) => {
		if (!hasFiles(e)) return;
		e.preventDefault();
		if (cfg?.upload && ++depth === 1) {
			dropHint(e);
			drop.classList.add('show');
		}
	});
	window.addEventListener('dragover', (e) => {
		if (!hasFiles(e)) return;
		e.preventDefault();
		e.dataTransfer!.dropEffect = cfg?.upload ? 'copy' : 'none';
		if (cfg?.upload) dropHint(e);
	});
	window.addEventListener('dragleave', (e) => {
		if (hasFiles(e) && --depth <= 0) {
			depth = 0;
			drop.classList.remove('show', 'passthrough');
		}
	});
	window.addEventListener('drop', (e) => {
		if (!hasFiles(e)) return;
		e.preventDefault();
		depth = 0;
		drop.classList.remove('show', 'passthrough');
		if (!cfg?.upload) return;
		// Entries must be taken during the event; the walk can finish afterwards.
		const entries: FileSystemEntry[] = [];
		const plain: Picked[] = [];
		for (const it of e.dataTransfer!.items) {
			if (it.kind !== 'file') continue;
			const entry = it.webkitGetAsEntry?.();
			if (entry?.isDirectory) entries.push(entry);
			else {
				const f = it.getAsFile();
				if (f) plain.push({ f, sub: '' });
			}
		}
		if (!entries.length) {
			if (!plain.length)
				for (const f of e.dataTransfer!.files) plain.push({ f, sub: '' });
			const point = dropPoint(e);
			return point ? void dropUpload(plain, point, cfg.dir) : upload(plain);
		}
		void Promise.all(entries.map(walk)).then((found) =>
			upload([...plain, ...found.flat()])
		);
	});

	return {
		setup,
		close,
		/** Downloads what is on the desktop's clipboard. */
		downloadCopied: (path: string, dir: boolean) =>
			download({ op: 'clip-download', path, name: label(path), dir }),
	};
}
