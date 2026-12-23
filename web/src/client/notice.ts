// Short messages over the desktop, and the list of files copied there.
import { fileUrl } from './transfer';

let box: HTMLElement | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

function show(ms: number, label = '关闭', run = hideNotice): HTMLElement {
	hideNotice();
	box = document.createElement('section');
	box.className = 'notice';
	box.setAttribute('role', 'status');
	const close = document.createElement('button');
	close.type = 'button';
	close.className = 'notice-close';
	close.textContent = label;
	close.addEventListener('click', run);
	box.append(close);
	document.body.append(box);
	if (ms) timer = setTimeout(hideNotice, ms);
	return box;
}

export function hideNotice() {
	clearTimeout(timer);
	box?.remove();
	box = null;
}

export function notice(text: string, ms = 5000) {
	const line = document.createElement('span');
	line.textContent = text;
	show(ms).prepend(line);
}

/** A message about something under way, which its button cancels. It stays the same
 * element while the text changes, so that the button can be hit. */
export function progressNotice(cancel: () => void) {
	const line = document.createElement('span');
	return (text: string) => {
		line.textContent = text;
		if (!line.isConnected) show(0, '取消上传', cancel).prepend(line);
	};
}

/** Browsers can't put files on the local clipboard, so offer downloads instead. */
export function offerFiles(files: { path: string; dir: boolean }[]) {
	const list = files.map((f) => {
		const a = document.createElement('a');
		const name = f.path.split('/').pop() || f.path;
		a.href = fileUrl('clip-download', { path: f.path });
		a.download = '';
		a.textContent = f.dir ? `下载文件夹 ${name}(zip)` : `下载 ${name}`;
		return a;
	});
	show(0).prepend(...list);
}
