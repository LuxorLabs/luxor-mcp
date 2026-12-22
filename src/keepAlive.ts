/**
 * Agents call tools seconds apart, but Node's fetch drops idle connections after
 * 4s, so most calls paid for new TCP and TLS handshakes. Node exposes no setting
 * for this; its fetch reads the dispatcher from one of these well-known symbols,
 * depending on the Node version.
 */
const DISPATCHERS = [Symbol.for("undici.globalDispatcher.1"), Symbol.for("undici.globalDispatcher.2")];
const KEEP_ALIVE_MS = 30_000;

export function extendKeepAlive(): boolean {
	let extended = false;
	try {
		// The dispatcher is created when fetch is first touched.
		void new Request("http://localhost/");
		const store = globalThis as unknown as Record<symbol, { constructor: new (o: object) => unknown } | undefined>;
		for (const key of DISPATCHERS) {
			const current = store[key];
			// Leave an agent someone configured (e.g. a proxy) alone.
			if (current?.constructor.name !== "Agent") continue;
			store[key] = new current.constructor({ keepAliveTimeout: KEEP_ALIVE_MS }) as typeof current;
			extended = true;
		}
	} catch {
		/* fetch keeps its default */
	}
	return extended;
}

/** Whether Node sends requests through a proxy (NODE_USE_ENV_PROXY). */
export function fetchUsesProxy(): boolean {
	void new Request("http://localhost/");
	const store = globalThis as unknown as Record<symbol, { constructor: { name: string } } | undefined>;
	return DISPATCHERS.some((key) => /Proxy/.test(store[key]?.constructor.name ?? ""));
}
