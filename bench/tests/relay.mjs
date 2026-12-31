// Run against a disposable Linux instance with workspace 2 started.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require = createRequire(
	process.env.PLAYWRIGHT_NODE_MODULES || process.cwd() + '/node_modules/'
);
const { chromium } = require('playwright-core');
const base = 'http://127.0.0.1:' + process.env.VOXL_PORT;
const token = '?token=' + encodeURIComponent(process.env.VOXL_TEST_PASSWORD);
const browser = await chromium.launch({
	executablePath: process.env.CHROMIUM || 'chromium',
});
try {
	const a = await browser.newPage(),
		b = await browser.newPage({
			viewport: { width: 390, height: 844 },
			isMobile: true,
			hasTouch: true,
		});
	for (const p of [a, b]) {
		p.setDefaultTimeout(12000);
		p.on('pageerror', (err) => console.log(err.message));
		p.on('response', (r) => {
			if (r.status() >= 400) console.log(r.status(), new URL(r.url()).pathname);
		});
		await p.addInitScript(() => {
			window.clip = 'initial secret';
			const realSend = WebSocket.prototype.send;
			WebSocket.prototype.send = function (data) {
				if (
					window.failAck &&
					typeof data === 'string' &&
					data.startsWith('ack ')
				) {
					window.failAck = false;
					this.close();
					return;
				}
				return realSend.call(this, data);
			};
			Object.defineProperty(navigator, 'clipboard', {
				value: {
					readText: async () => window.clip,
					writeText: async (text) => {
						window.clip = text;
					},
				},
			});
		});
	}
	const sockets = [];
	a.on('websocket', (ws) => sockets.push(new URL(ws.url()).pathname));
	await a.goto(base + '/cli');
	await a.locator('input[type=password]').fill(process.env.VOXL_TEST_PASSWORD);
	await a.locator('input[type=password]').press('Enter');
	await a.waitForURL(base + '/cli');
	const tasks = a.locator('#terminal-tasks');
	await tasks.getByText('项目', { exact: true }).click();
	await a.getByPlaceholder('项目名称').fill('demo');
	await a.getByPlaceholder(/服务器目录/).fill('/tmp');
	await a.getByText('保存并启动', { exact: true }).click();
	const d = a.locator('#native-terminal');
	const rows = d.locator('.xterm-rows');
	await rows.filter({ hasText: /[$#]/ }).waitFor();
	await d.getByText('编写', { exact: true }).click();
	await a.getByLabel('终端草稿').fill('echo $((127+777))');
	await a.reload();
	await rows.filter({ hasText: /[$#]/ }).waitFor();
	await d.getByText('编写', { exact: true }).click();
	assert.equal(
		await a.getByLabel('终端草稿').inputValue(),
		'echo $((127+777))'
	);
	await d.getByText('发送', { exact: true }).click();
	await rows.filter({ hasText: '904' }).waitFor();
	await a.getByLabel('终端草稿').waitFor({ state: 'hidden' });
	await d.getByText('编写', { exact: true }).click();
	await a.getByLabel('终端草稿').fill('echo uncertain');
	await a.evaluate(() => {
		window.failAck = true;
	});
	await d.getByText('发送', { exact: true }).click();
	await d
		.locator('.term-draft')
		.getByText(/未确认送达/)
		.waitFor();
	assert.equal(await a.getByLabel('终端草稿').inputValue(), 'echo uncertain');
	await d.getByText('暂存', { exact: true }).click();
	await d.getByText('收起', { exact: true }).click();
	await a.click('#terminal-overview');
	await tasks.getByText('项目', { exact: true }).click();
	await a.getByText('demo · bash', { exact: true }).click();
	await rows.filter({ hasText: '904' }).waitFor();
	assert.equal(await d.locator('nav button[data-state]').count(), 1);
	a.once('dialog', (m) => m.accept());
	await d.getByText('结束 1', { exact: true }).click();
	await d.waitFor({ state: 'hidden' });
	assert(sockets.length && sockets.every((p) => p === '/terminal'));
	console.log('CLI_OK');
	await a.click('#relay-btn');
	await b.goto(base + '/w/2/' + token);
	await b.tap('#home-ball');
	await b.tap('#relay-btn');
	const ra = a.locator('.relay'),
		rb = b.locator('.relay');
	await rb.locator('textarea').fill('手机内容');
	await rb.getByText('发送', { exact: true }).click();
	await ra.getByText('复制', { exact: true }).click();
	assert.equal(await a.evaluate(() => window.clip), '手机内容');
	await ra.getByText('置顶', { exact: true }).click();
	await rb.getByText('取消置顶', { exact: true }).waitFor();
	const bytes = Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
		'base64'
	);
	await ra.locator('input[type=file]').setInputFiles([
		{ name: '测试.png', mimeType: 'image/png', buffer: bytes },
		{
			name: 'test.txt',
			mimeType: 'text/plain',
			buffer: Buffer.from('contents'),
		},
	]);
	await rb.getByText('预览', { exact: true }).click();
	await rb.locator('img').waitFor();
	const item = rb.locator('article').filter({ hasText: 'test.txt' });
	const [download] = await Promise.all([
		b.waitForEvent('download'),
		item.getByText('下载').click(),
	]);
	assert.equal(download.suggestedFilename(), 'test.txt');
	assert.equal(
		require('node:fs').readFileSync(await download.path(), 'utf8'),
		'contents'
	);
	await item.getByText('删除').click();
	await ra.getByText('test.txt').waitFor({ state: 'hidden' });
	// Cancelling while clipboard permission is pending must survive the late reply.
	await a.bringToFront();
	const sync = a.locator('.relay input[type=checkbox]');
	await a.evaluate(() => {
		const read = navigator.clipboard.readText;
		navigator.clipboard.readText = () =>
			new Promise((resolve) => {
				window.finishRead = () => {
					navigator.clipboard.readText = read;
					resolve(window.clip);
				};
			});
	});
	a.once('dialog', (m) => m.accept());
	await sync.check();
	await sync.uncheck();
	await a.evaluate(() => window.finishRead());
	await a.waitForTimeout(1800);
	assert.equal(await sync.isChecked(), false);
	for (const p of [a, b]) {
		await p.bringToFront();
		p.once('dialog', (m) => m.accept());
		await p.locator('.relay input[type=checkbox]').check();
		await p
			.locator('.relay')
			.getByText(/已开启/)
			.waitFor();
	}
	await b.evaluate(() => {
		window.clip = 'from-phone';
	});
	await rb.getByText('from-phone').waitFor();
	await a.bringToFront();
	await a.waitForFunction(() => window.clip === 'from-phone');
	await a.evaluate(() => {
		window.clip = 'from-computer';
	});
	await ra.getByText('from-computer').waitFor();
	await b.bringToFront();
	await b.waitForFunction(() => window.clip === 'from-computer');
	assert.equal(await rb.getByText('initial secret').count(), 0);
	await rb
		.locator('article')
		.filter({ hasText: 'from-computer' })
		.getByText('删除')
		.click();
	await rb.getByText('from-computer').waitFor({ state: 'hidden' });
	await b.waitForTimeout(2200);
	assert.equal(await b.evaluate(() => window.clip), 'from-computer');
	console.log('RELAY_OK');
} finally {
	await browser.close();
}
