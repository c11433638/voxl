// Run from the repository root with Node 22+ and esbuild on PATH.
// Simulate datagram loss independently of OS networking or a live desktop.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const source = execFileSync('esbuild', [
	'web/src/transport.ts',
	'--format=esm',
]);
const { Fragments, MediaLink, VideoTiming, probeQuic } = await import(
	'data:text/javascript;base64,' + source.toString('base64')
);

test('XOR across two groups restores out-of-order data and the short tail', () => {
	const data = Uint8Array.from({ length: 1100 * 10 + 13 }, (_, i) => i % 251);
	const f = new Fragments();
	for (let g = 0; g < 2; g++) {
		const parity = new Uint8Array(1100);
		for (let i = g * 8 + 7; i >= g * 8; i--) {
			const chunk = data.slice(i * 1100, (i + 1) * 1100);
			if (!chunk.length) continue;
			for (const [j, v] of chunk.entries()) parity[j] ^= v;
			if (i !== 3 && i !== 10) f.chunks.set(i, chunk);
		}
		f.chunks.set(0x8000 + g, parity);
	}
	assert.deepEqual(f.assemble(data.length), data);
	assert.equal(f.repaired, 2);
	f.chunks.delete(2);
	assert.equal(f.assemble(data.length), undefined);
});

async function mockLink(t, tcpRtt, factoryOnly = false) {
	let records, datagrams;
	const marks = [];
	const outgoing = [],
		video = [],
		controls = [];
	const failures = [],
		hellos = [];
	const previous = globalThis.WebTransport;
	globalThis.WebTransport = class {
		ready = Promise.resolve();
		closed = new Promise(() => {});
		datagrams = {
			readable: new ReadableStream({
				start(c) {
					datagrams = c;
				},
			}),
			writable: new WritableStream({
				write(d) {
					outgoing.push(d);
				},
			}),
			maxDatagramSize: 1107,
		};
		constructor() {
			if (factoryOnly) {
				const stream = this.datagrams.writable;
				delete this.datagrams.writable;
				this.datagrams.createWritable = () => stream;
			}
		}
		createBidirectionalStream() {
			return {
				readable: new ReadableStream({
					start(c) {
						records = c;
					},
				}),
				writable: new WritableStream(),
			};
		}
		close() {}
	};
	const link = new MediaLink('https://localhost', 'token', null, {
		video: (b) => video.push([...b]),
		send: (s) => controls.push(s),
		recovery: true,
		tcpRtt,
		mark: (id) => marks.push(id),
		hello: (s) => hellos.push(s),
		failed: (reason) => failures.push(reason),
	});
	t.after(() => {
		link.close();
		globalThis.WebTransport = previous;
	});
	await delay(10);
	function record(kind, id, bytes) {
		const r = Uint8Array.of(kind, 0, 0, 0, id, 0, 0, 0, bytes.length, ...bytes);
		records.enqueue(r.slice(0, 5));
		records.enqueue(r.slice(5));
	}
	return {
		marks,
		record,
		link,
		controls,
		video,
		datagrams,
		records,
		outgoing,
		failures,
		hellos,
	};
}

test('TCP barrier, missing stripe, ordered replay, pointer confirmation and fallback', async (t) => {
	const {
		record,
		link,
		controls,
		video,
		datagrams,
		records,
		outgoing,
		failures,
	} = await mockLink(t);
	record(1, 1, [1, 1]);
	record(0, 2, [0, 0, 0, 3]);
	datagrams.enqueue(Uint8Array.of(1, 0, 0, 0, 3, 0, 0, 1, 0, 3));
	record(0, 3, [0, 0, 0, 3]);
	await delay(10);
	assert.deepEqual(video, []);
	link.start();
	await delay(100);
	assert.deepEqual(video, [[1, 1]]);
	assert.deepEqual(controls, ['nack,2']);
	record(4, 2, [1, 0, 2]);
	await delay(10);
	assert.deepEqual(video, [
		[1, 1],
		[1, 0, 2],
		[1, 0, 3],
	]);
	assert.equal(link.input('m,101,22'), true);
	assert.equal(link.input('b,1,1'), true);
	assert.deepEqual(controls.slice(-2), ['mm,1,101,22', 'mf,1,b,1,1']);
	assert.equal(link.microphone(Uint8Array.of(18, 3)), true);
	assert.equal(link.microphone(Uint8Array.of(17, 3)), false);
	await delay(10);
	assert.deepEqual(
		outgoing.slice(-2).map((d) => d[0]),
		[6, 18]
	);
	records.close();
	await delay(10);
	assert.equal(failures.length, 1);
	assert.match(failures[0], /^stream-read,age=/);
	assert.equal(link.active, false);
});

test('media progress survives lost pongs, recovery discards stale stripes, silence falls back', async (t) => {
	let now = 100;
	t.mock.method(performance, 'now', () => now);
	const { record, link, controls, video, datagrams, failures, hellos } =
		await mockLink(t);
	link.start();
	record(0, 1, [0, 0, 0, 3, 8]);
	await delay(10);
	now += 100;
	await delay(50);
	assert.deepEqual(controls, ['nack,1']);
	now += 500;
	record(1, 2, [1, 0, 2]);
	await delay(50);
	assert.equal(controls.length, 1);
	now += 800;
	await delay(50);
	assert.deepEqual(controls, [
		'nack,1',
		'wtlog,repair-timeout,id=1,wait=1300,rtt=0,queue=2',
		'recover,1',
	]);
	datagrams.enqueue(Uint8Array.of(1, 0, 0, 0, 4, 0, 0, 1, 0, 4));
	record(3, 2, [123, 125]);
	record(1, 3, [1, 1, 3]);
	record(0, 4, [0, 0, 0, 3, 8]);
	await delay(30);
	assert.deepEqual(hellos, ['{}']);
	assert.deepEqual(video, [
		[1, 1, 3],
		[1, 0, 4],
	]);
	now += 1800;
	record(1, 5, [1, 0, 5]);
	await delay(50);
	assert.equal(link.active, true);
	assert.deepEqual(failures, []);
	now += 2500;
	await delay(50);
	assert.equal(link.active, false);
	assert.match(
		failures[0],
		/^idle-timeout,age=5700,idle=2500,rtt=0,queue=0,nack=1,fec=0$/
	);
});

test('a missing reset response times out even if pongs keep arriving', async (t) => {
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	const { link, record, controls, failures, datagrams } = await mockLink(t);
	link.start();
	record(0, 1, [0, 0, 0, 3, 8]);
	await delay(10);
	now = 50;
	await delay(50);
	now = 1400;
	await delay(50);
	assert.deepEqual(controls, [
		'nack,1',
		'wtlog,repair-timeout,id=1,wait=1350,rtt=0,queue=1',
		'recover,1',
	]);
	now = 2300;
	datagrams.enqueue(Uint8Array.of(5, 0, 0, 8, 252));
	await delay(50);
	now = 4000;
	await delay(50);
	assert.match(failures[0], /^reset-timeout,/);
});

test('high RTT repair starts early, keeps input marks ordered and requests one refresh', async (t) => {
	let now = 1000;
	t.mock.method(performance, 'now', () => now);
	const { record, link, controls, marks, datagrams } = await mockLink(t);
	link.start();
	// Pong sent at 732ms. Give the estimator time to settle.
	for (let i = 0; i < 16; i++)
		datagrams.enqueue(Uint8Array.of(5, 0, 0, 2, 220));
	record(0, 1, [0, 0, 0, 3, 8]);
	record(5, 17, []);
	await delay(25);
	now += 40;
	await delay(45);
	assert.deepEqual(controls, ['nack,1']);
	assert.equal(link.pending, 2);
	assert.deepEqual(marks, []);
	now += 320;
	await delay(35);
	assert.deepEqual(controls, ['nack,1']);
	record(4, 1, [1, 0, 1]);
	await delay(25);
	assert.deepEqual(marks, [17]);
	assert.equal(link.pending, 0);
	record(0, 2, [0, 0, 0, 3, 8]);
	await delay(25);
	now += 40;
	await delay(35);
	now += 600;
	await delay(50);
	assert.deepEqual(controls, [
		'nack,1',
		'nack,2',
		'wtlog,repair-timeout,id=2,wait=600,rtt=268,queue=1',
		'recover,2',
	]);
});

test('only sustained high video ACK delay triggers TCP comparison', () => {
	const t = new VideoTiming();
	t.switched(0);
	for (let i = 0; i < 6; i++)
		assert.equal(t.sample(2000 + i * 500, true, 550, 8, 250), false);
	assert.equal(t.sample(5000, true, 270, 8, 250), false);
	assert.equal(t.sample(8000, true, 500, 0, 250), false);
	for (let i = 0; i < 8; i++)
		assert.equal(t.sample(8500 + i * 500, true, 500, 8, 250), i === 7);
	t.switched(12500);
	assert.equal(t.preferTcp(15000), false);
	t.sample(15000, false, 280, 12, 250);
	assert.equal(t.preferTcp(15000), true);
	t.switched(130000);
	assert.equal(t.preferTcp(130000), false);
});

test('server fallback confirms the last motion once', async (t) => {
	const { link, controls } = await mockLink(t);
	link.start();
	link.input('m,80,90');
	link.close(true);
	link.close(true);
	await delay(70);
	assert.deepEqual(controls, ['mm,1,80,90']);
});

test('closing a replaced control socket discards its pending motion', async (t) => {
	const { link, controls } = await mockLink(t);
	link.start();
	link.input('m,80,90');
	link.close();
	await delay(70);
	assert.deepEqual(controls, []);
});

test('a historical TCP slowdown cannot permanently block another comparison', () => {
	const v = new VideoTiming();
	v.switched(0);
	v.sample(2500, false, 700, 12, 250);
	v.switched(3000);
	for (let i = 0; i < 10; i++)
		assert.equal(v.sample(6000 + i * 500, true, 600, 8, 200), false);
	for (let i = 0; i < 8; i++)
		assert.equal(v.sample(33000 + i * 500, true, 600, 8, 200), i === 7);
	v.switched(37500);
	v.sample(40000, false, 220, 12, 200);
	assert.equal(v.preferTcp(40500), true);
	assert.equal(v.preferTcp(71000), false);
});

test('TCP repairs validate size and sequence, never overtake or duplicate frames', async (t) => {
	const { link, controls, record, video } = await mockLink(t, () => 250);
	link.start();
	record(0, 1, [0, 0, 0, 3, 8]);
	record(0, 2, [0, 0, 0, 3, 8]);
	record(1, 3, [1, 0, 3]);
	await delay(85);
	assert.deepEqual(controls, ['nack-tcp,1', 'nack-tcp,2']);
	link.repair(2, Uint8Array.of(1, 0, 2));
	link.repair(1, Uint8Array.of(1, 0));
	assert.deepEqual(video, []);
	link.repair(1, Uint8Array.of(1, 0, 1));
	link.repair(2, Uint8Array.of(1, 0, 2));
	assert.deepEqual(video, [
		[1, 0, 1],
		[1, 0, 2],
		[1, 0, 3],
	]);
	assert.equal(link.pending, 0);
});

test('Safari datagram factory can start a session and send pointer previews', async (t) => {
	const { link, outgoing, failures } = await mockLink(t, undefined, true);
	link.start();
	assert.equal(link.input('m,42,84'), true);
	await delay(20);
	assert.deepEqual(
		outgoing.slice(0, 2).map((d) => d[0]),
		[5, 6]
	);
	assert.deepEqual(failures, []);
});

test('route probe works with only the Safari datagram factory', async (t) => {
	const previous = globalThis.WebTransport;
	t.after(() => {
		globalThis.WebTransport = previous;
	});
	let closed = false;
	globalThis.WebTransport = class {
		ready = Promise.resolve();
		closed = new Promise(() => {});
		constructor() {
			const echo = new TransformStream(undefined, undefined, {
				highWaterMark: 8,
			});
			this.datagrams = {
				readable: echo.readable,
				createWritable: () => echo.writable,
			};
		}
		close() {
			closed = true;
		}
	};
	const times = await probeQuic('https://localhost', null, 'mock', 'mock');
	assert.equal(times.length, 6);
	assert.equal(closed, true);
});

test('route probe asks again when its question or the answer is lost', async (t) => {
	const previous = globalThis.WebTransport;
	t.after(() => {
		globalThis.WebTransport = previous;
	});
	let asked = 0;
	globalThis.WebTransport = class {
		ready = Promise.resolve();
		closed = new Promise(() => {});
		constructor() {
			let answers;
			this.datagrams = {
				readable: new ReadableStream({
					start(c) {
						answers = c;
					},
				}),
				writable: new WritableStream({
					write(d) {
						if (d.length !== 8 && ++asked === 1) return;
						answers.enqueue(d);
						// The answer to one that was only late.
						if (d.length !== 8) answers.enqueue(d);
					},
				}),
			};
		}
		close() {}
	};
	const times = await probeQuic('https://localhost', null, 'mock', 'mock');
	assert.equal(asked, 2);
	assert.equal(times.length, 6);
	assert.ok(times.every((ms) => ms >= 0 && ms < 1000));
});
