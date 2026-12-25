// The log of sign-ins (src/logins.rs): who got in and who tried to, and a way to let an
// address that was locked out try again.
import { notice } from './notice';

interface Entry {
	/** Seconds since the epoch. */
	at: number;
	kind: 'right' | 'wrong' | 'unlocked';
	from: string;
	how: 'page' | 'link' | 'program';
	/** The User-Agent: whatever the sender claims. */
	agent: string;
	times?: number;
	/** Seconds the address then had to wait. */
	wait?: number;
}
interface Log {
	/** The newest first. */
	entries: Entry[];
	/** Addresses that have to wait, and until when. */
	waiting: Record<string, number>;
	you: string;
	/** A wait this long counts as locked. */
	locked: number;
}

const two = (n: number) => `${n}`.padStart(2, '0');
function time(at: number): string {
	const d = new Date(at * 1000);
	const year = d.getFullYear();
	const day = `${two(d.getMonth() + 1)}-${two(d.getDate())}`;
	const own = year === new Date().getFullYear() ? day : `${year}-${day}`;
	return `${own} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

const SYSTEMS: [RegExp, string][] = [
	[/iPhone/, 'iPhone'],
	[/iPad/, 'iPad'],
	[/Android/, '安卓'],
	[/Macintosh/, 'Mac'],
	[/Windows/, 'Windows'],
	[/Linux|X11/, 'Linux'],
];
const BROWSERS: [RegExp, string][] = [
	[/Edg/, 'Edge'],
	[/Firefox|FxiOS/, 'Firefox'],
	[/Chrome|CriOS/, 'Chrome'],
	[/Safari/, 'Safari'],
];
/** What people call the device. Installed apps on phones name no browser. */
function device(agent: string): string {
	const find = (list: [RegExp, string][]) =>
		list.find(([r]) => r.test(agent))?.[1];
	const known = [find(SYSTEMS), find(BROWSERS)].filter(Boolean).join(' ');
	return known || agent.slice(0, 24) || '未知';
}

function outcome(e: Entry, locked: number): string {
	if (e.kind === 'right') return e.how === 'page' ? '成功' : '成功(链接或程序)';
	if (e.kind === 'unlocked') return '已解锁';
	const times = `第 ${e.times ?? 1} 次错误`;
	if (!e.wait) return times;
	return e.wait >= locked
		? `${times},锁住`
		: `${times},等 ${Math.ceil(e.wait / 60)} 分钟`;
}

function button(text: string, run: () => unknown) {
	const b = document.createElement('button');
	b.type = 'button';
	b.textContent = text;
	b.addEventListener('click', run);
	return b;
}

export function createLogins() {
	const panel = document.createElement('section');
	panel.id = 'logins';
	panel.hidden = true;
	panel.setAttribute('role', 'dialog');
	panel.setAttribute('aria-label', '登录记录');
	const close = () => {
		const was = !panel.hidden;
		panel.hidden = true;
		return was;
	};
	document.body.append(panel);
	document.addEventListener(
		'pointerdown',
		(e) => {
			if (!panel.contains(e.target as Node)) close();
		},
		true
	);

	async function unlock(from: string) {
		const r = await fetch(`logins/unlock${location.search}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ from }),
		}).catch(() => null);
		// Not found: its time was up just now.
		if (!r?.ok && r?.status !== 404) return notice('没能解锁,请重试。');
		await open();
	}

	function row(e: Entry, log: Log, waits: boolean) {
		const tr = document.createElement('tr');
		tr.className = e.kind;
		const cell = (text: string) => {
			const td = tr.insertCell();
			td.textContent = text;
			return td;
		};
		cell(time(e.at));
		cell(e.from + (e.from === log.you ? '(当前)' : ''));
		cell(device(e.agent)).title = e.agent;
		const last = cell(outcome(e, log.locked));
		if (waits) last.append(button('解锁', () => unlock(e.from)));
		return tr;
	}

	async function open() {
		const r = await fetch(`logins${location.search}`).catch(() => null);
		if (!r?.ok) {
			notice(r?.status === 404 ? '没有开启密码登录。' : '没能读取登录记录。');
			return;
		}
		const log: Log = await r.json();
		const table = document.createElement('table');
		const head = table.createTHead().insertRow();
		for (const name of ['时间', '地址', '设备', '结果']) {
			const th = document.createElement('th');
			th.textContent = name;
			head.append(th);
		}
		const body = table.createTBody();
		// The button goes with an address's latest entry.
		const waiting = new Set(Object.keys(log.waiting));
		for (const e of log.entries)
			body.append(row(e, log, waiting.delete(e.from)));
		const top = document.createElement('header');
		const title = document.createElement('strong');
		title.textContent = '登录记录';
		top.append(title, button('关闭', close));
		const list = document.createElement('div');
		if (log.entries.length) list.append(table);
		else list.textContent = '还没有记录。';
		panel.replaceChildren(top, list);
		panel.hidden = false;
	}

	return { open, close };
}
