#!/usr/bin/env node
/**
 * A live check of the client against the real redu API. It runs only when REDU_API_KEY is set (a key granted
 * sandbox:* on an account sandboxes are open to), and does nothing otherwise. It creates ONE sandbox, runs two commands
 * in it, and deletes it (in a finally, so a failed step still deletes it).
 *
 *   REDU_API_KEY=...            required
 *   REDU_API_BASE               default https://console.redu.cloud
 *   REDU_LIVE_TEMPLATE          default ubuntu-node
 *   REDU_LIVE_PUBLIC=1          also make it public and give port 8000 a public name, then remove it
 *   REDU_LIVE_MAX_SPEND=0.50    also send max_spend (only on an API version with spend caps)
 *
 * Run: npm run live
 */
import { Redu, RedusError } from "../dist/index.js";

if (!process.env.REDU_API_KEY) {
    console.log("REDU_API_KEY is not set: the live check is skipped.");
    process.exit(0);
}

const redu = new Redu({ requestTimeoutMs: 120_000, pollIntervalMs: 5_000 });
const template = process.env.REDU_LIVE_TEMPLATE || "ubuntu-node";
const wantPublic = process.env.REDU_LIVE_PUBLIC === "1";
const maxSpend = process.env.REDU_LIVE_MAX_SPEND ? Number(process.env.REDU_LIVE_MAX_SPEND) : undefined;
const step = (s) => console.log(`[live] ${s}`);
const t0 = Date.now();
const took = () => `${((Date.now() - t0) / 1000).toFixed(1)} s`;

let sandbox = null;
let failed = false;
try {
    step(`base ${redu.baseUrl}`);
    if (!(await redu.sandboxesEnabled())) {
        console.log("[live] sandboxes are not on for this key's account (GET /v1/capabilities): nothing to check.");
        process.exit(1);
    }
    const templates = await redu.sandboxes.templates();
    step(`templates: ${templates.map((t) => `${t.name} (${t.vcpus} vCPU, ${t.memory_mb} MB)`).join(", ")}`);

    sandbox = await redu.sandboxes.create({
        template, name: `sdk-live-${Date.now()}`, timeout_s: 600,
        ...(wantPublic ? { public: true } : {}),
        ...(maxSpend !== undefined ? { max_spend: maxSpend } : {}),
    });
    step(`created ${sandbox.id} (${sandbox.status}) after ${took()}`);

    const v = await redu.sandboxes.exec(sandbox.id, { argv: ["node", "-v"] });
    step(`node -v: exit ${v.exit_code}, ${v.stdout.trim()} (${v.attempts} request(s), key ${v.idempotency_key})`);
    const sh = await redu.sandboxes.exec(sandbox.id, { command: "echo hello from $(uname -s)" });
    step(`shell: exit ${sh.exit_code}, ${sh.stdout.trim()}`);
    if (sh.exit_code !== 0 || !sh.stdout.includes("hello")) throw new Error("the shell command did not print what it should");

    if (wantPublic) {
        // A name forwards to 0.0.0.0:<port> in the sandbox, so the server listens there and outlives the command.
        await redu.sandboxes.exec(sandbox.id, {
            command: "nohup node -e \"require('http').createServer((q, s) => s.end('ok')).listen(8000, '0.0.0.0')\" > /tmp/http.log 2>&1 &",
        });
        const name = await redu.sandboxes.addPublicName(sandbox.id, { port: 8000 });
        step(`public name ${name.url} (id ${name.id}) after ${took()}`);
        await redu.sandboxes.removePublicName(sandbox.id, name.id);
        step("public name removed");
    }

    const got = await redu.sandboxes.get(sandbox.id);
    step(`get: ${got.status}${got.spend !== undefined ? `, spend ${got.spend}` : ""}${got.max_spend != null ? `, max_spend ${got.max_spend}` : ""}`);
} catch (e) {
    failed = true;
    console.error("[live] FAILED:", e instanceof RedusError ? JSON.stringify(e.toJSON()) : e);
} finally {
    if (sandbox) {
        try {
            await redu.sandboxes.delete(sandbox.id);
            step(`deleted ${sandbox.id} after ${took()}`);
            try {
                await redu.sandboxes.get(sandbox.id);
                console.error("[live] the sandbox is still listed after its delete");
                failed = true;
            } catch (e) {
                if (!(e instanceof RedusError && e.code === "sandbox_not_found")) throw e;
                step("gone: get answers sandbox_not_found");
            }
        } catch (e) {
            failed = true;
            console.error(`[live] DELETE FAILED for ${sandbox.id}: delete it in the console.`, e instanceof RedusError ? JSON.stringify(e.toJSON()) : e);
        }
    }
}
process.exit(failed ? 1 : 0);
