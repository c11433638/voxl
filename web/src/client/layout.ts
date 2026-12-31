import { request } from './local';
import { notice } from './notice';
import type { App } from './app';

const key = () =>
	'voxl-layout:' +
	location.pathname +
	(innerWidth > innerHeight ? 'wide' : 'tall');
export function layouts(app: App) {
	let timer = 0,
		started = false;
	const ready = () =>
		!document.hidden && !app.waits && !app.readOnly && app.desk.w > 0;
	async function save() {
		try {
			if (!ready()) return;
			const slot = key();
			const list = await (await request('layout', null)).json();
			if (!list.length) {
				notice('没有可保存的普通窗口。');
				return;
			}
			localStorage.setItem(slot, JSON.stringify(list));
			notice('已保存 ' + list.length + ' 个窗口，切回本机时自动恢复。');
		} catch {
			notice('未能保存布局。');
		}
	}
	async function restore(auto = false) {
		if (!ready() || document.querySelector('dialog.local-sheet[open]')) return;
		try {
			const data = localStorage.getItem(key());
			if (!data) {
				if (!auto) notice('请先保存当前横屏或竖屏布局。');
				return;
			}
			const n = await (await request('layout', JSON.parse(data))).json();
			if (!auto)
				notice(n ? '已请求恢复 ' + n + ' 个窗口。' : '保存的窗口已关闭。');
		} catch {
			if (!auto) notice('未能恢复窗口布局。');
		}
	}
	function claim() {
		clearTimeout(timer);
		if (started && ready())
			timer = window.setTimeout(() => void restore(true), 1100);
	}
	document.addEventListener('visibilitychange', claim);
	matchMedia('(orientation: portrait)').addEventListener('change', claim);
	return {
		save,
		restore,
		claim,
		hello() {
			if (!started) {
				started = true;
				claim();
			}
		},
		closed() {
			started = false;
			clearTimeout(timer);
		},
		forget() {
			try {
				localStorage.removeItem(key());
				notice('已取消当前方向的布局恢复。');
			} catch {
				notice('无法访问本机存储。');
			}
		},
	};
}
