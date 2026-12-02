/**
 * The routes of the API of 21 Nov 2026, against the fake redu: a create's size and private
 * network, resize, and the audit log with its iterator and its hash chain check. The chain fixtures
 * (test/fixtures/audit-chain.json, float-repr.json) were written by Python with the sandbox service's own hash: every
 * SDK's tests check the same records.
 */
import { test, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { FakeRedu, ANSWERS } from "./fake-redu.js";
import {
    Redu, RedusError, REQUEST_LIMIT_MS, SANDBOX_ANSWER_CODES, AUDIT_CHAIN_START, auditCanonicalText, auditRecordHash,
    requestKindOf, verifyAuditChain,
} from "../src/index.js";
import type { AuditEntry, AuditRecord, AuditWithheld, CreateSandboxInput, PendingRequest } from "../src/index.js";
import { auditEventTexts, pyFloat, sha256Hex } from "../src/auditChain.js";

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

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
    const out: T[] = [];
    for await (const x of it) out.push(x);
    return out;
}

const ROOT = resolve(import.meta.dirname ?? new URL(".", import.meta.url).pathname, "..", "..");
const FIX = JSON.parse(readFileSync(resolve(ROOT, "test/fixtures/audit-chain.json"), "utf8")) as {
    records: string[]; canonical: Array<string | null>; hashes: string[]; withheld: number[];
};
const FLOATS = JSON.parse(readFileSync(resolve(ROOT, "test/fixtures/float-repr.json"), "utf8")) as { pairs: Array<[string, string]> };

const U = "11111111-1111-4111-8111-111111111111";

const lastBody = () => fake.seen.at(-1)!.body as Record<string, unknown>;

beforeEach(async () => {
    fake = new FakeRedu();
    await fake.start();
    redu = client();
});
afterEach(async () => {
    await fake.stop();
});

describe("create: size and private network", () => {
    test("the size and network_id are sent as given, and the sandbox reads them back", async () => {
        const net = fake.addNetwork("proj-a");
        const s = await redu.sandboxes.create({ template: "ubuntu-node", vcpus: 2, memory_mb: 2048, disk_gb: 8, network_id: net.id.toUpperCase() });
        assert.deepEqual(lastBody(), { template: "ubuntu-node", vcpus: 2, memory_mb: 2048, disk_gb: 8, network_id: net.id.toUpperCase() });
        assert.deepEqual([s.vcpus, s.memory_mb, s.disk_gb, s.network_id], [2, 2048, 8, net.id]);
        const again = await redu.sandboxes.get(s.id);
        assert.deepEqual([again.vcpus, again.memory_mb, again.disk_gb, again.network_id], [2, 2048, 8, net.id]);
    });

    test("left out, nothing more is sent and the sandbox has its template's size", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        assert.deepEqual(lastBody(), { template: "ubuntu-node" });
        assert.deepEqual([s.vcpus, s.memory_mb, s.disk_gb, s.network_id], [1, 1024, 4, undefined]);
    });

    test("a size with a snapshot, and public with network_id, are refused before any request", async () => {
        const n = fake.seen.length;
        const snap = fake.addSnapshot("proj-a");
        await assert.rejects(redu.sandboxes.create({ snapshot: snap.id, vcpus: 2 } as unknown as CreateSandboxInput), /snapshot's size/);
        await assert.rejects(redu.sandboxes.create({ template: "ubuntu-node", public: true, network_id: fake.addNetwork("proj-a").id }), /public or network_id/);
        assert.equal(fake.seen.length, n);
        // public: false with a network is the API's to take
        await redu.sandboxes.create({ template: "ubuntu-node", public: false, network_id: fake.addNetwork("proj-a").id });
    });

    test("the input type refuses a size on a create from a snapshot (a compile-time check)", () => {
        // @ts-expect-error a sandbox made from a snapshot has the snapshot's size
        const bad: CreateSandboxInput = { snapshot: "x", memory_mb: 1024 };
        assert.ok(bad);
    });

    test("sizes outside the API's bounds: 400 validation_error with the schema's own sentence", async () => {
        for (const [input, message] of [
            [{ vcpus: 5 }, "vcpus is 1 to 4"],
            [{ memory_mb: 3000 }, "memory_mb is one of 1024, 2048, 4096, 8192"],
            [{ disk_gb: 11 }, "disk_gb is 1 to 10"],
            [{ network_id: "not-a-uuid" }, "network_id is the id of one of your private networks (see GET /v1/private_networks)"],
        ] as const) {
            const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node", ...input }));
            assert.equal(e.status, 400);
            assert.equal(e.code, "validation_error");
            assert.equal(e.message, message);
        }
    });

    test("404 network_not_found, 409 network_unusable and 400 size_unsupported are thrown with their codes, sent once", async () => {
        const theirs = fake.addNetwork("proj-b");
        assert.equal((await refusal(redu.sandboxes.create({ template: "ubuntu-node", network_id: theirs.id }))).code, "network_not_found");
        const noV4 = fake.addNetwork("proj-a", false);
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node", network_id: noV4.id }));
        assert.deepEqual([e.status, e.code, e.hint], [409, "network_unusable", ANSWERS.NETWORK_UNUSABLE.hint]);
        fake.sizeUnsupported = true;
        assert.equal((await refusal(redu.sandboxes.create({ template: "ubuntu-node", vcpus: 4 }))).code, "size_unsupported");
        assert.equal(fake.requestsTo("POST", /^\/v1\/sandboxes$/).length, 3);
    });
});

describe("resize", () => {
    test("200: the sandbox at its new size, resize from and to, the price at that size; only the fields given are sent", async () => {
        const s = fake.addSandbox("proj-a", { vcpus: 1, memory_mb: 1024, disk_gb: 4 });
        const r = await redu.sandboxes.resize(s.id, { vcpus: 2 });
        assert.deepEqual(lastBody(), { vcpus: 2 });
        assert.equal(fake.seen.at(-1)!.headers["idempotency-key"], undefined);
        assert.deepEqual(r.resize, { from: { vcpus: 1, memory_mb: 1024 }, to: { vcpus: 2, memory_mb: 1024 } });
        assert.deepEqual([r.id, r.vcpus, r.memory_mb, r.disk_gb], [s.id, 2, 1024, 4]);
        assert.equal(r.price.currency, "GBP");
        assert.equal(r.price.busy_per_hour, 0.088);
        const m = await redu.sandboxes.resize(s.id, { memory_mb: 2048 });
        assert.deepEqual(lastBody(), { memory_mb: 2048 });
        assert.deepEqual(m.resize.to, { vcpus: 2, memory_mb: 2048 });
        assert.equal((await redu.sandboxes.get(s.id)).memory_mb, 2048);
    });

    test("a 202 is waited on through sandbox-resize-<id> until its 200; wait: false hands it back", async () => {
        const s = fake.addSandbox("proj-a", { vcpus: 1, memory_mb: 1024 });
        assert.equal(requestKindOf(`sandbox-resize-${s.id}`), "resize");
        assert.equal(REQUEST_LIMIT_MS.resize, 20 * 60_000);
        fake.pendingResize = 2;
        const r = await redu.sandboxes.resize(s.id, { vcpus: 4, memory_mb: 4096 });
        assert.deepEqual(r.resize.to, { vcpus: 4, memory_mb: 4096 });
        assert.equal(fake.requestsTo("GET", new RegExp(`/requests/sandbox-resize-${s.id}$`)).length, 3);
        fake.pendingResize = 1;
        const p = await redu.sandboxes.resize(s.id, { vcpus: 1 }, { wait: false });
        assert.equal((p as PendingRequest).workflow_id, `sandbox-resize-${s.id}`);
        const st = await redu.sandboxes.waitForRequest((p as PendingRequest).workflow_id);
        assert.ok(st.done && st.kind === "resize" && st.sandbox.vcpus === 1);
    });

    test("no field: refused before any request", async () => {
        const n = fake.seen.length;
        await assert.rejects(redu.sandboxes.resize(U, {}), TypeError);
        assert.equal(fake.seen.length, n);
    });

    test("the route's refusals are thrown with their codes: not available, busy, ending, limit, out of bounds", async () => {
        const s = fake.addSandbox("proj-a");
        fake.resizeOffered = false;
        assert.equal((await refusal(redu.sandboxes.resize(s.id, { vcpus: 2 }))).code, "resize_not_available");
        fake.resizeOffered = true;
        fake.pendingResize = 5;
        await redu.sandboxes.resize(s.id, { vcpus: 2 }, { wait: false });
        const busy = await refusal(redu.sandboxes.resize(s.id, { vcpus: 3 }));
        assert.deepEqual([busy.status, busy.code], [409, "resize_busy"]);
        assert.match(busy.hint!, new RegExp(`sandbox-resize-${s.id}`));
        const other = fake.addSandbox("proj-a");
        fake.sizeChanges.set(other.id, 100);
        const limit = await refusal(redu.sandboxes.resize(other.id, { vcpus: 2 }));
        assert.deepEqual([limit.status, limit.code], [429, "resize_limit_reached"]);
        fake.rows.get(other.id)!.deleting = true;
        assert.equal((await refusal(redu.sandboxes.resize(other.id, { vcpus: 2 }))).code, "sandbox_ending");
        const v = await refusal(redu.sandboxes.resize(fake.addSandbox("proj-a").id, { memory_mb: 9000 }));
        assert.deepEqual([v.code, v.message], ["validation_error", "memory_mb is 1024 to 8192"]);
    });

    test("400 resize_out_of_range, 409 resize_refused and quota_exceeded are thrown as they are", async () => {
        for (const a of [ANSWERS.RESIZE_OUT_OF_RANGE, ANSWERS.RESIZE_REFUSED, ANSWERS.SANDBOX_QUOTA_EXCEEDED]) {
            fake.nextResizeFailure = a;
            const e = await refusal(redu.sandboxes.resize(fake.addSandbox("proj-a").id, { vcpus: 2 }));
            assert.deepEqual([e.status, e.code, e.message], [a.status, a.code, a.message]);
        }
    });

    test("502 resize_failed, resize_incomplete and resize_outcome_unknown are redu's answers: thrown at once, at once or at a request's end", async () => {
        for (const a of [ANSWERS.RESIZE_FAILED, ANSWERS.RESIZE_INCOMPLETE, ANSWERS.RESIZE_OUTCOME_UNKNOWN]) {
            assert.ok(SANDBOX_ANSWER_CODES.has(a.code), a.code);
            const s = fake.addSandbox("proj-a");
            fake.nextResizeFailure = a;
            assert.equal((await refusal(redu.sandboxes.resize(s.id, { vcpus: 2 }))).code, a.code);
            fake.nextResizeFailure = a;
            fake.pendingResize = 1;
            const before = fake.requestsTo("GET", /\/requests\//).length;
            // a short wait: a 502 taken for a lost answer would be read again until the wait's end
            const e = await refusal(redu.sandboxes.resize(s.id, { vcpus: 2 }, { waitTimeoutMs: 2000 }));
            assert.deepEqual([e.code, e.workflowId], [a.code, `sandbox-resize-${s.id}`]);
            // read twice: the 202, then the failure, never again as a lost answer
            assert.equal(fake.requestsTo("GET", /\/requests\//).length - before, 2);
        }
        assert.equal(fake.requestsTo("POST", /\/resize$/).length, 6);
    });

    test("waiting past waitTimeoutMs: wait_timeout with a hint not to resize again", async () => {
        const s = fake.addSandbox("proj-a");
        fake.pendingResize = 1000;
        const e = await refusal(redu.sandboxes.resize(s.id, { vcpus: 2 }, { waitTimeoutMs: 30 }));
        assert.equal(e.code, "wait_timeout");
        assert.match(e.hint!, /resize_busy/);
    });

    test("every new code is one of redu's own answers", () => {
        for (const code of ["resize_not_available", "resize_out_of_range", "resize_refused", "resize_failed",
            "resize_incomplete", "resize_outcome_unknown", "resize_limit_reached", "resize_busy", "size_unsupported",
            "network_not_found", "network_unusable", "security_group_quota_exceeded", "event_log_unreadable",
            "too_many_log_reads"]) {
            assert.ok(SANDBOX_ANSWER_CODES.has(code), code);
        }
    });
});

describe("the audit log", () => {
    test("auditLog: since, limit and kind in the query; each record unchanged, its own text in raw", async () => {
        const s = fake.addSandbox("proj-a");
        fake.logAudit(s.id, FIX.records);
        const page = await redu.sandboxes.auditLog(s.id, { since: 0, limit: 50 });
        const q = fake.seen.at(-1)!.query;
        assert.deepEqual([q.get("since"), q.get("limit"), q.get("kind")], ["0", "50", null]);
        assert.deepEqual(page.raw, FIX.records);
        assert.deepEqual(page.events, FIX.records.map((r) => JSON.parse(r)));
        assert.deepEqual([page.next_since, page.more], [9, false]);
        const first = page.events[0] as AuditRecord;
        assert.deepEqual([first.seq, first.prev, first.h, first.kind, first.trust], [1, AUDIT_CHAIN_START, FIX.hashes[0], "sandbox.claim", "host"]);
        const w = page.events[3] as AuditWithheld;
        assert.deepEqual([w.withheld, w.h, w.prev], ["platform_detail", FIX.hashes[3], FIX.hashes[2]]);
        // t_ns is past 2^53: the object holds it rounded, the record's own text exactly
        assert.notEqual(String(first.t_ns), "1763700000124456792");
        assert.ok(page.raw[0]!.includes('"t_ns": 1763700000124456792'));
    });

    test("kind: one value, the kinds comma-separated; only those kinds come back", async () => {
        const s = fake.addSandbox("proj-a");
        fake.logAudit(s.id, FIX.records);
        const page = await redu.sandboxes.auditLog(s.id, { kind: ["exec", "file.write"] });
        assert.deepEqual(fake.seen.at(-1)!.query.getAll("kind"), ["exec,file.write"]);
        assert.deepEqual(page.events.map((e) => e.kind), ["exec.request", "exec.result", "file.write"]);
        assert.deepEqual((await redu.sandboxes.auditLog(s.id, { kind: "vm" })).events.map((e) => e.seq), [4, 8]);
        const n = fake.seen.length;
        await assert.rejects(redu.sandboxes.auditLog(s.id, { kind: [] }), TypeError);
        await assert.rejects(redu.sandboxes.auditLog(s.id, { kind: "" }), TypeError);
        await assert.rejects(redu.sandboxes.auditLog(s.id, { since: -1 }), TypeError);
        assert.equal(fake.seen.length, n);
        const bad = await refusal(redu.sandboxes.auditLog(s.id, { kind: "Exec" }));
        assert.equal(bad.code, "validation_error");
    });

    test("limit cuts a page (more: true); the next page starts from next_since", async () => {
        const s = fake.addSandbox("proj-a");
        fake.logAudit(s.id, FIX.records);
        const p1 = await redu.sandboxes.auditLog(s.id, { limit: 4 });
        assert.deepEqual([p1.events.map((e) => e.seq), p1.next_since, p1.more], [[1, 2, 3, 4], 4, true]);
        const p2 = await redu.sandboxes.auditLog(s.id, { since: p1.next_since, limit: 4 });
        assert.deepEqual(p2.events.map((e) => e.seq), [5, 6, 7, 8]);
        assert.equal(fake.seen.at(-1)!.query.get("since"), "4");
    });

    test("a 202, a dropped answer and a 429 too_many_log_reads are read again, the 429 after its Retry-After", async () => {
        const s = fake.addSandbox("proj-a");
        fake.logAudit(s.id, FIX.records.slice(0, 2));
        fake.pendingAudit = 1;
        fake.inject({ method: "GET", path: /\/audit$/, drop: true });
        assert.equal((await redu.sandboxes.auditLog(s.id)).events.length, 2);
        assert.equal(fake.requestsTo("GET", /\/audit$/).length, 3);
        const a = ANSWERS.AUDIT_LOG_READS;
        fake.inject({ method: "GET", path: /\/audit$/, respond: { status: 429, headers: { "retry-after": "1" }, json: { error: { code: a.code, message: a.message, hint: a.hint } } } });
        const t0 = Date.now();
        assert.equal((await redu.sandboxes.auditLog(s.id)).events.length, 2);
        assert.ok(Date.now() - t0 >= 900, "waited out the Retry-After");
        fake.inject({ method: "GET", path: /\/audit$/, times: 3, respond: { status: 429, headers: { "retry-after": "0" }, json: { error: { code: a.code, message: a.message } } } });
        const e = await refusal(redu.sandboxes.auditLog(s.id));
        assert.deepEqual([e.status, e.code], [429, "too_many_log_reads"]);
    });

    test("502 event_log_unreadable is thrown at once; 404 sandbox_not_found for another account's sandbox", async () => {
        const s = fake.addSandbox("proj-a");
        const a = ANSWERS.EVENT_LOG_UNREADABLE;
        fake.inject({ method: "GET", path: /\/audit$/, respond: { status: 502, json: { error: { code: a.code, message: a.message, hint: a.hint } } } });
        const e = await refusal(redu.sandboxes.auditLog(s.id, { since: 7 }));
        assert.deepEqual([e.status, e.code, e.hint], [502, "event_log_unreadable", a.hint]);
        assert.equal(fake.requestsTo("GET", /\/audit$/).length, 1);
        assert.equal((await refusal(redu.sandboxes.auditLog(fake.addSandbox("proj-b").id))).code, "sandbox_not_found");
    });

    test("auditEvents follows next_since to more: false, every event once and in order, each with its own text", async () => {
        const s = fake.addSandbox("proj-a");
        fake.logAudit(s.id, FIX.records);
        const entries = await collect(redu.sandboxes.auditEvents(s.id, { limit: 4 }));
        assert.deepEqual(entries.map((e) => e.event.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
        assert.deepEqual(entries.map((e) => e.raw), FIX.records);
        assert.deepEqual(fake.requestsTo("GET", /\/audit$/).map((r) => r.query.get("since")), ["0", "4", "8"]);
        assert.deepEqual((await collect(redu.sandboxes.auditEvents(s.id, { since: 7 }))).map((e) => e.event.seq), [8, 9]);
    });

    test("a stretch of other kinds (an empty page with more: true) is followed, not the end", async () => {
        const s = fake.addSandbox("proj-a");
        fake.logAudit(s.id, FIX.records);
        fake.auditScanMax = 3;
        const entries = await collect(redu.sandboxes.auditEvents(s.id, { kind: "rule" }));
        assert.deepEqual(entries.map((e) => e.event.seq), [9]);
        assert.deepEqual(fake.requestsTo("GET", /\/audit$/).map((r) => r.query.get("since")), ["0", "3", "6"]);
    });

    test("the no-loop guard: a next_since that does not move past since ends the follow, with no event twice", async () => {
        const s = fake.addSandbox("proj-a");
        const path = new RegExp(`/${s.id}/audit$`);
        const text = `{"events":[${FIX.records[6]}],"next_since":7,"more":true}`;
        fake.inject({ method: "GET", path, times: 50, respond: { status: 200, text, contentType: "application/json" } });
        const entries = await collect(redu.sandboxes.auditEvents(s.id));
        assert.deepEqual(entries.map((e) => e.event.seq), [7]);
        assert.deepEqual(fake.requestsTo("GET", /\/audit$/).map((r) => r.query.get("since")), ["0", "7"]);
    });

    test("a 200 that is not a page of records is unexpected_answer", async () => {
        const s = fake.addSandbox("proj-a");
        fake.inject({ method: "GET", path: /\/audit$/, respond: { status: 200, json: { events: "no", next_since: 1, more: false } } });
        assert.equal((await refusal(redu.sandboxes.auditLog(s.id))).code, "unexpected_answer");
    });
});

describe("verifyAuditChain", () => {
    const chainPage = (from: number, to: number) => FIX.records.slice(from, to);

    test("the service's own chain checks out; the withheld record's own h is passed over, the order across it is not", () => {
        const r = verifyAuditChain(FIX.records);
        assert.deepEqual(r, { ok: true, checked: 8, withheld: 1, last: { seq: 9, h: FIX.hashes[8] }, problem: null });
    });

    test("each record's text is the one Python's json.dumps writes: big ints, floats, escapes, sorted keys, a respelled text", () => {
        FIX.records.forEach((raw, i) => {
            if (FIX.withheld.includes(i)) return;
            assert.equal(auditCanonicalText(raw), FIX.canonical[i], `record ${i + 1}`);
            assert.equal(auditRecordHash(raw), FIX.hashes[i], `record ${i + 1}`);
        });
    });

    test("end to end: the pages the fake answers check page by page, each from the last one's `last`", async () => {
        const s = fake.addSandbox("proj-a");
        fake.logAudit(s.id, FIX.records);
        const p1 = await redu.sandboxes.auditLog(s.id, { limit: 5 });
        const r1 = verifyAuditChain(p1.raw);
        assert.ok(r1.ok && r1.last?.seq === 5);
        const p2 = await redu.sandboxes.auditLog(s.id, { since: p1.next_since, limit: 5 });
        assert.deepEqual(verifyAuditChain(p2.raw, { after: r1.last! }).ok, true);
        const entries: AuditEntry[] = await collect(redu.sandboxes.auditEvents(s.id, { limit: 2 }));
        assert.equal(verifyAuditChain(entries).checked, 8);
    });

    test("a changed byte is hash_mismatch at that record", () => {
        const recs = [...FIX.records];
        recs[2] = recs[2]!.replace('"exit_code":0', '"exit_code":1');
        assert.notEqual(recs[2], FIX.records[2]);
        const r = verifyAuditChain(recs);
        assert.deepEqual([r.ok, r.problem?.reason, r.problem?.seq, r.problem?.index, r.checked], [false, "hash_mismatch", 3, 2, 2]);
        assert.deepEqual(r.last, { seq: 2, h: FIX.hashes[1] });
    });

    test("a record removed in the middle, or two swapped, is seq_gap", () => {
        const removed = [...FIX.records.slice(0, 4), ...FIX.records.slice(5)];
        assert.deepEqual([verifyAuditChain(removed).problem?.reason, verifyAuditChain(removed).problem?.seq], ["seq_gap", 6]);
        const swapped = [FIX.records[1]!, FIX.records[0]!, ...FIX.records.slice(2)];
        assert.equal(verifyAuditChain(swapped).problem?.reason, "seq_gap");
    });

    test("a prev that is not the h before it is prev_mismatch, a withheld record's included", () => {
        const recs = [...FIX.records];
        recs[3] = recs[3]!.replace(FIX.hashes[2]!, "f".repeat(64));
        const r = verifyAuditChain(recs);
        assert.deepEqual([r.problem?.reason, r.problem?.seq], ["prev_mismatch", 4]);
        // a withheld record's h that was changed breaks the next record's prev
        const recs2 = [...FIX.records];
        recs2[3] = recs2[3]!.replace(`"h":"${FIX.hashes[3]}"`, `"h":"${"e".repeat(64)}"`);
        assert.deepEqual([verifyAuditChain(recs2).problem?.reason, verifyAuditChain(recs2).problem?.seq], ["prev_mismatch", 5]);
    });

    test("a page that does not start the log needs `after`: without it, seq_gap that says so", () => {
        const r = verifyAuditChain(chainPage(3, 9));
        assert.deepEqual([r.problem?.reason, r.problem?.index], ["seq_gap", 0]);
        assert.match(r.problem!.message, /since=0/);
        assert.ok(verifyAuditChain(chainPage(3, 9), { after: { seq: 3, h: FIX.hashes[2]! } }).ok);
        assert.equal(verifyAuditChain(chainPage(3, 9), { after: { seq: 3, h: "0".repeat(64) } }).problem?.reason, "prev_mismatch");
    });

    test("chain: false checks each record's own h only, as for a read with kind", () => {
        const some = [FIX.records[1]!, FIX.records[3]!, FIX.records[6]!];
        assert.equal(verifyAuditChain(some).problem?.reason, "seq_gap");
        assert.deepEqual(verifyAuditChain(some, { chain: false }), { ok: true, checked: 2, withheld: 1, last: { seq: 7, h: FIX.hashes[6] }, problem: null });
        const changed = [some[0]!.replace("printf", "Printf")];
        assert.equal(verifyAuditChain(changed, { chain: false }).problem?.reason, "hash_mismatch");
    });

    test("not a record: not JSON, not an object, no seq or h", () => {
        for (const raw of ["{", "[1,2]", '{"seq":1}', '{"seq":"1","h":"' + "a".repeat(64) + '"}', '{"seq":1,"h":"' + "a".repeat(64) + '"} x']) {
            assert.equal(verifyAuditChain([raw]).problem?.reason, "not_a_record", raw);
        }
        assert.throws(() => auditCanonicalText("[]"), TypeError);
    });

    test("the page reader splits a 200 into each event's own text, whitespace and all", () => {
        assert.deepEqual(auditEventTexts(`{ "events" : [ ${FIX.records[0]} ,\n${FIX.records[6]} ], "next_since": 7, "more": false }`), [FIX.records[0], FIX.records[6]]);
        assert.deepEqual(auditEventTexts('{"events":[],"next_since":0,"more":false}'), []);
        assert.equal(auditEventTexts('{"next_since":0}'), null);
        assert.equal(auditEventTexts('{"events":[1,]}'), null);
    });

    test("floats are written as Python's repr writes them (pairs written by Python)", () => {
        assert.ok(FLOATS.pairs.length > 1000);
        for (const [text, repr] of FLOATS.pairs) assert.equal(pyFloat(Number(text)), repr, text);
        assert.deepEqual([pyFloat(Infinity), pyFloat(-0), pyFloat(1e16), pyFloat(1e-5)], ["Infinity", "-0.0", "1e+16", "1e-05"]);
    });

    test("SHA-256 matches node:crypto, across the padding's edges", () => {
        for (const n of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 1000]) {
            const text = "abc~".repeat(Math.ceil(n / 4)).slice(0, n);
            assert.equal(sha256Hex(text), createHash("sha256").update(text).digest("hex"), String(n));
        }
    });
});
