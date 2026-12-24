// What goes wrong with files, for people.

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
};
export function explain(error?: string) {
	if (!error) return '请稍后再试。';
	// Some carry the system's own words after a colon.
	return REASONS[error] ?? REASONS[error.split(': ')[0]] ?? error;
}
