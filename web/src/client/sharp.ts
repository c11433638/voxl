import type { App } from './app';
import { prefs } from './prefs';
import { request } from './local';

// An encoder paint-over refines the same pixels. Only a real change to
// desktop content, geometry or input should invalidate the lossless layer.
export function textLayer(app: App) {
	const status = document.createElement('p');
	const compare = document.createElement('button');
	compare.type = 'button';
	compare.textContent = '按住对比原画面';
	compare.style.touchAction = 'none';
	const layer = new Image();
	layer.alt = '';
	layer.className = 'stripe';
	layer.style.top = '0';
	layer.style.height = '100%';
	let generation = 0,
		timer = 0,
		next = 0,
		busy = false;
	let message = '';
	function report(state: string) {
		if (message === state) return;
		message = state;
		status.textContent = state;
	}
	function reset() {
		generation++;
		clearTimeout(timer);
		layer.remove();
		compare.hidden = true;
		layer.style.visibility = '';
		status.hidden = !prefs.sharp;
		if (prefs.sharp) report('等待画面静止…');
	}
	function changed() {
		reset();
		if (!prefs.sharp) return;
		if (prefs.eco) {
			report('灰度省流模式下暂停增强');
			return;
		}
		if (document.hidden || app.waits || !app.desk.w) return;
		const mine = generation;
		const draw = async () => {
			if (busy) {
				timer = window.setTimeout(draw, 200);
				return;
			}
			busy = true;
			next = performance.now() + 2000;
			try {
				const response = await request('text-layer');
				const blob = await response.blob();
				if (generation !== mine) return;
				if (blob.size > 2 * 1024 * 1024) {
					report('增强图层超过 2 MB，已跳过');
					return;
				}
				const pixels = Number(response.headers.get('x-voxl-enhanced'));
				if (!pixels) {
					report('当前画面未识别到文字区域');
					return;
				}
				const url = URL.createObjectURL(blob);
				try {
					layer.src = url;
					await layer.decode();
					if (generation !== mine) return;
					const { w, h } = app.desk;
					if (layer.naturalWidth !== w || layer.naturalHeight !== h) {
						report('桌面尺寸已改变，等待新画面');
						return;
					}
					app.surface.append(layer);
					const scale = Math.round(
						((app.surface.getBoundingClientRect().width * devicePixelRatio) /
							w) *
							100
					);
					const coverage = Math.max(1, Math.round((pixels / (w * h)) * 100));
					report(`已增强 ${coverage}% 区域 · ${w}×${h} · 像素缩放 ${scale}%`);
					compare.hidden = false;
				} finally {
					URL.revokeObjectURL(url);
				}
			} catch {
				if (generation === mine) report('增强图层加载失败，仍显示视频画面');
			} finally {
				busy = false;
			}
		};
		timer = window.setTimeout(draw, Math.max(200, next - performance.now()));
	}
	compare.addEventListener('pointerdown', (e) => {
		compare.setPointerCapture(e.pointerId);
		layer.style.visibility = 'hidden';
	});
	compare.addEventListener('lostpointercapture', () => {
		layer.style.visibility = '';
	});
	compare.addEventListener('contextmenu', (e) => e.preventDefault());
	compare.addEventListener('keydown', (e) => {
		if (e.key === ' ' || e.key === 'Enter') layer.style.visibility = 'hidden';
	});
	for (const name of ['keyup', 'blur'])
		compare.addEventListener(name, () => {
			layer.style.visibility = '';
		});
	for (const name of ['wheel', 'pointerdown', 'keydown'])
		window.addEventListener(
			name,
			(e) => {
				if (
					e.target instanceof Element &&
					e.target.closest('#settings,#settings-btn,dialog')
				)
					return;
				changed();
			},
			{ capture: true, passive: true }
		);
	window.addEventListener('resize', changed);
	document.addEventListener('visibilitychange', changed);
	reset();
	return { reset, changed, status, compare };
}
