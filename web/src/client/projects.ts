import { sheet, button } from './local';

interface Project {
	name: string;
	directory: string;
	tool: string;
	key: string;
}
export function projects(
	parent: HTMLDialogElement,
	base: string,
	launch: (config: Record<string, string>) => void
) {
	const key = base + 'projects';
	const d = sheet('项目快捷启动');
	const list = document.createElement('section');
	list.className = 'projects';
	const name = document.createElement('input');
	name.placeholder = '项目名称';
	name.maxLength = 36;
	const dir = document.createElement('input');
	dir.placeholder = '服务器目录，如 ~/voxl';
	dir.autocapitalize = 'off';
	dir.spellcheck = false;
	const tool = document.createElement('select');
	tool.ariaLabel = '启动程序';
	for (const cli of ['bash', 'codex', 'claude', 'gemini', 'agy', 'opencode'])
		tool.add(new Option(cli, cli));
	let entries: Project[] = [];
	try {
		entries = JSON.parse(localStorage.getItem(key) ?? '[]');
	} catch {}
	const hint = document.createElement('p');
	hint.textContent =
		'保存在本机浏览器。再次点击会返回已启动的会话。程序需在服务器上安装。';
	function start(p: Project) {
		if (!parent.open) return;
		d.close();
		launch({
			action: 'project',
			directory: p.directory,
			tool: p.tool,
			key: p.key,
		});
	}
	function save() {
		try {
			localStorage.setItem(key, JSON.stringify(entries));
		} catch {
			hint.textContent = '浏览器无法保存项目';
		}
		render();
	}
	function render() {
		list.replaceChildren(
			...entries.map((p) => {
				const row = document.createElement('div');
				const run = button(p.name + ' · ' + p.tool, () => start(p));
				run.title = p.directory;
				row.append(
					run,
					button('移除', () => {
						entries = entries.filter((i) => i.key !== p.key);
						save();
					})
				);
				return row;
			})
		);
	}
	const form = document.createElement('div');
	form.className = 'projects';
	form.append(
		name,
		dir,
		tool,
		button('保存并启动', () => {
			const directory = dir.value.trim();
			if (
				!directory ||
				(!directory.startsWith('/') && !directory.startsWith('~'))
			) {
				hint.textContent = '请输入绝对目录或 ~/ 开头的目录';
				return;
			}
			const p = {
				name: name.value.trim() || directory,
				directory,
				tool: tool.value,
				key: crypto.randomUUID().replaceAll('-', ''),
			};
			entries.push(p);
			save();
			start(p);
		})
	);
	d.append(list, hint, form);
	render();
}
