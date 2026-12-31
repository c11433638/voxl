// Use an isolated Linux server with --workspaces=2, a disposable files root,
// --upload-dir=. and a user systemd session. The second desktop stays running.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require = createRequire(
	process.env.PLAYWRIGHT_NODE_MODULES || process.cwd() + '/node_modules/'
);
const { chromium } = require('playwright-core');
const password = process.env.VOXL_TEST_PASSWORD;
assert(password, 'set VOXL_TEST_PASSWORD');
const url = new URL('http://127.0.0.1:' + (process.env.VOXL_PORT || '6903'));
const browser = await chromium.launch({
	executablePath: process.env.CHROMIUM || 'chromium',
});
try {
	const context = await browser.newContext();
	context.setDefaultTimeout(20000);
	const first = await context.newPage();
	const second = await context.newPage();
	const ready = async (page) =>
		page.waitForSelector('#windows-btn:not([hidden])', { state: 'attached' });
	const select = async (id) => {
		await second.bringToFront();
		await second.evaluate(() =>
			document.querySelector('#tools').classList.add('show')
		);
		await second.click('#windows-btn');
		await Promise.all([
			second.waitForEvent('load'),
			second.click('[data-workspace="' + id + '"]'),
		]);
		await ready(second);
	};
	async function until(check) {
		for (let i = 0; i < 60; i++) {
			if (await check()) return;
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
		assert.fail('workspace state did not converge');
	}
	const viewers = (page, count) =>
		until(() =>
			page.evaluate(async (n) => {
				const stats = await (await fetch('stats')).json();
				return stats.clients.filter((c) => c.video).length === n;
			}, count)
		);
	const room = async () =>
		(await (await context.request.get(new URL('/workspaces', url).href)).json())
			.rooms[1];
	const name = 'voxl-test-' + Date.now() + '.txt';
	const transfer = async (page, content) =>
		page.evaluate(
			async ({ name, content }) => {
				const r = await fetch('files/upload?name=' + name, {
					method: 'PUT',
					headers: { 'X-Voxl-Upload': '1' },
					body: content,
				});
				const { path } = await r.json();
				const file = await fetch(
					'files/download?path=' + encodeURIComponent(path)
				);
				return [path, await file.text()];
			},
			{ name, content }
		);
	assert.equal(
		(await context.request.get(new URL('/w/2/stats', url).href)).status(),
		401
	);
	url.searchParams.set('token', password);
	await first.goto(url.href);
	await ready(first);
	await second.goto(new URL('/?workspace=1', url).href);
	await ready(second);
	await select(2);
	assert.equal(new URL(second.url()).pathname, '/w/2/');
	await Promise.all([viewers(first, 1), viewers(second, 1)]);
	assert.deepEqual(
		await Promise.all([transfer(first, 'A'), transfer(second, 'B')]),
		[
			[name, 'A'],
			['Workspace-2/' + name, 'B'],
		]
	);
	await first.reload();
	await ready(first);
	assert.equal(new URL(first.url()).pathname, '/');
	const control = async (action) =>
		second.evaluate(async (action) => {
			const r = await fetch('/workspaces/' + action, {
				method: 'POST',
				headers: { 'X-Voxl-Workspace': '1' },
			});
			return r.status;
		}, action);
	assert.equal(await control('1/freeze'), 400);
	assert.equal(await control('2/freeze'), 409);
	assert.equal(await control('2/instant'), 204);
	await select(1);
	await viewers(first, 2);
	await until(async () => (await room()).frozen);
	await select(2);
	await viewers(second, 1);
	assert.equal(await control('2/smart'), 204);
	await select(1);
	await viewers(first, 2);
	await second.evaluate(() =>
		document.querySelector('#tools').classList.add('show')
	);
	await second.click('#windows-btn');
	await second.click('.room-picker summary');
	const mode = second.locator('.room-picker select').first();
	await mode.selectOption('keep');
	await until(async () => (await room()).mode === 'keep');
	assert.equal(await control('2/smart'), 204);
} finally {
	await browser.close();
}
