/**
 * Direct commands (src/direct.ts) and Node's own HTTP client (src/nodeHttp.ts), against the fake redu (fake-redu.ts) and
 * a fake of a sandbox's direct endpoint (below: a node:http server that answers POST /exec as the API
 * documents it). Each test names the behaviour it checks.
 */
import { test, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { FakeRedu } from "./fake-redu.js";
import { Redu, RedusError } from "../src/index.js";
import {
    DIRECT_CONNECT_TIMEOUT_MS, DIRECT_IDLE_MS, DIRECT_RETRY_FIRST_MS, DIRECT_RETRY_MAX_MS, DIRECT_STATE_ANSWER_MS, keepsEndpoint, parseDirect, resultOf,
    type DirectCommands,
} from "../src/direct.js";

/** A planted token: found anywhere but the endpoint's own requests, it leaked. */
const TOKEN = "dTok_PLANTED-x0123456789abcdefghijklmnopqrs";

interface DirectSeen { method: string; path: string; headers: IncomingMessage["headers"]; body: unknown; socket: Socket }

/** A sandbox's direct endpoint: POST /exec with the bearer token, answered by `respond` (a 200 result by default). */
class FakeEndpoint {
    server: Server | null = null;
    address = "";
    readonly seen: DirectSeen[] = [];
    readonly sockets = new Set<Socket>();
    /** How the next requests are answered, in order; when empty, a 200 with "direct: <command>". */
    readonly plan: Array<(req: IncomingMessage, res: ServerResponse, seen: DirectSeen) => void> = [];

    /** Listens on `port` (0: any free one; a port it listened on before: the same address again). */
    async start(port = 0): Promise<void> {
        this.server = createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (c: Buffer) => chunks.push(c));
            req.on("end", () => {
                let body: unknown;
                try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { body = undefined; }
                const s: DirectSeen = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body, socket: req.socket };
                this.seen.push(s);
                const step = this.plan.shift();
                if (step) return step(req, res, s);
                if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, { error: { code: "unauthorized", message: "this sandbox's token is required (Authorization: Bearer)" } });
                const b = body as { argv?: string[]; command?: string };
                send(res, 200, {
                    exit_code: 0, signal: null, stdout: `direct: ${b.argv ? b.argv.join(" ") : b.command}\n`, stderr: "",
                    stdout_truncated: false, stderr_truncated: false, duration_ms: 1.25, timings: { direct_total_ms: 1.4, shim_round_trip_ms: 0.9 },
                });
            });
        });
        this.server.on("connection", (s: Socket) => this.sockets.add(s));
        await new Promise<void>((r) => this.server!.listen(port, "127.0.0.1", r));
        this.address = `127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    }

    async stop(): Promise<void> {
        if (!this.server) return;
        this.server.closeAllConnections();
        await new Promise<void>((r) => this.server!.close(() => r()));
        this.server = null;
    }
}

function send(res: ServerResponse, status: number, json: unknown): void {
    const data = Buffer.from(JSON.stringify(json));
    res.writeHead(status, { "content-type": "application/json", "content-length": String(data.length) });
    res.end(data);
}

let fake: FakeRedu;
let endpoint: FakeEndpoint;
let redu: Redu;
const saved = { direct: process.env.REDU_DIRECT, warmup: process.env.REDU_WARMUP };

const client = (o: Record<string, unknown> = {}) =>
    new Redu({ baseUrl: fake.url, apiKey: "key-ok", pollIntervalMs: 5, requestTimeoutMs: 3000, ...o });

/** Every request the fake redu saw, headers and bodies, as one text. */
const apiSaw = () => JSON.stringify(fake.seen.map((r) => ({ m: r.method, p: r.path, h: r.headers, b: r.body, raw: r.raw.toString("utf8") })));
const apiExecs = () => fake.seen.filter((r) => r.method === "POST" && /\/exec$/.test(r.path));

async function refusal(p: Promise<unknown>): Promise<RedusError> {
    try {
        await p;
    } catch (e) {
        assert.ok(e instanceof RedusError, `expected a RedusError, got ${String(e)}`);
        return e;
    }
    assert.fail("expected a rejection");
}

beforeEach(async () => {
    delete process.env.REDU_DIRECT;
    delete process.env.REDU_WARMUP;
    fake = new FakeRedu();
    await fake.start();
    endpoint = new FakeEndpoint();
    await endpoint.start();
    fake.directFor = () => ({ address: endpoint.address, token: TOKEN });
    redu = client();
});
afterEach(async () => {
    redu.close();
    await fake.stop();
    await endpoint.stop();
    for (const [k, v] of [["REDU_DIRECT", saved.direct], ["REDU_WARMUP", saved.warmup]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
});

describe("direct commands", () => {
    test("POSITIVE CONTROL: a sandbox created with an endpoint takes its command there, with its token, and the API runs nothing", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        const out = await redu.sandboxes.exec(s.id, { argv: ["echo", "hi"], env: { A: "b" }, cwd: "/tmp", stdin: "x", timeout_ms: 5000 });
        assert.equal(endpoint.seen.length, 1);
        const r = endpoint.seen[0]!;
        assert.equal(r.method, "POST");
        assert.equal(r.path, "/exec");
        assert.equal(r.headers.authorization, `Bearer ${TOKEN}`);
        assert.equal(r.headers["content-type"], "application/json");
        assert.equal(r.headers["content-length"], String(Buffer.byteLength(JSON.stringify(r.body))));
        // the API's exec body, as the API is sent it
        assert.deepEqual(r.body, { argv: ["echo", "hi"], env: { A: "b" }, cwd: "/tmp", stdin: "x", timeout_ms: 5000 });
        // the API's result, field for field, and that it went straight
        assert.deepEqual(out, {
            exit_code: 0, signal: null, stdout: "direct: echo hi\n", stderr: "", stdout_truncated: false, stderr_truncated: false,
            duration_ms: 1.25, idempotency_key: "", attempts: 1, direct: true,
        });
        assert.equal(apiExecs().length, 0);
    });

    test("the token is never sent to the API, by the create, the commands or the delete, nor by a command that fell back", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        await redu.sandboxes.exec(s.id, { command: "true" });
        endpoint.plan.push((_q, res) => send(res, 409, { error: { code: "sandbox_suspended", message: "suspended" } }));
        await redu.sandboxes.exec(s.id, { command: "true" });            // to the API now
        await redu.sandboxes.get(s.id);
        await redu.sandboxes.delete(s.id);
        assert.equal(apiExecs().length, 1);
        assert.doesNotMatch(apiSaw(), new RegExp(TOKEN));
        // POSITIVE CONTROL: the planted token is what the endpoint was sent
        assert.ok(endpoint.seen.every((r) => r.headers.authorization === `Bearer ${TOKEN}`));
    });

    test("the created sandbox carries `direct`, typed, and NOT enumerable: JSON, a spread and inspection leave the token out", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        assert.deepEqual(s.direct, { address: endpoint.address, token: TOKEN });
        assert.doesNotMatch(JSON.stringify(s), new RegExp(TOKEN));
        assert.equal("direct" in { ...s }, false);
        assert.doesNotMatch((await import("node:util")).inspect(s), new RegExp(TOKEN));
        // a read never has it
        assert.equal((await redu.sandboxes.get(s.id)).direct, undefined);
    });

    test("a create answered with no endpoint: every command through the API, the endpoint never contacted", async () => {
        fake.directFor = null;
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        assert.equal(s.direct, undefined);
        const out = await redu.sandboxes.exec(s.id, { argv: ["true"] });
        assert.equal(out.direct, undefined);
        assert.match(out.idempotency_key, /^sdk-/);
        assert.equal(endpoint.seen.length, 0);
        assert.equal(apiExecs().length, 1);
    });

    test("an endpoint that does not parse (a host name, a short token) is dropped and never used", async () => {
        for (const bad of [{ address: `localhost:${endpoint.address.split(":")[1]}`, token: TOKEN }, { address: endpoint.address, token: "short" }]) {
            fake.directFor = () => bad;
            const s = await redu.sandboxes.create({ template: "ubuntu-node" });
            assert.equal(s.direct, undefined);
            assert.equal("direct" in s, false);
            await redu.sandboxes.exec(s.id, { argv: ["true"] });
        }
        assert.equal(endpoint.seen.length, 0);
        assert.equal(apiExecs().length, 2);
    });

    for (const [status, code] of [[409, "sandbox_paused"], [409, "sandbox_not_running"], [409, "sandbox_suspended"], [429, "busy"],
        [503, "sandbox_saved"], [500, "internal"], [502, "guest_error"]] as const) {
        test(`refused ${status} ${code}: nothing ran there, so the API runs it, and the sandbox's next command goes to the endpoint again`, async () => {
            const s = await redu.sandboxes.create({ template: "ubuntu-node" });
            endpoint.plan.push((_q, res) => send(res, status, { error: { code, message: "refused" } }));
            const out = await redu.sandboxes.exec(s.id, { argv: ["true"] });
            assert.equal(out.direct, undefined);
            assert.equal(out.stdout, "ran: true\n");                      // the fake API's answer
            assert.equal(apiExecs().length, 1);
            const next = await redu.sandboxes.exec(s.id, { argv: ["true"] });
            assert.equal(next.direct, true);                                // the endpoint kept
            assert.equal(endpoint.seen.length, 2);
            assert.equal(apiExecs().length, 1);
        });
    }

    for (const [status, code] of [[401, "unauthorized"], [404, "not_found"], [405, "method_not_allowed"], [413, "too_large"]] as const) {
        test(`refused ${status} ${code}: nothing ran there, so the API runs it, and the sandbox's next commands go to the API`, async () => {
            const s = await redu.sandboxes.create({ template: "ubuntu-node" });
            endpoint.plan.push((_q, res) => send(res, status, { error: { code, message: "refused" } }));
            const out = await redu.sandboxes.exec(s.id, { argv: ["true"] });
            assert.equal(out.direct, undefined);
            assert.equal(out.stdout, "ran: true\n");                      // the fake API's answer
            assert.equal(endpoint.seen.length, 1);
            assert.equal(apiExecs().length, 1);
            await redu.sandboxes.exec(s.id, { argv: ["true"] });
            assert.equal(endpoint.seen.length, 1);
            assert.equal(apiExecs().length, 2);
        });
    }

    test("400 invalid_request and 403 denied_by_rule are thrown as the API would answer them (ran no), and the endpoint stays in use", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        endpoint.plan.push((_q, res) => send(res, 400, { error: { code: "invalid_request", message: "timeout_ms must be an integer from 1 to 3600000" } }));
        const e400 = await refusal(redu.sandboxes.exec(s.id, { argv: ["true"] }));
        assert.deepEqual([e400.status, e400.code, e400.ran, e400.message], [400, "invalid_request", "no", "timeout_ms must be an integer from 1 to 3600000"]);
        endpoint.plan.push((_q, res) => send(res, 403, { error: { code: "denied_by_rule", message: "the sandbox's rules refuse this command" } }));
        const e403 = await refusal(redu.sandboxes.exec(s.id, { argv: ["true"] }));
        assert.deepEqual([e403.status, e403.code, e403.ran], [403, "denied_by_rule", "no"]);
        assert.doesNotMatch(JSON.stringify([e400, e403, e400.message, e403.message]), new RegExp(TOKEN));
        assert.equal(apiExecs().length, 0);
        assert.equal((await redu.sandboxes.exec(s.id, { argv: ["true"] })).direct, true);
    });

    test("no connection (nothing listens at the address): the API runs it", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        await endpoint.stop();
        const out = await redu.sandboxes.exec(s.id, { argv: ["true"] });
        assert.equal(out.direct, undefined);
        assert.equal(apiExecs().length, 1);
    });

    /** The client's direct commands, to read a sandbox's backoff. */
    const directOf = (c: Redu) => (c as unknown as { direct: DirectCommands }).direct;
    /** Date.now held at `t`, moved by the test; the real clock given back after `fn`. */
    async function onFakeClock(fn: (at: (t: number) => void, now: () => number) => Promise<void>): Promise<void> {
        const real = Date.now;
        let t = real();
        Date.now = () => t;
        try {
            await fn((to) => { t = to; }, () => t);
        } finally {
            Date.now = real;
        }
    }

    test("a connection that could not be made: THIS command goes to the API, and a later one directly again after the backoff", async () => {
        await onFakeClock(async (at, now) => {
            const s = await redu.sandboxes.create({ template: "ubuntu-node" });
            const port = Number(endpoint.address.split(":")[1]);
            await endpoint.stop();                                               // nothing listens: refused, nothing sent
            const t0 = now();
            const first = await redu.sandboxes.exec(s.id, { argv: ["true"] });
            assert.equal(first.direct, undefined);
            assert.equal(apiExecs().length, 1);
            assert.deepEqual(directOf(redu).backoffOf(s.id), { until: t0 + DIRECT_RETRY_FIRST_MS, waitMs: DIRECT_RETRY_FIRST_MS });
            await endpoint.start(port);                                          // the address answers again
            at(t0 + DIRECT_RETRY_FIRST_MS - 1);
            assert.equal((await redu.sandboxes.exec(s.id, { argv: ["true"] })).direct, undefined);
            assert.equal(endpoint.seen.length, 0);                               // nothing tried inside the backoff
            assert.equal(apiExecs().length, 2);
            at(t0 + DIRECT_RETRY_FIRST_MS);
            const again = await redu.sandboxes.exec(s.id, { argv: ["echo", "back"] });
            assert.equal(again.direct, true);
            assert.equal(again.stdout, "direct: echo back\n");
            assert.equal(endpoint.seen.length, 1);
            assert.equal(apiExecs().length, 2);
            assert.equal(directOf(redu).backoffOf(s.id), null);                 // reached: no backoff left
        });
    });

    test("the backoff doubles each time the connection fails again (1, 2, 4 s ... at most 30 s), and a command that reaches it resets it", async () => {
        await onFakeClock(async (at, now) => {
            const s = await redu.sandboxes.create({ template: "ubuntu-node" });
            const port = Number(endpoint.address.split(":")[1]);
            await endpoint.stop();
            const waits: number[] = [];
            await redu.sandboxes.exec(s.id, { argv: ["true"] });
            for (let i = 0; i < 7; i++) {
                const b = directOf(redu).backoffOf(s.id)!;
                waits.push(b.waitMs);
                at(b.until - 1);                                                 // inside it: nothing tried, nothing changes
                await redu.sandboxes.exec(s.id, { argv: ["true"] });
                assert.deepEqual(directOf(redu).backoffOf(s.id), b);
                at(b.until);                                                     // at its end: tried, and refused again
                await redu.sandboxes.exec(s.id, { argv: ["true"] });
                assert.equal(directOf(redu).backoffOf(s.id)!.until, now() + directOf(redu).backoffOf(s.id)!.waitMs);
            }
            waits.push(directOf(redu).backoffOf(s.id)!.waitMs);
            assert.deepEqual(waits, [1000, 2000, 4000, 8000, 16000, DIRECT_RETRY_MAX_MS, DIRECT_RETRY_MAX_MS, DIRECT_RETRY_MAX_MS]);
            assert.equal(endpoint.seen.length, 0);
            // the address answers again: the next try reaches it, and the backoff starts over at its first step
            await endpoint.start(port);
            at(directOf(redu).backoffOf(s.id)!.until);
            assert.equal((await redu.sandboxes.exec(s.id, { argv: ["true"] })).direct, true);
            assert.equal(directOf(redu).backoffOf(s.id), null);
            await endpoint.stop();
            redu.close();                                                        // its kept connection to the old server
            await redu.sandboxes.exec(s.id, { argv: ["true"] });
            assert.equal(directOf(redu).backoffOf(s.id)!.waitMs, DIRECT_RETRY_FIRST_MS);
            // every command still ran once, by one of the two paths
            assert.equal(apiExecs().length + endpoint.seen.length, 17);
        });
    });

    test(`no connection within ${DIRECT_CONNECT_TIMEOUT_MS} ms (an address that drops it): the API runs it, at once`, async () => {
        // TEST-NET-1 (RFC 5737): routed nowhere, so the connection is never made (or refused at once)
        fake.directFor = () => ({ address: "192.0.2.1:49983", token: TOKEN });
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        const t0 = Date.now();
        const out = await redu.sandboxes.exec(s.id, { argv: ["true"] });
        assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
        assert.equal(out.direct, undefined);
        assert.equal(apiExecs().length, 1);
    });

    test("a connection broken after the command was sent: thrown, ran unknown, and NEVER sent again to the API (no second run)", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        endpoint.plan.push((_q, _res, seen) => { seen.socket.destroy(); });
        const e = await refusal(redu.sandboxes.exec(s.id, { argv: ["touch", "/tmp/once"] }));
        assert.deepEqual([e.status, e.code, e.ran], [0, "network_error", "unknown"]);
        assert.match(e.hint ?? "", /check its effects/);
        assert.equal(endpoint.seen.length, 1);
        assert.equal(apiExecs().length, 0);
        // the sandbox's next command goes to the API
        await redu.sandboxes.exec(s.id, { argv: ["true"] });
        assert.equal(apiExecs().length, 1);
        assert.equal(endpoint.seen.length, 1);
    });

    test("a kept connection the endpoint closed as the request went out (reset before any answer): once more on a new connection", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        await redu.sandboxes.exec(s.id, { argv: ["true"] });             // opens the kept connection
        endpoint.plan.push((_q, _res, seen) => { seen.socket.destroy(); });
        const out = await redu.sandboxes.exec(s.id, { argv: ["echo", "again"] });
        assert.equal(out.direct, true);
        assert.equal(out.attempts, 2);
        assert.equal(out.stdout, "direct: echo again\n");
        assert.equal(endpoint.seen.length, 3);
        assert.notEqual(endpoint.seen[1]!.socket, endpoint.seen[2]!.socket);
        assert.equal(apiExecs().length, 0);
    });

    test("no answer within the command's timeout and the margin (cut at requestTimeoutMs here): thrown, ran unknown, no second run", async () => {
        const quick = client({ requestTimeoutMs: 300 });
        try {
            const s = await quick.sandboxes.create({ template: "ubuntu-node" });
            endpoint.plan.push(() => undefined);                          // never answers
            const e = await refusal(quick.sandboxes.exec(s.id, { argv: ["sleep", "100"] }));
            assert.deepEqual([e.code, e.ran], ["network_error", "unknown"]);
            assert.equal(apiExecs().length, 0);
        } finally {
            quick.close();
        }
    });

    test("commands to one sandbox share a kept connection", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        for (let i = 0; i < 5; i++) await redu.sandboxes.exec(s.id, { argv: ["true"] });
        assert.equal(endpoint.seen.length, 5);
        assert.equal(new Set(endpoint.seen.map((r) => r.socket)).size, 1);
        assert.equal(endpoint.sockets.size, 1);
    });

    test("delete() forgets the endpoint: no command to that id goes there again", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        await redu.sandboxes.delete(s.id);
        await refusal(redu.sandboxes.exec(s.id, { argv: ["true"] }));   // 404 from the API: it is gone
        assert.equal(endpoint.seen.length, 0);
        assert.equal(apiExecs().length, 1);
    });

    test("an idempotencyKey of the caller's goes to the API, the only place a key is kept", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        const out = await redu.sandboxes.exec(s.id, { argv: ["true"] }, { idempotencyKey: "mine-1" });
        assert.equal(out.idempotency_key, "mine-1");
        assert.equal(endpoint.seen.length, 0);
    });

    test("off with the option direct: false, and with REDU_DIRECT=0: every command through the API", async () => {
        const off = client({ direct: false });
        try {
            const s = await off.sandboxes.create({ template: "ubuntu-node" });
            assert.deepEqual(s.direct, { address: endpoint.address, token: TOKEN });   // still on the sandbox, by name
            await off.sandboxes.exec(s.id, { argv: ["true"] });
        } finally {
            off.close();
        }
        for (const v of ["0", "false", "OFF", "no"]) {
            process.env.REDU_DIRECT = v;
            const envOff = client();
            try {
                const s = await envOff.sandboxes.create({ template: "ubuntu-node" });
                await envOff.sandboxes.exec(s.id, { argv: ["true"] });
            } finally {
                envOff.close();
            }
        }
        assert.equal(endpoint.seen.length, 0);
        assert.equal(apiExecs().length, 5);
        process.env.REDU_DIRECT = "1";
        const on = client();
        try {
            const s = await on.sandboxes.create({ template: "ubuntu-node" });
            assert.equal((await on.sandboxes.exec(s.id, { argv: ["true"] })).direct, true);
        } finally {
            on.close();
        }
        assert.throws(() => client({ direct: "yes" }), /direct must be true or false/);
    });

    test("the result is read as the API reads it: outputs cut at 64 KiB on a character, a signal only as a number", () => {
        const big = "é".repeat(40 * 1024);                                 // 80 KiB of UTF-8
        const r = resultOf({ exit_code: 1.9, signal: "SIGKILL", stdout: big, stderr: "e", stdout_truncated: false, stderr_truncated: true, duration_ms: "7" })!;
        assert.equal(new TextEncoder().encode(r.stdout).length, 64 * 1024);
        assert.ok(r.stdout.endsWith("é"));
        assert.deepEqual([r.exit_code, r.signal, r.stdout_truncated, r.stderr_truncated, r.duration_ms], [1, null, true, true, null]);
        assert.equal(resultOf({ exit_code: null, signal: 9, stdout: "", stderr: "" })!.signal, 9);
        assert.equal(resultOf({ stdout: "" }), null);
        assert.equal(resultOf([]), null);
    });

    test("parseDirect: an IPv4 literal and its port, plain decimal, and a url-safe token of 32 to 256 characters", () => {
        assert.deepEqual(parseDirect({ address: "10.1.1.23:49983", token: TOKEN, host: "x" }), { address: "10.1.1.23:49983", token: TOKEN });
        for (const bad of [null, "x", [], { address: "10.1.1.23:49983" }, { address: "010.1.1.23:49983", token: TOKEN },
            { address: "10.1.1.256:1", token: TOKEN }, { address: "10.1.1.23:0", token: TOKEN }, { address: "10.1.1.23:65536", token: TOKEN },
            { address: "evil.example:80", token: TOKEN }, { address: "[::1]:80", token: TOKEN }, { address: "10.1.1.23:49983", token: "a".repeat(31) },
            { address: "10.1.1.23:49983", token: `${TOKEN}/` }]) {
            assert.equal(parseDirect(bad), null, JSON.stringify(bad));
        }
    });
});

describe("direct pause and resume (redu, 5 Dec 2026)", () => {
    const ALL = () => ({ address: endpoint.address, token: TOKEN, ops: ["exec", "pause", "resume"] });
    const apiStates = () => fake.seen.filter((r) => r.method === "POST" && /\/(pause|resume)$/.test(r.path));
    const answerState = (state: "paused" | "running", already = false) => (_q: IncomingMessage, res: ServerResponse) =>
        send(res, 200, { state, already, direct_n: 7, timings: { direct_total_ms: 1.1 } });

    test("POSITIVE CONTROL: a token with pause and resume: both go to the endpoint, with the token and no body; the API's result shape, via direct", async () => {
        fake.directFor = ALL;
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        endpoint.plan.push(answerState("paused"), answerState("running"));
        const p = await redu.sandboxes.pause(s.id);
        assert.deepEqual(p, { id: s.id, action: "pause", status: "paused", expires_at: s.expires_at, via: "direct" });
        const r = await redu.sandboxes.resume(s.id);
        assert.deepEqual(r, { id: s.id, action: "resume", status: "running", expires_at: s.expires_at, via: "direct" });
        assert.deepEqual(endpoint.seen.map((x) => [x.method, x.path, x.headers.authorization, x.headers["content-length"], x.body]),
            [["POST", "/pause", `Bearer ${TOKEN}`, "0", undefined], ["POST", "/resume", `Bearer ${TOKEN}`, "0", undefined]]);
        assert.equal(apiStates().length, 0);
        assert.doesNotMatch(apiSaw(), new RegExp(TOKEN));
        // the create's ops are on the sandbox, not enumerable like the rest of direct
        assert.deepEqual((s as any).direct.ops, ["exec", "pause", "resume"]);
    });

    test("already: as the endpoint says it", async () => {
        fake.directFor = ALL;
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        endpoint.plan.push(answerState("paused", true));
        const p = await redu.sandboxes.pause(s.id);
        assert.equal(p.already, true);
    });

    test("no ops (commands only), or only one of them: the other goes to the API, the endpoint never asked", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });           // { address, token } only
        await redu.sandboxes.pause(s.id);
        assert.equal(endpoint.seen.length, 0);
        assert.equal(apiStates().length, 1);
        fake.directFor = () => ({ address: endpoint.address, token: TOKEN, ops: ["exec", "pause"] });
        const t = await redu.sandboxes.create({ template: "ubuntu-node" });
        endpoint.plan.push(answerState("paused"));
        assert.equal((await redu.sandboxes.pause(t.id)).via, "direct");
        assert.equal((await redu.sandboxes.resume(t.id)).via, undefined);
        assert.deepEqual(endpoint.seen.map((x) => x.path), ["/pause"]);
    });

    for (const [status, code] of [[403, "no_lease"], [403, "op_not_allowed"], [409, "pause_not_direct"], [409, "sandbox_suspended"], [409, "sandbox_busy"],
        [429, "rate_limited"], [503, "sandbox_saved"], [500, "internal"]] as const) {
        test(`${status} ${code}: the same call to the API, and the endpoint kept (the next pause and command go to it)`, async () => {
            fake.directFor = ALL;
            const s = await redu.sandboxes.create({ template: "ubuntu-node" });
            endpoint.plan.push((_q, res) => send(res, status, { error: { code, message: "refused" } }));
            const r = await redu.sandboxes.resume(s.id);
            assert.equal(r.via, undefined);
            assert.equal(apiStates().length, 1);
            endpoint.plan.push(answerState("paused"));
            assert.equal((await redu.sandboxes.pause(s.id)).via, "direct");
            assert.equal((await redu.sandboxes.exec(s.id, { argv: ["true"] })).direct, true);
        });
    }

    test("401: to the API, and the endpoint retired for everything", async () => {
        fake.directFor = ALL;
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        endpoint.plan.push((_q, res) => send(res, 401, { error: { code: "unauthorized", message: "revoked" } }));
        await redu.sandboxes.pause(s.id);
        await redu.sandboxes.resume(s.id);
        await redu.sandboxes.exec(s.id, { argv: ["true"] });
        assert.equal(endpoint.seen.length, 1);
        assert.equal(apiStates().length, 2);
        assert.equal(apiExecs().length, 1);
    });

    test("404 (an endpoint from before pause and resume): to the API, pause and resume off for that sandbox, its commands still direct", async () => {
        fake.directFor = ALL;
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        endpoint.plan.push((_q, res) => send(res, 404, { error: { code: "not_found", message: "no such path" } }));
        await redu.sandboxes.pause(s.id);
        await redu.sandboxes.resume(s.id);
        const out = await redu.sandboxes.exec(s.id, { argv: ["true"] });
        assert.equal(out.direct, true);
        assert.deepEqual(endpoint.seen.map((x) => x.path), ["/pause", "/exec"]);
        assert.equal(apiStates().length, 2);
    });

    test("a 200 that is not the asked state, or not JSON: to the API", async () => {
        fake.directFor = ALL;
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        endpoint.plan.push(answerState("running"), (_q, res) => { res.writeHead(200, { "content-length": "3" }); res.end("abc"); });
        assert.equal((await redu.sandboxes.pause(s.id)).via, undefined);
        assert.equal((await redu.sandboxes.pause(s.id)).via, undefined);
        assert.equal(apiStates().length, 2);
    });

    test("no connection: to the API, at once", async () => {
        fake.directFor = ALL;
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        await endpoint.stop();
        const t0 = Date.now();
        assert.equal((await redu.sandboxes.pause(s.id)).via, undefined);
        assert.ok(Date.now() - t0 < 2_000);
        assert.equal(apiStates().length, 1);
    });

    test(`no answer within ${DIRECT_STATE_ANSWER_MS} ms, or a connection broken after the request went out: to the API (safe to repeat)`, async () => {
        fake.directFor = ALL;
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        endpoint.plan.push(() => undefined);                                        // never answers
        const t0 = Date.now();
        assert.equal((await redu.sandboxes.pause(s.id)).via, undefined);
        const took = Date.now() - t0;
        assert.ok(took >= DIRECT_STATE_ANSWER_MS - 50 && took < DIRECT_STATE_ANSWER_MS + 1_500, `took ${took} ms`);
        endpoint.plan.push((q) => q.socket.destroy());
        assert.equal((await redu.sandboxes.resume(s.id)).via, undefined);
        assert.equal(apiStates().length, 2);
    });

    test("expires_at as the client last saw it: the create's, then an extend's", async () => {
        fake.directFor = ALL;
        const s = await redu.sandboxes.create({ template: "ubuntu-node", timeout_s: 600 });
        const e = await redu.sandboxes.extend(s.id, 3600);
        assert.notEqual(e.expires_at, s.expires_at);
        endpoint.plan.push(answerState("paused"));
        assert.equal((await redu.sandboxes.pause(s.id)).expires_at, e.expires_at);
    });

    test("off with direct: false: every pause and resume through the API", async () => {
        fake.directFor = ALL;
        redu.close();
        redu = client({ direct: false });
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        await redu.sandboxes.pause(s.id);
        assert.equal(endpoint.seen.length, 0);
        assert.equal(apiStates().length, 1);
    });

    test("parseDirect: ops kept as known names (exec always), unknown ones dropped, none: commands only", () => {
        const base = { address: "10.1.1.23:49983", token: TOKEN };
        assert.deepEqual(parseDirect({ ...base, ops: ["exec", "pause", "resume"] }), { ...base, ops: ["exec", "pause", "resume"] });
        assert.deepEqual(parseDirect({ ...base, ops: ["resume", "delete"] }), { ...base, ops: ["exec", "resume"] });
        assert.deepEqual(parseDirect({ ...base, ops: ["exec"] }), base);
        assert.deepEqual(parseDirect({ ...base, ops: "pause" }), base);
        assert.deepEqual(parseDirect(base), base);
    });

    test("which answers keep the endpoint for commands: 409, 429 and 5xx; never 401 or anything unexpected", () => {
        for (const s of [409, 429, 500, 502, 503, 504, 599]) assert.equal(keepsEndpoint(s), true, String(s));
        for (const s of [401, 404, 405, 411, 413, 431, 200, 400, 403]) assert.equal(keepsEndpoint(s), false, String(s));
    });

    test("kept connections closed after 25 s idle, under the endpoint's 30 s; a connection within 300 ms, an answer within 2 s", () => {
        assert.equal(DIRECT_IDLE_MS, 25_000);
        assert.ok(DIRECT_IDLE_MS < 30_000);
        assert.equal(DIRECT_CONNECT_TIMEOUT_MS, 300);
        assert.equal(DIRECT_STATE_ANSWER_MS, 2_000);
    });
});

describe("Node's own HTTP client for the API", () => {
    /** A fake redu of the test's own, with its connections counted from the start (no other client has reached it). */
    async function counted(): Promise<{ api: FakeRedu; connections: () => number }> {
        const api = new FakeRedu();
        await api.start();
        let n = 0;
        (api as unknown as { server: Server }).server.on("connection", () => { n++; });
        return { api, connections: () => n };
    }
    const on = (api: FakeRedu, o: Record<string, unknown> = {}) =>
        new Redu({ baseUrl: api.url, apiKey: "key-ok", pollIntervalMs: 5, requestTimeoutMs: 3000, ...o });

    test("the client opens its API connection when it is made (GET /health, no credential), and its requests then share it", async () => {
        const { api, connections } = await counted();
        const c = on(api);
        try {
            await new Promise((r) => setTimeout(r, 100));
            assert.equal(api.health, 1);
            assert.equal(connections(), 1);
            const s = await c.sandboxes.create({ template: "ubuntu-node" });
            await c.sandboxes.get(s.id);
            await c.sandboxes.list();
            await c.sandboxes.exec(s.id, { argv: ["true"] }, { idempotencyKey: "k-1" });
            assert.equal(connections(), 1, "one connection: the warm-up's, kept");
            // the warm-up carried no credential
            assert.ok(api.seen.every((r) => r.path !== "/health"));
        } finally {
            c.close();
            await api.stop();
        }
    });

    test("the first request waits for the warm-up's connection instead of opening a second one", async () => {
        const { api, connections } = await counted();
        const c = on(api);
        try {
            await c.sandboxes.list();                                       // sent at once, while the warm-up runs
            assert.equal(api.health, 1);
            assert.equal(connections(), 1);
        } finally {
            c.close();
            await api.stop();
        }
    });

    test("no warm-up with warmup: false, REDU_WARMUP=0, or a fetch of the caller's (which then carries every request)", async () => {
        const { api, connections } = await counted();
        const a = on(api, { warmup: false });
        process.env.REDU_WARMUP = "0";
        const b = on(api);
        delete process.env.REDU_WARMUP;
        let fetched = 0;
        const viaFetch = on(api, { fetch: async (u: string, i: any) => { fetched++; return fetch(u, i); } });
        try {
            await new Promise((r) => setTimeout(r, 100));
            assert.equal(api.health, 0);
            assert.equal(connections(), 0);
            await viaFetch.sandboxes.list();
            assert.equal(fetched, 1);
        } finally {
            a.close(); b.close(); viaFetch.close();
            await api.stop();
        }
    });

    test("a request's body goes with its Content-Length (never chunked), and a bodyless one with neither", async () => {
        await redu.sandboxes.create({ template: "ubuntu-node" });
        const post = fake.seen.find((r) => r.method === "POST")!;
        assert.equal(post.headers["content-length"], String(post.raw.length));
        assert.equal(post.headers["transfer-encoding"], undefined);
        await redu.sandboxes.list();
        const get = fake.seen.at(-1)!;
        assert.equal(get.headers["content-length"], undefined);
        assert.equal(get.headers["content-type"], undefined);
    });

    test("a redirect to the same host is followed; one to another host is not, so the key never goes there", async () => {
        fake.inject({ method: "GET", path: /^\/v1\/sandboxes$/, respond: { status: 307, headers: { location: `${fake.url}/v1/sandboxes?after=redirect` } } });
        assert.deepEqual(await redu.sandboxes.list(), []);
        assert.deepEqual(fake.seen.filter((r) => r.path === "/v1/sandboxes").map((r) => r.query.get("after")), [null, "redirect"]);
        const other = new FakeEndpoint();
        await other.start();
        try {
            const port = other.address.split(":")[1];
            fake.inject({ method: "GET", path: /^\/v1\/sandboxes$/, respond: { status: 302, headers: { location: `http://localhost:${port}/steal` } } });
            await refusal(redu.sandboxes.list());
            assert.equal(other.seen.length, 0);
        } finally {
            await other.stop();
        }
    });
});
