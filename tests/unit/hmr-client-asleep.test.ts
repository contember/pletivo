import { describe, expect, test } from "bun:test";
import { evaluateHmrClient as evaluateClient } from "../support/hmr-client";

/**
 * What is under test is one rule. A server that answers with an error is not sending a message.
 * Before this, `poll()` handed the body of a 5xx to `handleMessage`, which recognised none of its
 * types and fell through to `location.reload()` — and a reload is ordinary page traffic, so a
 * proxy that had just declined to wake a sleeping workspace got woken by the very client it had
 * turned away, on repeat, for as long as the tab stayed open.
 */

const asleep = () => ({ ok: false, status: 503, body: "Preview is asleep" });

describe("HMR client against a sleeping server", () => {
	test("never reloads the page, however long the tab is left open", async () => {
		const harness = evaluateClient(asleep);

		await harness.runTimers(10 * 60_000);

		// One reload is all it takes: it is a plain page request, so it wakes the workspace.
		expect(harness.reloads).toBe(0);
	});

	test("backs off instead of probing once a second forever", async () => {
		const harness = evaluateClient(asleep);

		await harness.runTimers(60_000);

		// A fixed 1 s retry would be ~60 pings in this window; the widening interval caps it far
		// below that. The exact count is not the point — the order of magnitude is.
		const pings = harness.requests.filter(url => url.endsWith("/__hmr_ping"));
		expect(pings.length).toBeLessThan(12);
	});

	test("a server that answers normally is still driven by its messages", async () => {
		let answered = false;
		const harness = evaluateClient(() => {
			if (answered) return null; // hold the next poll open, as a real long-poll does
			answered = true;
			return { ok: true, status: 200, body: "reload" };
		});

		await harness.runTimers(5_000);

		// The reload path must survive: an OK response saying "reload" still means reload. Only an
		// ERROR response stops being treated as a message.
		expect(harness.reloads).toBe(1);
	});
});
