// Which way to the server is the best from here. It may have several addresses (src/routes.rs):
// its own, relays, tunnels. The worker connects at once over the one that was the best last
// time, measures all of them meanwhile, and moves over if another is clearly better.
import type { Measured, Passes, Route, RoutesSetup, Ways } from './protocol';

import { probeQuic } from './transport';

const PINGS = 10;
const PING_EVERY_MS = 150;
/** As long as a way may take to connect, and then for an answer. */
const OPEN_MS = 6000;
const ANSWER_MS = 2000;
/** What an answer that never came counts as. */
const LOST_MS = 1000;

/** Looking again, while all is well. */
const EVERY_MS = 10 * 60_000;
/** Before moving in the middle of things: once more, to be sure, and not again soon. */
const CONFIRM_MS = 15_000;
const STAY_MS = 3 * 60_000;
/** Clearly better: by so many ms, and by this part of what it is now. More in the middle of
 * things, as the same way differs from time to time. */
const BETTER = [20, 0.1] as const;
const MUCH_BETTER = [40, 0.25] as const;
/** An earlier result still counts for half after so long. */
const RECENT_MS = 15 * 60_000;
/** A way that got stuck counts as so much slower for a while. */
const STUCK_COST = 100;
const STUCK_FOR_MS = 10 * 60_000;
/** What one that was never measured counts as. */
const UNKNOWN = 2000;

export function socketUrl(route: Route, params: Record<string, string>): URL {
	const u = new URL('ws', route.url);
	u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
	for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
	return u;
}

/** Round trips (ms): the usual one, and with a part of what comes later than that. A piece
 * of data to see how much a way carries would only hold up the picture. */
export function rate(took: number[]) {
	const sorted = [...took];
	sorted.sort((a, b) => a - b);
	const rtt = sorted[Math.floor(sorted.length / 2)];
	const worst = sorted.slice(-3);
	const late = worst.reduce((sum, t) => sum + t, 0) / worst.length - rtt;
	return { rtt, score: rtt + late / 3 };
}

function measure(route: Route, passes: Passes): Promise<Measured> {
	return new Promise((done) => {
		const ws = new WebSocket(socketUrl(route, { probe: passes.pass }));
		const took: number[] = [];
		let sent = 0;
		let known = false;
		let ticking: ReturnType<typeof setInterval> | undefined;
		let timer = setTimeout(() => fail('slow'), OPEN_MS);
		let over = false;
		const end = (m: Omit<Measured, 'at'>) => {
			if (over) return;
			over = true;
			clearTimeout(timer);
			clearInterval(ticking);
			ws.close();
			done({ ...m, at: Date.now() });
		};
		const fail = (why: Measured['why']) => end({ rtt: null, score: null, why });
		const ping = () => {
			if (sent === PINGS) {
				clearInterval(ticking);
				timer = setTimeout(finish, ANSWER_MS);
				return;
			}
			sent++;
			ws.send(`${performance.now()}`);
		};
		const finish = () => {
			if (took.length < PINGS / 2) return fail('slow');
			while (took.length < PINGS) took.push(LOST_MS);
			end(rate(took));
		};
		ws.addEventListener('message', (e: MessageEvent<string>) => {
			if (!known) {
				if (e.data !== passes.proof) return fail('other');
				known = true;
				clearTimeout(timer);
				ticking = setInterval(ping, PING_EVERY_MS);
				return ping();
			}
			took.push(performance.now() - Number(e.data));
			if (took.length === PINGS) finish();
		});
		ws.addEventListener('close', () => fail('shut'));
	});
}

export type Chooser = ReturnType<typeof createChooser>;

export function createChooser(o: {
	/** The address the page came from. */
	own: string;
	/** The way in use; null while there is none. */
	current(): Route | null;
	/** Goes over to another way, as soon as it doesn't disturb. */
	move(to: Route): void;
	/** Somebody is looking. */
	watching(): boolean;
	report(m: Ways): void;
}) {
	const own: Route = { name: '', url: o.own };
	let routes: Route[] = [own];
	let passes: Passes | null = null;
	/** The address of the way chosen by hand. */
	let fixed = '';
	let found: Record<string, Measured> = {};
	/** Ways that don't work, and until when others go first. */
	const failed = new Map<string, { until: number; times: number }>();
	/** What using them showed: how much slower they are than measured. */
	const worse = new Map<string, { ms: number; until: number }>();
	let moved = -Infinity;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let due = Infinity;
	let last = -Infinity;
	let measuring = false;
	let udpOrigins: string[] = [];
	let pin: number[] | null = null;
	async function both(r: Route, p: Passes) {
		const origin = new URL(r.url).origin;
		if (!udpOrigins.includes(origin)) return measure(r, p);
		const [tcp, times] = await Promise.all([
			measure(r, p),
			probeQuic(origin, pin, p.pass, p.proof).catch((): number[] => []),
		]);
		if (tcp.score === null || times.length < 4) return tcp;
		// What is lost of the picture is there again after about another round trip.
		const usual = rate(times).rtt;
		while (times.length < 6) times.push(2 * usual + 50);
		const udp = rate(times);
		// Input still goes through TCP. Account for both paths, weighting
		// the picture twice as much as control traffic.
		return { ...tcp, udp: udp.rtt, score: (tcp.score + 2 * udp.score) / 3 };
	}
	/** The page just opened or came back: moving now disturbs nobody. */
	let fresh = true;
	/** Was better the last time. */
	let leader = '';
	let high = 0;
	let patience = 60_000;

	const failing = (r: Route) =>
		(failed.get(r.url)?.until ?? 0) > performance.now();
	function cost(r: Route) {
		const m = found[r.url];
		if (!m) return r.url === own.url ? UNKNOWN : UNKNOWN + 1;
		if (m.score === null) return 5000;
		const w = worse.get(r.url);
		return m.score + (w && w.until > performance.now() ? w.ms : 0);
	}
	/** The best first. Those left out in the settings only when nothing else works. */
	function order() {
		const rank = (r: Route) =>
			(failing(r) ? 1e6 : 0) +
			(r.off ? 1e5 : 0) +
			(r.url === fixed && found[r.url]?.score !== null ? -1e5 : 0) +
			cost(r);
		const list = routes.filter((r) => r.url === own.url || passes);
		list.sort((a, b) => rank(a) - rank(b));
		return list;
	}
	/** Left the list, or was switched off there. */
	const gone = (r: Route) => !routes.some((k) => k.url === r.url && !k.off);
	const report = () =>
		o.report({ t: 'ways', now: o.current()?.url ?? '', measuring, found });

	/** Measures in `ms`, or `gap` after the last time if that is later. */
	function soon(ms: number, gap = 0) {
		const at = Math.max(performance.now() + ms, last + gap);
		if (at >= due) return;
		clearTimeout(timer);
		due = at;
		timer = setTimeout(() => void survey(), at - performance.now());
	}
	async function survey(asked = false) {
		clearTimeout(timer);
		due = Infinity;
		const list = routes.filter((r) => !r.off || r.url === o.current()?.url);
		if (measuring || !passes) return;
		if (!asked && (list.length < 2 || !o.watching())) return;
		measuring = true;
		report();
		const now = passes;
		const results = await Promise.all(list.map((r) => both(r, now)));
		measuring = false;
		last = performance.now();
		// With all of them silent it is this device that is offline.
		const any = results.some((m) => m.score !== null);
		if (any || asked)
			found = Object.fromEntries(
				list.map((r, i) => [r.url, smooth(found[r.url], results[i])])
			);
		report();
		if (any) decide();
		else soon(15_000);
	}
	/** One round alone may be off. When the page just opened, the last may be from another
	 * network, though. */
	function smooth(old: Measured | undefined, m: Measured): Measured {
		if (fresh || m.score === null || !old || old.score === null) return m;
		if (m.at - old.at > RECENT_MS) return m;
		return { ...m, score: (m.score + old.score) / 2 };
	}
	function decide() {
		const now = o.current();
		const best = order()[0];
		soon(EVERY_MS);
		if (!now) return;
		const chosen = best.url === fixed || gone(now);
		const [here, there] = [cost(now), cost(best)];
		const [ms, part] = fresh ? BETTER : MUCH_BETTER;
		const early = !fresh && performance.now() - moved < STAY_MS;
		if (
			best.url === now.url ||
			(!chosen && (early || here - there < Math.max(ms, here * part)))
		) {
			leader = '';
			fresh = false;
			// Takes back one that still waits for its moment.
			o.move(now);
			return;
		}
		if (chosen || fresh || leader === best.url) {
			leader = '';
			fresh = false;
			o.move(best);
		} else {
			leader = best.url;
			soon(CONFIRM_MS);
		}
	}

	return {
		own,
		ticket: () => passes?.ticket ?? null,
		quic(origins: string[], hash: number[] | null) {
			udpOrigins = origins;
			pin = hash;
		},
		/** From the page: at the start what it remembers, then what the server says. */
		set(m: RoutesSetup) {
			const list = m.routes.some((r) => r.url === own.url)
				? m.routes
				: [own, ...m.routes];
			const more = list.some((r) => !routes.some((k) => k.url === r.url));
			const other = m.fixed !== fixed;
			routes = list;
			passes = m.passes;
			fixed = m.fixed;
			if (m.found) found = m.found;
			report();
			const now = o.current();
			if (!now) return;
			if (more) {
				// Just added in the settings: the best may be used at once.
				fresh = true;
				soon(1000);
			} else soon(1500, 30_000);
			const best = order()[0];
			const known = best.url === fixed || cost(best) < UNKNOWN;
			if (gone(now) || (other && known)) o.move(best);
		},
		first: () => order()[0],
		/** The best besides `r`, if one may work. */
		other: (r: Route) =>
			order().find((k) => k.url !== r.url && !k.off && !failing(k)) ?? null,
		opened(r: Route) {
			failed.delete(r.url);
			moved = performance.now();
			high = 0;
			report();
			soon(1500, 30_000);
		},
		failed(r: Route) {
			const times = (failed.get(r.url)?.times ?? 0) + 1;
			const until = performance.now() + Math.min(60_000, 5000 * 2 ** times);
			failed.set(r.url, { until, times });
		},
		/** Another way got through while `r` said nothing. */
		stuck(r: Route) {
			const until = performance.now() + STUCK_FOR_MS;
			worse.set(r.url, { ms: STUCK_COST, until });
		},
		/** The round trip of the connection in use, twice a second. */
		rtt(ms: number) {
			const url = o.current()?.url ?? '';
			const usual = found[url]?.rtt;
			high = usual && ms > 1.6 * usual + 40 ? high + 1 : 0;
			if (!usual || high < 8) return;
			high = 0;
			// Its share of what the whole network here suffers is not known: count half.
			const until = performance.now() + STUCK_FOR_MS;
			worse.set(url, { ms: (ms - usual) / 2, until });
			soon(0, patience);
			patience = Math.min(patience * 2, EVERY_MS);
		},
		/** The page is looked at again, or the device's network changed. */
		again() {
			fresh = true;
			patience = 60_000;
			soon(2000, 30_000);
		},
		measure: () => void survey(true),
	};
}
