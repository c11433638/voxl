// Uploading a file in pieces: proxies limit the size of a request (Cloudflare to 100 MB),
// and a piece that got lost can be sent again without starting over.

// The password from a sign-in link (/?token=...), passed on as the socket gets it.
const token = new URLSearchParams(location.search).get('token');
export const fileUrl = (op: string, q: Record<string, string> = {}) =>
	`files/${op}?${new URLSearchParams(token ? { ...q, token } : q)}`;
/** The server wants this on requests that change something (see UPLOAD_HEADER there). */
export const CHANGES = { 'X-Voxl-Upload': '1' };

const PIECE = 8 << 20;
const TRIES = 5;

export interface Saved {
	/** Where the file ended up in the shared folder: its name may have changed. */
	path: string;
	dropReceipt?: string;
}
export interface UploadOptions {
	/** The folder to upload into, and the file's folder inside the upload. */
	dir: string;
	sub?: string;
	batch?: string | null;
	signal?: AbortSignal;
	progress?(sent: number): void;
}
/** The server's explanations (src/files.rs), which programs get as they are. */
const REASONS: Record<string, string> = {
	'invalid path': '路径无效',
	'outside the shared folder': '不在共享文件夹里',
	'not found': '找不到这个文件或文件夹',
	'file transfer is disabled': '文件传输已关闭',
	'not a folder': '找不到这个文件夹',
	'downloads are disabled': '下载已关闭',
	'not a file': '这不是文件',
	'uploads are disabled': '上传已关闭',
	'invalid file name': '文件名无效',
	'invalid folder name': '文件夹名无效',
	'cannot create the upload folder': '无法创建上传文件夹',
	'cannot create the folder': '无法创建文件夹',
	'a file is in the way of the folder': '已有同名文件,无法创建文件夹',
	'cannot write': '无法写入(磁盘可能已满)',
	'cannot save': '无法保存',
	'file is too large': '文件太大',
	'upload interrupted': '上传中断',
	'invalid upload': '上传请求无效',
	'the upload is gone, start over': '上传已失效,请重新上传',
	'a piece is missing, start over': '缺少一部分内容,请重新上传',
};
export function explain(error?: string) {
	if (!error) return '请稍后再试。';
	// Some carry the system's own words after a colon.
	return REASONS[error] ?? REASONS[error.split(': ')[0]] ?? error;
}

/** An error the server explained, not worth trying again. */
class Refused extends Error {}

const pause = (ms: number) =>
	new Promise((done) => {
		setTimeout(done, ms);
	});

function put(
	url: string,
	body: Blob,
	o: UploadOptions,
	progress: (sent: number) => void
): Promise<Saved> {
	return new Promise((done, fail) => {
		const xhr = new XMLHttpRequest();
		const abort = () => xhr.abort();
		o.signal?.addEventListener('abort', abort);
		xhr.open('PUT', url);
		xhr.setRequestHeader('X-Voxl-Upload', '1');
		if (o.batch) xhr.setRequestHeader('X-Voxl-Drop-Batch', o.batch);
		xhr.upload.addEventListener('progress', (e) => progress(e.loaded));
		xhr.addEventListener('loadend', () => {
			o.signal?.removeEventListener('abort', abort);
			let reply: Partial<Saved> & { error?: string } = {};
			try {
				reply = JSON.parse(xhr.responseText);
			} catch {}
			if (xhr.status === 200) done(reply as Saved);
			// Proxies answer 5xx without voxl's explanation when they lose the server.
			else if (xhr.status >= 400 && (xhr.status < 500 || reply.error))
				fail(
					new Refused(
						reply.error ? explain(reply.error) : `上传失败(${xhr.status})`
					)
				);
			else fail(new Error('连接中断'));
		});
		xhr.send(body);
	});
}

/** 32 random hex digits. */
export const randomId = () =>
	[...crypto.getRandomValues(new Uint8Array(16))]
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');

export async function uploadFile(f: File, o: UploadOptions): Promise<Saved> {
	const id = randomId();
	const where: Record<string, string> = { path: o.dir, name: f.name, id };
	if (o.sub) where.sub = o.sub;

	async function piece(offset: number, tries: number): Promise<Saved> {
		const body = f.slice(offset, offset + PIECE);
		const q = { ...where, offset: `${offset}`, total: `${f.size}` };
		let saved: Saved;
		try {
			saved = await put(fileUrl('upload', q), body, o, (sent) =>
				o.progress?.(offset + Math.min(sent, body.size))
			);
		} catch (e) {
			if (o.signal?.aborted || e instanceof Refused || tries <= 1) throw e;
			await pause(1000 * 2 ** (TRIES - tries));
			return piece(offset, tries - 1);
		}
		const next = offset + body.size;
		return next < f.size ? piece(next, TRIES) : saved;
	}

	try {
		return await piece(0, TRIES);
	} catch (e) {
		// Don't leave the pieces lying around.
		void fetch(fileUrl('upload', where), {
			method: 'DELETE',
			headers: CHANGES,
		}).catch(() => {});
		throw o.signal?.aborted ? new Error('已取消') : e;
	}
}
