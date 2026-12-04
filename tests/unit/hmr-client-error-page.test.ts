import { describe, expect, test } from "bun:test";
import { hmrClientScript } from "@pletivo/runtime/hmr-client";
import { evaluateHmrClient, PAGE_URL, type HmrReply } from "../support/hmr-client";

/**
 * On an `html` update the client re-fetches the page and morphs it in, unless morphing cannot
 * apply it: the server answered with its error overlay, or the page has a script the live page
 * lacks (morphdom inserts scripts without running them). Every page `pletivo dev` serves carries
 * the client script, and that script contains the overlay's attribute name as text, so the
 * overlay must be recognised as an element of the parsed page, not as a substring.
 */

function page(head: string, body: string): string {
	return `<!doctype html><html><head><title>Home</title>${head}</head><body>${body}${hmrClientScript()}</body></html>`;
}

const normalPage = page(`<script type="module" src="/_astro/hoisted-aaaa1111.js"></script>`, `<h1>Home</h1><script>console.log("hi")</script>`);
// The shape of the overlay `pletivo dev` renders when a page fails.
const errorPage = `<html><body><pre data-pletivo-error style="color:red">Error: boom</pre>${hmrClientScript()}</body></html>`;

/** Answers the first poll with one `html` update, then holds the next poll open. */
function oneHtmlUpdate(fresh: string): (url: string) => HmrReply {
	let updated = false;
	return (url) => {
		if (url === PAGE_URL) return { ok: true, status: 200, body: fresh };
		if (!url.endsWith("/__hmr_poll")) return { ok: true, status: 200, body: "ok" };
		if (updated) return null;
		updated = true;
		return { ok: true, status: 200, body: JSON.stringify({ type: "html" }) };
	};
}

async function update(live: string, fresh: string) {
	const harness = evaluateHmrClient(oneHtmlUpdate(fresh), live);
	await harness.runTimers(5_000);
	expect(harness.requests).toContain(PAGE_URL);
	return { reloads: harness.reloads, morphs: harness.morphs };
}

describe("HMR client html update", () => {
	test("morphs a normal page that carries the injected client, without reloading", async () => {
		expect(normalPage).toContain("data-pletivo-error");
		const edited = normalPage.replace("<h1>Home</h1>", "<h1>Home, edited</h1>");
		expect(await update(normalPage, edited)).toEqual({ reloads: 0, morphs: 2 });
	});

	test("reloads instead of morphing when the server answers with the error overlay", async () => {
		expect(await update(normalPage, errorPage)).toEqual({ reloads: 1, morphs: 0 });
	});

	test("reloads when an inline or a bundled script changed, so the new one runs", async () => {
		const inline = normalPage.replace(`console.log("hi")`, `console.log("hi, edited")`);
		const bundled = normalPage.replace("hoisted-aaaa1111.js", "hoisted-bbbb2222.js");
		expect(await update(normalPage, inline)).toEqual({ reloads: 1, morphs: 0 });
		expect(await update(normalPage, bundled)).toEqual({ reloads: 1, morphs: 0 });
	});

	test("a script only the live page has does not force a reload", async () => {
		const live = normalPage.replace("<h1>", `<script src="https://analytics.example/a.js"></script><h1>`);
		expect(await update(live, normalPage)).toEqual({ reloads: 0, morphs: 2 });
	});

	test("a new data script does not force a reload, a legacy JavaScript type does", async () => {
		const data = normalPage.replace("<h1>", `<script type="application/ld+json">{"edited":true}</script><h1>`);
		const legacy = normalPage.replace("<h1>", `<script type="text/ecmascript">console.log(1)</script><h1>`);
		expect(await update(normalPage, data)).toEqual({ reloads: 0, morphs: 2 });
		expect(await update(normalPage, legacy)).toEqual({ reloads: 1, morphs: 0 });
	});
});
