// The ways to this voxl in the settings: their list, which the server keeps for all devices
// (src/routes.rs), how they do from here, and which one this device takes: the best, which
// the worker finds (../routes.ts), or always the same.
import type {
	Measured,
	Passes,
	Route,
	RoutesSetup,
	ToWorker,
	Ways,
} from '../protocol';

/** What this device remembers, to start with the best way at once. */
const KEY = 'voxl-routes';
interface Kept {
	routes: Route[];
	/** Only where the browser stays signed in. */
	passes: Passes | null;
	fixed: string;
	found: Record<string, Measured>;
}
interface Answer extends Passes {
	routes: Route[];
	keep: boolean;
	readOnly: boolean;
}

function load(): Kept {
	let k: Partial<Kept> | null = null;
	try {
		k = JSON.parse(localStorage.getItem(KEY) || '{}');
	} catch {}
	return {
		routes: k?.routes ?? [],
		passes: k?.passes ?? null,
		fixed: k?.fixed ?? '',
		found: k?.found ?? {},
	};
}

/** Signed out: what is kept would sign in again. */
export function dropPasses() {
	try {
		localStorage.setItem(KEY, JSON.stringify({ ...load(), passes: null }));
	} catch {}
}

/** They run out in a week; one that is open for days gets new ones. */
const RENEW_MS = 12 * 3600_000;

const REASONS: Record<string, string> = {
	'not an address': '地址写得不对',
	'not https': '地址要用 https:// 开头',
	twice: '这个地址已经在列表里了',
	'too many': '线路太多了',
	'cannot save': '服务器没能保存(磁盘可能已满)',
	'read-only': '只能观看,不能修改',
};

function make<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	text = '',
	name = ''
) {
	const e = document.createElement(tag);
	if (text) e.textContent = text;
	if (name) e.className = name;
	return e;
}
function button(text: string, run: () => unknown, name = '') {
	const b = make('button', text, name);
	b.type = 'button';
	b.addEventListener('click', run);
	return b;
}
function field(hint: string, value: string) {
	const i = make('input');
	i.placeholder = hint;
	i.value = value;
	i.autocapitalize = 'off';
	i.autocomplete = 'off';
	i.spellcheck = false;
	return i;
}

/** As people write it: the server wants it whole. */
function whole(address: string): string {
	const text = address.trim();
	try {
		return new URL(/^\w+:\/\//.test(text) ? text : `https://${text}`).href;
	} catch {
		return text;
	}
}

const nameOf = (r: Route) => r.name || new URL(r.url).host;

/** The browser doesn't say why a WebSocket failed; whether anything answers there at all
 * tells a wrong address from a relay that doesn't pass WebSockets on. */
async function explain(url: string, m: Measured) {
	if (m.why === 'other') return '通到了别的 voxl';
	if (m.why === 'slow') return '太慢,没测完';
	const answers = await fetch(`${url}healthz`, {
		mode: 'no-cors',
		cache: 'no-store',
		credentials: 'omit',
	}).then(
		() => true,
		() => false
	);
	return answers ? '有回应,但 WebSocket 不通' : '打不开(查地址、端口、证书)';
}

export type Routes = ReturnType<typeof createRoutes>;

export function createRoutes(post: (m: ToWorker) => void) {
	const own = new URL('./', location.href).href;
	// A diagnostic link can stay on its own origin without overwriting
	// this device's saved routing preference or measurements.
	const direct =
		/\/w\/[2-8]\/$/.test(location.pathname) ||
		new URLSearchParams(location.search).get('route') === 'direct';
	const kept = load();
	let { routes, passes, fixed, found } = kept;
	let keep = true;
	let readOnly = true;
	let now = '';
	let measuring = false;
	let renewed = -Infinity;
	/** Why one that doesn't work doesn't, by address. */
	const reasons = new Map<string, string>();

	const save = () => {
		if (direct) return;
		const k: Kept = { routes, passes: keep ? passes : null, fixed, found };
		try {
			localStorage.setItem(KEY, JSON.stringify(k));
		} catch {}
	};
	const setup = (): RoutesSetup =>
		direct
			? {
					t: 'routes',
					routes: [{ name: '当前地址', url: own }],
					passes: null,
					fixed: own,
				}
			: { t: 'routes', routes, passes, fixed };

	const section = make('details');
	section.id = 'routes';
	const title = make('summary');
	const pick = make('select');
	const picker = make('label');
	picker.append(pick, '用哪条');
	const rows = make('div', '', 'r-list');
	const add = button('添加线路', () => edit(null));
	const again = button('重新测速', measure);
	const buttons = make('div', '', 'r-buttons');
	buttons.append(add, again);
	const body = make('div', '', 'r-body');
	body.append(picker, rows, buttons);
	section.append(title, body);
	if (direct) {
		body.replaceChildren(
			make('p', '此页面只连接当前地址。打开普通链接可恢复已保存的线路设置。')
		);
	}
	section.addEventListener('toggle', () => {
		if (section.open) measure();
	});
	pick.addEventListener('change', () => {
		fixed = pick.value;
		save();
		post(setup());
		render();
	});

	/** The one being changed; null: a new one. */
	let editing: { route: Route | null; form: HTMLElement } | null = null;

	/** With the address the page came from, listed or not. */
	const all = (): Route[] =>
		routes.some((r) => r.url === own)
			? routes
			: [{ name: '当前地址', url: own }, ...routes];

	function measure() {
		reasons.clear();
		post({ t: 'measure' });
	}
	function state(r: Route): string {
		if (r.off) return '已停用';
		const m = found[r.url];
		const here = r.url === now ? ' · 正在用' : '';
		if (measuring && !m) return `测速中…${here}`;
		if (!m) return here.slice(3) || '还没测';
		if (m.rtt === null || m.score === null)
			return (reasons.get(r.url) ?? '连不上') + here;
		const rough = m.score - m.rtt > Math.max(30, m.rtt * 0.2) ? ' · 不稳' : '';
		const udp =
			m.udp === undefined ? '' : ' · QUIC ' + Math.round(m.udp) + ' ms';
		return `${Math.round(m.rtt)} ms${udp}${rough}${here}`;
	}
	function render() {
		if (direct) {
			title.textContent = '线路:当前地址（本页固定）';
			return;
		}
		const list = all();
		const at = list.find((r) => r.url === now);
		const how = fixed ? (fixed === now ? '固定' : '固定的那条连不上') : '自动';
		title.textContent = at
			? `线路:${nameOf(at)}${list.length > 1 ? `(${how})` : ''}`
			: '线路';
		again.textContent = measuring ? '测速中…' : '重新测速';
		again.disabled = measuring;
		add.hidden = readOnly;
		if (!section.open) return;
		pick.replaceChildren(
			new Option('自动选最快的', ''),
			...list
				.filter((r) => !r.off)
				.map((r) => new Option(`固定用 ${nameOf(r)}`, r.url))
		);
		pick.value = fixed;
		rows.replaceChildren(
			...list.map((r) => {
				if (editing?.route?.url === r.url) return editing.form;
				const b = button('', () => edit(r), 'r-row');
				const words = make('span');
				words.append(make('b', nameOf(r)), make('small', new URL(r.url).host));
				b.append(words, make('i', state(r)));
				b.classList.toggle('used', r.url === now);
				b.disabled = readOnly;
				return b;
			}),
			...(editing && !editing.route ? [editing.form] : [])
		);
	}

	function edit(route: Route | null) {
		const listed = routes.some((r) => r.url === route?.url);
		const form = make('form', '', 'r-form');
		const name = field(
			'名字,例如 香港中转',
			listed || !route ? (route?.name ?? '') : ''
		);
		const url = field('https://域名或IP:端口', route?.url ?? '');
		url.inputMode = 'url';
		const problem = make('p', '', 'r-problem');
		const off = make('input');
		off.type = 'checkbox';
		off.checked = !!route?.off;
		const offRow = make('label');
		offRow.append(off, '停用');
		const ok = make('button', '保存');
		ok.type = 'submit';
		const bar = make('div', '', 'r-buttons');
		bar.append(ok, button('取消', done));
		if (listed)
			bar.append(
				button('删除', () =>
					send(
						routes.filter((r) => r.url !== route!.url),
						problem
					)
				)
			);
		const hint = make('small', '要有 HTTPS,证书也要这台设备认得');
		form.append(name, url, hint, offRow, bar, problem);
		form.addEventListener('submit', (e) => {
			e.preventDefault();
			const next: Route = {
				name: name.value,
				url: whole(url.value),
				off: off.checked,
			};
			void send(
				listed
					? routes.map((r) => (r.url === route!.url ? next : r))
					: [...routes, next],
				problem
			);
		});
		editing = { route, form };
		render();
		name.focus();
	}
	function done() {
		editing = null;
		render();
	}
	async function send(next: Route[], problem: HTMLElement) {
		problem.textContent = '保存中…';
		const r = await fetch(`routes${location.search}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(next),
		}).catch(() => null);
		if (!r?.ok) {
			const why = r?.status === 400 ? (await r.text()).trim() : '';
			problem.textContent = REASONS[why] ?? '没能保存,请检查网络后重试';
			return;
		}
		editing = null;
		take(await r.json());
		measure();
	}

	function take(a: Answer) {
		routes = a.routes;
		passes = { pass: a.pass, proof: a.proof, ticket: a.ticket };
		keep = a.keep;
		readOnly = a.readOnly;
		renewed = performance.now();
		if (fixed && !all().some((r) => r.url === fixed && !r.off)) fixed = '';
		save();
		post(setup());
		render();
	}
	async function renew() {
		const r = await fetch(`routes${location.search}`, {
			cache: 'no-store',
		}).catch(() => null);
		if (r?.ok) take(await r.json());
	}
	document.addEventListener('visibilitychange', () => {
		if (!direct && !document.hidden && performance.now() - renewed > RENEW_MS)
			void renew();
	});

	async function tell(url: string, m: Measured) {
		const text = await explain(url, m);
		if (!reasons.has(url)) return;
		reasons.set(url, text);
		render();
	}

	return {
		section,
		/** For the worker, at the start. */
		first(): RoutesSetup {
			if (direct) return setup();
			void renew();
			return { ...setup(), found };
		},
		/** From the worker. */
		show(m: Ways) {
			now = m.now || now;
			measuring = m.measuring;
			found = m.found;
			if (!measuring) save();
			render();
			if (measuring || !section.open) return;
			for (const [url, why] of Object.entries(found)) {
				if (why.rtt !== null || reasons.has(url)) continue;
				reasons.set(url, '连不上');
				void tell(url, why);
			}
		},
		/** The name of the one in use, if there are several. */
		name() {
			const at = all().find((r) => r.url === now);
			return at && routes.length > 1 ? nameOf(at) : '';
		},
		/** The settings were opened. */
		opened() {
			render();
			if (section.open) measure();
		},
	};
}
