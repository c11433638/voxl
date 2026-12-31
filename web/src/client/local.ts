export const request = async (path: string, body?: unknown) => {
	const r = await fetch(path + location.search, {
		cache: 'no-store',
		...(body === undefined
			? {}
			: {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(body),
				}),
	});
	if (!r.ok) throw new Error(String(r.status));
	return r;
};
export function button(label: string, run: () => unknown) {
	const b = document.createElement('button');
	b.type = 'button';
	b.textContent = label;
	b.addEventListener('click', () => {
		run();
	});
	return b;
}
export function sheet(title: string) {
	const d = document.createElement('dialog');
	d.className = 'local-sheet';
	const head = document.createElement('header');
	const name = document.createElement('strong');
	name.textContent = title;
	head.append(
		name,
		button('关闭', () => d.close())
	);
	d.append(head);
	document.body.append(d);
	d.addEventListener('close', () => d.remove(), { once: true });
	d.showModal();
	const viewport = window.visualViewport;
	if (viewport && matchMedia('(pointer: coarse)').matches) {
		const fit = () => {
			d.style.top = Math.round(viewport.offsetTop + viewport.height / 2) + 'px';
			d.style.bottom = 'auto';
			d.style.marginBlock = '0';
			d.style.transform = 'translateY(-50%)';
			d.style.maxHeight = Math.max(100, viewport.height - 20) + 'px';
		};
		fit();
		viewport.addEventListener('resize', fit);
		viewport.addEventListener('scroll', fit);
		d.addEventListener('close', () => {
			viewport.removeEventListener('resize', fit);
			viewport.removeEventListener('scroll', fit);
		});
	}
	return d;
}

interface Picture {
	id: string;
	w: number;
	h: number;
	label: string;
}
export async function copyPixels(img: HTMLImageElement) {
	const c = document.createElement('canvas');
	c.width = img.naturalWidth;
	c.height = img.naturalHeight;
	if (c.width * c.height > 32e6) throw new Error('large');
	c.getContext('2d')!.drawImage(img, 0, 0);
	return new Promise<Blob>((resolve, reject) =>
		c.toBlob((b) => (b ? resolve(b) : reject()))
	);
}
export async function gallery(play?: () => void) {
	const d = sheet('当前网页的原图');
	const status = document.createElement('p');
	status.textContent = '正在读取远程浏览器…';
	d.append(status);
	if (play)
		d.querySelector('header')!.insertBefore(
			button('播放视频', () => {
				d.close();
				play();
			}),
			d.querySelector('header button')
		);
	try {
		const list: Picture[] = await (await request('images')).json();
		if (!d.open) return;
		if (!list.length) {
			status.textContent = '当前页面没有可见图片。请滚动到图片所在位置后重试。';
			return;
		}
		const select = document.createElement('select');
		select.ariaLabel = '选择图片';
		list.forEach((i, n) =>
			select.add(new Option(`${n + 1} · ${i.w} × ${i.h}  ${i.label}`, i.id))
		);
		const box = document.createElement('div');
		box.className = 'photo-view';
		const img = new Image();
		img.alt = '原图';
		box.append(img);
		const save = document.createElement('a');
		save.textContent = '保存原图';
		const actions = document.createElement('footer');
		actions.append(
			save,
			button('复制图片', async () => {
				try {
					await navigator.clipboard.write([
						new ClipboardItem({ 'image/png': copyPixels(img) }),
					]);
					status.textContent = '图片已复制。';
				} catch {
					status.textContent = '复制失败，请允许剪贴板权限或保存原图。';
				}
			}),
			button('切换原尺寸', () => img.classList.toggle('actual'))
		);
		d.append(select, box, actions);
		let url = '',
			serial = 0;
		d.addEventListener('close', () => URL.revokeObjectURL(url));
		const show = async () => {
			const mine = ++serial;
			status.textContent = '正在加载原图…';
			actions.hidden = box.hidden = true;
			try {
				const blob = await (await request('images/' + select.value)).blob();
				if (!d.open || mine !== serial) return;
				URL.revokeObjectURL(url);
				url = URL.createObjectURL(blob);
				img.src = url;
				img.className = '';
				await img.decode();
				if (mine !== serial) return;
				save.href = url;
				save.download =
					'voxl-' + (select.selectedIndex + 1) + '.' + blob.type.split('/')[1];
				status.textContent =
					img.naturalWidth +
					' × ' +
					img.naturalHeight +
					' · ' +
					Math.ceil(blob.size / 1024) +
					' KB';
				actions.hidden = box.hidden = false;
			} catch {
				if (mine === serial)
					status.textContent =
						'无法读取，请确认图片仍可见、格式受支持且不超过 16 MB。';
			}
		};
		select.addEventListener('change', () => void show());
		void show();
	} catch {
		status.textContent =
			'请让远程 Chromium 中的网页保持在前台，并确认远端 Voxl 扩展已更新。';
	}
}
