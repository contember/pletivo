import { hmrClientScript } from "@pletivo/runtime/hmr-client";

/**
 * The HMR client is browser JS shipped as a string, so tests exercise it by evaluating it
 * against hand-rolled stubs — enough DOM and network surface for the transport ladder and the
 * morph pass to run, and nothing more. No DOM library: the script touches a small, stable set
 * of globals. The live document's queries and `DOMParser` are backed by Bun's `HTMLRewriter`,
 * a real HTML tokenizer, so a selector matches elements of the markup and never text inside a
 * `<script>`.
 */

export interface HmrClientHarness {
	reloads: number;
	/** How many times the client ran morphdom on an element (head and body count separately). */
	morphs: number;
	requests: string[];
	/** Run every timer whose delay has come due, oldest first, advancing a virtual clock. */
	runTimers: (untilMs: number) => Promise<void>;
}

/** `null` means "the server is holding this one open" — what a real long-poll does. */
export type HmrReply = { ok: boolean; status: number; body: string } | null;

export const PAGE_URL = "https://preview.example/";

interface ParsedElement {
	getAttribute(name: string): string | null;
	hasAttribute(name: string): boolean;
	textContent: string;
}

/** The elements of `html` that `selector` matches, per a real HTML tokenizer. */
function selectAll(html: string, selector: string): ParsedElement[] {
	const found: ParsedElement[] = [];
	// Text is attributed to the innermost match; enough for the elements the client queries.
	const open: ParsedElement[] = [];
	new HTMLRewriter()
		.on(selector, {
			element(el) {
				const attributes = new Map(el.attributes);
				const parsed: ParsedElement = {
					getAttribute: (name) => attributes.get(name) ?? null,
					hasAttribute: (name) => attributes.has(name),
					textContent: "",
				};
				found.push(parsed);
				open.push(parsed);
				el.onEndTag(() => {
					open.pop();
				});
			},
			text(chunk) {
				const current = open.at(-1);
				if (current) current.textContent += chunk.text;
			},
		})
		.transform(html);
	return found;
}

/** A parsed page whose every node answers queries over the whole page, not its own subtree. */
function parsePage(html: string) {
	return {
		querySelector: (selector: string) => selectAll(html, selector)[0] ?? null,
		querySelectorAll: (selector: string) => selectAll(html, selector),
	};
}

/** `page` is the HTML of the page the client runs in, as the live document answers queries. */
export function evaluateHmrClient(respond: (url: string) => HmrReply, page = ""): HmrClientHarness {
	const morphdomImport = /import\("[^"]*\/__pletivo\/morphdom\.js"\)/;
	const script = hmrClientScript()
		.replace(/^\s*<script type="module">/, "")
		.replace(/<\/script>\s*$/, "");
	if (!morphdomImport.test(script)) throw new Error("the client no longer imports morphdom from /__pletivo/morphdom.js");

	const requests: string[] = [];
	let reloads = 0;
	let morphs = 0;
	let navigating = false;
	let clock = 0;
	let seq = 0;
	const timers: { at: number; seq: number; fn: () => void }[] = [];

	const listener = () => {};
	const element = {
		addEventListener: listener,
		removeEventListener: listener,
		querySelector: () => null,
		querySelectorAll: () => [],
		hasAttribute: () => false,
	};

	const scope = {
		console: { log: listener, warn: listener },
		window: {},
		location: {
			origin: "https://preview.example",
			protocol: "https:",
			host: "preview.example",
			href: PAGE_URL,
			reload: () => {
				// A real reload tears the page down, so nothing the old script had in flight ever
				// comes back. Modelling that is what makes a client that reloads STOP here instead
				// of spinning — the failure then reads as "it reloaded", not as a hung test.
				reloads++;
				navigating = true;
			},
		},
		document: { ...element, ...parsePage(page), hidden: false, body: element, head: element },
		DOMParser: class {
			parseFromString(html: string) {
				const parsed = { ...element, ...parsePage(html) };
				return { ...parsed, documentElement: parsed, head: parsed, body: parsed };
			}
		},
		importMorphdom: () =>
			Promise.resolve({
				default: () => {
					morphs++;
				},
			}),
		MutationObserver: class {
			observe() {}
			takeRecords() {
				return [];
			}
		},
		// Both transports are refused outright, as by a proxy fronting a sleeping workspace,
		// which pushes the client down to long-polling.
		WebSocket: class {
			onopen: (() => void) | null = null;
			onmessage: (() => void) | null = null;
			onclose: (() => void) | null = null;
			onerror: (() => void) | null = null;
			constructor() {
				queueMicrotask(() => this.onclose?.());
			}
			close() {}
		},
		EventSource: class {
			onopen: (() => void) | null = null;
			onmessage: (() => void) | null = null;
			onerror: (() => void) | null = null;
			constructor() {
				queueMicrotask(() => this.onerror?.());
			}
			close() {}
		},
		fetch: (url: string) => {
			if (navigating) return new Promise(() => {});
			requests.push(url);
			const reply = respond(url);
			if (!reply) return new Promise(() => {});
			return Promise.resolve({ ok: reply.ok, status: reply.status, text: () => Promise.resolve(reply.body) });
		},
		setTimeout: (fn: () => void, ms: number) => {
			timers.push({ at: clock + (ms ?? 0), seq: seq++, fn });
			return timers.length;
		},
		clearTimeout: listener,
	};

	const keys = Object.keys(scope);
	new Function(...keys, script.replace(morphdomImport, "importMorphdom()"))(...keys.map(k => scope[k as keyof typeof scope]));

	return {
		get reloads() {
			return reloads;
		},
		get morphs() {
			return morphs;
		},
		requests,
		runTimers: async (untilMs: number) => {
			// Bounded so a client that schedules without ever advancing fails the test instead of
			// hanging the suite.
			for (let fired = 0; fired < 500; fired++) {
				await Bun.sleep(0);
				const next = timers
					.filter(t => t.at <= untilMs)
					.sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
				if (!next) return;
				timers.splice(timers.indexOf(next), 1);
				clock = next.at;
				next.fn();
			}
			throw new Error("timer budget exhausted — the client is scheduling without making progress");
		},
	};
}
