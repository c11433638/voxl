import { button } from './local';

interface Target {
	id: string;
	connected: () => boolean;
	receipt: () => Promise<boolean>;
	term: { paste: (text: string) => void };
	send: (text: string) => void;
}

export function composer(
	dialog: HTMLDialogElement,
	active: () => Target | undefined,
	status: HTMLElement,
	root: () => string | null
) {
	const box = document.createElement('aside');
	box.className = 'term-draft';
	box.hidden = true;
	const draft = document.createElement('textarea');
	draft.placeholder = '输入多行内容，回车换行，Ctrl / ⌘ + Enter 发送';
	draft.ariaLabel = '终端草稿';
	const drafts = new Map<string, string>();
	const prefix = 'voxl-draft:';
	function save(id: string, text: string) {
		drafts.set(id, text);
		try {
			if (text) sessionStorage.setItem(prefix + id, text);
			else sessionStorage.removeItem(prefix + id);
		} catch {
			message.textContent = '草稿仅保留在当前页面';
		}
	}
	function read(id: string) {
		if (drafts.has(id)) return drafts.get(id) ?? '';
		try {
			return sessionStorage.getItem(prefix + id) ?? '';
		} catch {
			return '';
		}
	}
	const previews = document.createElement('div');
	previews.className = 'draft-pics';
	const failures = new Map<string, File[]>();
	const photos = new Map<string, Map<string, string>>();
	let visible: string[] = [];
	function render(typing = false) {
		const paths = Array.from(photos.get(owner)?.keys() ?? []).filter((path) =>
			draft.value.includes(path)
		);
		if (
			typing &&
			paths.length === visible.length &&
			paths.every((path, i) => path === visible[i])
		)
			return;
		visible = paths;
		previews.replaceChildren();
		const remaining = failures.get(owner);
		if (remaining?.length)
			previews.append(
				button('重新上传 ' + remaining.length + ' 张', () =>
					upload(remaining, owner)
				)
			);
		for (const path of paths) {
			const url = photos.get(owner)!.get(path)!;
			const image = new Image();
			image.src = url;
			image.alt = '图片预览';
			const remove = button('移除', () => {
				draft.value = draft.value.replace(path, '');
				save(owner, draft.value);
				photos.get(owner)?.delete(path);
				URL.revokeObjectURL(url);
				render();
			});
			remove.prepend(image);
			previews.append(remove);
		}
	}
	function clear(id: string) {
		save(id, '');
		for (const url of photos.get(id)?.values() ?? []) URL.revokeObjectURL(url);
		photos.delete(id);
		failures.delete(id);
	}
	let sending = false;
	const picker = document.createElement('input');
	picker.type = 'file';
	picker.accept = 'image/*';
	picker.multiple = true;
	picker.hidden = true;
	let owner = '';
	let uploading: { id: string; controller: AbortController } | undefined;
	const message = document.createElement('span');
	function hide() {
		box.hidden = true;
		draft.blur();
	}
	function edit() {
		const slot = active();
		if (!slot) return;
		message.textContent = '';
		if (owner !== slot.id) {
			owner = slot.id;
			draft.value = read(owner);
		}
		render();
		box.hidden = false;
		draft.focus();
	}
	async function commit(enter: boolean) {
		if (sending) return;
		const slot = active();
		if (!slot?.connected() || slot.id !== owner || uploading?.id === owner) {
			message.textContent =
				uploading?.id === owner ? '图片上传中' : '请重新连接原终端';
			return;
		}
		if (!draft.value) return;
		if (
			/[\r\n]/.test(draft.value) &&
			!confirm('部分命令行会逐行执行多行内容，确认继续？')
		)
			return;
		const id = owner,
			text = draft.value;
		sending = true;
		message.textContent = '正在发送…';
		try {
			slot.term.paste(text);
			if (enter) slot.send('\r');
			if (!(await slot.receipt())) throw new Error();
			if (read(id) === text) {
				clear(id);
				if (owner === id) {
					draft.value = '';
					hide();
				}
			}
			if (active()?.id === id) status.textContent = '终端已接收';
		} catch {
			const error = '未确认送达，已保留草稿，请核对后再发';
			if (owner === id) message.textContent = error;
			status.textContent = error;
		} finally {
			sending = false;
		}
	}
	draft.addEventListener('input', () => {
		save(owner, draft.value);
		render(true);
	});
	draft.addEventListener('keydown', (e) => {
		if (e.isComposing) return;
		if (e.key === 'Escape') hide();
		if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
			e.preventDefault();
			void commit(true);
		}
	});
	let pickedFor = '';
	function choose() {
		if (!owner || active()?.id !== owner) return;
		pickedFor = owner;
		picker.click();
	}
	const image = button('图片', () => {
		edit();
		choose();
	});
	const attach = button('添加图片', choose);
	async function upload(files: File[], id: string) {
		if (!id || !files.length || uploading || image.hidden) return;
		const controller = new AbortController();
		uploading = { id, controller };
		let completed = 0;
		failures.delete(id);
		attach.disabled = image.disabled = true;
		try {
			for (const [i, file] of files.entries()) {
				if (!file.type.startsWith('image/')) throw new Error('请选择图片');
				if (owner === id)
					message.textContent = '上传中 ' + (i + 1) + '/' + files.length;
				const url = new URL('files/upload', location.href);
				url.searchParams.set('name', file.name);
				url.searchParams.set('sub', 'Voxl-Images');
				// Preserve selection order and bound mobile upload concurrency.
				// eslint-disable-next-line no-await-in-loop
				const r = await fetch(url, {
					method: 'PUT',
					headers: { 'X-Voxl-Upload': '1' },
					body: file,
					signal: AbortSignal.any([
						controller.signal,
						AbortSignal.timeout(120000),
					]),
				});
				if (!r.ok)
					throw new Error(
						r.status === 413 ? '图片超出上传限制' : '图片上传失败'
					);
				// eslint-disable-next-line no-await-in-loop
				const { path: relative } = await r.json();
				if (controller.signal.aborted) return;
				const base = root();
				if (!base || typeof relative !== 'string' || !relative)
					throw new Error('无法获取图片路径');
				const path = base.replace(/\/$/, '') + '/' + relative;
				if (
					typeof path !== 'string' ||
					!path.startsWith('/') ||
					Array.from(path).some((ch) => ch.charCodeAt(0) < 32)
				)
					throw new Error('无法插入图片路径');
				// Insert a quoted path only in the draft that started the upload.
				const quoted = "'" + path.replaceAll("'", "'\\''") + "' ";
				const text = read(id);
				const next = text + (text && !text.endsWith(' ') ? ' ' : '') + quoted;
				save(id, next);
				completed++;
				if (!photos.has(id)) photos.set(id, new Map());
				photos.get(id)!.set(quoted, URL.createObjectURL(file));
				if (owner === id) {
					draft.value = next;
					render();
					message.textContent = '已插入路径';
				}
			}
		} catch (e) {
			if (controller.signal.aborted) return;
			failures.set(id, files.slice(completed));
			if (owner === id) render();
			const msg = e instanceof Error ? e.message : '图片上传失败';
			if (owner === id) message.textContent = msg;
			else status.textContent = msg;
		} finally {
			uploading = undefined;
			if (owner === id) render();
			attach.disabled = image.disabled = false;
		}
	}
	picker.addEventListener('change', () => {
		if (pickedFor) void upload(Array.from(picker.files ?? []), pickedFor);
		picker.value = '';
	});
	dialog.addEventListener(
		'paste',
		(e) => {
			const images = Array.from(e.clipboardData?.files ?? []).filter((f) =>
				f.type.startsWith('image/')
			);
			if (images.length && !image.hidden) {
				e.preventDefault();
				e.stopPropagation();
				edit();
				void upload(images, owner);
			}
		},
		true
	);
	box.append(
		previews,
		draft,
		picker,
		attach,
		button('暂存', hide),
		message,
		button('填入', () => commit(false)),
		button('发送', () => commit(true))
	);
	return {
		box,
		hide,
		image,
		write: button('编写', edit),
		enable(on: boolean) {
			image.hidden = attach.hidden = !on;
		},
		forget(id: string) {
			if (pickedFor === id) pickedFor = '';
			if (uploading?.id === id) uploading.controller.abort();
			clear(id);
			drafts.delete(id);
			if (owner === id) {
				hide();
				draft.value = '';
				owner = '';
			}
		},
	};
}

export function terminalWindow(d: HTMLDialogElement, key: string) {
	const drag = document.createElement('strong');
	drag.textContent = '⠿ 终端';
	drag.title = '拖动小窗';
	drag.className = 'term-grip';
	let rect = { x: 48, y: 48, w: 850, h: 510 };
	try {
		const saved = JSON.parse(localStorage.getItem(key + 'rect') ?? 'null');
		if (saved && [saved.x, saved.y, saved.w, saved.h].every(Number.isFinite))
			rect = saved;
	} catch {}
	function layout() {
		const w = Math.min(innerWidth, Math.max(460, rect.w)),
			h = Math.min(innerHeight, Math.max(250, rect.h));
		const x = Math.max(0, Math.min(innerWidth - w, rect.x)),
			y = Math.max(0, Math.min(innerHeight - h, rect.y));
		Object.assign(d.style, {
			width: w + 'px',
			height: h + 'px',
			left: x + 'px',
			top: y + 'px',
		});
	}
	let start: { x: number; y: number } | undefined;
	drag.addEventListener('pointerdown', (e) => {
		if (e.button !== 0) return;
		drag.setPointerCapture(e.pointerId);
		start = { x: e.clientX - d.offsetLeft, y: e.clientY - d.offsetTop };
	});
	drag.addEventListener('pointermove', (e) => {
		if (!start) return;
		rect.x = e.clientX - start.x;
		rect.y = e.clientY - start.y;
		layout();
	});
	drag.addEventListener('lostpointercapture', () => {
		start = undefined;
		save();
	});
	function save() {
		if (!d.open || !d.classList.contains('floating')) return;
		rect = {
			x: d.offsetLeft,
			y: d.offsetTop,
			w: d.offsetWidth,
			h: d.offsetHeight,
		};
		try {
			localStorage.setItem(key + 'rect', JSON.stringify(rect));
		} catch {}
	}
	new ResizeObserver(() => {
		if (d.open && d.classList.contains('floating')) {
			save();
			layout();
		}
	}).observe(d);
	const toggle = button('小窗', () => {
		const floating = d.classList.toggle('floating');
		d.close();
		if (floating) {
			layout();
			d.show();
		} else {
			d.removeAttribute('style');
			d.showModal();
		}
		toggle.textContent = floating ? '铺满' : '小窗';
	});
	return { toggle, drag, layout };
}
