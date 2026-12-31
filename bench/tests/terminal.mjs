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
	await command('export VOXL_TEST_VALUE=1234; echo $((VOXL_TEST_VALUE+1))');
	await rows.filter({ hasText: '1235' }).waitFor();
	await page.reload();
	await rows.filter({ hasText: '1235' }).waitFor();
	await command('echo $((VOXL_TEST_VALUE+2))');
	await rows.filter({ hasText: '1236' }).waitFor();
	await command('seq 1 350');
	await terminal.locator('.term-history').filter({ hasText: '100' }).waitFor();
	await terminal.locator('.term-live').hover();
	await page.mouse.wheel(0, -330);
	await page.waitForFunction(
		() =>
			document.querySelector('#native-terminal section>div:not([hidden])')
				.scrollTop < -60
	);
	await page.mouse.wheel(0, 440);
	await page.waitForFunction(
		() =>
			document.querySelector('#native-terminal section>div:not([hidden])')
				.scrollTop === 0
	);
	await command('seq 1 300 | less');
	await rows.filter({ hasText: '10' }).waitFor();
	await page.waitForTimeout(750);
	const top = rows.locator(':scope > div').first();
	await page.mouse.wheel(0, 100);
	await top.filter({ hasText: /^4\s*$/ }).waitFor();
	await page.mouse.wheel(0, -120);
	await top.filter({ hasText: /^1\s*$/ }).waitFor();
	for (let i = 0; i < 4; i++) await page.mouse.wheel(0, 5);
	await top.filter({ hasText: /^2\s*$/ }).waitFor();
	await page.keyboard.type('q');
	await rows.getByText(/[$#]/).first().waitFor();
	// A disposable raw-mode reader with Codex's process name and alternate
	// screen flags. It must receive SGR mouse events, never PgUp/PgDn.
	await command('probe=$(mktemp -d); ln -s /usr/bin/python3 "$probe/codex"');
	await command(
		String.raw`"$probe/codex" -c 'import tty,os;tty.setraw(0);os.write(1,b"\x1b[?1049h\x1b[2J\x1b[HREADY");[os.write(1,b"\r\nEVENT="+os.read(0,100).hex().encode()) for _ in range(2)];os.read(0,1);os.write(1,b"\x1b[?1049l")'`
	);
	await top.filter({ hasText: /^READY/ }).waitFor();
	await page.waitForTimeout(700);
	await page.mouse.wheel(0, -100);
	await rows.filter({ hasText: /EVENT=1b5b3c36343b[0-9a-f]+4d/ }).waitFor();
	await page.mouse.wheel(0, 120);
	await rows.filter({ hasText: /EVENT=1b5b3c36353b[0-9a-f]+4d/ }).waitFor();
	await page.keyboard.type('q');
	await rows.getByText(/[$#]/).first().waitFor();
	await command('unlink "$probe/codex"; rmdir "$probe"');
	await command('exit');
	await page.getByText(/会话已结束/).waitFor();
} finally {
	await browser.close();
}
