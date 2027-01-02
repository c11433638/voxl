import { networkProfile } from './network';
import { layouts } from './layout';
import { reminders } from './reminders';
import { textLayer } from './sharp';
// The settings button in the toolbar: scrolling, input, picture, common shortcuts and
// the connection.
import { cmd, type Stats, type Tuning, type TuningValues } from '../protocol';
import { raiseKeyboard } from './autokeyboard';
import type { App } from './app';
import { el, installed } from './app';
import { EDGE } from './touch';
import { pickIcon, resetIcon } from './icon';
import type { Keyboard, Modifier } from './keyboard';
import { createLogins } from './logins';
import { placeBeside } from './movable';
import { notice } from './notice';
import { FOLLOW_PERCENTAGES, prefs, savePrefs, SPEEDS } from './prefs';
import { canPush, type Push } from './push';
import type { createResize } from './resize';
import type { Routes } from './routes';
import type { Session } from './session';

const mbps = (kbps: number) => `${kbps / 1000} Mbps`;
/** Choices for each shared setting; the best quality and the most data come first. */
const TUNING: [
	key: keyof TuningValues,
	label: string,
	choices: [value: number, text: string][],
	text: (value: number) => string,
][] = [
	['fps', '帧率上限', [60, 45, 30, 24, 15, 10].map((v) => [v, `${v}`]), String],
	[
		'crf',
		'动态画质',
		[
			[18, '最高'],
			[21, '高'],
			[24, '标准'],
			[28, '低'],
			[32, '最低'],
		],
		(v) => `CRF ${v}`,
	],
	[
		'stillCrf',
		'静止画质',
		[
			[12, '最高'],
			[16, '标准'],
			[20, '低'],
			[24, '最低'],
		],
		(v) => `CRF ${v}`,
	],
	[
		'maxKbps',
		'带宽上限',
		[30000, 20000, 10000, 6000, 3000, 1500].map((v) => [v, mbps(v)]),
		mbps,
	],
	[
		'minKbps',
		'带宽下限',
		[3000, 1500, 800, 300].map((v) => [v, mbps(v)]),
		mbps,
	],
	[
		'small',
		'小机器模式(省 CPU)',
		[
			[0, '关'],
			[1, '开'],
		],
		String,
	],
	['threads', '编码线程', [], String],
	[
		'audioKbps',
		'声音码率',
		[192, 128, 96, 64, 32].map((v) => [v, `${v} kbps`]),
		(v) => `${v} kbps`,
	],
];

const SIZES: [w: number, h: number][] = [
	[1280, 720],
	[1360, 768],
	[1440, 900],
	[1600, 900],
	[1920, 1080],
	[1920, 1200],
	[2560, 1440],
];
/** For phones: how many times the usual size, which turns with the phone, and fixed ones. */
const TIMES: [times: string, text: string][] = [
	['1', '标准'],
	['1.25', '内容多一些'],
	['1.5', '内容更多'],
	['2', '内容最多'],
];
const WIDE = ['1280x720', '1600x900', '1920x1080'];
const TALL = ['720x1280', '900x1600', '1080x1920'];

function group(label: string, options: HTMLOptionElement[]) {
	const g = document.createElement('optgroup');
	g.label = label;
	g.append(...options);
	return g;
}
const sizeOption = (s: string) => new Option(s.replace('x', '×'), s);

export function setupSettings(
	app: App,
	keyboard: Keyboard,
	session: Session,
	resize: ReturnType<typeof createResize>,
	push: Push,
	routes: Routes
) {
	const btn = document.createElement('button');
	btn.type = 'button';
	btn.id = 'settings-btn';
	btn.className = 'ib';
	btn.title = '设置';
	btn.setAttribute('aria-label', '设置');
	btn.dataset.label = '设置';
	const gear = document.createElement('span');
	// As text, not as an emoji.
	gear.textContent = '⚙\uFE0E';
	btn.append(gear);
	btn.addEventListener('pointerdown', (e) => e.stopPropagation());
	const panel = document.createElement('div');
	panel.id = 'settings';
	panel.hidden = true;
	const touch = matchMedia('(pointer: coarse)').matches;
	if (touch) {
		// The button that opened it is out of sight by now (home.ts).
		const head = document.createElement('header');
		const x = document.createElement('button');
		x.type = 'button';
		x.setAttribute('aria-label', '关闭');
		x.append(el('files-close').querySelector('svg')!.cloneNode(true));
		x.addEventListener('click', () => {
			panel.hidden = true;
		});
		head.append('设置', x);
		panel.append(head);
	}

	const row = (text: string, control: HTMLElement) => {
		const l = document.createElement('label');
		l.append(control, text);
		panel.append(l);
	};
	const check = (text: string, on: boolean, change: (on: boolean) => void) => {
		const box = document.createElement('input');
		box.type = 'checkbox';
		box.checked = on;
		box.addEventListener('change', () => change(box.checked));
		row(text, box);
		return box;
	};
	const action = (text: string, run: () => unknown) => {
		const b = document.createElement('button');
		b.type = 'button';
		b.textContent = text;
		b.addEventListener('click', () => {
			panel.hidden = true;
			run();
		});
		panel.append(b);
		return b;
	};

	const delay = document.createElement('p');
	delay.title =
		'网络:往返一次,取决于线路;服务器:从画面变化到发出;解码:从收到到显示';
	panel.append(delay, routes.section);
	const profile = networkProfile(app);
	panel.append(profile.row);
	const layer = textLayer(app);
	const windows = layouts(app);
	const tasks = action('任务结束提醒', reminders(push));
	check('静止文字无损增强（增加流量）', prefs.sharp, (sharp) => {
		savePrefs({ sharp });
		layer.changed();
	});
	panel.append(layer.status, layer.compare);
	const layoutGroup = document.createElement('details');
	const summary = document.createElement('summary');
	summary.textContent = '多窗口位置与大小';
	const help = document.createElement('p');
	help.textContent =
		'保存本机横屏或竖屏下各窗口的位置、大小和最大化状态。切回时恢复仍打开的窗口。手机与电脑的分辨率会照常自动切换。';
	layoutGroup.append(summary, help);
	panel.append(layoutGroup);
	const layout = [
		action('保存本机窗口布局', windows.save),
		action('恢复窗口布局', () => windows.restore()),
		action('取消自动恢复布局', windows.forget),
	];
	layoutGroup.append(...layout);
	function desktop(linux: boolean) {
		tasks.hidden = !linux;
		layoutGroup.hidden = !linux;
		if (linux) windows.hello();
	}
	let transport = 'TCP';
	let network = 0,
		server = 0,
		decode = 0;
	/** Every second: where the time goes between the desktop and this screen. */
	function setDelay(s: Stats) {
		transport =
			s.transport === 'QUIC' ? 'QUIC ' + s.udpRttMs + ' ms + TCP' : 'TCP';
		network = s.rttMs;
		profile.observe(s);
		// Nothing changed on the screen: the last ones still hold.
		if (s.fps) [server, decode] = [s.pipeMs, s.decodeMs];
		if (!panel.hidden) showDelay();
	}
	function showDelay() {
		const parts: [string, number][] = [
			['网络', network],
			['服务器', server],
			['解码', decode],
		];
		const way = [routes.name(), transport].filter(Boolean).join(' · ');
		delay.textContent = `延迟${way ? `(${way})` : ''}:${parts
			.filter(([, ms]) => ms)
			.map(([name, ms]) => `${name} ${Math.round(ms)}`)
			.join(' · ')} ms`;
	}

	const sizes = document.createElement('select');
	sizes.addEventListener('change', () => {
		if (resize.isPhone) return resize.pickPhone(sizes.value);
		if (sizes.value.includes('x')) {
			const [w, h] = sizes.value.split('x').map(Number);
			resize.pick([w, h]);
			return setSize(w, h);
		}
		resize.pick(null, Number(sizes.value));
		// A rounded or capped size may not trigger another hello.
		setSize(app.desk.w, app.desk.h);
	});
	row('分辨率', sizes);
	/** From each hello: the desktop's size now. */
	function setSize(w: number, h: number) {
		sizes.parentElement!.hidden = !resize.canPick() && !resize.canFollow();
		if (resize.isPhone) return setPhoneSize();
		const following = prefs.follow || !resize.canPick();
		const now = `${w}x${h}`;
		const list = SIZES.map((s) => s.join('x'));
		if (!following && !list.includes(now)) list.unshift(now);
		const options = FOLLOW_PERCENTAGES.map((percent) => {
			const current = following && percent === prefs.followPercent;
			return new Option(
				`跟随窗口 ${percent}%${current ? ` (${w}×${h})` : ''}`,
				String(percent)
			);
		});
		sizes.replaceChildren(group('按窗口比例调整', options));
		if (resize.canPick())
			sizes.append(group('固定分辨率', list.map(sizeOption)));
		sizes.value = following ? String(prefs.followPercent) : now;
	}

	function setPhoneSize() {
		const option = (value: string, label: string) =>
			new Option(`${label} (${resize.size(value).join('×')})`, value);
		sizes.replaceChildren(
			group(
				'按屏幕比例调整',
				FOLLOW_PERCENTAGES.map((n) => option(n + '%', `跟随屏幕 ${n}%`))
			)
		);
		if (resize.canPick()) {
			sizes.append(
				group(
					'按标准桌面倍数调整',
					TIMES.map(([v, text]) => option(v, text))
				),
				group('固定横屏', WIDE.map(sizeOption)),
				group('固定竖屏', TALL.map(sizeOption))
			);
		} else sizes.append(option('1', '跟随窗口 默认'));
		sizes.value =
			resize.canPick() || prefs.phoneSize.endsWith('%') ? prefs.phoneSize : '1';
	}

	const speed = document.createElement('select');
	for (const s of SPEEDS) speed.add(new Option(`${s}×`, `${s}`));
	speed.value = `${prefs.speed}`;
	speed.addEventListener('change', () =>
		savePrefs({ speed: Number(speed.value) })
	);
	row('滚动速度', speed);
	check('反转滚动方向', prefs.reverse, (reverse) => savePrefs({ reverse }));
	check('用粘贴方式输入中文(终端里别开)', prefs.pasteIme, (pasteIme) =>
		savePrefs({ pasteIme })
	);
	check('灰度省流模式', prefs.eco, (eco) => {
		savePrefs({ eco });
		layer.changed();
		app.send(cmd.eco(eco));
	});

	const pushBox = check('把桌面通知发到本机', push.isOn(), async (on) => {
		pushBox.disabled = true;
		try {
			if (on) pushBox.checked = await push.turnOn();
			else await push.turnOff();
		} finally {
			pushBox.disabled = false;
		}
	});
	/** From each hello: whether the server has notifications. */
	function setPush(on: boolean) {
		pushBox.parentElement!.hidden = !on || !canPush;
	}
	setPush(false);

	const oneBox = check('只传给正在用的设备(所有设备共用)', false, (on) => {
		app.send(cmd.tune({ one: on ? 1 : 0 }));
		// It is this one's turn now.
		if (on) resize.claim();
	});
	oneBox.parentElement!.title =
		'别的设备先不收画面和声音,点一下就接过来;正在用的那台关掉或切到后台后,另一台自动继续';
	oneBox.parentElement!.hidden = true;

	const shared = document.createElement('details');
	shared.hidden = true;
	const title = document.createElement('summary');
	title.textContent = '画面和声音(所有设备共用)';
	shared.append(title);
	panel.append(shared);
	/** From each hello: what the server uses now; undefined when it can't be changed. */
	function setTuning(t: Tuning | undefined, audio: boolean) {
		shared.hidden = !t;
		profile.start();
		oneBox.parentElement!.hidden = !t;
		if (!t) return;
		oneBox.checked = t.now.one === 1;
		const rows = TUNING.filter(([key]) => audio || key !== 'audioKbps').map(
			([key, label, choices, text]) => {
				const values = new Map(choices);
				if (key === 'threads')
					for (let n = 1; n <= t.maxThreads; n++) values.set(n, `${n}`);
				// The command line can say anything.
				for (const v of [t.now[key], t.defaults[key]])
					if (!values.has(v)) values.set(v, text(v));
				const select = document.createElement('select');
				const usual = key === 'small' ? t.smallHere : t.defaults[key];
				for (const [v, name] of values)
					select.add(new Option(v === usual ? `${name}(默认)` : name, `${v}`));
				select.value = `${t.now[key]}`;
				select.addEventListener('change', () =>
					app.send(cmd.tune({ [key]: Number(select.value) }))
				);
				const l = document.createElement('label');
				l.append(select, label);
				return l;
			}
		);
		const reset = document.createElement('button');
		reset.type = 'button';
		reset.textContent = '恢复默认';
		reset.addEventListener('click', () => app.send(cmd.tune(null)));
		shared.replaceChildren(title, ...rows, reset);
	}

	// A phone has no keys for these; a computer's own keyboard does.
	const shortcut = (
		text: string,
		keysym: number,
		mods: Modifier[] = ['ctrl']
	) =>
		action(text, () => {
			keyboard.chord(keysym, mods);
			raiseKeyboard(app.kbd);
		});
	if (touch) {
		check('点输入框自动弹键盘', prefs.autoKeyboard, (autoKeyboard) =>
			savePrefs({ autoKeyboard })
		);
		shortcut('Ctrl+C', 0x63);
		shortcut('Ctrl+V', 0x76);
		shortcut('Ctrl+Shift+C', 0x43, ['ctrl', 'shift']);
		shortcut('Ctrl+Shift+V', 0x56, ['ctrl', 'shift']);
		shortcut('Ctrl+A', 0x61);
		shortcut('Shift+←', 0xff51, ['shift']);
	}
	const icon = [
		action('自定义主屏幕图标', pickIcon),
		action('恢复默认图标', resetIcon),
	];
	const logins = createLogins();
	const log = action('登录记录', logins.open);
	/** From each hello: a viewer who may only watch can't change the icon either. */
	function setReadOnly(on: boolean) {
		for (const b of [...icon, log]) b.hidden = on;
	}
	action(touch ? '断开连接' : '断开连接 Ctrl+Alt+Shift+D', session.disconnect);
	action('忘记浏览器登录', async () => {
		if (push.isOn()) await push.turnOff();
		if (!(await session.forget())) notice('没能退出登录,请检查网络后重试。');
	});

	btn.addEventListener('click', () => {
		// A phone may have been turned.
		if (panel.hidden && resize.isPhone) setPhoneSize();
		showDelay();
		panel.hidden = !panel.hidden;
		if (!panel.hidden) routes.opened();
		beside();
	});
	const beside = () => {
		if (!touch && !panel.hidden) placeBeside(app.tools, panel);
	};
	window.addEventListener('resize', beside);
	document.addEventListener(
		'pointerdown',
		(e) => {
			const t = e.target as Node;
			// The start of a swipe back, which closes the panel itself (back.ts).
			if (installed && e.pointerType === 'touch' && e.clientX < EDGE) return;
			if (!panel.contains(t) && !btn.contains(t)) panel.hidden = true;
		},
		true
	);
	app.tools.append(btn);
	document.body.append(panel);
	/** Says whether it was open. */
	const close = () => {
		const was = !panel.hidden;
		panel.hidden = true;
		return logins.close() || was;
	};
	return {
		desktop,
		layer,
		windows,
		setReadOnly,
		setSize,
		setTuning,
		setPush,
		setDelay,
		close,
	};
}
