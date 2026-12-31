import { el } from './app';
import { button, sheet, copyPixels } from './local';
import { notice } from './notice';
import { workspace } from './workspaces';

interface Transfer {
	id: string;
	at: number;
	device: string;
	size: number;
	name: string;
	text?: string;
	pinned: boolean;
}
interface Snapshot {
	items: Transfer[];
	limit: number;
	now: number;
}
const size = (n: number) =>
	n < 1024
		? n + ' B'
		: n < 1048576
			? Math.ceil(n / 1024) + ' KB'
			: (n / 1048576).toFixed(1) + ' MB';
function preference(key: string, value?: string) {
	try {
		if (value !== undefined) localStorage.setItem(key, value);
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}
export function setupRelay() {
	const base = new URL(workspace === 1 ? './' : '../../', location.href);
	const url = new URL('relay', base);
	const trigger = el<HTMLButtonElement>('relay-btn');
	const key = 'voxl-relay:' + base.pathname;
	const device =
		preference(key + 'device') ??
		(matchMedia('(pointer:coarse)').matches ? '手机' : '电脑') +
			' ' +
			crypto.randomUUID().slice(0, 5);
	preference(key + 'device', device);
	let state: Snapshot = { items: [], limit: 0, now: 0 },
		version = '',
		busy = false;
	let consent = 0,
		enabling = false,
		auto = false,
		prior: string | undefined,
		seen = new Set<string>(),
		enabled = false;
	let panel: HTMLDialogElement | undefined;
	let draw: (() => void) | undefined;
	let hint: HTMLElement | undefined;
	function tell(text: string) {
		if (panel?.open && hint) hint.textContent = text;
		else notice(text);
	}
	async function request(route: string, method = 'GET', body?: BodyInit) {
		const headers: Record<string, string> = { 'X-Voxl-Relay': '1' };
		if (route === '' && version) headers['X-Voxl-Version'] = version;
		if (method === 'POST' && route.startsWith('/'))
			headers['Content-Type'] = 'application/json';
		const response = await fetch(url.href + route, {
			method,
			headers,
			...(body === undefined ? {} : { body }),
			cache: 'no-store',
			signal: AbortSignal.timeout(body instanceof File ? 180000 : 12000),
		});
		if (!response.ok)
			throw new Error(
				response.status === 413
					? '内容超出大小限制'
					: response.status === 409
						? '最多置顶 6 条'
						: response.status === 401 || response.status === 403
							? '请重新登录'
							: '传输失败，请重试'
			);
		return response;
	}
	let revision = 0;
	async function load() {
		const current = ++revision;
		const r = await request('');
		if (current !== revision) return false;
		if (r.status === 204) return true;
		const next: Snapshot = await r.json();
		if (current !== revision) return false;
		version = r.headers.get('x-voxl-version') ?? '';
		state = next;
		draw?.();
		return true;
	}
	function latest() {
		return state.items.find((i) => i.text !== undefined);
	}
	async function put(data: File | string) {
		const q = new URLSearchParams({ device });
		if (typeof data !== 'string') {
			if (!state.limit || data.size > state.limit)
				throw new Error('文件超过限制或未开启文件传输');
			q.set('name', data.name);
		}
		await request('?' + q, 'POST', data);
	}
	async function send(data: string | File[]) {
		if (!data.length) return;
		try {
			if (typeof data === 'string') await put(data);
			else
				for (const [i, f] of data.entries()) {
					tell('正在发送 ' + (i + 1) + '/' + data.length + ' · ' + f.name);
					// eslint-disable-next-line no-await-in-loop
					await put(f);
				}
			await load();
			tell('已发送到中转站');
			return true;
		} catch (e) {
			tell((e as Error).message);
			return false;
		}
	}
	// Only an explicit opt-in can read local changes. Never publish the
	// clipboard already present when opting in, nor replay old history.
	function disable() {
		consent++;
		enabling = auto = false;
		prior = undefined;
		seen.clear();
	}
	async function tick() {
		if (
			busy ||
			enabling ||
			!enabled ||
			document.hidden ||
			(!panel?.open && (!auto || !document.hasFocus()))
		)
			return;
		busy = true;
		const token = consent;
		const active = () =>
			auto && token === consent && !document.hidden && document.hasFocus();
		try {
			if (!(await load())) return;
			if (!active()) return;
			const local = await navigator.clipboard.readText();
			if (!active()) return;
			const newest = latest();
			if (local !== prior) {
				if (local && local !== newest?.text) {
					await put(local);
					if (!active()) return;
					if (!(await load())) return;
				}
				if (!active()) return;
				prior = local;
				seen = new Set(state.items.map((i) => i.id));
			} else if (newest && !seen.has(newest.id)) {
				if (newest.device !== device && newest.text && newest.text !== prior) {
					await navigator.clipboard.writeText(newest.text);
					if (token !== consent) return;
					prior = newest.text;
					tell('已同步来自 ' + newest.device + ' 的文字');
				}
				seen = new Set(state.items.map((i) => i.id));
			}
		} catch {
			if (auto && token === consent) {
				disable();
				tell('自动同步已暂停，请检查剪贴板权限和网络');
				draw?.();
			}
		} finally {
			busy = false;
		}
	}
	setInterval(() => void tick(), 1600);
	navigator.clipboard?.addEventListener?.('clipboardchange', () => {
		if (auto) void tick();
	});
	window.addEventListener('focus', () => void tick());
	function open() {
		if (!enabled || panel?.open) return;
		if (enabling) disable();
		const d = (panel = sheet('跨设备中转站'));
		d.classList.add('relay');
		const input = document.createElement('textarea');
		input.placeholder = '粘贴文字、截图或拖入文件';
		input.rows = 3;
		const bar = document.createElement('footer');
		const files = document.createElement('input');
		files.type = 'file';
		files.multiple = true;
		files.hidden = true;
		const pick = button('选文件', () => files.click());
		files.addEventListener('change', () => {
			void send(Array.from(files.files ?? []));
			files.value = '';
		});
		const publish = button('发送', async () => {
			const text = input.value;
			if (!text) return;
			if ((await send(text)) && input.value === text) input.value = '';
		});
		const paste = button('发送剪贴板', async () => {
			try {
				if (navigator.clipboard.read) {
					const items = await navigator.clipboard.read();
					const item = items.find((i) => i.types.includes('image/png'));
					if (item) {
						await send([
							new File(
								[await item.getType('image/png')],
								'截图-' + Date.now() + '.png',
								{ type: 'image/png' }
							),
						]);
						return;
					}
					const plain = items.find((i) => i.types.includes('text/plain'));
					if (plain) {
						await send(await (await plain.getType('text/plain')).text());
						return;
					}
				}
				const text = await navigator.clipboard.readText();
				if (text) await send(text);
				else tell('剪贴板里没有文字或图片');
			} catch {
				input.focus();
				tell('请在输入框内手动粘贴');
			}
		});
		bar.append(publish, paste, pick, files);
		const toggle = document.createElement('input');
		toggle.type = 'checkbox';
		const label = document.createElement('label');
		label.append(toggle, ' 本页自动同步文字');
		const info = document.createElement('p');
		const status = (hint = document.createElement('p'));
		status.setAttribute('role', 'status');
		const history = document.createElement('div');
		history.className = 'relay-items';
		d.append(input, bar, label, info, status, history);
		const urls = new Set<string>();
		const clean = () => {
			urls.forEach((u) => URL.revokeObjectURL(u));
			urls.clear();
		};
		d.addEventListener('close', () => {
			clean();
			if (panel !== d) return;
			if (enabling) disable();
			panel = undefined;
			draw = undefined;
			hint = undefined;
		});
		toggle.addEventListener('change', async () => {
			disable();
			if (!toggle.checked) {
				tell('自动同步已关闭');
				return;
			}
			if (
				!confirm(
					'开启后，本页在前台时会读取新复制的文字并分享给此 Voxl 的所有登录设备，可能包含密码、验证码。其他设备的文字也会覆盖本机剪贴板。仅本页生效，刷新即关闭。'
				)
			) {
				toggle.checked = false;
				return;
			}
			const token = consent;
			enabling = true;
			const valid = () => token === consent && enabled && panel === d && d.open;
			try {
				const value = await navigator.clipboard.readText();
				if (!valid()) return;
				const loaded = await load();
				if (!valid()) return;
				if (!loaded) throw new Error();
				enabling = false;
				prior = value;
				seen = new Set(state.items.map((i) => i.id));
				auto = true;
				toggle.checked = true;
				tell('已开启，保持本页在前台；其他设备也可开启');
			} catch {
				if (!valid()) return;
				disable();
				toggle.checked = false;
				tell('自动同步未开启，请检查剪贴板权限和网络');
			}
		});
		d.addEventListener('paste', (e) => {
			e.stopPropagation();
			if (e.clipboardData?.files.length) {
				e.preventDefault();
				void send(Array.from(e.clipboardData.files));
			}
		});
		for (const name of ['dragenter', 'dragover', 'dragleave', 'drop'])
			d.addEventListener(name, (e) => {
				e.preventDefault();
				e.stopPropagation();
				if (name === 'drop')
					void send(Array.from((e as DragEvent).dataTransfer?.files ?? []));
			});
		const link = (payload: Blob) => {
			const u = URL.createObjectURL(payload);
			urls.add(u);
			return u;
		};
		async function blob(item: Transfer) {
			return (await request('/' + item.id)).blob();
		}
		function card(item: Transfer) {
			const row = document.createElement('article');
			const meta = document.createElement('small');
			meta.textContent =
				(item.pinned ? '已置顶 · ' : '') +
				(item.device === device ? '本机' : item.device) +
				' · ' +
				new Date(item.at * 1000).toLocaleString() +
				' · ' +
				size(item.size);
			const body = document.createElement('pre');
			body.textContent = item.text ?? item.name;
			const actions = document.createElement('footer');
			row.append(meta, body, actions);
			if (item.text !== undefined)
				actions.append(
					button('复制', async () => {
						try {
							await navigator.clipboard.writeText(item.text!);
							prior = item.text;
							tell('已复制到本机');
						} catch {
							const range = document.createRange();
							range.selectNodeContents(body);
							const selection = getSelection();
							selection?.removeAllRanges();
							selection?.addRange(range);
							tell('请手动复制选中文字');
						}
					})
				);
			else {
				actions.append(
					button('下载', async () => {
						try {
							const a = document.createElement('a');
							const href = URL.createObjectURL(await blob(item));
							a.href = href;
							setTimeout(() => URL.revokeObjectURL(href), 60000);
							a.download = item.name;
							a.click();
						} catch {
							tell('下载失败，文件可能已过期');
						}
					})
				);
				if (/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(item.name)) {
					const img = new Image();
					img.alt = item.name;
					const view = async () => {
						if (!img.src) {
							const payload = await blob(item);
							if (!d.open || !row.isConnected) throw new Error();
							img.src = link(payload);
						}
						await img.decode();
						body.after(img);
						return img;
					};
					actions.append(
						button('预览', () => void view().catch(() => tell('预览失败'))),
						button('复制图片', async () => {
							try {
								await navigator.clipboard.write([
									new ClipboardItem({ 'image/png': view().then(copyPixels) }),
								]);
								tell('已复制图片');
							} catch {
								tell('浏览器不支持复制此图片，请下载');
							}
						})
					);
				}
			}
			const mutate = async (remove: boolean) => {
				try {
					await request(
						'/' + item.id,
						remove ? 'DELETE' : 'POST',
						remove ? undefined : JSON.stringify(!item.pinned)
					);
					await load();
				} catch (e) {
					tell((e as Error).message);
				}
			};
			actions.append(
				button(item.pinned ? '取消置顶' : '置顶', () => mutate(false)),
				button('删除', () => mutate(true))
			);
			return row;
		}
		draw = () => {
			toggle.checked = auto || enabling;
			pick.hidden = !state.limit;
			info.textContent =
				device +
				' · 所有登录设备共享，最多 24 条，24 小时或服务重启后清除，置顶同样到期。' +
				(state.limit ? '单文件 ≤ ' + size(state.limit) + '。' : '');
			clean();
			history.replaceChildren(
				...state.items.filter((i) => i.pinned).map(card),
				...state.items.filter((i) => !i.pinned).map(card)
			);
			if (!state.items.length) history.textContent = '暂无共享内容';
		};
		version = '';
		toggle.checked = auto;
		pick.hidden = true;
		void load().catch(() => tell('无法读取中转站，请检查连接'));
	}
	trigger.addEventListener('click', open);
	return (on: boolean) => {
		enabled = on;
		trigger.hidden = !on;
		if (!on) {
			disable();
			version = '';
			state = { items: [], limit: 0, now: 0 };
			revision++;
			panel?.close();
		}
	};
}
