import type { App } from './app';
import type { Stats } from '../protocol';

// The server already adapts bitrate to delivery and congestion. Vary motion
// quality independently, without restarting the encoder or touching still CRF.
export function networkProfile(app: App) {
	const row = document.createElement('label');
	const select = document.createElement('select');
	select.ariaLabel = '网络画质';
	const key = 'voxl-profile:' + location.pathname;
	const options = new Map([
		['normal', '均衡（沿用设置）'],
		['auto', '自动'],
		['smooth', '流畅'],
		['hd', '高清'],
	]);
	for (const [v, label] of options) select.add(new Option(label, v));
	try {
		const saved = localStorage.getItem(key);
		if (saved && options.has(saved)) select.value = saved;
	} catch {}
	row.append(select, '网络画质');
	row.title = '跟随最近使用的设备，只调整动态画质。均衡使用原有设置。';
	let active = '',
		bad = 0,
		good = 0,
		mid = 0,
		previous = 0;
	function apply(mode: string) {
		if (app.readOnly || app.waits || !app.desk.w) return;
		if (active !== mode) {
			app.send('profile,' + mode);
			active = mode;
		}
		select.options[1].text =
			select.value === 'auto'
				? '自动 · ' + (mode === 'normal' ? '均衡' : options.get(mode))
				: '自动';
	}
	function start() {
		row.hidden = app.readOnly;
		active = '';
		bad = good = mid = previous = 0;
		apply(select.value === 'auto' ? 'normal' : select.value);
	}
	select.addEventListener('change', () => {
		try {
			localStorage.setItem(key, select.value);
		} catch {}
		start();
	});
	function observe(s: Stats) {
		if (document.hidden || app.waits || !app.desk.w || app.readOnly) return;
		if (!active) start();
		if (select.value !== 'auto') return;
		const drops = s.dropped - previous;
		previous = s.dropped;
		if (!s.fps || !s.rttMs) return;
		const slow = s.rttMs > 170 || s.queue > 3 || drops >= 2 || s.decodeMs > 38;
		const fast = s.rttMs < 80 && s.queue < 2 && drops <= 0 && s.decodeMs < 18;
		bad = slow ? bad + 1 : 0;
		good = fast ? good + 1 : 0;
		mid = !slow && !fast ? mid + 1 : 0;
		if (bad >= 3) apply('smooth');
		else if (good >= 10) apply('hd');
		else if (mid >= 3 && active !== 'normal') apply('normal');
	}
	return { row, start, observe };
}
