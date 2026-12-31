// Disposable Linux server only. Start workspace 2 before running this test.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require = createRequire(
	process.env.PLAYWRIGHT_NODE_MODULES || process.cwd() + '/node_modules/'
);
const { chromium } = require('playwright-core');
const url = new URL('http://127.0.0.1:' + process.env.VOXL_PORT);
assert(process.env.VOXL_TEST_PASSWORD);
url.searchParams.set('token', process.env.VOXL_TEST_PASSWORD);
const browser = await chromium.launch({
	executablePath: process.env.CHROMIUM || 'chromium',
});
try {
	const context = await browser.newContext();
	context.setDefaultTimeout(12000);
	const a = await context.newPage(),
		b = await context.newPage();
	const rows = (p) =>
		p.locator('#native-terminal section>div:not([hidden]) .xterm-rows');
	const wait = (p, hasText) => rows(p).filter({ hasText }).waitFor();
	const tab = (p, n) =>
		p.getByRole('button', { name: '终端 ' + n, exact: true });
	async function open(p, path) {
		await p.goto(new URL(path, url).href);
		await p.waitForSelector('#terminal-btn:not([hidden])', {
			state: 'attached',
		});
		await p.evaluate(() =>
			document.querySelector('#tools').classList.add('show')
		);
		await p.click('#terminal-btn');
		await wait(p, /[$#]/);
	}
	async function command(p, s) {
		await p
			.locator('#native-terminal section>div:not([hidden]) textarea')
			.focus();
		await p.keyboard.type(s);
		await p.keyboard.press('Enter');
	}
	await open(a, url.href);
	await command(a, 'export EXAMPLE=41000; echo $((EXAMPLE+1))');
	await wait(a, '41001');
	await open(b, '/w/2/');
	await wait(b, '41001');
	await command(b, 'echo $((EXAMPLE+2))');
	await wait(a, '41002');
	await tab(b, 1).click({ button: 'right' });
	b.once('dialog', (d) => d.accept('编译'));
	await b.getByText('重命名', { exact: true }).click();
	await tab(a, 1).filter({ hasText: '编译' }).waitFor();
	await b.getByRole('button', { name: '新建终端' }).click();
	await b.getByText('结束 2', { exact: true }).waitFor();
	await wait(b, /[$#]/);
	await command(b, 'echo $((EXAMPLE+3)):$DISPLAY');
	await wait(b, '3:' + process.env.DISPLAY);
	assert(!(await rows(a).textContent()).includes('EXAMPLE+3'));
	await command(b, 'export EXAMPLE=52000; echo $((EXAMPLE+4))');
	await wait(b, '52004');
	await b.getByLabel('自动提醒').check();
	await command(b, 'sleep 3 && false');
	await b.goto(new URL('/?workspace=1', url).href);
	await wait(b, '52004');
	await b
		.locator('#native-terminal [role=status]')
		.filter({ hasText: '命令失败，退出码 1' })
		.waitFor();
	await a.reload();
	await wait(a, '41002');
	const control = (action) =>
		a.evaluate(
			async (action) =>
				(
					await fetch('/workspaces/2/' + action, {
						method: 'POST',
						headers: { 'X-Voxl-Workspace': '1' },
					})
				).status,
			action
		);
	await a.waitForTimeout(1500);
	assert.equal(await control('freeze'), 204);
	await command(b, 'echo $((EXAMPLE+5))');
	await wait(b, '52005');
	assert.equal(await control('close'), 204);
	await command(b, 'echo $((EXAMPLE+6))');
	await wait(b, '52006');
	await tab(a, 2).click();
	await wait(a, '52006');
	// Retain an old tab handler to simulate a click racing a remote close.
	await tab(b, 2).evaluate((el) => {
		window.oldTab = el;
	});
	for (const n of [2, 1]) {
		a.once('dialog', (d) => d.accept());
		await a.getByText('结束 ' + n, { exact: true }).click();
		await tab(b, n).waitFor({ state: 'hidden' });
		if (n === 2) {
			await b.evaluate(() => window.oldTab.click());
			await b.getByText('目标会话已结束，请重新选择').waitFor();
			assert.equal(await rows(b).count(), 0);
		}
	}
} finally {
	await browser.close();
}
