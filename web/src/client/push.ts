// The desktop's notifications on this device (src/push.rs): asks for the permission,
// subscribes at the browser's push service and tells the server. iPhones only have this in
// an app on the home screen.
import { notice } from './notice';

/** Remembers that notifications are wanted on this device. */
const KEY = 'voxl-push' + (location.pathname === '/' ? '' : location.pathname);
const wanted = () => {
	try {
		return localStorage.getItem(KEY) === '1';
	} catch {
		return false;
	}
};
const want = (on: boolean) => {
	try {
		if (on) localStorage.setItem(KEY, '1');
		else localStorage.removeItem(KEY);
	} catch {}
};

const tell = async (what: string, body: unknown) => {
	const r = await fetch(`push/${what}${location.search}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
	if (!r.ok) throw new Error(await r.text());
};

const bytes = (base64: string) =>
	Uint8Array.from(atob(base64.replaceAll('-', '+').replaceAll('_', '/')), (c) =>
		c.charCodeAt(0)
	);

export const canPush =
	'serviceWorker' in navigator &&
	'PushManager' in window &&
	'Notification' in window;

export function createPush() {
	/** The server's key, from its hello; undefined if it has no notifications. */
	let key: string | undefined;

	async function subscribe() {
		if (!key) throw new Error('服务器不支持');
		const reg = await navigator.serviceWorker.register('sw.js');
		if (!reg.active) await navigator.serviceWorker.ready;
		const { pushManager } = reg;
		const options = { userVisibleOnly: true, applicationServerKey: bytes(key) };
		const sub = await pushManager.subscribe(options).catch(async (e) => {
			// Subscribed with the key of another server that was here before.
			const old = await pushManager.getSubscription();
			if (!old) throw e;
			await old.unsubscribe();
			return pushManager.subscribe(options);
		});
		await tell('subscribe', sub);
		return sub;
	}

	/** To be called for a tap: browsers only ask for the permission then. Says whether
	 * notifications are on. */
	async function turnOn(): Promise<boolean> {
		const answer = await Notification.requestPermission();
		if (answer !== 'granted') {
			notice('通知权限被拒绝。请在系统设置的“通知”里允许这个 App。', 8000);
			return false;
		}
		try {
			const { endpoint } = await subscribe();
			want(true);
			await tell('test', { endpoint });
			notice('已开启,马上会收到一条测试通知。');
		} catch (e) {
			console.warn('[voxl] notifications', e);
			notice(
				wanted()
					? '已开启,但测试通知没能发出。'
					: `没能开启通知:${e instanceof Error ? e.message : e}`,
				8000
			);
		}
		return wanted();
	}

	async function turnOff() {
		want(false);
		const reg = await navigator.serviceWorker.getRegistration();
		if (reg?.scope !== new URL('./', location.href).href) return;
		const sub = await reg.pushManager.getSubscription();
		if (!sub) return;
		// Whichever works ends it.
		await tell('unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
		await sub.unsubscribe().catch(() => {});
	}

	/** From each hello. The push service may have given out a new address since. */
	function setup(k?: string) {
		const first = key === undefined;
		key = k;
		if (
			first &&
			k &&
			canPush &&
			wanted() &&
			Notification.permission === 'granted'
		)
			subscribe().catch((e) => console.warn('[voxl] notifications', e));
	}
	return {
		setup,
		turnOn,
		turnOff,
		isOn: () => canPush && wanted() && Notification.permission === 'granted',
	};
}
export type Push = ReturnType<typeof createPush>;
