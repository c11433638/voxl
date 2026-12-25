// The home screen icon: any picture, moved and scaled in a square. The server keeps it
// (src/icon.rs) and gives it to every browser that installs the page from then on.
import { installed } from './app';
import { dropPage, keepPage } from './kept';
import { notice } from './notice';

/** What the server wants: for the tab, iPhones, and other systems. */
const SIZES = [64, 180, 192, 512];
/** Side of the square on the screen, in CSS pixels. */
const VIEW = 220;
/** How much larger than filling the square a picture can get. */
const CLOSEST = 5;

const links = () =>
	document.querySelectorAll<HTMLLinkElement>(
		'link[rel="apple-touch-icon"], link[rel="icon"], link[rel="manifest"]'
	);

/** Browsers read these when the page is added to the home screen. */
function relink(version: string) {
	for (const link of links())
		link.href =
			link.href.replace(/\?.*/, '') + (version ? `?v=${version}` : '');
}

/** An icon was chosen before, by this browser or another. */
const custom = () =>
	document
		.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]')!
		.href.includes('?v=');

async function save(method: 'POST' | 'DELETE', body?: string) {
	const r = await fetch(`icon${location.search}`, {
		method,
		headers: { 'Content-Type': 'application/json' },
		body,
	});
	if (!r.ok) throw new Error(await r.text());
	relink(await r.text());
	void dropPage().then(keepPage);
	const phone = matchMedia('(pointer: coarse)').matches;
	const again = installed ? '用 Safari 打开这个网址,点' : '点';
	notice(
		phone
			? `图标已保存。主屏幕上已有的图标不会自己变:请${again}“分享 → 添加到主屏幕”,再删掉旧的。`
			: '图标已保存。已经安装过的,要重新添加一次才会换成新图标。',
		20000
	);
}

function load(file: File): Promise<HTMLImageElement> {
	return new Promise((resolve, reject) => {
		const img = new Image();
		const url = URL.createObjectURL(file);
		const end = (run: () => void) => () => {
			URL.revokeObjectURL(url);
			run();
		};
		img.addEventListener(
			'load',
			end(() =>
				img.naturalWidth && img.naturalHeight ? resolve(img) : reject()
			)
		);
		img.addEventListener('error', end(reject));
		img.src = url;
	});
}

const label = (text: string, input: HTMLElement) => {
	const l = document.createElement('label');
	l.append(text, input);
	return l;
};
const button = (text: string, run: () => unknown) => {
	const b = document.createElement('button');
	b.type = 'button';
	b.textContent = text;
	b.addEventListener('click', run);
	return b;
};

/** Keeps the square covered, or a side that is too short for that inside it. */
const keep = (at: number, size: number) => {
	const room = Math.abs(size - 1) / 2;
	return Math.min(0.5 + room, Math.max(0.5 - room, at));
};

function edit(img: HTMLImageElement) {
	const { naturalWidth: w, naturalHeight: h } = img;
	/** Scales at which a square of side 1 is filled, and at which the picture fits in. */
	const fill = 1 / Math.min(w, h);
	const fit = 1 / Math.max(w, h);
	const range = Math.log((fill * CLOSEST) / fit);
	let scale = fill;
	/** The picture's middle, in the square. */
	let x = 0.5;
	let y = 0.5;

	const box = document.createElement('section');
	box.id = 'icon-edit';
	const canvas = document.createElement('canvas');
	canvas.width = canvas.height = VIEW * 2;
	canvas.style.width = canvas.style.height = `${VIEW}px`;
	const zoom = document.createElement('input');
	zoom.type = 'range';
	zoom.max = '1';
	zoom.step = '0.005';
	zoom.value = `${Math.log(fill / fit) / range}`;
	const color = document.createElement('input');
	color.type = 'color';
	color.value = '#ffffff';
	function draw(c: HTMLCanvasElement) {
		const g = c.getContext('2d')!;
		const s = c.width;
		// iPhones make what is see-through black.
		g.fillStyle = color.value;
		g.fillRect(0, 0, s, s);
		g.imageSmoothingQuality = 'high';
		const [dw, dh] = [w * scale * s, h * scale * s];
		g.drawImage(img, x * s - dw / 2, y * s - dh / 2, dw, dh);
	}
	function show() {
		x = keep(x, w * scale);
		y = keep(y, h * scale);
		draw(canvas);
	}
	zoom.addEventListener('input', () => {
		const old = scale;
		scale = fit * Math.exp(Number(zoom.value) * range);
		x = 0.5 + ((x - 0.5) * scale) / old;
		y = 0.5 + ((y - 0.5) * scale) / old;
		show();
	});
	color.addEventListener('input', show);
	canvas.addEventListener('pointerdown', (e) =>
		canvas.setPointerCapture(e.pointerId)
	);
	let last: PointerEvent | null = null;
	canvas.addEventListener('pointermove', (e) => {
		if (!canvas.hasPointerCapture(e.pointerId)) return;
		if (last?.pointerId === e.pointerId) {
			x += (e.clientX - last.clientX) / VIEW;
			y += (e.clientY - last.clientY) / VIEW;
			show();
		}
		last = e;
	});
	canvas.addEventListener('lostpointercapture', () => (last = null));

	const done = button('保存', async () => {
		done.disabled = true;
		const images = SIZES.map((size) => {
			const c = document.createElement('canvas');
			c.width = c.height = size;
			draw(c);
			return [size, c.toDataURL('image/png').split(',')[1]];
		});
		try {
			await save('POST', JSON.stringify(Object.fromEntries(images)));
			box.remove();
		} catch (err) {
			console.warn('[voxl] icon', err);
			notice('图标没能保存,请检查网络后重试。');
			done.disabled = false;
		}
	});
	const buttons = document.createElement('div');
	buttons.append(
		button('取消', () => box.remove()),
		done
	);
	box.append(
		'拖动图片调整位置',
		canvas,
		label('缩放', zoom),
		label('底色', color),
		buttons
	);
	document.getElementById('icon-edit')?.remove();
	document.body.append(box);
	show();
}

/** Has to be called in a click: only then do browsers let a page ask for a file. */
export function pickIcon() {
	const input = document.createElement('input');
	input.type = 'file';
	input.accept = 'image/*';
	input.addEventListener('change', () => {
		const file = input.files?.[0];
		if (file) load(file).then(edit, () => notice('这张图片打不开,请换一张。'));
	});
	input.click();
}

export function resetIcon() {
	if (!custom()) return notice('现在用的就是默认图标。');
	return save('DELETE').catch(() =>
		notice('没能恢复默认图标,请检查网络后重试。')
	);
}
