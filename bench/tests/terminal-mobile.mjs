// Run against a disposable Voxl server with two workspaces and a test password.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require = createRequire(
	process.env.PLAYWRIGHT_NODE_MODULES || process.cwd() + '/node_modules/'
);
const { chromium } = require('playwright-core');
const url = new URL(
	'http://127.0.0.1:' + (process.env.VOXL_PORT || '6903') + '/w/2/'
);
assert(process.env.VOXL_TEST_PASSWORD);
url.searchParams.set('token', process.env.VOXL_TEST_PASSWORD);
const browser = await chromium.launch({
	executablePath: process.env.CHROMIUM || 'chromium',
});
try {
	const size = { width: 390, height: 844 };
	const page = await browser.newPage({
		viewport: size,
		screen: size,
		isMobile: true,
		hasTouch: true,
	});
	page.setDefaultTimeout(15000);
	const errors = [];
	page.on('pageerror', (e) => errors.push(e.message));
	const cdp = await page.context().newCDPSession(page);
	async function drag(x, y, dx, dy) {
		for (let i = 0; i <= 14; i++) {
			await cdp.send('Input.dispatchTouchEvent', {
				type: i ? 'touchMove' : 'touchStart',
				touchPoints: [{ x: x + (dx * i) / 14, y: y + (dy * i) / 14 }],
			});
			await page.waitForTimeout(16);
		}
		await cdp.send('Input.dispatchTouchEvent', {
			type: 'touchEnd',
			touchPoints: [],
		});
	}
	await page.goto(url.href);
	await page.tap('#home-ball');
	await page.tap('#terminal-btn');
	const dialog = page.locator('#native-terminal');
	const host = dialog.locator('section>div:not([hidden])');
	await host.locator('.xterm-rows').filter({ hasText: /[$#]/ }).waitFor();
	await host.locator('.term-live').tap();
	assert(!(await dialog.locator('textarea:focus').count()));
	const inputRow = host
		.locator('.xterm-rows > div')
		.filter({ hasText: /[$#]\s*$/ })
		.last();
	const tapRow = async () => {
		const r = await inputRow.boundingBox();
		assert(r);
		await page.touchscreen.tap(r.x + r.width * 0.66, r.y + r.height / 2);
	};
	await tapRow();
	assert(
		await dialog
			.locator('.term-ime')
			.evaluate((e) => document.activeElement === e)
	);
	await page.keyboard.type("v='");
	await cdp.send('Input.imeSetComposition', {
		text: 'zhongwen',
		selectionStart: 8,
		selectionEnd: 8,
	});
	await cdp.send('Input.insertText', { text: '中文' });
	await page.keyboard.type("'; echo CHECK=$v-ok");
	await page.keyboard.press('Enter');
	await host
		.locator('.xterm-rows')
		.filter({ hasText: 'CHECK=中文-ok' })
		.waitFor();
	await page.keyboard.type('echo SPEED=helloX');
	await page.keyboard.press('Backspace');
	await page.keyboard.type('world');
	await page.keyboard.press('Enter');
	await host
		.locator('.xterm-rows')
		.filter({ hasText: 'SPEED=helloworld' })
		.waitFor();
	await page.keyboard.type('seq 1 230');
	await page.keyboard.press('Enter');
	await host.locator('.xterm-rows').filter({ hasText: '230' }).waitFor();
	await host.locator('.term-history').filter({ hasText: '100' }).waitFor();
	await dialog.locator('.term-ime').evaluate((e) => e.blur());
	await tapRow();
	assert(await dialog.locator('.term-ime:focus').count());
	await dialog.locator('.term-ime').evaluate((e) => e.blur());
	const row = await inputRow.boundingBox();
	assert(row);
	await drag(170, row.y + row.height / 2, 0, -145);
	assert(!(await dialog.locator('textarea:focus').count()));
	await drag(170, 211, 0, 310);
	await dialog.locator('.term-bottom').waitFor();
	assert(await host.evaluate((e) => e.scrollTop < -40));
	await page.waitForTimeout(600);
	await page.touchscreen.tap(175, 120);
	assert(!(await dialog.locator('textarea:focus').count()));
	await dialog.locator('.term-bottom').tap();
	await page.waitForFunction(
		() =>
			document.querySelector('#native-terminal section>div:not([hidden])')
				.scrollTop === 0
	);
	await dialog.getByRole('button', { name: '键盘', exact: true }).tap();
	await page.keyboard.type('seq 1 300 | less');
	await page.keyboard.press('Enter');
	const rows = host.locator('.xterm-rows');
	await rows.filter({ hasText: '10' }).waitFor();
	await page.waitForTimeout(800);
	const before = await rows.textContent();
	await drag(180, 450, 0, -110);
	await page.waitForFunction(
		(before) =>
			document.querySelector('#native-terminal .xterm-rows').textContent !==
			before,
		before
	);
	await dialog.getByRole('button', { name: '键盘', exact: true }).tap();
	await page.keyboard.type('q');
	await rows.filter({ hasText: /[$#]/ }).waitFor();
	await page.evaluate(() => {
		Object.defineProperty(visualViewport, 'height', {
			value: 470,
			configurable: true,
		});
		visualViewport.dispatchEvent(new Event('resize'));
	});
	await page.waitForFunction(
		() => document.querySelector('#native-terminal').offsetHeight === 470
	);
	const bar = dialog.locator('footer');
	const r = await bar.boundingBox();
	assert(r.y + r.height <= 471);
	await drag(335, r.y + r.height / 2, -285, 0);
	assert(await bar.evaluate((e) => e.scrollLeft > 80));
	await drag(46, r.y + r.height / 2, 265, 0);
	// Dismiss the existing keyboard before testing if a tap reopens it.
	await dialog.locator('.term-ime').evaluate((e) => e.blur());
	await host.locator('.term-live').tap();
	assert(!(await dialog.locator('textarea:focus').count()));
	const draft = dialog.getByLabel('终端草稿');
	await dialog.getByText('编写', { exact: true }).tap();
	await draft.fill('分析图片');
	await dialog.locator('input[type=file]').setInputFiles({
		name: '手机截图.png',
		mimeType: 'image/png',
		buffer: Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
			'base64'
		),
	});
	await dialog.getByText('已插入路径', { exact: true }).waitFor();
	assert((await draft.inputValue()).includes('/Workspace-2/Voxl-Images/'));
	await dialog.getByRole('button', { name: '新建终端', exact: true }).tap();
	await host.locator('.xterm-rows').filter({ hasText: /[$#]/ }).waitFor();
	await dialog.getByText('编写', { exact: true }).tap();
	assert.equal(await draft.inputValue(), '');
	await dialog.getByText('暂存', { exact: true }).tap();
	page.once('dialog', (d) => d.dismiss());
	await dialog.getByText('结束 2', { exact: true }).tap();
	await dialog.getByText('结束 2', { exact: true }).waitFor();
	page.once('dialog', (d) => d.accept());
	await dialog.getByText('结束 2', { exact: true }).tap();
	await dialog.getByText('结束 1', { exact: true }).waitFor();
	await dialog.getByText('编写', { exact: true }).tap();
	assert((await draft.inputValue()).startsWith('分析图片'));
	await dialog.getByText('暂存', { exact: true }).tap();
	await host.locator('.xterm-rows').filter({ hasText: '230' }).waitFor();
	page.once('dialog', (d) => d.accept());
	await dialog.getByText('结束 1', { exact: true }).tap();
	await dialog.waitFor({ state: 'hidden' });
	assert.deepEqual(errors, []);
} finally {
	await browser.close();
}
