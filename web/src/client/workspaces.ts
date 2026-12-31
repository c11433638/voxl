import { forcedReload } from './app';
import { notice } from './notice';

const suffix = /\/w\/([2-8])\/$/.exec(location.pathname);
export const workspace = suffix ? Number(suffix[1]) : 1;
const base = new URL(suffix ? '../../' : './', location.href);
const key = 'voxl-workspace:' + base.pathname;
const endpoint = new URL('workspaces', base);
interface Room {
	id: number;
	online: number;
	running: boolean;
	busy?: boolean;
	frozen?: boolean;
	task?: boolean;
	mode?: 'smart' | 'keep' | 'instant';
}
function target(id: number) {
	const next = new URL(id === 1 ? './' : 'w/' + id + '/', base);
	next.search = location.search;
	next.searchParams.delete('token');
	if (id === 1) next.searchParams.set('workspace', '1');
	else next.searchParams.delete('workspace');
	return next;
}
export function rememberWorkspace() {
	try {
		localStorage.setItem(key, String(workspace));
	} catch {}
}
// Ask the server before restoring a saved desktop. A small server or a changed
// limit should always leave the main desktop usable.
export async function restoreWorkspace() {
	if (
		forcedReload ||
		workspace !== 1 ||
		new URLSearchParams(location.search).has('workspace') ||
		window !== window.top ||
		(
			performance.getEntriesByType('navigation')[0] as
				| PerformanceNavigationTiming
				| undefined
		)?.type === 'reload'
	)
		return false;
	try {
		const n = Number(localStorage.getItem(key));
		if (!Number.isInteger(n) || n < 2 || n > 8) return false;
		const r = await fetch(new URL('workspaces/' + n, base), {
			method: 'POST',
			headers: { 'X-Voxl-Workspace': '1' },
			signal: AbortSignal.timeout(20000),
		});
		if (!r.ok) return false;
		location.replace(target(n));
		return true;
	} catch {
		return false;
	}
}
export function roomPicker(close: () => void) {
	const box = document.createElement('section');
	box.className = 'room-picker';
	box.hidden = true;
	const title = document.createElement('strong');
	title.textContent = '独立工作区';
	const sub = document.createElement('span');
	const choices = document.createElement('div');
	const menu = document.createElement('details');
	const summary = document.createElement('summary');
	summary.textContent = '管理休眠与关闭';
	const controls = document.createElement('section');
	const hint = document.createElement('p');
	hint.textContent =
		'工作区 1 始终运行。智能休眠会在断开 10 分钟后检查终端命令和下载，检测到任务会延后休眠。重要任务请选保持运行。立即休眠会暂停后台任务。';
	menu.append(summary, hint, controls);
	box.append(title, sub, choices, menu);
	let revision = 0;
	let saving = false;
	async function change(id: number, action: string, count: number) {
		if (saving || switching) return;
		if (
			action === 'close' &&
			!confirm(
				'关闭工作区 ' +
					id +
					'？其中的应用和桌面终端会结束，浮窗终端继续运行，未保存的内容会丢失。'
			)
		)
			return;
		if (
			action === 'freeze' &&
			!confirm('休眠工作区 ' + id + '？任务会暂停，网络连接可能超时。')
		)
			return;
		saving = true;
		sub.textContent = '正在更新工作区 ' + id + '…';
		controls.inert = true;
		try {
			const r = await fetch(new URL('workspaces/' + id + '/' + action, base), {
				method: 'POST',
				headers: { 'X-Voxl-Workspace': '1' },
			});
			if (r.status === 409) notice('还有连接或文件传输，请断开后再操作');
			else if (!r.ok) notice('操作未完成，请刷新工作区状态');
			else notice('工作区 ' + id + ' 已更新');
		} catch {
			notice('无法连接服务器');
		} finally {
			saving = false;
			await refresh(count);
			controls.inert = false;
		}
	}
	function manage(room: Room, count: number) {
		const row = document.createElement('section');
		const label = document.createElement('label');
		label.textContent = '工作区 ' + room.id;
		const mode = document.createElement('select');
		for (const [name, value] of [
			['智能休眠', 'smart'],
			['保持运行', 'keep'],
			['立即休眠', 'instant'],
		]) {
			mode.add(new Option(name, value));
		}
		mode.value = room.mode ?? 'smart';
		mode.addEventListener(
			'change',
			() => void change(room.id, mode.value, count)
		);
		label.append(mode);
		row.append(label);
		if (room.running && !room.busy && room.id !== workspace) {
			const action = (text: string, value: string) => {
				const b = document.createElement('button');
				b.textContent = text;
				b.addEventListener('click', () => void change(room.id, value, count));
				row.append(b);
			};
			if (room.frozen) action('唤醒', 'wake');
			else action('休眠', 'freeze');
			action('关闭', 'close');
		} else {
			const state = document.createElement('small');
			state.textContent = room.running ? '断开后可操作' : '未启动';
			row.append(state);
		}
		return row;
	}
	let switching = false;
	async function enter(n: number) {
		if (switching || saving) return;
		if (n === workspace) {
			close();
			return;
		}
		const url = target(n);
		// Keep pending transfers attached to their initiating tab and X display.
		if (
			document.querySelector('.f-up:not(.done,.err),#file-source[open]') ||
			document.body.classList.contains('workspace-transfer')
		) {
			const other = window.open(url.href, '_blank');
			if (other) {
				other.opener = null;
				sub.textContent = '已在新标签打开，本页继续传输';
			} else sub.textContent = '传输进行中，请允许新标签或稍后再切换';
			return;
		}
		switching = true;
		sub.textContent = '正在连接工作区 ' + n + '…';
		try {
			const r = await fetch(new URL('workspaces/' + n, base), {
				method: 'POST',
				headers: { 'X-Voxl-Workspace': '1' },
				signal: AbortSignal.timeout(20000),
			});
			if (!r.ok) throw new Error();
			location.assign(url);
		} catch {
			switching = false;
			sub.textContent = '当前工作区已保留';
			notice('工作区启动失败，请检查服务器资源或稍后重试');
		}
	}
	async function refresh(count: number) {
		box.hidden = count < 2;
		if (box.hidden || switching || saving) return;
		const mine = ++revision;
		let rooms: Room[] = Array.from({ length: count }, (_, i) => ({
			id: i + 1,
			online: 0,
			running: false,
		}));
		sub.textContent = '选同一个可共享画面和操作';
		let known = false;
		try {
			const r = await fetch(endpoint, {
				cache: 'no-store',
				signal: AbortSignal.timeout(3000),
			});
			if (r.ok) {
				const data = await r.json();
				rooms = data.rooms;
				known = true;
			}
		} catch {}
		if (switching || saving || mine !== revision) return;
		menu.hidden = !known || !rooms[1]?.mode;
		if (!menu.hidden)
			controls.replaceChildren(
				...rooms.slice(1).map((room) => manage(room, count))
			);
		choices.replaceChildren(
			...rooms.map(({ id, online, running, busy, frozen, task }) => {
				const b = document.createElement('button');
				b.dataset.workspace = String(id);
				b.setAttribute('aria-pressed', String(id === workspace));
				const state = document.createElement('small');
				state.textContent = !known
					? '连接'
					: frozen
						? '已休眠'
						: online
							? '使用中 · ' + online + ' 个画面'
							: id === 1
								? '常开'
								: busy
									? '使用中'
									: task
										? '后台任务运行中'
										: running
											? '后台运行'
											: '按需启动';
				b.append('工作区 ' + id, state);
				b.addEventListener('click', () => void enter(id));
				return b;
			})
		);
	}
	// Avoid replacing a select while a mobile picker is open.
	setInterval(() => {
		if (
			box.getClientRects().length &&
			!document.hidden &&
			!controls.matches(':focus-within') &&
			!choices.matches(':focus-within')
		)
			void refresh(choices.childElementCount || 2);
	}, 5000);
	return { box, refresh };
}
