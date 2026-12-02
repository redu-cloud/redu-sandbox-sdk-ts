/**
 * The API of 1 Dec 2026, against the fake redu: sandboxes with no end (timeout_s 0 at a create and an extend), lives up
 * to the account's max_lifetime_s, the free sandbox (a create's free) and its own lifetime, size and cap, the limits'
 * no_end, max_lifetime_s and free_sandbox, the end reason "lost", and their codes. The client sends timeout_s and free
 * as given and leaves every check to redu: each refusal below is redu's.
 */
import { test, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { FakeRedu, ANSWERS } from "./fake-redu.js";
import { Redu, RedusError, SANDBOX_ANSWER_CODES } from "../src/index.js";
import { isNoAnswer } from "../src/http.js";
import type { FreeSandboxLimits, KnownErrorCode, SandboxEndReason, SandboxLimits } from "../src/index.js";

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

const creates = () => fake.requestsTo("POST", /^\/v1\/sandboxes$/).map((r) => r.body as Record<string, unknown>);
const extends_ = () => fake.requestsTo("POST", /\/extend$/);

/** An account with a card, on a platform with no longest life: sandboxes with no end are offered to it. */
function noEndOffered(): void {
    fake.platformMaxLifetimeS = null;
    fake.card = true;
}

beforeEach(async () => {
    fake = new FakeRedu();
    await fake.start();
    redu = client();
});
afterEach(async () => {
    await fake.stop();
});

describe("no end: timeout_s 0 at a create and an extend", () => {
    test("create sends timeout_s 0 as given, and every read shows no end (expires_at and max_expires_at null)", async () => {
        noEndOffered();
        const s = await redu.sandboxes.create({ template: "ubuntu-node", timeout_s: 0 });
        assert.deepEqual(creates().at(-1), { template: "ubuntu-node", timeout_s: 0 });
        assert.deepEqual([s.expires_at, s.max_expires_at], [null, null]);
        const read = await redu.sandboxes.get(s.id);
        assert.deepEqual([read.expires_at, read.max_expires_at], [null, null]);
        const listed = (await redu.sandboxes.list()).find((x) => x.id === s.id)!;
        assert.equal(listed.expires_at, null);
        const l = await redu.sandboxes.getLifecycle(s.id);
        assert.deepEqual([l.expires_at, l.max_expires_at], [null, null]);
    });

    test("extend with 0 takes the end away; a later finite extend keeps no end", async () => {
        noEndOffered();
        const s = fake.addSandbox("proj-a");
        const before = s.expires_at;
        const x = await redu.sandboxes.extend(s.id, 0);
        assert.deepEqual(extends_().at(-1)!.body, { timeout_s: 0 });
        assert.deepEqual([x.expires_at, x.max_expires_at, x.previous_expires_at, x.extended, x.capped], [null, null, before, true, false]);
        const y = await redu.sandboxes.extend(s.id, 3600);
        assert.deepEqual([y.expires_at, y.extended, y.capped], [null, false, false]);
        assert.equal((await redu.sandboxes.get(s.id)).expires_at, null);
    });

    test("an extend with 0 that answers 202 is waited on, and its end reads no end", async () => {
        noEndOffered();
        const s = fake.addSandbox("proj-a");
        fake.pendingState.extend = 1;
        const x = await redu.sandboxes.extend(s.id, 0);
        assert.equal(x.expires_at, null);
        assert.equal(fake.requestsTo("GET", /\/requests\/sandbox-extend-/).length, 2);
    });

    test("a pause of a sandbox with no end answers expires_at null", async () => {
        noEndOffered();
        const s = await redu.sandboxes.create({ template: "ubuntu-node", timeout_s: 0 });
        const p = await redu.sandboxes.pause(s.id);
        assert.deepEqual([p.status, p.expires_at], ["paused", null]);
    });

    test("a lifecycle change of a sandbox with no end keeps it", async () => {
        noEndOffered();
        const s = await redu.sandboxes.create({ template: "ubuntu-node", timeout_s: 0 });
        const c = await redu.sandboxes.setLifecycle(s.id, { timeout_s: 3600 });
        assert.deepEqual(c.changed.expires_at, { from: null, to: null, capped: false, extended: false });
        assert.deepEqual([c.expires_at, c.max_expires_at], [null, null]);
    });

    test("403 no_end_needs_card for an account with no card, at a create and an extend: thrown at once, never sent again", async () => {
        fake.platformMaxLifetimeS = null;
        fake.card = false;
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node", timeout_s: 0, free: false }));
        assert.deepEqual([e.status, e.code], [403, "no_end_needs_card"]);
        assert.match(e.hint ?? "", /payment method/);
        assert.equal(creates().length, 1);
        const s = fake.addSandbox("proj-a");
        const x = await refusal(redu.sandboxes.extend(s.id, 0));
        assert.deepEqual([x.status, x.code], [403, "no_end_needs_card"]);
        assert.equal(extends_().length, 1);
        assert.notEqual(s.expires_at, null);
    });

    test("where no end is not offered, or with volumes, redu refuses 0 with a validation issue on timeout_s", async () => {
        // the fake's default: a platform whose sandboxes live at most 30 days
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node", timeout_s: 0 }));
        assert.deepEqual([e.status, e.code], [400, "validation_error"]);
        assert.deepEqual((e.details as Array<{ path: unknown }>)[0]!.path, ["timeout_s"]);
        assert.match(e.message, /not offered/);
        noEndOffered();
        const v = fake.addVolume("proj-a");
        const w = await refusal(redu.sandboxes.create({ template: "ubuntu-node", timeout_s: 0, volumes: [{ id: v.id }] }));
        assert.equal(w.code, "validation_error");
        assert.match(w.message, /volumes/);
        const withVolume = fake.addSandbox("proj-a", { volumes: [{ volume_id: v.id, mount_path: "/work", status: "attached" }] });
        const x = await refusal(redu.sandboxes.extend(withVolume.id, 0));
        assert.equal(x.code, "validation_error");
        // all three were sent: the client refuses none of them
        assert.equal(creates().length, 2);
        assert.equal(extends_().length, 1);
    });

    test("503 no_end_unavailable is redu's own answer: thrown at once, and at a create's end after its 202, never read again", async () => {
        noEndOffered();
        fake.noEndUnavailable = true;
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node", timeout_s: 0 }));
        assert.deepEqual([e.status, e.code], [503, "no_end_unavailable"]);
        assert.equal(creates().length, 1);
        const s = fake.addSandbox("proj-a");
        fake.noEndUnavailable = true;
        const x = await refusal(redu.sandboxes.extend(s.id, 0));
        assert.deepEqual([x.status, x.code], [503, "no_end_unavailable"]);
        assert.equal(extends_().length, 1);
        // at the end of a create that answered 202: a 503 with redu's code ends the wait (a 503 without one is read again)
        fake.pendingReads.create = 1;
        fake.nextCreateFailure = ANSWERS.NO_END_UNAVAILABLE;
        const late = await refusal(redu.sandboxes.create({ template: "ubuntu-node", timeout_s: 0 }, { waitTimeoutMs: 2000 }));
        assert.deepEqual([late.status, late.code], [503, "no_end_unavailable"]);
        assert.match(late.workflowId ?? "", /^sandbox-create-/);
        assert.equal(fake.requestsTo("GET", /\/requests\/sandbox-create-/).length, 2);
    });

    test("503 no_end_unavailable at the end of an extend that answered 202: thrown, never read again, and the end stays", async () => {
        noEndOffered();
        const s = fake.addSandbox("proj-a");
        const before = s.expires_at;
        fake.noEndUnavailable = true;
        fake.pendingState.extend = 1;
        const e = await refusal(redu.sandboxes.extend(s.id, 0, { waitTimeoutMs: 2000 }));
        assert.deepEqual([e.status, e.code], [503, "no_end_unavailable"]);
        assert.match(e.workflowId ?? "", /^sandbox-extend-/);
        // one read while it ran (202), one with its end: a 503 with redu's own code is never taken for a lost answer
        assert.equal(fake.requestsTo("GET", /\/requests\/sandbox-extend-/).length, 2);
        assert.equal(extends_().length, 1);
        assert.equal((await redu.sandboxes.get(s.id)).expires_at, before);
    });
});

describe("lives up to the account's max_lifetime_s", () => {
    test("a year is sent as given and taken from an account with a card; above an account's own longest life redu refuses it", async () => {
        noEndOffered();
        const year = await redu.sandboxes.create({ template: "ubuntu-node", timeout_s: 31536000 });
        assert.equal(creates().at(-1)!.timeout_s, 31536000);
        assert.ok(Date.parse(year.expires_at!) > Date.now() + 364 * 86400_000);
        fake.card = false;
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node", timeout_s: 2592001, free: false }));
        assert.deepEqual([e.status, e.code], [400, "validation_error"]);
        assert.match(e.message, /no card/);
        assert.equal(creates().at(-1)!.timeout_s, 2592001);
    });

    test("an extend past the account's longest life is sent as given and cut there by redu (capped)", async () => {
        fake.platformMaxLifetimeS = 365 * 86400;
        const s = fake.addSandbox("proj-a");
        const x = await redu.sandboxes.extend(s.id, 31536000);
        assert.deepEqual(extends_().at(-1)!.body, { timeout_s: 31536000 });
        assert.equal(x.capped, true);
        assert.ok(x.max_expires_at);
        assert.equal(x.expires_at, x.max_expires_at);
    });

    test("fork and setLifecycle send timeout_s as given: redu refuses 0 there (no end is asked of extend), and takes a long finite one", async () => {
        noEndOffered();
        const s = fake.addSandbox("proj-a");
        const f = await refusal(redu.sandboxes.fork(s.id, { timeout_s: 0 }));
        assert.deepEqual([f.status, f.code], [400, "validation_error"]);
        assert.deepEqual(fake.requestsTo("POST", /\/fork$/).at(-1)!.body, { timeout_s: 0 });
        const l = await refusal(redu.sandboxes.setLifecycle(s.id, { timeout_s: 0 }));
        assert.equal(l.code, "validation_error");
        assert.deepEqual(fake.requestsTo("PUT", /\/lifecycle$/).at(-1)!.body, { timeout_s: 0 });
        const copy = await redu.sandboxes.fork(s.id, { timeout_s: 90 * 86400 });
        assert.equal(copy.forked_from, s.id);
        const c = await redu.sandboxes.setLifecycle(s.id, { timeout_s: 90 * 86400 });
        assert.equal(c.changed.expires_at?.extended, true);
        assert.equal(c.max_expires_at, null);
    });
});

describe("the free sandbox: a create's free", () => {
    test("free is sent only when given, true or false", async () => {
        await redu.sandboxes.create({ template: "ubuntu-node" });
        assert.equal("free" in creates().at(-1)!, false);
        const paid = await redu.sandboxes.create({ template: "ubuntu-node", free: false });
        assert.equal(creates().at(-1)!.free, false);
        assert.equal(paid.free, undefined);
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node", free: true }));
        assert.equal(creates().at(-1)!.free, true);
        // the platform makes the free sandbox only for the redu MCP's signed requests
        assert.deepEqual([e.status, e.code], [403, "free_sandbox_mcp_only"]);
        assert.match(e.hint ?? "", /redu MCP/);
        assert.equal(creates().length, 3);
    });

    test("an account with no card asks for its free sandbox unless it says free: false", async () => {
        fake.card = false;
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node" }));
        assert.equal(e.code, "free_sandbox_mcp_only");
        assert.equal("free" in creates().at(-1)!, false);
        const paid = await redu.sandboxes.create({ template: "ubuntu-node", free: false });
        assert.ok(paid.id);
    });

    test("403 free_sandbox_options for what the free sandbox does not take", async () => {
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node", free: true, vcpus: 2 }));
        assert.deepEqual([e.status, e.code], [403, "free_sandbox_options"]);
        assert.deepEqual(creates().at(-1), { template: "ubuntu-node", free: true, vcpus: 2 });
    });

    test("a free create with timeout_s 0 is 403 free_sandbox_options, also for an account with a card where no end is offered", async () => {
        noEndOffered();
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node", free: true, timeout_s: 0 }));
        assert.deepEqual([e.status, e.code], [403, "free_sandbox_options"]);
        assert.match(e.message, /no end \(timeout_s 0\)/);
        assert.deepEqual(creates().at(-1), { template: "ubuntu-node", free: true, timeout_s: 0 });
        // an account with no card that leaves free out asks for its free sandbox: the same answer, never no_end_needs_card
        fake.card = false;
        const n = await refusal(redu.sandboxes.create({ template: "ubuntu-node", timeout_s: 0 }));
        assert.deepEqual([n.status, n.code], [403, "free_sandbox_options"]);
        assert.equal(creates().length, 2);
    });

    test("403 free_sandbox_unavailable: the account's free tier refuses a free create before anything else", async () => {
        fake.freeAccountRefusal = ANSWERS.FREE_UNAVAILABLE;
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node", free: true, vcpus: 2 }));
        assert.deepEqual([e.status, e.code], [403, "free_sandbox_unavailable"]);
        assert.match(e.message, /setup is not complete/);
        assert.equal(creates().length, 1);
        // a paid create is not the free sandbox's: the refusal is not its
        const paid = await redu.sandboxes.create({ template: "ubuntu-node", free: false });
        assert.ok(paid.id);
    });

    test("its other codes are thrown as redu's answers, with their hints", async () => {
        const free = fake.addSandbox("proj-a", { free: true });
        assert.equal((await redu.sandboxes.get(free.id)).free, true);
        const hours = ANSWERS.FREE_HOURS_USED;
        fake.inject({ method: "POST", path: /\/resume$/, respond: { status: hours.status, json: { error: { code: hours.code, message: hours.message, hint: hours.hint } } } });
        const e = await refusal(redu.sandboxes.resume(free.id));
        assert.deepEqual([e.status, e.code], [402, "free_sandbox_hours_used"]);
        assert.match(e.hint ?? "", /1st, UTC/);
        const answers: Array<[number, string]> = [[403, "free_sandbox_exists"], [409, "free_sandbox_creating"]];
        for (const [status, code] of answers) {
            fake.inject({ method: "POST", path: /^\/v1\/sandboxes$/, respond: { status, json: { error: { code, message: "redu's sentence" } } } });
            const r = await refusal(redu.sandboxes.create({ template: "ubuntu-node", free: true }));
            assert.deepEqual([r.status, r.code], [status, code]);
        }
    });
});

describe("the free sandbox's own lifetime, size and cap", () => {
    test("an extend of it with 0 is 403 free_sandbox_options, also for an account with a card where no end is offered", async () => {
        noEndOffered();
        const free = fake.addSandbox("proj-a", { free: true });
        const before = free.expires_at;
        const e = await refusal(redu.sandboxes.extend(free.id, 0));
        assert.deepEqual([e.status, e.code], [403, "free_sandbox_options"]);
        assert.match(e.message, /at most 30 days after its create/);
        assert.match(e.hint ?? "", /60 to 2592000/);
        assert.deepEqual(extends_().at(-1)!.body, { timeout_s: 0 });
        assert.equal(extends_().length, 1);
        assert.equal((await redu.sandboxes.get(free.id)).expires_at, before);
        // a paid sandbox of the same account takes it
        const paid = fake.addSandbox("proj-a");
        assert.equal((await redu.sandboxes.extend(paid.id, 0)).expires_at, null);
    });

    test("it lives at most 30 days after its create, whatever the account: a longer ask is a 400 issue on timeout_s, one within it is capped there", async () => {
        noEndOffered();
        const created = Date.now() - 29 * 86400_000;
        const free = fake.addSandbox("proj-a", { free: true, created_at: new Date(created).toISOString() });
        const e = await refusal(redu.sandboxes.extend(free.id, 2592001));
        assert.deepEqual([e.status, e.code], [400, "validation_error"]);
        assert.deepEqual((e.details as Array<{ path: unknown }>)[0]!.path, ["timeout_s"]);
        assert.match(e.message, /for the free sandbox/);
        const x = await redu.sandboxes.extend(free.id, 2 * 86400);
        assert.equal(x.capped, true);
        assert.equal(x.max_expires_at, new Date(created + 2592000_000).toISOString());
        assert.equal(x.expires_at, x.max_expires_at);
        // a paid sandbox of the same age, of the same account, has no latest end
        const paid = fake.addSandbox("proj-a", { created_at: new Date(created).toISOString() });
        const y = await redu.sandboxes.extend(paid.id, 2 * 86400);
        assert.deepEqual([y.capped, y.max_expires_at], [false, null]);
    });

    test("setLifecycle: no max_spend for it (403 free_sandbox_options, null included), timeout_s at most 30 days; its idle pause changes as any sandbox's", async () => {
        noEndOffered();
        const free = fake.addSandbox("proj-a", { free: true });
        const cap = await refusal(redu.sandboxes.setLifecycle(free.id, { max_spend: 5 }));
        assert.deepEqual([cap.status, cap.code], [403, "free_sandbox_options"]);
        assert.match(cap.message, /takes no max_spend/);
        const lift = await refusal(redu.sandboxes.setLifecycle(free.id, { max_spend: null }));
        assert.deepEqual([lift.status, lift.code], [403, "free_sandbox_options"]);
        assert.deepEqual(fake.requestsTo("PUT", /\/lifecycle$/).at(-1)!.body, { max_spend: null });
        const long = await refusal(redu.sandboxes.setLifecycle(free.id, { timeout_s: 2592001 }));
        assert.deepEqual([long.status, long.code], [400, "validation_error"]);
        assert.match(long.message, /for the free sandbox/);
        const idle = await redu.sandboxes.setLifecycle(free.id, { idle_pause_s: 300 });
        assert.deepEqual(idle.changed.idle_pause_s, { from: null, to: 300 });
    });

    test("a resize of it is 403 free_sandbox_size: thrown at once, never sent again, and its size stays", async () => {
        const free = fake.addSandbox("proj-a", { free: true, vcpus: 1, memory_mb: 1024 });
        const e = await refusal(redu.sandboxes.resize(free.id, { vcpus: 2 }));
        assert.deepEqual([e.status, e.code], [403, "free_sandbox_size"]);
        assert.match(e.hint ?? "", /paid copy/);
        assert.equal(fake.requestsTo("POST", /\/resize$/).length, 1);
        const read = await redu.sandboxes.get(free.id);
        assert.deepEqual([read.vcpus, read.memory_mb, read.free], [1, 1024, true]);
    });
});

describe("limits: no_end, max_lifetime_s and free_sandbox", () => {
    test("read when redu answers them", async () => {
        noEndOffered();
        const l = await redu.sandboxes.limits();
        assert.deepEqual([l.no_end, l.max_lifetime_s], [true, 31536000]);
        const f = l.free_sandbox!;
        assert.deepEqual([f.available, f.reason, f.hours_used, f.hours_left, f.resets_at], [true, null, 12.5, 37.5, "2027-01-01T00:00:00.000Z"]);
        assert.deepEqual(f.size, { vcpus: 1, memory_mb: 1024 });
        assert.deepEqual([f.hours_per_month, f.month, f.sandbox_id], [50, "2026-12", null]);
        assert.match(f.counted ?? "", /suspended time does not/);
        assert.match(f.at_limit ?? "", /deleted/);
        // its own longest life, 30 days, whatever the account's own (365 days here, with no end on offer)
        assert.equal(f.max_lifetime_s, 2592000);
        fake.card = false;
        const n = await redu.sandboxes.limits();
        assert.deepEqual([n.no_end, n.max_lifetime_s], [false, 2592000]);
    });

    test("free_sandbox says why it cannot be had now", async () => {
        fake.freeSandboxView = { available: false, reason: { code: "trial_exhausted", message: "Your seven-day free trial has expired, and with it the free sandbox." }, hours_used: 0, hours_left: 50, resets_at: "2027-01-01T00:00:00.000Z" };
        const f = (await redu.sandboxes.limits()).free_sandbox!;
        assert.equal(f.available, false);
        assert.equal(f.reason?.code, "trial_exhausted");
        assert.equal(f.size, undefined);
    });

    test("absent from an API from before them: nothing breaks", async () => {
        fake.limitsLifetime = false;
        fake.freeSandboxView = null;
        const l: SandboxLimits = await redu.sandboxes.limits();
        assert.deepEqual([l.no_end, l.max_lifetime_s, l.free_sandbox], [undefined, undefined, undefined]);
        assert.equal(l.limits.sandboxes, 10);
        assert.deepEqual(l.snapshots, { limit: 10, used: 0 });
    });

    test("every field of free_sandbox may be absent: nothing breaks", async () => {
        fake.freeSandboxView = {};
        const empty: FreeSandboxLimits = (await redu.sandboxes.limits()).free_sandbox!;
        assert.deepEqual(empty, {});
        assert.deepEqual([empty.available, empty.reason, empty.size, empty.hours_left, empty.resets_at, empty.max_lifetime_s],
            [undefined, undefined, undefined, undefined, undefined, undefined]);
        fake.freeSandboxView = { hours_left: 3, sandbox_id: "6f1c2a7e-8b9d-4e3f-a1b2-c3d4e5f60718" };
        const some = (await redu.sandboxes.limits()).free_sandbox!;
        assert.deepEqual([some.hours_left, some.sandbox_id, some.available, some.max_lifetime_s], [3, "6f1c2a7e-8b9d-4e3f-a1b2-c3d4e5f60718", undefined, undefined]);
    });
});

describe("an ended sandbox's end_reason", () => {
    test("lost: a sandbox with no end that a hardware failure ended, as listEnded and getEnded read it", async () => {
        const lost = fake.addEnded("proj-a", { end_reason: "lost", spend: 4.2 });
        const page = await redu.sandboxes.listEnded();
        assert.deepEqual(page.sandboxes.map((s) => [s.id, s.end_reason]), [[lost.id, "lost"]]);
        const one = await redu.sandboxes.getEnded(lost.id);
        // a SandboxEndReason: a reason missing from that type fails `npm test`'s build
        const reason: SandboxEndReason = "lost";
        assert.equal(one.end_reason, reason);
        assert.equal(one.spend, 4.2);
    });
});

describe("codes", () => {
    test("the nine codes of no end and of the free sandbox are known, and are redu's own answers", () => {
        // a KnownErrorCode list: a code missing from that type fails `npm test`'s build
        const codes: KnownErrorCode[] = [
            "no_end_needs_card", "no_end_unavailable", "free_sandbox_options", "free_sandbox_mcp_only", "free_sandbox_exists",
            "free_sandbox_creating", "free_sandbox_hours_used", "free_sandbox_size", "free_sandbox_unavailable",
        ];
        assert.equal(new Set(codes).size, 9);
        for (const c of codes) assert.ok(SANDBOX_ANSWER_CODES.has(c), c);
    });

    test("a 503 no_end_unavailable is redu's answer, never taken for a lost one; a 503 without redu's code is", () => {
        const answered = new RedusError({ status: 503, code: "no_end_unavailable", message: ANSWERS.NO_END_UNAVAILABLE.message });
        assert.equal(isNoAnswer(answered, SANDBOX_ANSWER_CODES), false);
        // the known positive: a proxy's 503 page gets its code from the status, and is read again as an answer that never came
        const page = new RedusError({ status: 503, code: "service_unavailable", message: "redu answered HTTP 503 without its own error body." });
        assert.equal(isNoAnswer(page, SANDBOX_ANSWER_CODES), true);
    });
});
