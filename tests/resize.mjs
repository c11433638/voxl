// Run with node --test tests/resize.mjs and esbuild on PATH.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = execFileSync(
	'esbuild',
	[
		'web/src/client/resize.ts',
		'--bundle',
		'--format=iife',
		'--global-name=client',
	],
	{ encoding: 'utf8' }
);
function viewer(saved = {}, phone = false, search = '') {
	let pending;
	const sent = [];
	const events = {};
	const kbd = { dataset: {} };
	const window = {
		devicePixelRatio: phone ? 3 : 1,
		innerWidth: phone ? 400 : 2560,
		innerHeight: phone ? 800 : 1440,
		addEventListener(name, fn) {
			events[name] = fn;
		},
	};
	const client = runInNewContext(source + ';client', {
		window,
		screen: { width: window.innerWidth, height: window.innerHeight },
		document: { querySelector: () => null, addEventListener() {} },
		localStorage: {
			getItem: () => JSON.stringify(saved),
			setItem: (_, v) => Object.assign(saved, JSON.parse(v)),
		},
		matchMedia: () => ({ matches: phone }),
		location: { search },
		URLSearchParams,
		performance,
		clearTimeout: () => {
			pending = undefined;
		},
		setTimeout: (fn) => {
			pending = fn;
		},
	});
	const resize = client.createResize({
		kbd,
		desk: { w: 1920, h: 1080 },
		send: (msg) => sent.push(msg),
	});
	return {
		kbd,
		resize,
		sent,
		change(w, h) {
			window.innerWidth = w;
			window.innerHeight = h;
			events.resize();
			pending();
		},
	};
}

test('follow percentage scales both axes, persists and yields to fixed sizes', () => {
	const storage = { follow: true };
	const { resize, sent, change } = viewer(storage);
	resize.setup({ scale: 1, phone: true });
	resize.pick(null, 75);
	change(1920, 1080);
	change(1920, 1080);
	assert.deepEqual(sent, ['res,2560,1440', 'res,1920,1080', 'res,1440,810']);
	const next = viewer(storage);
	next.resize.setup({ scale: 1, phone: true });
	assert.deepEqual(next.sent, ['res,1920,1080']);
	resize.pick([1280, 720]);
	change(1600, 900);
	assert.equal(sent.at(-1), 'res,1280,720');
	assert.equal(storage.follow, false);
});

test('server scale, URL override, invalid preference and small windows', () => {
	const a = viewer({ followPercent: 50 });
	a.resize.setup({ scale: 1.5 });
	assert.equal(a.sent.at(-1), 'sz,1920,1080');
	a.change(900, 600);
	assert.equal(a.sent.at(-1), 'sz,720,480');
	const b = viewer({ followPercent: -1 }, false, '?scale=1.25');
	b.resize.setup({ scale: 1 });
	assert.equal(b.sent.at(-1), 'sz,3200,1800');
});

test('phone sizes and held sessions are independent of window percentage', () => {
	const { resize, sent } = viewer({ followPercent: 50, phoneSize: '1' }, true);
	resize.setup({ scale: 1, phone: true });
	assert.deepEqual(sent, ['sz,600,1200']);
	resize.hold('turn', true);
	resize.pickPhone('1280x720');
	assert.equal(sent.length, 1);
	resize.hold('turn', false);
	assert.equal(sent.at(-1), 'sz,1280,720');
});

test('phone percentages use viewport pixels, remember rotation and ignore keyboard height', () => {
	const storage = { followPercent: 50 };
	const { resize, sent, change, kbd } = viewer(storage, true);
	resize.setup({ scale: 1.5, phone: true });
	resize.pickPhone('60%');
	assert.equal(sent.at(-1), 'sz,720,1440');
	assert.deepEqual([...resize.size('60%')], [720, 1440]);
	kbd.dataset.soft = '1';
	change(400, 420);
	assert.equal(sent.length, 2);
	delete kbd.dataset.soft;
	change(800, 400);
	assert.equal(sent.at(-1), 'sz,1440,720');
	assert.deepEqual([...resize.size('60%')], [1440, 720]);
	const next = viewer(storage, true);
	next.resize.setup({ scale: 1.5, phone: true });
	assert.deepEqual(next.sent, ['sz,720,1440']);
	assert.equal(storage.followPercent, 50);
	resize.pickPhone('720x1280');
	change(400, 800);
	assert.equal(sent.at(-1), 'sz,720,1280');
});

test('phone percentage limits preserve aspect ratio and preview alignment', () => {
	const { resize, sent, change } = viewer({ phoneSize: '50%' }, true);
	resize.setup({ scale: 1, phone: true });
	assert.equal(sent.at(-1), 'sz,600,1200');
	change(800, 400);
	assert.equal(sent.at(-1), 'sz,1200,600');
	resize.pickPhone('67%');
	assert.deepEqual([...resize.size('67%')], [1608, 804]);
	change(400, 800);
	assert.deepEqual([...resize.size('67%')], [800, 1608]);
	const other = viewer({ phoneSize: '75%' }, true, '?scale=2.4');
	other.resize.setup({ scale: 1 });
	assert.ok(other.resize.canFollow());
	assert.equal(other.sent.at(-1), 'sz,720,1440');
	const invalid = viewer({ phoneSize: '101%' }, true);
	invalid.resize.setup({ scale: 1, phone: true });
	assert.equal(invalid.sent.at(-1), 'sz,600,1200');
});

test('legacy phone multipliers migrate once, fixed sizes and percentages stay put', () => {
	for (const [oldSize, expected] of [
		['1', '50%'],
		['1.25', '67%'],
		['1.5', '75%'],
		['2', '75%'],
		['720x1280', '720x1280'],
		['40%', '40%'],
	]) {
		const storage = { phoneSize: oldSize };
		const first = viewer(storage, true);
		first.resize.setup({ scale: 1.5, phone: true });
		assert.equal(storage.phoneSize, expected);
		first.change(800, 400);
		assert.equal(storage.phoneSize, expected);
		const next = viewer(storage, true);
		next.resize.setup({ scale: 2, phone: true });
		assert.equal(storage.phoneSize, expected);
		assert.equal(next.sent[0], first.sent[0]);
	}
});

test('phone scale covers 25–75% independently of desktop preferences', () => {
	for (const percent of [25, 33, 40, 50, 60, 67, 75]) {
		const storage = { phoneSize: percent + '%', followPercent: 100 };
		const { resize, sent, change } = viewer(storage, true);
		resize.setup({ scale: 1.5, phone: true });
		assert.equal(sent.at(-1), `sz,${12 * percent},${24 * percent}`);
		change(800, 400);
		assert.equal(sent.at(-1), `sz,${24 * percent},${12 * percent}`);
		assert.equal(storage.followPercent, 100);
	}
	for (const old of ['80%', '90%', '100%']) {
		const { resize, sent } = viewer({ phoneSize: old }, true);
		resize.setup({ scale: 1.5, phone: true });
		assert.deepEqual(sent, ['sz,900,1800']);
	}
	const small = viewer({ phoneSize: '25%' }, true, '?scale=1');
	small.resize.setup({ scale: 1, phone: true });
	assert.equal(small.sent.at(-1), 'sz,240,480');
	assert.deepEqual([...small.resize.size('25%')], [240, 480]);
});
