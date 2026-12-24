// Files panel: browse the shared folder and download (folders as zips), upload files
// and folders with the buttons or by dropping them anywhere on the page. Uses the
// server's /files HTTP API.
import type { FilesConfig } from '../protocol';
import type { App } from './app';
import { el } from './app';
import { explain } from './reasons';
import { CHANGES, fileUrl, uploadFile } from './transfer';

interface Entry {
	name: string;
	dir: boolean;
	size: number;
	/** Modification time, ms since the epoch. */
	mtime: number;
}
interface Listing {
	path: string;
	entries: Entry[];
}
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

// Icons from the Tembo UI package's icon set (16px with 2px padding).
const svg = (d: string) =>
	`<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const ICON_DIR = svg(
	'<path d="M3 6V17C3 18.1046 3.89543 19 5 19H19C20.1046 19 21 18.1046 21 17V9C21 7.89543 20.1046 7 19 7H12.5352C12.2008 7 11.8886 6.8329 11.7031 6.5547L10.5937 4.8906C10.2228 4.3342 9.59834 4 8.92963 4H5C3.89543 4 3 4.89543 3 6Z"/>'
);
const ICON_FILE = svg(
	'<path d="M12.1716 3H7C5.89543 3 5 3.89543 5 5V19C5 20.1046 5.89543 21 7 21H17C18.1046 21 19 20.1046 19 19V9.82843C19 9.29799 18.7893 8.78929 18.4142 8.41421L13.5858 3.58579C13.2107 3.21071 12.702 3 12.1716 3Z"/><path d="M13 3.5V7C13 8.10457 13.8954 9 15 9H18.5"/>'
);
const ICON_DOWNLOAD = svg(
	'<path d="M12 4V15"/><path d="M7 10.5L12 15.5L17 10.5"/><path d="M5 20H19"/>'
);
const ICON_CHEVRON = svg(
	'<path d="M10 16L13.2929 12.7071C13.6834 12.3166 13.6834 11.6834 13.2929 11.2929L10 8"/>'
);

const api = fileUrl;
const label = (p: string) => (p ? p.split('/').pop()! : '主目录');
const join = (a: string, b: string) => (a ? a + '/' : '') + b;
const size = (n: number) =>
	n < 1024
		? `${n} B`
		: n < 1 << 20
			? `${(n / 1024).toFixed(1)} KB`
			: n < 1 << 30
				? `${(n / 1048576).toFixed(1)} MB`
				: `${(n / 1073741824).toFixed(2)} GB`;
function when(t: number) {
	const d = new Date(t),
		now = new Date();
	if (d.toDateString() === now.toDateString())
		return d.toLocaleTimeString('zh-CN', {
			hour: 'numeric',
			minute: '2-digit',
		});
	return d.toLocaleDateString('zh-CN', {
		month: 'short',
		day: 'numeric',
		year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric',
	});
}

function status(row: HTMLElement, text: string, cls?: 'done' | 'err') {
	row.querySelector('.f-meta')!.textContent = text;
	if (cls) row.classList.add(cls);
}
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

export function createFiles(app: App) {
	const panel = el('files');
	const list = el('files-list');
	const crumbs = el('files-crumbs');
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
	let cwd = '';
	let seq = 0;
	let shown = '';
	let poll: ReturnType<typeof setInterval> | undefined;

	function empty(title: string, text: string) {
		list.innerHTML = `<div class="f-empty">${ICON_DIR}<b></b><span></span></div>`;
		list.querySelector('b')!.textContent = title;
		list.querySelector('.f-empty span')!.textContent = text;
	}

	function setup(f: FilesConfig | undefined) {
		cfg = f && (f.upload || f.download) ? f : null;
		app.tools.classList.toggle('files', !!cfg);
		if (!cfg) {
			close();
			return;
		}
		if (!cwd) cwd = cfg.dir || '';
		dropDir.textContent = label(cwd);
		uploadBtn.style.display = cfg.upload ? '' : 'none';
		uploadDirBtn.style.display = cfg.upload ? '' : 'none';
		footer.textContent = [
			cfg.upload && '把文件或文件夹拖到画面任意位置,就会上传到这里。',
			cfg.download && '点文件即可下载;文件夹会打包成 zip 下载。',
		]
			.filter(Boolean)
			.join('');
	}
	function open() {
		if (!cfg) return;
		panel.classList.add('open');
		load(cwd);
		clearInterval(poll);
		// Pick up files that appear in the VM (e.g. browser downloads) while open.
		poll = setInterval(() => {
			if (!document.hidden) load(cwd, true);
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

	async function load(path: string, quiet = false) {
		const n = ++seq;
		let r: Response | null = null;
		let d: (Listing & { error?: string }) | null = null;
		try {
			r = await fetch(api('list', { path }), { cache: 'no-store' });
			d = await r.json();
		} catch {}
		if (n !== seq) return;
		if (!r || !r.ok || !d) {
			if (quiet) return;
			shown = '';
			empty(
				'打不开这个文件夹',
				d ? explain(d.error) : '服务器没有响应,请稍后再试。'
			);
			return;
		}
		cwd = d.path;
		dropDir.textContent = label(cwd);
		const key = cwd + '\n' + JSON.stringify(d.entries);
		if (key !== shown) {
			shown = key;
			render(d.entries);
		}
	}

	function render(entries: Entry[]) {
		crumbs.innerHTML = '';
		const parts = cwd ? cwd.split('/') : [];
		const crumb = (text: string, path: string) => {
			const a = document.createElement('a');
			a.textContent = text;
			a.addEventListener('click', () => load(path));
			crumbs.append(a);
		};
		crumb('主目录', '');
		parts.forEach((p, i) => {
			crumbs.insertAdjacentHTML('beforeend', ICON_CHEVRON);
			crumb(p, parts.slice(0, i + 1).join('/'));
		});
		const top = list.scrollTop;
		list.innerHTML = '';
		// Folders by name, then files newest first (downloads land at the top).
		entries.sort(
			(a, b) =>
				Number(b.dir) - Number(a.dir) ||
				(a.dir
					? a.name.localeCompare(b.name)
					: b.mtime - a.mtime || a.name.localeCompare(b.name))
		);
		if (!entries.length)
			empty(
				'还没有文件',
				cfg?.upload
					? '把文件拖到画面任意位置,或点“上传”,就会放到这里。'
					: '这个文件夹里的文件会显示在这里。'
			);
		for (const en of entries) {
			const row = document.createElement('div');
			row.className = 'f-row' + (en.dir ? ' dir' : '');
			row.innerHTML = `<span class="f-ico">${en.dir ? ICON_DIR : ICON_FILE}</span><span class="f-name"></span><span class="f-meta"></span>`;
			if (en.dir && cfg?.download) {
				const b = document.createElement('button');
				b.className = 'ib sm f-dl';
				b.type = 'button';
				b.title = `把 ${en.name} 打包成 zip 下载`;
				b.setAttribute('aria-label', b.title);
				b.innerHTML = ICON_DOWNLOAD;
				b.addEventListener('click', (e) => {
					e.stopPropagation();
					download(join(cwd, en.name));
				});
				row.querySelector('.f-meta')!.before(b);
			}
			row.querySelector('.f-name')!.textContent = en.name;
			row.querySelector('.f-meta')!.textContent = en.dir
				? when(en.mtime)
				: `${size(en.size)} · ${when(en.mtime)}`;
			if (!en.dir && cfg?.upload) {
				const b = document.createElement('button');
				b.className = 'f-trash';
				b.type = 'button';
				b.textContent = '删除';
				b.title = `把 ${en.name} 移到垃圾桶`;
				b.addEventListener('click', (e) => {
					e.stopPropagation();
					trash(join(cwd, en.name), en.name);
				});
				row.append(b);
			}
			row.title = en.dir
				? `打开 ${en.name}`
				: cfg?.download
					? `下载 ${en.name}`
					: en.name;
			const path = join(cwd, en.name);
			if (en.dir) row.addEventListener('click', () => load(path));
			else if (cfg?.download)
				row.addEventListener('click', () => download(path));
			else row.style.cursor = 'default';
			list.append(row);
		}
		list.scrollTop = top;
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
			load(cwd, true);
		});
		ask.append(text, yes, no);
		panel.querySelector('.f-ask')?.remove();
		footer.before(ask);
		no.focus();
	}

	function download(path: string) {
		const a = document.createElement('a');
		a.href = api('download', { path });
		a.download = '';
		document.body.append(a);
		a.click();
		a.remove();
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
					row: newRow(top),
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
				dir: batch?.dir ?? cwd,
				batch,
				row: group?.row ?? newRow(f.name),
				group,
				stop,
			});
		}
		for (const g of groups.values()) groupStatus(g);
		for (const { row, stop } of queue) {
			if (row.querySelector('.f-cancel')) continue;
			const b = document.createElement('button');
			b.type = 'button';
			b.className = 'f-cancel';
			b.textContent = '取消';
			b.addEventListener('click', () => {
				stop.abort();
				row.remove();
			});
			row.querySelector('.f-up-top')!.append(b);
		}
		void pump();
	}
	function newRow(name: string) {
		const row = document.createElement('div');
		row.className = 'f-up';
		row.innerHTML =
			'<div class="f-up-top"><span class="f-name"></span><span class="f-meta">等待中…</span></div><div class="f-bar"><i></i></div>';
		row.querySelector('.f-name')!.textContent = name;
		uploads.prepend(row);
		return row;
	}
	function groupStatus(g: Group, current = 0) {
		const pct = g.bytes ? ((g.sent + current) / g.bytes) * 100 : 100;
		g.row.querySelector<HTMLElement>('.f-bar i')!.style.width = `${pct}%`;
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
		const bar = u.row.querySelector<HTMLElement>('.f-bar i')!;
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
					bar.style.width = `${pct}%`;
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
			if (u.dir === cwd) load(cwd, true);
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
	el('files-refresh').addEventListener('click', () => load(cwd));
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
		dropDir.textContent = label(direct ? cfg!.dir : cwd);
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

	return { setup, close };
}
