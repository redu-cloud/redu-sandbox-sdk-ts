// Runs INSIDE sandbox A (run.mjs writes it there with the SDK next to it): A starts sandbox B N times through the SDK
// and times each start, as an agent running in a redu sandbox would start one. Prints one JSON line.
//
//   start = from A sending the create request to the answer of the first command in B (argv ["true"])
//   create = the create alone; first command = the command alone
//
// REDU_API_KEY in A's environment is the placeholder of a secret bound to the API's host: the platform puts the key into
// A's requests to that host on the way out, so the key itself is never inside A.
import { Redu } from "./sdk/index.js";

const BASE = (process.env.REDU_API_BASE || "https://api.redu.cloud").replace(/\/+$/, "");
const N = Math.max(1, Number(process.env.N || 10));
const TEMPLATE = process.env.TEMPLATE || "ubuntu-node";
const NETWORK_ID = process.env.NETWORK_ID || "";

const redu = new Redu({ baseUrl: BASE });
const now = () => performance.now();
const round = (x) => Math.round(x * 10) / 10;

// The round trip from A to the API with nothing behind it, on a kept connection (the first request opens it).
const rtt = [];
for (let i = 0; i < 6; i++) {
    const t = now();
    await (await fetch(`${BASE}/health`)).arrayBuffer();
    rtt.push(now() - t);
}

const runs = [];
for (let i = 0; i < N; i++) {
    const t0 = now();
    const b = await redu.sandboxes.create({
        template: TEMPLATE, timeout_s: 300, name: `start-speed-b-${i}`, ...(NETWORK_ID ? { network_id: NETWORK_ID } : {}),
    });
    const t1 = now();
    try {
        const r = await redu.sandboxes.exec(b.id, { argv: ["true"] });
        const t2 = now();
        // direct: the command went straight to B's own endpoint (direct commands), not through the API
        runs.push({ create_ms: round(t1 - t0), first_command_ms: round(t2 - t1), start_ms: round(t2 - t0), exit_code: r.exit_code, direct: r.direct === true });
    } finally {
        await redu.sandboxes.delete(b.id);
    }
}

console.log(JSON.stringify({ rtt_ms: rtt.slice(1).map(round), runs }));
