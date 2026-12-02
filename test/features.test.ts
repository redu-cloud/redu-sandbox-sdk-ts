/**
 * The routes of the API of 20 Nov 2026, against the fake redu: the web terminal, extend, pause, suspend and resume,
 * files, and background commands.
 */
import { test, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { FakeRedu, ANSWERS } from "./fake-redu.js";
import { Redu, RedusError, FILE_WRITE_MAX_BYTES, requestKindOf, REQUEST_LIMIT_MS } from "../src/index.js";
import type { CommandOutput, FileRange, PendingTerminal, Terminal } from "../src/index.js";

let fake: FakeRedu;
let redu: Redu;

const client = (o: Record<string, unknown> = {}) =>
    new Redu({ baseUrl: fake.url, apiKey: "key-ok", pollIntervalMs: 5, requestTimeoutMs: 3000, ...o });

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
    fake = new FakeRedu();
    await fake.start();
    redu = client();
});
afterEach(async () => {
    await fake.stop();
});

describe("request kinds of the new routes", () => {
    test("terminal, extend and state ids are read, with their wait limits", () => {
        const u = "11111111-1111-4111-8111-111111111111";
        assert.equal(requestKindOf(`sandbox-terminal-${u}`), "terminal");
        assert.equal(requestKindOf(`sandbox-extend-${u}-${u}`), "extend");
        assert.equal(requestKindOf(`sandbox-state-${u}`), "state");
        assert.equal(REQUEST_LIMIT_MS.extend, 10 * 60_000);
        assert.equal(REQUEST_LIMIT_MS.state, 35 * 60_000);
        assert.equal(REQUEST_LIMIT_MS.terminal, 30 * 60_000);
    });
});

describe("web terminal", () => {
    test("201: the url, username and password, with no body and no Idempotency-Key sent", async () => {
        const s = fake.addSandbox("proj-a", { public: true, dns: [] });
        const t = await redu.sandboxes.openTerminal(s.id) as Terminal;
        assert.match(t.url, /^https:\/\//);
        assert.equal(t.username, "redu");
        assert.equal(t.password, fake.passwords.at(-1));
        assert.equal(t.port, 7681);
        const r = fake.requestsTo("POST", /\/terminal$/)[0]!;
        assert.equal(r.body, undefined);
        assert.equal(r.headers["idempotency-key"], undefined);
    });

    test("202: the password from the 202 is joined with the url from the request's end", async () => {
        const s = fake.addSandbox("proj-a", { public: true, dns: [] });
        fake.pendingState.termOpen = 2;
        const t = await redu.sandboxes.openTerminal(s.id) as Terminal;
        assert.equal(t.password, fake.passwords.at(-1));
        assert.match(t.url, /terminal/);
        assert.equal(fake.requestsTo("GET", /\/requests\/sandbox-terminal-/).length, 3);
    });

    test("wait: false hands back the 202 with its password; getRequest reads the open's end without one", async () => {
        const s = fake.addSandbox("proj-a", { public: true, dns: [] });
        fake.pendingState.termOpen = 1;
        const p = await redu.sandboxes.openTerminal(s.id, {}, { wait: false }) as PendingTerminal;
        assert.equal(p.status, "pending");
        assert.equal(p.password, fake.passwords.at(-1));
        assert.equal((await redu.sandboxes.getRequest(p.workflow_id)).done, false);
        const st = await redu.sandboxes.getRequest(p.workflow_id);
        assert.ok(st.done && st.kind === "open_terminal");
        assert.equal(st.terminal.password, undefined);
    });

    test("an open that ends in a failure never puts the password in the error", async () => {
        const s = fake.addSandbox("proj-a", { public: true, dns: [] });
        fake.pendingState.termOpen = 1;
        fake.nextTerminalFailure = ANSWERS.TERMINAL_NOT_STARTED;
        const e = await refusal(redu.sandboxes.openTerminal(s.id));
        assert.equal(e.code, "terminal_not_started");
        assert.ok(!JSON.stringify(e.toJSON()).includes(fake.passwords.at(-1)!));
    });

    test("409 sandbox_not_public, and 409 terminal_busy while an open runs", async () => {
        const plain = fake.addSandbox("proj-a");
        assert.equal((await refusal(redu.sandboxes.openTerminal(plain.id))).code, "sandbox_not_public");
        const s = fake.addSandbox("proj-a", { public: true, dns: [] });
        fake.pendingState.termOpen = 3;
        await redu.sandboxes.openTerminal(s.id, {}, { wait: false });
        const e = await refusal(redu.sandboxes.openTerminal(s.id));
        assert.equal(e.status, 409);
        assert.equal(e.code, "terminal_busy");
    });

    test("closeTerminal: 200 stopped, then none; a 202 is waited on until its 200", async () => {
        const s = fake.addSandbox("proj-a", { public: true, dns: [] });
        await redu.sandboxes.openTerminal(s.id);
        const c = await redu.sandboxes.closeTerminal(s.id);
        assert.equal(c.terminal, "stopped");
        assert.equal(c.stopped, true);
        assert.ok(c.dns_id);
        fake.pendingState.termClose = 1;
        const again = await redu.sandboxes.closeTerminal(s.id);
        assert.equal(again.terminal, "none");
        assert.equal(again.dns_id, null);
    });

    test("closing on a paused sandbox: not_stopped, with its hint", async () => {
        const s = fake.addSandbox("proj-a", { public: true, dns: [] });
        await redu.sandboxes.openTerminal(s.id);
        await redu.sandboxes.pause(s.id);
        const c = await redu.sandboxes.closeTerminal(s.id);
        assert.equal(c.terminal, "not_stopped");
        assert.equal(c.stopped, false);
        assert.ok(c.hint);
    });
});

describe("extend", () => {
    test("200: the sandbox with its new end, previous_expires_at, extended and max_expires_at; no key sent", async () => {
        const s = fake.addSandbox("proj-a");
        const before = s.expires_at;
        const x = await redu.sandboxes.extend(s.id, 7200);
        assert.equal(x.id, s.id);
        assert.equal(x.previous_expires_at, before);
        assert.equal(x.extended, true);
        assert.equal(x.capped, false);
        assert.ok(Date.parse(x.expires_at!) > Date.parse(before!));
        assert.ok(x.max_expires_at);
        const r = fake.requestsTo("POST", /\/extend$/)[0]!;
        assert.deepEqual(r.body, { timeout_s: 7200 });
        assert.equal(r.headers["idempotency-key"], undefined);
    });

    test("a shorter ask keeps the later end (extended: false); past 30 days it is capped", async () => {
        const s = fake.addSandbox("proj-a");
        const short = await redu.sandboxes.extend(s.id, 60);
        assert.equal(short.extended, false);
        assert.equal(short.expires_at, s.expires_at);
        const long = await redu.sandboxes.extend(s.id, 2592000);
        assert.equal(long.capped, true);
        assert.equal(long.expires_at, long.max_expires_at);
    });

    test("an idempotencyKey is sent when given", async () => {
        const s = fake.addSandbox("proj-a");
        await redu.sandboxes.extend(s.id, 600, { idempotencyKey: "keep-1" });
        assert.equal(fake.requestsTo("POST", /\/extend$/)[0]!.headers["idempotency-key"], "keep-1");
    });

    test("202 is waited on through the request until its 200; wait: false hands it back", async () => {
        const s = fake.addSandbox("proj-a");
        fake.pendingState.extend = 2;
        const x = await redu.sandboxes.extend(s.id, 3600);
        assert.equal(x.id, s.id);
        assert.ok("previous_expires_at" in x);
        fake.pendingState.extend = 1;
        const p = await redu.sandboxes.extend(s.id, 3600, { wait: false });
        assert.ok("workflow_id" in p && p.workflow_id.startsWith("sandbox-extend-"));
        const st = await redu.sandboxes.waitForRequest(p.workflow_id);
        assert.ok(st.done && st.kind === "extend");
        assert.equal(st.sandbox.id, s.id);
    });

    test("400 validation_error past 30 days, 404 for another account's sandbox, 409 sandbox_deleting", async () => {
        const s = fake.addSandbox("proj-a");
        const big = await refusal(redu.sandboxes.extend(s.id, 2592001));
        assert.equal(big.code, "validation_error");
        const theirs = fake.addSandbox("proj-b");
        assert.equal((await refusal(redu.sandboxes.extend(theirs.id, 600))).code, "sandbox_not_found");
        fake.pendingReads.delete = 5;
        await redu.sandboxes.delete(s.id, { wait: false });
        const e = await refusal(redu.sandboxes.extend(s.id, 600));
        assert.equal(e.status, 409);
        assert.equal(e.code, "sandbox_deleting");
    });

    test("a lost answer is thrown, never sent again by the client", async () => {
        const s = fake.addSandbox("proj-a");
        fake.inject({ method: "POST", path: /\/extend$/, dropAfter: true });
        const e = await refusal(redu.sandboxes.extend(s.id, 600));
        assert.equal(e.code, "network_error");
        assert.equal(fake.requestsTo("POST", /\/extend$/).length, 1);
    });

    test("create sends a timeout_s of 30 days as it is, and the sandbox ends then", async () => {
        const before = Date.now();
        const s = await redu.sandboxes.create({ template: "ubuntu-node", timeout_s: 2592000 });
        assert.equal((fake.requestsTo("POST", /^\/v1\/sandboxes$/)[0]!.body as Record<string, unknown>).timeout_s, 2592000);
        assert.ok(Date.parse(s.expires_at!) >= before + 2592000 * 1000);
    });
});

describe("pause, suspend, resume", () => {
    test("pause: 200 paused, with no body and no Idempotency-Key; again: already", async () => {
        const s = fake.addSandbox("proj-a");
        const r = await redu.sandboxes.pause(s.id);
        assert.deepEqual({ id: r.id, action: r.action, status: r.status }, { id: s.id, action: "pause", status: "paused" });
        assert.equal(r.already, undefined);
        assert.equal(r.expires_at, s.expires_at);
        const seen = fake.requestsTo("POST", /\/pause$/)[0]!;
        assert.equal(seen.body, undefined);
        assert.equal(seen.headers["idempotency-key"], undefined);
        assert.equal((await redu.sandboxes.pause(s.id)).already, true);
    });

    test("a paused sandbox refuses a command: 409 sandbox_not_running, ran no", async () => {
        const s = fake.addSandbox("proj-a");
        await redu.sandboxes.pause(s.id);
        const e = await refusal(redu.sandboxes.exec(s.id, { command: "true" }));
        assert.equal(e.code, "sandbox_not_running");
        assert.equal(e.ran, "no");
    });

    test("suspend then resume: from disk; a suspended sandbox cannot be paused (409 sandbox_suspended)", async () => {
        const s = fake.addSandbox("proj-a");
        assert.equal((await redu.sandboxes.suspend(s.id)).status, "suspended");
        const e = await refusal(redu.sandboxes.pause(s.id));
        assert.equal(e.code, "sandbox_suspended");
        const r = await redu.sandboxes.resume(s.id);
        assert.equal(r.status, "running");
        assert.equal(r.from, "disk");
        assert.equal((await redu.sandboxes.resume(s.id)).already, true);
    });

    test("a command resumes a suspended sandbox and says so (resumed: true)", async () => {
        const s = fake.addSandbox("proj-a");
        await redu.sandboxes.suspend(s.id);
        const r = await redu.sandboxes.exec(s.id, { command: "true" });
        assert.equal(r.resumed, true);
        assert.equal(r.duration_ms, 12.5);
    });

    test("409 sandbox_cannot_suspend and 409 sandbox_resume_unavailable are thrown with their hints", async () => {
        const s = fake.addSandbox("proj-a");
        fake.cannotSuspend = true;
        const e1 = await refusal(redu.sandboxes.suspend(s.id));
        assert.equal(e1.code, "sandbox_cannot_suspend");
        assert.ok(e1.hint);
        await redu.sandboxes.suspend(s.id);
        fake.resumeUnavailable = true;
        const e2 = await refusal(redu.sandboxes.resume(s.id));
        assert.equal(e2.code, "sandbox_resume_unavailable");
    });

    test("202 is waited on through sandbox-state-<id> until its 200; another change meanwhile is 409 sandbox_state_busy", async () => {
        const s = fake.addSandbox("proj-a");
        fake.pendingState.state = 3;
        const p = await redu.sandboxes.suspend(s.id, { wait: false });
        assert.ok("workflow_id" in p);
        assert.equal(p.workflow_id, `sandbox-state-${s.id}`);
        const busy = await refusal(redu.sandboxes.resume(s.id));
        assert.equal(busy.code, "sandbox_state_busy");
        const st = await redu.sandboxes.waitForRequest(p.workflow_id);
        assert.ok(st.done && st.kind === "state");
        assert.equal(st.state.status, "suspended");
        fake.pendingState.state = 1;
        assert.equal((await redu.sandboxes.resume(s.id)).from, "disk");
    });

    test("a state change that ends in a failure is thrown as that failure", async () => {
        const s = fake.addSandbox("proj-a");
        await redu.sandboxes.suspend(s.id);
        fake.pendingState.state = 1;
        const e = await refusal(redu.sandboxes.pause(s.id));
        assert.equal(e.code, "sandbox_suspended");
        assert.equal(e.workflowId, `sandbox-state-${s.id}`);
    });

    test("a sandbox that is not the caller's: 404 sandbox_not_found", async () => {
        const theirs = fake.addSandbox("proj-b");
        assert.equal((await refusal(redu.sandboxes.resume(theirs.id))).code, "sandbox_not_found");
    });
});

describe("files", () => {
    test("readFile: the whole file's bytes (binary kept as it is), path sent URL-encoded", async () => {
        const s = fake.addSandbox("proj-a");
        const bin = Buffer.from([0, 1, 2, 255, 254, 10, 13]);
        fake.putFileOf(s.id, "/root/a b?.bin", bin);
        const got = await redu.sandboxes.readFile(s.id, "/root/a b?.bin");
        assert.deepEqual(Buffer.from(got), bin);
        const r = fake.seen.at(-1)!;
        assert.equal(r.query.get("path"), "/root/a b?.bin");
        assert.equal(r.headers.range, undefined);
    });

    test("an empty file is an empty Uint8Array", async () => {
        const s = fake.addSandbox("proj-a");
        fake.putFileOf(s.id, "/e", "");
        assert.equal((await redu.sandboxes.readFile(s.id, "/e")).length, 0);
    });

    test("404 file_not_found, 413 file_too_large past one answer, 404 sandbox_not_found", async () => {
        const s = fake.addSandbox("proj-a");
        assert.equal((await refusal(redu.sandboxes.readFile(s.id, "/nope"))).code, "file_not_found");
        fake.fileReadMax = 4;
        fake.putFileOf(s.id, "/big", "0123456789");
        const e = await refusal(redu.sandboxes.readFile(s.id, "/big"));
        assert.equal(e.status, 413);
        assert.equal(e.code, "file_too_large");
        assert.match(e.message, /10 bytes/);
        const theirs = fake.addSandbox("proj-b");
        assert.equal((await refusal(redu.sandboxes.readFile(theirs.id, "/big"))).code, "sandbox_not_found");
    });

    test("a relative path, a NUL or a path over 4096 characters is refused before any request", async () => {
        const s = fake.addSandbox("proj-a");
        await assert.rejects(redu.sandboxes.readFile(s.id, "root/a"), TypeError);
        await assert.rejects(redu.sandboxes.readFile(s.id, "/a\0b"), TypeError);
        await assert.rejects(redu.sandboxes.writeFile(s.id, `/${"a".repeat(4096)}`, "x"), TypeError);
        assert.equal(fake.seen.length, 0);
    });

    test("readFileRange: Range bytes=offset-(offset+length-1); 206 read from Content-Range", async () => {
        const s = fake.addSandbox("proj-a");
        fake.putFileOf(s.id, "/f", "0123456789");
        const r = await redu.sandboxes.readFileRange(s.id, "/f", 2, 3);
        assert.equal(fake.seen.at(-1)!.headers.range, "bytes=2-4");
        assert.equal(Buffer.from(r.data).toString(), "234");
        assert.deepEqual({ offset: r.offset, next: r.next, size: r.size }, { offset: 2, next: 5, size: 10 });
        const tail = await redu.sandboxes.readFileRange(s.id, "/f", 7);
        assert.equal(fake.seen.at(-1)!.headers.range, "bytes=7-");
        assert.equal(Buffer.from(tail.data).toString(), "789");
    });

    test("a range answered shorter than asked (the 8 MiB cap) ends where Content-Range says", async () => {
        const s = fake.addSandbox("proj-a");
        fake.fileReadMax = 4;
        fake.putFileOf(s.id, "/f", "0123456789");
        const r = await redu.sandboxes.readFileRange(s.id, "/f", 0, 8);
        assert.equal(Buffer.from(r.data).toString(), "0123");
        assert.equal(r.next, 4);
    });

    test("416 range_not_satisfiable at or past the end", async () => {
        const s = fake.addSandbox("proj-a");
        fake.putFileOf(s.id, "/f", "0123");
        const e = await refusal(redu.sandboxes.readFileRange(s.id, "/f", 4));
        assert.equal(e.status, 416);
        assert.equal(e.code, "range_not_satisfiable");
    });

    test("readLargeFile reads a file past one answer in ranges, following each Content-Range", async () => {
        const s = fake.addSandbox("proj-a");
        fake.fileReadMax = 4;
        const data = Buffer.from(Array.from({ length: 23 }, (_, i) => i * 7 % 256));
        fake.putFileOf(s.id, "/big.bin", data);
        const got = await redu.sandboxes.readLargeFile(s.id, "/big.bin");
        assert.deepEqual(Buffer.from(got), data);
        // 0-3, 4-7, ..., 20-22: six parts, and no read past the end (the size is known)
        assert.deepEqual(fake.requestsTo("GET", /\/files$/).map((r) => r.headers.range),
            ["bytes=0-8388607", "bytes=4-8388611", "bytes=8-8388615", "bytes=12-8388619", "bytes=16-8388623", "bytes=20-8388627"]);
    });

    test("readFileRanges with chunkBytes and an offset; a size of * reads on until the 416", async () => {
        const s = fake.addSandbox("proj-a");
        fake.unknownSize = true;
        fake.putFileOf(s.id, "/f", "abcdefghij");
        const parts: FileRange[] = [];
        for await (const p of redu.sandboxes.readFileRanges(s.id, "/f", { offset: 1, chunkBytes: 4 })) parts.push(p);
        assert.deepEqual(parts.map((p) => Buffer.from(p.data).toString()), ["bcde", "fghi", "j"]);
        assert.ok(parts.every((p) => p.size === null));
        assert.equal(fake.requestsTo("GET", /\/files$/).length, 4);
    });

    test("readLargeFile of an empty file is empty (its first range is a 416)", async () => {
        const s = fake.addSandbox("proj-a");
        fake.putFileOf(s.id, "/e", "");
        assert.equal((await redu.sandboxes.readLargeFile(s.id, "/e")).length, 0);
    });

    test("writeFile: the raw bytes as application/octet-stream, mode in octal; 200 {path, bytes}", async () => {
        const s = fake.addSandbox("proj-a");
        const bin = new Uint8Array([0, 200, 13, 10, 0]);
        const w = await redu.sandboxes.writeFile(s.id, "/root/x/y.bin", bin, { mode: 0o755 });
        assert.deepEqual(w, { path: "/root/x/y.bin", bytes: 5 });
        const r = fake.seen.at(-1)!;
        assert.equal(r.method, "PUT");
        assert.equal(r.headers["content-type"], "application/octet-stream");
        assert.equal(r.query.get("mode"), "755");
        assert.deepEqual(fake.fileOf(s.id, "/root/x/y.bin")!.data, Buffer.from(bin));
        assert.equal(fake.fileOf(s.id, "/root/x/y.bin")!.mode, "755");
    });

    test("writeFile of a string is UTF-8; a mode string is sent as it is; a wrong mode is refused before sending", async () => {
        const s = fake.addSandbox("proj-a");
        await redu.sandboxes.writeFile(s.id, "/t.txt", "héllo", { mode: "0644" });
        assert.equal(fake.fileOf(s.id, "/t.txt")!.data.toString("utf8"), "héllo");
        assert.equal(fake.seen.at(-1)!.query.get("mode"), "0644");
        const n = fake.seen.length;
        await assert.rejects(redu.sandboxes.writeFile(s.id, "/t.txt", "x", { mode: "rwx" }), TypeError);
        await assert.rejects(redu.sandboxes.writeFile(s.id, "/t.txt", "x", { mode: "99" }), TypeError);
        assert.equal(fake.seen.length, n);
    });

    test("a file over 12517376 bytes is refused before anything is sent; that size itself is sent", async () => {
        const s = fake.addSandbox("proj-a");
        assert.equal(FILE_WRITE_MAX_BYTES, 12517376);
        await assert.rejects(redu.sandboxes.writeFile(s.id, "/big", new Uint8Array(FILE_WRITE_MAX_BYTES + 1)), RangeError);
        assert.equal(fake.seen.length, 0);
        const w = await redu.sandboxes.writeFile(s.id, "/big", new Uint8Array(FILE_WRITE_MAX_BYTES));
        assert.equal(w.bytes, FILE_WRITE_MAX_BYTES);
    });

    test("a file call on a paused sandbox: 409 sandbox_not_running", async () => {
        const s = fake.addSandbox("proj-a");
        await redu.sandboxes.pause(s.id);
        assert.equal((await refusal(redu.sandboxes.writeFile(s.id, "/a", "x"))).code, "sandbox_not_running");
    });
});

describe("background commands", () => {
    test("startCommand: 202 {command}, with an Idempotency-Key, the body as given", async () => {
        const s = fake.addSandbox("proj-a");
        const c = await redu.sandboxes.startCommand(s.id, { argv: ["npm", "run", "build"], cwd: "/app", timeout_ms: 600000 });
        assert.equal(c.status, "running");
        assert.equal(c.cmdline, "npm run build");
        assert.equal(c.attempts, 1);
        assert.match(c.idempotency_key, /^sdk-/);
        const r = fake.requestsTo("POST", /\/commands$/)[0]!;
        assert.deepEqual(r.body, { argv: ["npm", "run", "build"], cwd: "/app", timeout_ms: 600000 });
        assert.equal(r.headers["idempotency-key"], c.idempotency_key);
    });

    test("argv and command together, or neither, are refused before any request", async () => {
        const s = fake.addSandbox("proj-a");
        await assert.rejects(redu.sandboxes.startCommand(s.id, {}), TypeError);
        await assert.rejects(redu.sandboxes.startCommand(s.id, { argv: ["a"], command: "a" }), TypeError);
        assert.equal(fake.seen.length, 0);
    });

    test("a lost answer is sent again with the SAME key: the command starts once", async () => {
        const s = fake.addSandbox("proj-a");
        fake.inject({ method: "POST", path: /\/commands$/, dropAfter: true });
        const c = await redu.sandboxes.startCommand(s.id, { command: "sleep 100" });
        assert.equal(c.attempts, 2);
        assert.equal(fake.commandsStarted, 1);
        const keys = fake.requestsTo("POST", /\/commands$/).map((r) => r.headers["idempotency-key"]);
        assert.equal(new Set(keys).size, 1);
    });

    test("a 202 pending (no answer within the wait) is sent again with the same key", async () => {
        const s = fake.addSandbox("proj-a");
        fake.startPlans.push(["pending", "start"]);
        const c = await redu.sandboxes.startCommand(s.id, { command: "true" });
        assert.equal(c.attempts, 2);
        assert.equal(fake.commandsStarted, 1);
    });

    test("429 sandbox_busy (16 running): a new key once under the client's own key, then thrown with ran no", async () => {
        const s = fake.addSandbox("proj-a");
        for (let i = 0; i < 16; i++) await redu.sandboxes.startCommand(s.id, { command: `sleep ${i}` });
        // each command's script ends it only when it is read, so all 16 still run
        const e = await refusal(redu.sandboxes.startCommand(s.id, { command: "one more" }));
        assert.equal(e.status, 429);
        assert.equal(e.code, "sandbox_busy");
        assert.equal(e.ran, "no");
        const keys = fake.requestsTo("POST", /\/commands$/).slice(16).map((r) => r.headers["idempotency-key"]);
        assert.equal(keys.length, 2);
        assert.notEqual(keys[0], keys[1]);
    });

    test("503 exec_not_started under the caller's key: thrown, ran no; 409 sandbox_not_running on a paused sandbox", async () => {
        const s = fake.addSandbox("proj-a");
        fake.startPlans.push([{ answer: ANSWERS.SANDBOX_EXEC_NOT_STARTED }]);
        const e = await refusal(redu.sandboxes.startCommand(s.id, { command: "true" }, { idempotencyKey: "mine-1" }));
        assert.equal(e.code, "exec_not_started");
        assert.equal(e.ran, "no");
        assert.equal(e.idempotencyKey, "mine-1");
        await redu.sandboxes.pause(s.id);
        assert.equal((await refusal(redu.sandboxes.startCommand(s.id, { command: "true" }))).code, "sandbox_not_running");
    });

    test("getCommand: offsets and wait_ms in the query; the answer's fields; duration_ms with a fraction", async () => {
        const s = fake.addSandbox("proj-a");
        fake.commandScripts.push([{ stdout: "hello\n", stderr: "warn\n" }, { stdout: "bye\n", exit: 3 }]);
        const c = await redu.sandboxes.startCommand(s.id, { command: "x" });
        const o1 = await redu.sandboxes.getCommand(s.id, c.id, { waitMs: 1000 });
        assert.equal(fake.seen.at(-1)!.query.get("wait_ms"), "1000");
        assert.equal(o1.stdout, "hello\n");
        assert.equal(o1.stderr, "warn\n");
        assert.equal(o1.stdout_next, 6);
        assert.equal(o1.command.status, "running");
        assert.equal(o1.command.pid, 4242);
        const o2 = await redu.sandboxes.getCommand(s.id, c.id, { stdoutOffset: o1.stdout_next, stderrOffset: o1.stderr_next });
        assert.equal(fake.seen.at(-1)!.query.get("stdout_offset"), "6");
        assert.equal(o2.stdout, "bye\n");
        assert.equal(o2.stderr, "");
        assert.equal(o2.command.status, "exited");
        assert.equal(o2.command.exit_code, 3);
        assert.equal(o2.command.duration_ms, 1234.5);
        assert.equal(o2.command.stdout_bytes, 10);
    });

    test("listCommands: the sandbox's commands; 404 command_not_found for an unknown id", async () => {
        const s = fake.addSandbox("proj-a");
        const a = await redu.sandboxes.startCommand(s.id, { command: "a" });
        const b = await redu.sandboxes.startCommand(s.id, { command: "b" });
        assert.deepEqual((await redu.sandboxes.listCommands(s.id)).map((x) => x.id), [a.id, b.id]);
        const e = await refusal(redu.sandboxes.getCommand(s.id, "6d0f2c1e-0000-4000-8000-000000000000"));
        assert.equal(e.status, 404);
        assert.equal(e.code, "command_not_found");
    });

    test("stopCommand: DELETE with signal TERM by default, KILL when asked; the command ends with that signal", async () => {
        const s = fake.addSandbox("proj-a");
        const c = await redu.sandboxes.startCommand(s.id, { command: "sleep 1000" });
        const stopped = await redu.sandboxes.stopCommand(s.id, c.id);
        assert.equal(fake.seen.at(-1)!.query.get("signal"), "TERM");
        assert.equal(stopped.status, "exited");
        assert.equal(stopped.signal, 15);
        const d = await redu.sandboxes.startCommand(s.id, { command: "sleep 1000" });
        assert.equal((await redu.sandboxes.stopCommand(s.id, d.id, "KILL")).signal, 9);
        await assert.rejects(redu.sandboxes.stopCommand(s.id, d.id, "STOP" as never), TypeError);
    });

    test("followCommand yields the output as it comes and ends once the command has ended and all is read", async () => {
        const s = fake.addSandbox("proj-a");
        fake.commandScripts.push([{ stdout: "a" }, {}, { stdout: "b", stderr: "e" }, { stdout: "c", exit: 0 }]);
        const c = await redu.sandboxes.startCommand(s.id, { command: "x" });
        const seen: CommandOutput[] = [];
        for await (const o of redu.sandboxes.followCommand(s.id, c.id)) seen.push(o);
        assert.deepEqual(seen.map((o) => o.stdout), ["a", "b", "c"]);
        assert.equal(seen.at(-1)!.command.status, "exited");
        // four reads: the empty one is not yielded
        const reads = fake.requestsTo("GET", /\/commands\/[^/]+$/);
        assert.equal(reads.length, 4);
        assert.equal(reads[0]!.query.get("wait_ms"), "20000");
        assert.equal(reads[3]!.query.get("stdout_offset"), "2");
    });

    test("followCommand reads on at once while *_more says more is ready, even after the end", async () => {
        const s = fake.addSandbox("proj-a");
        fake.maxOutputBytes = 3;
        fake.commandScripts.push([{ stdout: "0123456789", exit: 0 }]);
        const c = await redu.sandboxes.startCommand(s.id, { command: "x" });
        const end = await redu.sandboxes.waitForCommand(s.id, c.id);
        assert.equal(end.stdout, "0123456789");
        assert.equal(end.command.exit_code, 0);
        assert.equal(fake.requestsTo("GET", /\/commands\/[^/]+$/).length, 4);
    });

    test("waitForCommand counts output lost past the 1 MiB the sandbox keeps", async () => {
        const s = fake.addSandbox("proj-a");
        fake.keepBytes = 4;
        fake.commandScripts.push([{ stdout: "abcdefgh", stderr: "xy", exit: 1 }]);
        const c = await redu.sandboxes.startCommand(s.id, { command: "x" });
        const end = await redu.sandboxes.waitForCommand(s.id, c.id);
        assert.equal(end.stdout, "efgh");
        assert.equal(end.stdout_lost, 4);
        assert.equal(end.stderr, "xy");
        assert.equal(end.stderr_lost, 0);
        assert.equal(end.command.exit_code, 1);
    });

    test("a lost command ends the follow with status lost and its error", async () => {
        const s = fake.addSandbox("proj-a");
        fake.commandScripts.push([{ stdout: "x", lost: "ConnectionError: the sandbox went away" }]);
        const c = await redu.sandboxes.startCommand(s.id, { command: "x" });
        const end = await redu.sandboxes.waitForCommand(s.id, c.id);
        assert.equal(end.command.status, "lost");
        assert.match(end.command.error!, /went away/);
    });

    test("followCommand's timeoutMs: wait_timeout with the offsets to follow on from, while it runs on", async () => {
        const s = fake.addSandbox("proj-a");
        fake.commandScripts.push([{ stdout: "a" }, {}, {}, {}, {}, {}, {}, {}, {}, { exit: 0 }]);
        const c = await redu.sandboxes.startCommand(s.id, { command: "x" });
        const e = await refusal(redu.sandboxes.waitForCommand(s.id, c.id, { timeoutMs: 0 }));
        assert.equal(e.code, "wait_timeout");
        assert.deepEqual(e.details, { stdout_offset: 1, stderr_offset: 0 });
        assert.equal(fake.seen.at(-1)!.query.get("wait_ms"), "0");
    });

    test("followCommand's timeoutMs bounds each read's wait_ms to the time left, never the full 20 s past it", async () => {
        const s = fake.addSandbox("proj-a");
        // a quiet command that runs on past the follow's time (the fake answers each read at once)
        fake.commandScripts.push([...Array.from({ length: 2000 }, () => ({})), { exit: 0 }]);
        const c = await redu.sandboxes.startCommand(s.id, { command: "x" });
        const e = await refusal(redu.sandboxes.waitForCommand(s.id, c.id, { timeoutMs: 50 }));
        assert.equal(e.code, "wait_timeout");
        const waits = fake.requestsTo("GET", /\/commands\/[^/]+$/).map((r) => Number(r.query.get("wait_ms")));
        assert.ok(waits.length > 0);
        for (const w of waits) assert.ok(w <= 50, `a read waited ${w} ms with 50 ms left to follow`);
    });

    test("a read answered 429 sandbox_busy (too many commands waited on) is read again: the follow goes on", async () => {
        const s = fake.addSandbox("proj-a");
        fake.commandScripts.push([{ stdout: "a" }, { stdout: "b", exit: 0 }]);
        const c = await redu.sandboxes.startCommand(s.id, { command: "x" });
        fake.inject({
            method: "GET", path: /\/commands\/[^/]+$/,
            respond: { status: 429, json: { error: { code: "sandbox_busy", message: "Too many of your commands are running or being waited on at once.", hint: "Retry in a moment, or wait on fewer commands at once (wait_ms)." } } },
        });
        const end = await redu.sandboxes.waitForCommand(s.id, c.id);
        assert.equal(end.stdout, "ab");
        assert.equal(end.command.exit_code, 0);
    });

    test("a read of a command that drops is read again (a read changes nothing)", async () => {
        const s = fake.addSandbox("proj-a");
        const c = await redu.sandboxes.startCommand(s.id, { command: "x" });
        fake.inject({ method: "GET", path: /\/commands\//, drop: true });
        const o = await redu.sandboxes.getCommand(s.id, c.id);
        assert.equal(o.command.id, c.id);
    });
});
