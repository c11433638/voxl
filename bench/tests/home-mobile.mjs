// Run against a disposable Voxl with four workspaces and the mobile toolbar enabled.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require = createRequire(
	process.env.PLAYWRIGHT_NODE_MODULES || process.cwd() + '/node_modules/'
);
const { chromium } = require('playwright-core');
const url = new URL('http://127.0.0.1:' + (process.env.VOXL_PORT || '6903'));
assert(process.env.VOXL_TEST_PASSWORD);
url.searchParams.set('token', process.env.VOXL_TEST_PASSWORD);
const browser = await chromium.launch({
	executablePath: process.env.CHROMIUM || 'chromium',
});
try {
	for (const [width, height] of [
		[320, 568],
		[390, 844],
		[430, 932],
		[844, 390],
	]) {
		const page = await browser.newPage({
			isMobile: true,
			hasTouch: true,
			viewport: { width, height },
		});
		page.setDefaultTimeout(12000);
		await page.goto(url.href);
		await page.waitForSelector('#terminal-btn:not([hidden])', {
			state: 'attached',
		});
		await page.tap('#home-ball');
		await page.waitForSelector('.room-picker [data-workspace="4"]');
		const result = await page.evaluate(() => {
			const rows = (selector) => {
				const lines = new Map();
				for (const button of document.querySelectorAll(selector)) {
					if (!button.offsetWidth) continue;
					const { top, left, right } = button.getBoundingClientRect();
					if (left < 0 || right > innerWidth)
						throw Error('clipped ' + button.id);
					if (!lines.has(top)) lines.set(top, []);
					lines.get(top).push(button.dataset.workspace || button.id);
				}
				return [...lines.values()];
			};
			return {
				toolbar: rows('#tools > .ib').map((r) => r.length),
				rooms: rows('.room-picker [data-workspace]'),
				script: document
					.querySelector('script[src*="client.js"]')
					.getAttribute('src'),
			};
		});
		assert.deepEqual(result.rooms, [
			['1', '2'],
			['3', '4'],
		]);
		if (width < height) {
			assert(result.toolbar.every((n) => n <= 5));
			if (result.toolbar.reduce((a, b) => a + b, 0) === 9)
				assert.deepEqual(result.toolbar, [5, 4]);
		}
		console.log(width, JSON.stringify(result));
		await page.tap('[data-workspace="1"]');
		await page.waitForSelector('#home-ball');
		await page.close();
	}
} finally {
	await browser.close();
}
