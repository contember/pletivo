import { describe, expect, test } from "bun:test";
import { hmrClientScript } from "@pletivo/runtime/hmr-client";
import { evaluateHmrClient, PAGE_URL, type HmrReply } from "../support/hmr-client";

/**
 * On an `html` update the client re-fetches the page and morphs it in, unless the server
 * answered with its error overlay, which needs a full reload. Every page `pletivo dev` serves
 * carries the client script, and that script contains the overlay's attribute name as text,
 * so the overlay must be recognised as an element of the parsed page, not as a substring.
 */

const normalPage = `<!doctype html><html><head><title>Home</title></head><body><h1>Home</h1>${hmrClientScript()}</body></html>`;
// The shape of the overlay `pletivo dev` renders when a page fails.
const errorPage = `<html><body><pre data-pletivo-error style="color:red">Error: boom</pre>${hmrClientScript()}</body></html>`;

/** Answers the first poll with one `html` update, then holds the next poll open. */
function oneHtmlUpdate(page: string): (url: string) => HmrReply {
	let updated = false;
	return (url) => {
		if (url === PAGE_URL) return { ok: true, status: 200, body: page };
		if (!url.endsWith("/__hmr_poll")) return { ok: true, status: 200, body: "ok" };
		if (updated) return null;
		updated = true;
		return { ok: true, status: 200, body: JSON.stringify({ type: "html" }) };
	};
}

describe("HMR client html update", () => {
	test("morphs a normal page that carries the injected client, without reloading", async () => {
		expect(normalPage).toContain("data-pletivo-error");
		const harness = evaluateHmrClient(oneHtmlUpdate(normalPage));

		await harness.runTimers(5_000);

		expect(harness.requests).toContain(PAGE_URL);
		expect({ reloads: harness.reloads, morphs: harness.morphs }).toEqual({ reloads: 0, morphs: 2 });
	});

	test("reloads instead of morphing when the server answers with the error overlay", async () => {
		const harness = evaluateHmrClient(oneHtmlUpdate(errorPage));

		await harness.runTimers(5_000);

		expect(harness.requests).toContain(PAGE_URL);
		expect({ reloads: harness.reloads, morphs: harness.morphs }).toEqual({ reloads: 1, morphs: 0 });
	});
});
