// One row for each upload and download, at the bottom of the files panel.

export function newRow(area: HTMLElement, name: string, text: string) {
	const row = document.createElement('div');
	row.className = 'f-up';
	row.innerHTML =
		'<div class="f-up-top"><span class="f-name"></span><span class="f-meta"></span></div><div class="f-bar"><i></i></div>';
	row.querySelector('.f-name')!.textContent = name;
	status(row, text);
	area.prepend(row);
	return row;
}

export function status(row: HTMLElement, text: string, cls?: 'done' | 'err') {
	row.querySelector('.f-meta')!.textContent = text;
	if (cls) row.classList.add(cls);
}

export function bar(row: HTMLElement, share: number) {
	const i = row.querySelector<HTMLElement>('.f-bar i')!;
	i.style.width = `${Math.min(1, share) * 100}%`;
}

export function rowButton(
	row: HTMLElement,
	cls: string,
	label: string,
	run: () => void
) {
	const b = document.createElement('button');
	b.type = 'button';
	b.className = cls;
	b.textContent = label;
	b.addEventListener('click', run);
	row.querySelector('.f-up-top')!.append(b);
	return b;
}

export const size = (n: number) =>
	n < 1024
		? `${n} B`
		: n < 1 << 20
			? `${(n / 1024).toFixed(1)} KB`
			: n < 1 << 30
				? `${(n / 1048576).toFixed(1)} MB`
				: `${(n / 1073741824).toFixed(2)} GB`;
