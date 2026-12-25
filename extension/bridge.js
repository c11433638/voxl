// Between page.js, which is part of the page, and background.js, which talks to voxl.
(() => {
	const { port1, port2 } = new MessageChannel();
	window.postMessage('voxl', '*', [port2]);
	let port = null;
	port1.addEventListener('message', ({ data: m }) => {
		if (m.data) m.data = m.data.toBase64();
		port?.postMessage(m);
	});
	port1.start();
	function connect() {
		try {
			port = chrome.runtime.connect();
		} catch {
			// The extension was updated or taken away.
			return;
		}
		port.onMessage.addListener((m) => port1.postMessage(m));
		port.onDisconnect.addListener(() => {
			port = null;
			setTimeout(connect, 1000);
		});
	}
	connect();
})();
