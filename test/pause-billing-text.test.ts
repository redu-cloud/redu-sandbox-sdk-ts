/**
 * What this client says a paused or suspended sandbox costs (4 Dec 2026): storage only, its memory at the storage rate,
 * never CPU or memory by the hour, as the platform bills it. Its pause() said a paused sandbox is billed for its memory as while it runs, and three other
 * places said the same or that a suspend has no memory charge. And what it says of the direct endpoint's idle limit: the
 * endpoint closes a connection idle for 30 s (its comment said 120).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname ?? new URL(".", import.meta.url).pathname, "..", "..");
const read = (file: string) => readFileSync(resolve(ROOT, file), "utf8");
const FILES = ["README.md", "docs/reference.md", "src/sandboxes.ts", "src/types.ts", "src/direct.ts", "src/index.ts"];
/** The words that said a paused or suspended sandbox is billed for its memory, or not at all for it. */
const WRONG = [/billed for (its|that) memory/i, /billed for memory/i, /no memory charge/i, /not billed for memory/i, /closes one after 120 s/];
/** A doc comment's text on one line. */
const flat = (text: string) => text.replace(/\n\s*\*\s?/g, " ").replace(/\s+/g, " ");

test("no text says a paused or suspended sandbox is billed for its memory, or carries no charge for it", () => {
    for (const file of FILES) for (const wrong of WRONG) assert.doesNotMatch(read(file), wrong, `${file}: ${wrong}`);
});

test("the patterns find the old texts (known positives, so a pattern that matches nothing cannot pass)", () => {
    assert.match("it is billed for its memory as while it runs, never for CPU", WRONG[0]);
    assert.match("CPUs stop, memory kept: billed for memory, never CPU; no commands", WRONG[1]);
    assert.match("memory and disk saved, memory freed: no memory charge", WRONG[2]);
    assert.match("its memory freed, so it is not billed for memory while suspended", WRONG[3]);
    assert.match("(the endpoint closes one after 120 s)", WRONG[4]);
});

test("pause() and suspend() say storage only, at the storage rate, never CPU or memory by the hour", () => {
    const source = read("src/sandboxes.ts");
    for (const action of ["pause", "suspend"]) {
        const from = source.indexOf(`POST /v1/sandboxes/{id}/${action}:`);
        assert.ok(from > 0, `${action}()'s doc is found`);
        const doc = flat(source.slice(from, source.indexOf("*/", from)));
        assert.match(doc, /costs storage only/, action);
        assert.match(doc, /its memory at the storage rate/, action);
        assert.match(doc, /never CPU or memory by the hour/, action);
    }
});

test("the direct endpoint's idle limit is stated as it is: 30 s", () => {
    assert.match(flat(read("src/direct.ts")), /closes a connection idle for 30 s/);
});

test("a pause made at the sandbox's endpoint is said to read running in get(), list() and the console (the reference and pause())", () => {
    const readme = flat(read("docs/reference.md"));
    assert.match(readme, /It still reads `running` in `get\(\)`, `list\(\)` and the console/);
    assert.match(flat(read("src/sandboxes.ts")), /the sandbox still reads `running` in get\(\) and list\(\) until it is resumed or paused through the API/);
});
