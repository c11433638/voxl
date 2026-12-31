// The shared folder as a tree: folders open and close in place, and every row has its
// buttons. The folder opened last is the one uploads go to.
import type { FilesConfig } from '../protocol';
import { explain } from './reasons';
import { size } from './rows';
import { fileUrl } from './transfer';

interface Entry {
	name: string;
	dir: boolean;
	size: number;
	/** Modification time, ms since the epoch. */
	mtime: number;
}
interface Reply {
	/** Stands for what is in the folders; alone if the page has that already. */
	key?: string;
	/** What is in the folders asked for, by their paths. */
	folders?: Record<string, Entry[]>;
	error?: string;
}
/** A row to show: an entry, or a message in place of a folder's entries. */
interface Line {
	id: string;
	path: string;
	depth: number;
	entry?: Entry;
	text?: string;
}
interface Options {
	list: HTMLElement;
	crumbs: HTMLElement;
	config(): FilesConfig | null;
	download(path: string, name: string, dir: boolean): void;
	trash(path: string, name: string): void;
	/** Uploads go to another folder now. */
	moved(): void;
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
const ICON_TRASH = svg(
	'<path d="M4 7H20"/><path d="M9 7V5C9 4.44772 9.44772 4 10 4H14C14.5523 4 15 4.44772 15 5V7"/><path d="M6 7L7 19C7 19.5523 7.44772 20 8 20H16C16.5523 20 17 19.5523 17 19L18 7"/>'
);
const ICON_CHEVRON = svg(
	'<path d="M10 16L13.2929 12.7071C13.6834 12.3166 13.6834 11.6834 13.2929 11.2929L10 8"/>'
);

const ROOT = '主目录';
export const label = (p: string) => (p ? p.split('/').pop()! : ROOT);
const join = (a: string, b: string) => (a ? a + '/' : '') + b;
const parent = (p: string) => p.split('/').slice(0, -1).join('/');
const within = (p: string, dir: string) =>
	p === dir || !dir || p.startsWith(dir + '/');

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

/** Which folders were open, for the next time. */
const KEY =
	'voxl-files-open' + (location.pathname === '/' ? '' : location.pathname);
function saved(): string[] {
	try {
		const list: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
		if (Array.isArray(list)) return list.filter((p) => typeof p === 'string');
	} catch {}
	return [];
}

function button(cls: string, icon: string, title: string) {
	const b = document.createElement('button');
	b.type = 'button';
	b.className = `ib sm ${cls}`;
	b.title = title;
	b.setAttribute('aria-label', title);
	b.innerHTML = icon;
	return b;
}

export function createTree(o: Options) {
	const { list, crumbs } = o;
	const open = new Set<string>(saved());
	let folders: Record<string, Entry[]> = {};
	let have = '';
	let cwd = '';
	/** Where uploads go at first: that folder may not exist yet. */
	let first = '';
	/** Counts the requests; only the latest is shown. */
	let seq = 0;
	const rows = new Map<string, HTMLElement>();
	let shownFor = '';

	function remember() {
		try {
			localStorage.setItem(KEY, JSON.stringify([...open].slice(0, 200)));
		} catch {}
	}
	/** Opens a folder and those it is in. */
	function reveal(path: string) {
		for (let p = path; p; p = parent(p)) open.add(p);
	}
	function go(path: string) {
		cwd = path;
		showCrumbs();
		o.moved();
	}

	/** `quiet`: every few seconds, so a failure isn't worth a message. */
	async function load(quiet = false) {
		const n = ++seq;
		let r: Response | null = null;
		let d: Reply | null = null;
		// Closed folders inside of closed ones are remembered, but not asked for.
		const shown = [...open].filter((p) => {
			for (let q = parent(p); q; q = parent(q)) if (!open.has(q)) return false;
			return true;
		});
		try {
			r = await fetch(fileUrl('tree'), {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ open: ['', ...shown], have }),
				cache: 'no-store',
			});
			d = await r.json();
		} catch {}
		if (n !== seq) return;
		if (!r?.ok || !d) {
			if (quiet) return;
			have = '';
			folders = {};
			rows.clear();
			empty(
				'打不开共享文件夹',
				r?.status === 401
					? '登录已过期,请刷新页面重新登录。'
					: d
						? explain(d.error)
						: '服务器没有响应,请稍后再试。'
			);
			return;
		}
		if (!d.folders) return;
		folders = d.folders;
		have = d.key ?? '';
		// Folders that are gone.
		let gone = false;
		for (const p of shown) if (!folders[p]) gone = open.delete(p) || gone;
		if (gone) remember();
		if (cwd && cwd !== first && !folders[cwd]) {
			let p = parent(cwd);
			while (p && !folders[p]) p = parent(p);
			go(p);
		}
		render();
	}

	function empty(title: string, text: string) {
		list.innerHTML = `<div class="f-empty">${ICON_DIR}<b></b><span></span></div>`;
		list.querySelector('b')!.textContent = title;
		list.querySelector('.f-empty span')!.textContent = text;
	}

	function lines(dir: string, depth: number, out: Line[]) {
		const entries = folders[dir];
		const note = (text: string) =>
			out.push({ id: `n:${dir}`, path: dir, depth, text });
		if (!entries) return note('正在打开…');
		if (!entries.length) return note('空文件夹');
		// Folders by name, then files newest first (downloads land at the top).
		entries.sort(
			(a, b) =>
				Number(b.dir) - Number(a.dir) ||
				(a.dir
					? a.name.localeCompare(b.name, 'zh-CN', { numeric: true })
					: b.mtime - a.mtime || a.name.localeCompare(b.name))
		);
		for (const entry of entries) {
			const path = join(dir, entry.name);
			out.push({ id: `${entry.dir ? 'd' : 'f'}:${path}`, path, depth, entry });
			if (entry.dir && open.has(path)) lines(path, depth + 1, out);
		}
	}

	function newRow({ path, entry, text }: Line) {
		const row = document.createElement('div');
		if (!entry) {
			row.className = 'f-note';
			row.textContent = text!;
			return row;
		}
		const { name, dir } = entry;
		const cfg = o.config();
		row.className = dir ? 'f-row dir' : 'f-row';
		row.dataset.path = path;
		row.setAttribute('role', 'treeitem');
		row.tabIndex = -1;
		row.innerHTML = `<span class="f-turn">${dir ? ICON_CHEVRON : ''}</span><span class="f-ico">${dir ? ICON_DIR : ICON_FILE}</span><span class="f-text"><span class="f-name"></span><span class="f-meta"></span></span>`;
		row.querySelector('.f-name')!.textContent = name;
		if (!dir && cfg?.upload)
			row.append(button('f-trash', ICON_TRASH, `把 ${name} 移到垃圾桶`));
		if (cfg?.download)
			row.append(
				button(
					'f-dl',
					ICON_DOWNLOAD,
					dir ? `把 ${name} 打包成 zip 下载` : `下载 ${name}`
				)
			);
		row.title = !dir && cfg?.download ? `下载 ${name}` : name;
		return row;
	}

	/** Rows stay the same elements, so that a click on one isn't lost when files change. */
	function render() {
		const all: Line[] = [];
		if (folders['']?.length) lines('', 0, all);
		else {
			rows.clear();
			return empty(
				'还没有文件',
				o.config()?.upload
					? '把文件拖到画面任意位置,或点“上传”,就会放到这里。'
					: '这个文件夹里的文件会显示在这里。'
			);
		}
		if (!rows.size) list.innerHTML = '';
		const now = new Set(all.map((l) => l.id));
		for (const [id, row] of rows)
			if (!now.has(id)) {
				row.remove();
				rows.delete(id);
			}
		let at = list.firstElementChild;
		for (const l of all) {
			let row = rows.get(l.id);
			if (!row) rows.set(l.id, (row = newRow(l)));
			if (row === at) at = at.nextElementSibling;
			else list.insertBefore(row, at);
			row.style.setProperty('--depth', String(l.depth));
			if (!l.entry) {
				row.textContent = l.text!;
				continue;
			}
			row.setAttribute('aria-level', String(l.depth + 1));
			if (l.entry.dir) {
				row.setAttribute('aria-expanded', String(open.has(l.path)));
				row.classList.toggle('here', l.path === cwd);
			} else
				row.querySelector('.f-meta')!.textContent =
					`${size(l.entry.size)} · ${when(l.entry.mtime)}`;
		}
		// The tab key reaches one row, the arrows the others.
		if (!list.querySelector('.f-row[tabindex="0"]'))
			list.querySelector<HTMLElement>('.f-row')?.setAttribute('tabindex', '0');
	}

	function showCrumbs() {
		crumbs.innerHTML = '';
		const cfg = o.config();
		if (cfg?.upload)
			crumbs.insertAdjacentHTML('beforeend', '<span>上传到</span>');
		const parts = cwd ? cwd.split('/') : [];
		const crumb = (text: string, path: string) => {
			const a = document.createElement('a');
			a.textContent = text;
			a.addEventListener('click', () => {
				reveal(path);
				remember();
				go(path);
				render();
				rows.get(`d:${path}`)?.scrollIntoView({ block: 'nearest' });
				void load();
			});
			crumbs.append(a);
		};
		crumb(ROOT, '');
		parts.forEach((p, i) => {
			crumbs.insertAdjacentHTML('beforeend', ICON_CHEVRON);
			crumb(p, parts.slice(0, i + 1).join('/'));
		});
	}

	function toggle(path: string) {
		if (open.delete(path)) {
			if (within(cwd, path)) go(parent(path));
		} else {
			open.add(path);
			go(path);
		}
		remember();
		render();
		if (open.has(path) && !folders[path]) void load();
	}
	function use(row: HTMLElement) {
		const path = row.dataset.path!;
		if (row.classList.contains('dir')) toggle(path);
		else if (o.config()?.download) o.download(path, label(path), false);
	}

	list.addEventListener('click', (e) => {
		const target = e.target as Element;
		const row = target.closest<HTMLElement>('.f-row');
		if (!row) return;
		const path = row.dataset.path!;
		if (target.closest('.f-trash')) return o.trash(path, label(path));
		if (target.closest('.f-dl'))
			return o.download(path, label(path), row.classList.contains('dir'));
		// The second click of a double click would close the folder again; fingers don't.
		const mouse = (e as PointerEvent).pointerType === 'mouse';
		if (!mouse || e.detail < 2) use(row);
	});
	list.addEventListener('keydown', (e) => {
		const row = e.target as HTMLElement;
		if (!row.classList.contains('f-row') || e.ctrlKey || e.metaKey || e.altKey)
			return;
		const all = [...list.querySelectorAll<HTMLElement>('.f-row')];
		const focus = (to?: HTMLElement) => {
			if (!to) return;
			for (const r of all) r.tabIndex = r === to ? 0 : -1;
			to.focus();
		};
		const at = all.indexOf(row);
		const path = row.dataset.path!;
		const dir = row.classList.contains('dir');
		if (e.key === 'ArrowDown') focus(all[at + 1]);
		else if (e.key === 'ArrowUp') focus(all[at - 1]);
		else if (e.key === 'ArrowRight') {
			if (dir && !open.has(path)) toggle(path);
			else if (dir) focus(all[at + 1]);
		} else if (e.key === 'ArrowLeft') {
			if (dir && open.has(path)) toggle(path);
			else focus(rows.get(`d:${parent(path)}`));
		} else if (e.key === 'Enter' || e.key === ' ') use(row);
		else return;
		e.preventDefault();
	});

	return {
		load,
		/** The folder uploads go to. */
		cwd: () => cwd,
		/** The server's settings came: `dir` is where uploads go at first. */
		begin(dir: string) {
			// "." is the shared folder itself.
			first = dir
				.split('/')
				.filter((p) => p && p !== '.')
				.join('/');
			if (!cwd && first) {
				reveal(first);
				cwd = first;
			}
			const cfg = o.config();
			const can = `${cfg?.upload} ${cfg?.download}`;
			if (can !== shownFor) {
				// The buttons depend on them.
				shownFor = can;
				rows.clear();
				list.innerHTML = '';
				have = '';
			}
			showCrumbs();
			o.moved();
		},
	};
}
