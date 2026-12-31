import { button, sheet, request } from './local';
import { notice } from './notice';
import type { Push } from './push';

interface Reminder {
	id: string;
	name: string;
}
const key = 'voxl-reminders:' + location.pathname;
export function reminders(push: Push) {
	let jobs: Reminder[] = [];
	try {
		const list = JSON.parse(localStorage.getItem(key) ?? '[]');
		if (Array.isArray(list)) jobs = list.slice(0, 64);
	} catch {}
	let panel: HTMLElement | null = null;
	const remove = (id: string) => {
		jobs = jobs.filter((j) => j.id !== id);
		save();
	};
	function save() {
		try {
			localStorage.setItem(key, JSON.stringify(jobs));
		} catch {}
		draw();
	}
	function draw() {
		if (!panel) return;
		panel.replaceChildren();
		for (const result of results) {
			const line = document.createElement('p');
			line.textContent = result;
			panel.append(line);
		}
		for (const job of jobs) {
			const item = document.createElement('p');
			item.append(
				job.name + ' ',
				button('取消提醒', async () => {
					try {
						await request('reminder', { kind: 'cancel', id: job.id });
						remove(job.id);
					} catch {
						item.prepend('取消失败 ');
					}
				})
			);
			panel.append(item);
		}
	}
	const results: string[] = [];
	let checking = false;
	async function check() {
		if (checking || document.hidden || !jobs.length) return;
		checking = true;
		try {
			await Promise.all(
				jobs.map(async (j) => {
					try {
						const done = await (
							await request('reminder', { kind: 'check', id: j.id })
						).json();
						if (done && jobs.includes(j)) {
							const result = j.name + ' · ' + done;
							results.unshift(result);
							results.splice(10);
							remove(j.id);
							if (!panel) notice(result, 10000);
						}
					} catch (e) {
						if (e instanceof Error && e.message === '404') {
							remove(j.id);
							notice('提醒已过期或服务器已重启。');
						}
					}
				})
			);
		} finally {
			checking = false;
		}
	}
	setInterval(() => void check(), 5000);
	document.addEventListener('visibilitychange', () => void check());
	return () => {
		const d = sheet('任务结束提醒');
		const kind = document.createElement('select');
		kind.ariaLabel = '任务类型';
		kind.add(new Option('终端命令 / CLI', 'terminal'));
		kind.add(new Option('当前网页的 AI 生成', 'ai'));
		kind.add(new Option('手动输入 PID（高级）', 'pid'));
		kind.add(new Option('Chrome 下载结束', 'download'));
		const value = document.createElement('input');
		value.ariaLabel = '任务标识';
		const status = document.createElement('p');
		const choices = document.createElement('select');
		choices.ariaLabel = '正在下载的文件';
		choices.addEventListener('change', () => {
			value.value = choices.value;
		});
		const downloads = async () => {
			try {
				const names: string[] = await (
					await request('reminder', {
						kind: 'downloads',
						id: crypto.randomUUID(),
					})
				).json();
				if (kind.value !== 'download' || !names.length) return;
				choices.replaceChildren(
					new Option('选择正在下载的文件', ''),
					...names.map((n) => new Option(n, n))
				);
				choices.hidden = false;
			} catch {
				/* A name can still be entered by hand. */
			}
		};
		const terminal = document.createElement('select');
		terminal.ariaLabel = '选择终端任务';
		const mode = document.createElement('select');
		mode.ariaLabel = '提醒时机';
		mode.add(new Option('命令退出时', 'terminal'));
		for (const seconds of [15, 30, 60])
			mode.add(
				new Option('连续 ' + seconds + ' 秒没有新写入时', 'idle' + seconds)
			);
		const explain = () => {
			status.textContent =
				mode.value === 'terminal'
					? '适合编译、脚本等一次性命令。退出也可能是失败或取消。'
					: '适合 Codex 等常驻 CLI。安静可能是等输入或网络等待，持续刷新可能推迟提醒。';
		};
		const selectTask = () => {
			mode.value =
				terminal.selectedOptions[0]?.dataset.interactive === 'true'
					? 'idle30'
					: 'terminal';
			explain();
		};
		mode.addEventListener('change', explain);
		terminal.addEventListener('change', selectTask);
		let turn = 0;
		async function terminals() {
			const mine = ++turn;
			const previous = terminal.value;
			terminal.disabled = true;
			add.disabled = true;
			mode.hidden = true;
			terminal.replaceChildren(new Option('正在查找终端任务…', ''));
			try {
				const list: { key: string; name: string; interactive: boolean }[] =
					await (
						await request('reminder', {
							kind: 'terminals',
							id: crypto.randomUUID(),
						})
					).json();
				if (turn !== mine || kind.value !== 'terminal') return;
				if (!list.length) {
					terminal.replaceChildren(new Option('暂无前台任务', ''));
					status.textContent = '请先在远程终端运行命令，再刷新列表。';
					return;
				}
				terminal.replaceChildren(
					...list.map((t) => {
						const o = new Option(t.name, t.key);
						o.dataset.interactive = String(t.interactive);
						return o;
					})
				);
				if (list.some((t) => t.key === previous)) terminal.value = previous;
				mode.hidden = false;
				terminal.disabled = add.disabled = false;
				selectTask();
			} catch {
				if (turn === mine) {
					terminal.replaceChildren(new Option('读取失败', ''));
					status.textContent = '请检查连接并刷新。';
				}
			}
		}
		const refresh = button('刷新列表', terminals);
		const update = () => {
			turn++;
			add.disabled = false;
			const cli = kind.value === 'terminal';
			terminal.hidden = refresh.hidden = !cli;
			mode.hidden = true;
			status.textContent = '';

			choices.hidden = true;
			if (kind.value === 'download') void downloads();
			value.hidden = cli || kind.value === 'ai';
			value.value = '';
			if (cli) {
				void terminals();
				return;
			}
			value.placeholder =
				kind.value === 'pid' ? '进程号 PID' : '例如 报告.pdf.crdownload';
			status.textContent =
				kind.value === 'ai'
					? '请让正在生成的网页保持在远程浏览器前台，识别“停止生成”按钮后即可切走。'
					: kind.value === 'pid'
						? '只跟踪当前系统用户的进程，结束不代表成功。'
						: '输入远程默认传输目录内正在下载的 .crdownload 文件名。';
		};
		kind.addEventListener('change', update);
		const row = document.createElement('footer');
		const add = button('开始提醒', async () => {
			add.disabled = true;
			const id = crypto.randomUUID();
			const cli = kind.value === 'terminal';
			const selected = cli ? mode.value : kind.value;
			const target = cli ? terminal.value : value.value.trim();
			const name = cli
				? terminal.selectedOptions[0].text +
					' · ' +
					mode.selectedOptions[0].text
				: kind.selectedOptions[0].text + ' ' + target;
			try {
				const endpoint = push.isOn()
					? (
							await (
								await navigator.serviceWorker.getRegistration()
							)?.pushManager.getSubscription()
						)?.endpoint
					: undefined;

				await request('reminder', {
					kind: selected,
					value: target,
					id,
					endpoint,
				});
				jobs.push({ id, name });
				save();
				status.textContent = endpoint
					? '已设置，结束后将尝试推送到本机。'
					: '已设置。返回 Voxl 可查看提醒，关闭网页后接收推送需先开启桌面通知。';
			} catch {
				status.textContent =
					'未找到正在运行的任务，或提醒数量已达上限。请检查后再试。';
			} finally {
				add.disabled = false;
			}
		});
		row.append(add);
		panel = document.createElement('div');
		const hint = document.createElement('p');
		hint.textContent = '提醒最多保留 24 小时，服务重启后失效。';
		update();
		d.append(
			kind,
			terminal,
			mode,
			refresh,
			choices,
			value,
			status,
			row,
			hint,
			panel
		);
		draw();
		d.addEventListener('close', () => {
			panel = null;
		});
	};
}
