/**
 * No em dash or en dash in any file of this repo (the rule of every redu repo).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname ?? new URL(".", import.meta.url).pathname, "..", "..");
const SKIP = new Set(["node_modules", "dist", "build", ".git"]);
/** En dash (U+2013) and em dash (U+2014), built from their code points so that this file holds neither. */
const DASH = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`);

function files(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
        if (SKIP.has(name)) return [];
        const p = join(dir, name);
        return statSync(p).isDirectory() ? files(p) : [p];
    });
}

test("no em dash or en dash in the repo's own files", () => {
    const found = files(ROOT)
        .filter((p) => /\.(ts|mjs|js|json|md|yml)$/.test(p) || p.endsWith(".gitignore"))
        .filter((p) => DASH.test(readFileSync(p, "utf8")));
    assert.deepEqual(found, []);
});

test("the check finds a dash (a known positive, so a pattern that matches nothing cannot pass)", () => {
    assert.ok(DASH.test(`a ${String.fromCharCode(0x2014)} b`));
    assert.ok(files(ROOT).some((p) => p.endsWith("README.md")));
    assert.ok(files(ROOT).some((p) => p.endsWith("test.yml")), "the CI workflow is among the files checked");
});
