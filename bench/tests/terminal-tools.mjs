// Use a throwaway X11 test server with a private TMUX_TMPDIR and a test password.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require = createRequire(
	process.env.PLAYWRIGHT_NODE_MODULES || process.cwd() + '/node_modules/'
);
const { chromium } = require('playwright-core');
const password = process.env.VOXL_TEST_PASSWORD;
assert(password, 'set VOXL_TEST_PASSWORD for the isolated test server');
const url = new URL('http://127.0.0.1:' + (process.env.VOXL_PORT || '6903'));
url.searchParams.set('token', password);
const browser = await chromium.launch({
	executablePath: process.env.CHROMIUM || 'chromium',
});
try {
	const page = await browser.newPage();
	page.setDefaultTimeout(10000);
	await page.goto(url.href);
	await page.waitForSelector('#terminal-btn:not([hidden])');
	await page.evaluate(() =>
		document.querySelector('#tools').classList.add('show')
	);
	await page.click('#terminal-btn');
	const terminal = page.locator('#native-terminal section>div:not([hidden])');
	async function command(text) {
		await terminal.locator('textarea').focus();
		await page.keyboard.type(text);
		await page.keyboard.press('Enter');
	}
	const rows = terminal.locator('.xterm-rows');
	await rows.getByText(/[$#]/).first().waitFor();
	const dialog = page.locator('#native-terminal');
	async function video(on) {
		await page.waitForFunction(async (expected) => {
			const { clients } = await (await fetch('stats')).json();
			return clients.some((c) => c.video) === expected;
		}, on);
	}
	await video(false);
	await dialog.getByText('小窗', { exact: true }).click();
	await video(true);
	const grip = dialog.locator('.term-grip');
	const start = await grip.boundingBox();
	await page.mouse.move(start.x + 10, start.y + 10);
	await page.mouse.down();
	await page.mouse.move(start.x + 110, start.y + 75);
	await page.mouse.up();
	assert((await grip.boundingBox()).x > start.x + 80);
	const beforeResize = await dialog.boundingBox();
	await page.mouse.move(
		beforeResize.x + beforeResize.width - 4,
		beforeResize.y + beforeResize.height - 4
	);
	await page.mouse.down();
	await page.mouse.move(
		beforeResize.x + beforeResize.width - 94,
		beforeResize.y + beforeResize.height - 74,
		{ steps: 5 }
	);
	await page.mouse.up();
	assert((await dialog.boundingBox()).width < beforeResize.width - 50);
	await dialog.getByText('铺满', { exact: true }).click();
	await video(false);
	await dialog.getByText('编写', { exact: true }).click();
	const draft = dialog.getByLabel('终端草稿');
	await draft.fill('echo 中文草稿\necho $((4567+1))');
	await dialog.getByText('暂存', { exact: true }).click();
	await dialog.getByText('编写', { exact: true }).click();
	assert((await draft.inputValue()).includes('中文草稿'));
	page.once('dialog', (d) => d.accept());
	await dialog.getByText('发送', { exact: true }).click();
	await rows.filter({ hasText: '4568' }).waitFor();
	await dialog.getByText('编写', { exact: true }).click();
	await draft.fill('wc -c');
	const data = Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
		'base64'
	);
	await page.route('**/files/upload?*', (r) => r.abort(), { times: 1 });
	const chooser = page.waitForEvent('filechooser');
	await dialog.getByText('添加图片', { exact: true }).click();
	await (
		await chooser
	).setFiles({
		name: "test' photo.png",
		mimeType: 'image/png',
		buffer: data,
	});
	await dialog.getByText(/重新上传 1 张/).click();
	await dialog.getByText('已插入路径', { exact: true }).waitFor();
	await dialog.locator('.draft-pics img').waitFor();
	assert((await draft.inputValue()).includes('/Voxl-Images/'));
	const preview = await dialog.locator('.draft-pics img').elementHandle();
	await draft.fill((await draft.inputValue()) + ' ');
	assert(await preview.evaluate((node) => node.isConnected));
	await dialog.getByText('发送', { exact: true }).click();
	await rows.filter({ hasText: data.length + ' /' }).waitFor();
	await command('mkdir -p demo-folder && cd demo-folder');
	await command(`python3 -c 'input("CHECK_PRIVATE [y/n]")'`);
	await rows.filter({ hasText: 'CHECK_PRIVATE' }).waitFor();
	await dialog.getByText('收起', { exact: true }).click();
	await video(true);
	await page.evaluate(() =>
		document.querySelector('#tools').classList.add('show')
	);
	await page.click('#terminal-overview');
	await page.locator('#terminal-tasks').getByText('待确认').waitFor();
	const response = await page.evaluate(
		async () =>
			await (
				await fetch('/terminals', {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'X-Voxl-Terminal': '1',
					},
					body: JSON.stringify({ action: 'list' }),
				})
			).text()
	);
	assert(!response.includes('CHECK_PRIVATE'));
	assert.equal(JSON.parse(response).items[0].activity, '待确认');
	await page
		.locator('#terminal-tasks div button')
		.filter({ hasText: 'demo-folder' })
		.click();
	await rows.filter({ hasText: 'demo-folder' }).waitFor();
	await command('n');
	// Closing a session must invalidate an in-flight image upload.
	await page.evaluate(() => {
		const fetch = window.fetch;
		window.fetch = (url, options) => {
			if (!String(url).includes('files/upload?')) return fetch(url, options);
			window.uploadSignal = options.signal;
			return new Promise((resolve, reject) =>
				options.signal.addEventListener('abort', () =>
					reject(options.signal.reason)
				)
			);
		};
	});
	const delayed = page.waitForEvent('filechooser');
	await dialog.getByText('图片', { exact: true }).click();
	await (
		await delayed
	).setFiles({ name: 'delayed.png', mimeType: 'image/png', buffer: data });
	await page.waitForFunction(() => !!window.uploadSignal);
	await dialog.getByText('暂存', { exact: true }).click();
	page.once('dialog', (d) => d.accept());
	await dialog.getByText('结束 1', { exact: true }).click();
	await dialog.waitFor({ state: 'hidden' });
	await page.waitForFunction(() => window.uploadSignal.aborted);
} finally {
	await browser.close();
}
