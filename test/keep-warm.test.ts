// Keep-warm (options.keepWarmMs, 6 Dec 2026): after each request the API connection is kept open by one GET /health after
// every KEEP_WARM_EVERY_MS with no request, until keepWarmMs after the last one; off by default; at most KEEP_WARM_MAX_MS.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { API_IDLE_MS, KEEP_WARM_EVERY_MS, KEEP_WARM_MAX_MS, NodeClient } from "../src/nodeHttp.js";
import { resolveOptions } from "../src/http.js";

test("off unless asked: the default is 0, the option and REDU_KEEP_WARM_MS set it, capped at KEEP_WARM_MAX_MS, junk refused", () => {
    const saved = process.env.REDU_KEEP_WARM_MS;
    try {
        delete process.env.REDU_KEEP_WARM_MS;
        assert.equal(resolveOptions({ apiKey: "k" }).keepWarmMs, 0);
        assert.equal(resolveOptions({ apiKey: "k", keepWarmMs: 600_000 }).keepWarmMs, 600_000);
        assert.equal(resolveOptions({ apiKey: "k", keepWarmMs: 10 * KEEP_WARM_MAX_MS }).keepWarmMs, KEEP_WARM_MAX_MS);
        assert.throws(() => resolveOptions({ apiKey: "k", keepWarmMs: -1 }), TypeError);
        process.env.REDU_KEEP_WARM_MS = "300000";
        assert.equal(resolveOptions({ apiKey: "k" }).keepWarmMs, 300_000);
        assert.equal(resolveOptions({ apiKey: "k", keepWarmMs: 0 }).keepWarmMs, 0);            // the option wins
        process.env.REDU_KEEP_WARM_MS = "soon";
        assert.equal(resolveOptions({ apiKey: "k" }).keepWarmMs, 0);
    } finally {
        if (saved === undefined) delete process.env.REDU_KEEP_WARM_MS; else process.env.REDU_KEEP_WARM_MS = saved;
    }
});

test("a warm-up comes before the connection's own idle close", () => {
    assert.ok(KEEP_WARM_EVERY_MS < API_IDLE_MS, `KEEP_WARM_EVERY_MS ${KEEP_WARM_EVERY_MS}, API_IDLE_MS ${API_IDLE_MS}`);
});

test("POSITIVE CONTROL: one warm-up after every quiet KEEP_WARM_EVERY_MS until the window ends; a request moves the next one; close stops it", () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    try {
        const c = new NodeClient();
        let warms = 0;
        (c as any).warm = () => { warms++; };
        c.keepWarm("https://api.example", "ua", 3 * KEEP_WARM_EVERY_MS);
        mock.timers.tick(KEEP_WARM_EVERY_MS - 1);
        assert.equal(warms, 0);
        mock.timers.tick(1);
        assert.equal(warms, 1);
        mock.timers.tick(KEEP_WARM_EVERY_MS);
        assert.equal(warms, 2);
        mock.timers.tick(KEEP_WARM_EVERY_MS);                         // the window's end: no more
        assert.equal(warms, 2);
        mock.timers.tick(5 * KEEP_WARM_EVERY_MS);
        assert.equal(warms, 2);
        // a request moves the next warm-up a full KEEP_WARM_EVERY_MS after it
        c.keepWarm("https://api.example", "ua", 10 * KEEP_WARM_EVERY_MS);
        mock.timers.tick(KEEP_WARM_EVERY_MS / 2);
        c.keepWarm("https://api.example", "ua", 10 * KEEP_WARM_EVERY_MS);
        mock.timers.tick(KEEP_WARM_EVERY_MS / 2);
        assert.equal(warms, 2);
        mock.timers.tick(KEEP_WARM_EVERY_MS / 2);
        assert.equal(warms, 3);
        c.close();
        mock.timers.tick(5 * KEEP_WARM_EVERY_MS);
        assert.equal(warms, 3);
    } finally {
        mock.timers.reset();
    }
});

test("0 or less keeps nothing warm", () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    try {
        const c = new NodeClient();
        let warms = 0;
        (c as any).warm = () => { warms++; };
        c.keepWarm("https://api.example", "ua", 0);
        mock.timers.tick(3 * KEEP_WARM_EVERY_MS);
        assert.equal(warms, 0);
    } finally {
        mock.timers.reset();
    }
});
