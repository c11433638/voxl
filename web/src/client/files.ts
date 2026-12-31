// Files panel: the shared folder as a tree (tree.ts), downloads from it (download.ts), and
// uploads of files and folders with the buttons or by dropping them anywhere on the page.
// Uses the server's /files HTTP API.
import { cmd, type FilesConfig } from '../protocol';
import type { App } from './app';
import { el } from './app';
import { notice } from './notice';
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
	chooser?: boolean;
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
	const entries: FileSystemEntry[] = [];
	for (;;) {
		// eslint-disable-next-line no-await-in-loop -- readEntries advances one directory cursor.
		const batch = await new Promise<FileSystemEntry[]>((res, rej) =>
			reader.readEntries(res, rej)
		);
		if (!batch.length) return entries;
		entries.push(...batch);
	}
}

/** All files under a dropped entry, with their folder paths relative to its parent. */
async function walk(entry: FileSystemEntry): Promise<Picked[]> {
	if (entry.isFile) {
		const f = await new Promise<File>((res, rej) =>
			(entry as FileSystemFileEntry).file(res, rej)
		);
		const sub = entry.fullPath
			.split('/')
			.filter(Boolean)
			.slice(0, -1)
			.join('/');
		return [{ f, sub }];
	}
	if (!entry.isDirectory) return [];
	const children = await readAll(
		(entry as FileSystemDirectoryEntry).createReader()
	);
	return (await Promise.all(children.map(walk))).flat();
}

const WAITING = '等待中…';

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
		point: { x: number; y: number } | { chooser: number },
		dir: string
	) {
		if (!picked.length) return;
		notifyDrop(
			'chooser' in point ? '正在临时传输…' : `正在上传到 ${label(dir)}…`
		);
		const batch: DropBatch = {
			chooser: 'chooser' in point,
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
		if (batch.chooser && !batch.id) {
			notifyDrop('文件窗口已关闭或临时目录不可用，请重新选择', 5000);
			return;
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
	async function finishDrop(batch: DropBatch) {
		const failures = batch.failed ? ` · ${batch.failed} 个上传失败` : '';
		const saved = `${batch.saved} 个已保存到 ${label(batch.dir)}`;
		let dropped = false;
		let opened = false;
		// GTK can acknowledge the drop before its directory watcher has added
		// the new row, leaving the previous selection in place.
		if (batch.chooser && batch.receipts.length)
			await new Promise((resolve) => setTimeout(resolve, 600));
		if (batch.id) {
			try {
				const response = await fetch(api('drop', {}), {
					method: 'POST',
					headers: dropHeaders,
					body: JSON.stringify({
						batch: batch.id,
						receipts: batch.receipts,
						auto_open: batch.chooser,
					}),
				});
				if (response.ok) {
					const result = await response.json();
					dropped = result.dropped;
					opened = result.opened;
				}
			} catch {
				/* The uploads are still available in Files. */
			}
		}
		if (batch.chooser) {
			if (opened) {
				notifyDrop('已自动确认打开文件', 2200);
				return;
			}
			notifyDrop(
				!batch.saved
					? '上传失败，请重试'
					: dropped
						? '请核对选中的文件，点“打开”交给网页'
						: '未能交给网页，请重新选择文件',
				5000
			);
			return;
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
					if (u.batch?.chooser)
						notifyDrop(`正在上传 · ${size(sent)} / ${size(u.f.size)}`);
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
				status(
					u.row,
					u.batch?.chooser ? '临时传输完成' : `已上传到 ${label(u.dir)}`,
					'done'
				);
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
		void Promise.all(entries.map(walk)).then(
			(found) => upload([...plain, ...found.flat()]),
			() => notice('部分文件无法读取，本次拖入的文件未上传，请检查权限后重试')
		);
	});

	// Touch taps and mouse releases both reach Chrome. A response may be
	// delayed while the site prepares the download.
	const checks: ReturnType<typeof setTimeout>[] = [];
	function stopChecking() {
		for (const timer of checks) clearTimeout(timer);
		checks.length = 0;
	}
	function checkChooser() {
		stopChecking();
		if ((!cfg?.drop && !cfg?.save) || app.readOnly || app.waits) return;
		for (const delay of [300, 1200, 3500, 8000, 16000, 30000])
			checks.push(
				setTimeout(() => {
					if (!document.hidden && document.hasFocus() && !app.waits)
						app.send(cmd.chooser);
				}, delay)
			);
	}
	app.surface.addEventListener('pointerup', (e) => {
		if (e.pointerType !== 'touch' && e.button === 0) checkChooser();
	});
	const source = el<HTMLDialogElement>('file-source');
	const inputLocal = el<HTMLInputElement>('local-file');
	const local = el('file-local');
	const server = el('file-server');
	let offered = 0;
	let picking = 0;
	let saving: string | undefined;
	let transfers = 0;
	function choose(onDevice: boolean) {
		source.close();
		if (saving) {
			transfers++;
			document.body.classList.add('workspace-transfer');
			void saveDownload(offered, saving, onDevice).finally(() => {
				if (--transfers === 0)
					document.body.classList.remove('workspace-transfer');
			});
		} else if (onDevice) {
			picking = offered;
			inputLocal.click();
		} else app.send(cmd.chooserFolder(offered));
	}
	local.addEventListener('click', () => choose(true));
	server.addEventListener('click', () => choose(false));
	inputLocal.addEventListener('change', () => {
		const f = inputLocal.files?.[0];
		inputLocal.value = '';
		if (f && cfg?.upload && !app.readOnly && !app.waits)
			void dropUpload([{ f, sub: '' }], { chooser: picking }, cfg.dir || '');
	});
	function offerChooser(windowId: number, name?: string) {
		stopChecking();
		if (
			windowId === offered ||
			!(name ? cfg?.download : cfg?.upload) ||
			app.readOnly ||
			app.waits ||
			document.hidden
		)
			return;
		offered = windowId;
		saving = name;
		el('source-title').textContent = name ? '下载到哪里？' : '从哪里选择文件？';
		el('source-name').textContent = name ?? '';
		local.textContent = name ? '下载到本机' : '从本机选择';
		server.textContent = name ? '下载到服务器' : '从服务器选择';
		source.showModal();
	}

	async function saveDownload(
		windowId: number,
		name: string,
		onDevice: boolean
	) {
		if (!cfg?.download || app.readOnly || app.waits) return;
		notifyDrop('正在准备下载…');
		try {
			const r = await fetch(api('browser-save'), {
				method: 'POST',
				headers: dropHeaders,
				body: JSON.stringify({ window: windowId, name, local: onDevice }),
				signal: AbortSignal.timeout(10000),
			});
			if (!r.ok) throw new Error();
			const saved: { path: string; name: string } = await r.json();
			notifyDrop('正在等待 Chrome 完成下载…', 6000);
			// Chrome renames its .crdownload file once the download is complete.
			const until = Date.now() + 30 * 60 * 1000;
			async function ready(delay: number) {
				if (Date.now() > until) {
					notifyDrop('等待下载超时，请检查 Chrome 下载记录', 6000);
					return;
				}
				const result = await fetch(
					api(onDevice ? 'browser-download' : 'download', { path: saved.path }),
					{
						method: 'HEAD',
						cache: 'no-store',
						signal: AbortSignal.timeout(10000),
					}
				).catch(() => null);
				if (!result || result.status === 404) {
					setTimeout(() => void ready(Math.min(4000, delay * 2)), delay);
				} else if (!result.ok) {
					notifyDrop('无法读取下载文件，请检查 Chrome 下载记录', 6000);
				} else if (onDevice) {
					dropToast.hidden = true;
					download({ op: 'browser-download', ...saved, dir: false });
				} else {
					notifyDrop(`已下载到服务器 · ${saved.name}`, 5000);
					void tree.load(true);
				}
			}
			await ready(300);
		} catch {
			notifyDrop('未能自动保存，请检查 Chrome 保存窗口', 6000);
		}
	}

	return {
		checkChooser,
		offerChooser,
		setup,
		close,
		/** Downloads what is on the desktop's clipboard. */
		downloadCopied: (path: string, dir: boolean) =>
			download({ op: 'clip-download', path, name: label(path), dir }),
	};
}
