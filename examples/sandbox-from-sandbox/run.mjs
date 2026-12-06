// Start speed, sandbox to sandbox: this program starts sandbox A; A starts sandbox B N times through this SDK and
// times each start (inner.mjs). Then it prints every start and the medians, and deletes everything it made.
//
//   npm run build && REDU_API_KEY=... node examples/sandbox-from-sandbox/run.mjs
//
//   REDU_API_KEY   a key with sandbox:* (or REDU_KEY_FILE: a file that holds it). It goes into A as a SECRET bound to the
//                  API's host: programs in A see a placeholder, and the platform puts the key into A's requests to that
//                  host on the way out.
//   N              starts to time (default 10, at most 50)
//   NETWORK_ID     one of your private networks (GET /v1/private_networks): A and every B are put on it
//   TEMPLATE       default ubuntu-node (it has Node, which runs inner.mjs)
//   LOCAL=1        also time N starts from this machine, for comparison
//   REDU_API_BASE  default https://api.redu.cloud
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Redu } from "../../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const BASE = (process.env.REDU_API_BASE || "https://api.redu.cloud").replace(/\/+$/, "");
const KEY = (process.env.REDU_API_KEY || (process.env.REDU_KEY_FILE ? readFileSync(process.env.REDU_KEY_FILE, "utf8") : "")).trim();
if (!KEY) {
    console.error("Set REDU_API_KEY (or REDU_KEY_FILE) to a key with sandbox:*.");
    process.exit(2);
}
const N = Math.max(1, Math.min(50, Number(process.env.N || 10)));
const TEMPLATE = process.env.TEMPLATE || "ubuntu-node";
const NETWORK_ID = process.env.NETWORK_ID || "";
const SDK_DIR = join(here, "..", "..", "dist");

const redu = new Redu({ apiKey: KEY, baseUrl: BASE });
const network = NETWORK_ID ? { network_id: NETWORK_ID } : {};
const now = () => performance.now();
const ms = (x) => `${Math.round(x)} ms`;
const round = (x) => Math.round(x * 10) / 10;

function stats(xs) {
    const a = xs.filter(Number.isFinite).sort((p, q) => p - q);
    if (!a.length) return null;
    const at = (p) => a[Math.min(a.length - 1, Math.round(p * (a.length - 1)))];
    return { median: at(0.5), p90: at(0.9), min: a[0], max: a[a.length - 1] };
}

function table(title, rtt, runs) {
    console.log(`\n${title}`);
    console.log(`  round trip to the API (kept connection): ${ms(stats(rtt)?.median ?? NaN)}`);
    runs.forEach((r, i) => console.log(`  start ${String(i + 1).padStart(2)}: ${ms(r.start_ms).padStart(7)}  (create ${ms(r.create_ms)}, first command ${ms(r.first_command_ms)}${r.direct ? ", direct" : ""})`));
    for (const [name, key] of [["start", "start_ms"], ["create", "create_ms"], ["first command", "first_command_ms"]]) {
        const s = stats(runs.map((r) => r[key]));
        console.log(`  ${name.padEnd(13)} median ${ms(s.median).padStart(7)}   p90 ${ms(s.p90).padStart(7)}   fastest ${ms(s.min)}`);
    }
}

// The same N starts from this machine (LOCAL=1), for comparison.
async function local() {
    const rtt = [];
    for (let i = 0; i < 6; i++) {
        const t = now();
        await (await fetch(`${BASE}/health`)).arrayBuffer();
        rtt.push(now() - t);
    }
    const runs = [];
    for (let i = 0; i < N; i++) {
        const t0 = now();
        const b = await redu.sandboxes.create({ template: TEMPLATE, timeout_s: 300, name: `start-speed-local-${i}`, ...network });
        const t1 = now();
        try {
            const r = await redu.sandboxes.exec(b.id, { argv: ["true"] });
            const t2 = now();
            runs.push({ create_ms: round(t1 - t0), first_command_ms: round(t2 - t1), start_ms: round(t2 - t0), exit_code: r.exit_code });
        } finally {
            await redu.sandboxes.delete(b.id);
        }
    }
    return { rtt_ms: rtt.slice(1), runs };
}

console.log(`Starting sandbox A (${TEMPLATE}${NETWORK_ID ? ` on network ${NETWORK_ID}` : ""}) ...`);
const tA = now();
const a = await redu.sandboxes.create({
    template: TEMPLATE, timeout_s: 900, name: "start-speed-a", ...network,
    secrets: [{ name: "REDU_API_KEY", value: KEY, hosts: [new URL(BASE).hostname] }],
});
console.log(`  A (${a.id}) is running, ${ms(now() - tA)} from here.`);

let failed = false;
try {
    // the SDK as built (no dependencies) and the program that times the starts, written into A
    for (const f of readdirSync(SDK_DIR).filter((f) => f.endsWith(".js"))) {
        await redu.sandboxes.writeFile(a.id, `/tmp/start-speed/sdk/${f}`, readFileSync(join(SDK_DIR, f)));
    }
    await redu.sandboxes.writeFile(a.id, "/tmp/start-speed/inner.mjs", readFileSync(join(here, "inner.mjs")));
    console.log(`A starts sandbox B ${N} times${NETWORK_ID ? " on the same network" : ""} ...`);
    // a background command: N starts can outlast one command's 30 s
    const cmd = await redu.sandboxes.startCommand(a.id, {
        argv: ["node", "/tmp/start-speed/inner.mjs"], cwd: "/tmp/start-speed", timeout_ms: 600_000,
        env: { N: String(N), TEMPLATE, REDU_API_BASE: BASE, ...(NETWORK_ID ? { NETWORK_ID } : {}) },
    });
    const end = await redu.sandboxes.waitForCommand(a.id, cmd.id);
    const line = end.stdout.trim().split("\n").filter((l) => l.startsWith("{")).pop();
    if (end.command.exit_code !== 0 || !line) {
        failed = true;
        console.error(`inner.mjs ended with ${end.command.exit_code ?? end.command.signal ?? end.command.status}:\n${end.stderr || end.stdout}`);
    } else {
        const inside = JSON.parse(line);
        table(`From sandbox A, ${N} starts of sandbox B${NETWORK_ID ? " on the same private network" : ""}:`, inside.rtt_ms, inside.runs);
    }
    if (process.env.LOCAL === "1") {
        const mine = await local();
        table(`From this machine, ${N} starts:`, mine.rtt_ms, mine.runs);
    }
} finally {
    await redu.sandboxes.delete(a.id).catch((e) => console.error(`A was not deleted: ${e?.message ?? e}`));
}
process.exit(failed ? 1 : 0);
