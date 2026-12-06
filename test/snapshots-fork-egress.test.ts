/**
 * The routes of the API of 20 Nov 2026, against the fake redu: a create from a snapshot, egress rules at create,
 * snapshots (take, list, get, delete), fork, the connection log and its follow helper, and the request read that redu
 * now holds up to 10 s.
 */
import { test, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { FakeRedu, ANSWERS } from "./fake-redu.js";
import {
    Redu, RedusError, REQUEST_LIMIT_MS, REQUEST_READ_MIN_TIMEOUT_MS, SANDBOX_ANSWER_CODES, requestKindOf,
} from "../src/index.js";
import type { CreateSandboxInput, EgressEvent, EgressRule, PendingRequest } from "../src/index.js";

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

const U = "11111111-1111-4111-8111-111111111111";
const V = "22222222-2222-4222-8222-222222222222";

const ROOT = resolve(import.meta.dirname ?? new URL(".", import.meta.url).pathname, "..", "..");

/** Advice to list the snapshots before taking another: "listed" alone is not it. */
const LIST_FIRST = /\blist(?:Snapshots|_snapshots)?\b[^.;]*\bbefore you take another/i;

/**
 * The words `file` gives after `mark`: that line, and the comment lines that go on from it (" * ..." or "// ..."); a
 * table row is one line.
 */
function prose(file: string, mark: string): string {
    const text = readFileSync(resolve(ROOT, file), "utf8");
    const at = text.indexOf(mark);
    assert.ok(at >= 0, `${file} no longer says ${mark}: point this test at what it says now`);
    const lines = text.slice(at).split("\n");
    const out = [lines[0]!];
    for (const line of lines.slice(1)) {
        const m = /^\s*(?:\*(?!\/)|\/\/)\s?(.*)$/.exec(line);
        if (!m || m[1]!.trim() === "") break;
        out.push(m[1]!);
    }
    return out.join(" ");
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
    test("a fork, a snapshot's take and its delete are told apart by their ids' whole shapes", () => {
        assert.equal(requestKindOf(`sandbox-fork-${U}`), "fork");
        assert.equal(requestKindOf(`sandbox-snapshot-${U}`), "take_snapshot");
        assert.equal(requestKindOf(`SANDBOX-SNAPSHOT-${U.toUpperCase()}`), "take_snapshot");
        assert.equal(requestKindOf(`sandbox-snapshot-delete-${U}-${V}`), "delete_snapshot");
        assert.equal(requestKindOf(`sandbox-snapshot-get-${U}-${V}`), null);
        assert.equal(REQUEST_LIMIT_MS.fork, 45 * 60_000);
        assert.equal(REQUEST_LIMIT_MS.take_snapshot, 40 * 60_000);
        assert.equal(REQUEST_LIMIT_MS.delete_snapshot, 30 * 60_000);
    });

    test("every new code is one of redu's own answers, the four 5xx ones included", () => {
        for (const code of ["snapshot_not_found", "snapshot_limit_reached", "sandbox_busy_for_snapshot", "snapshot_not_possible",
            "snapshot_not_taken", "snapshot_outcome_unknown", "snapshot_unavailable", "snapshot_server_unavailable",
            "snapshot_deleting", "snapshot_in_progress", "fork_not_now", "fork_unsupported", "fork_no_room"]) {
            assert.ok(SANDBOX_ANSWER_CODES.has(code), code);
        }
    });
});

describe("create from a snapshot", () => {
    test("201: only the snapshot is sent (no template); the sandbox has from_snapshot and the snapshot's template", async () => {
        const snap = fake.addSnapshot("proj-a", { template: "ubuntu-python" });
        const s = await redu.sandboxes.create({ snapshot: snap.id, name: "copy-1" });
        assert.equal(s.from_snapshot, snap.id);
        assert.equal(s.template, "ubuntu-python");
        assert.equal(s.name, "copy-1");
        assert.deepEqual(fake.requestsTo("POST", /^\/v1\/sandboxes$/)[0]!.body, { snapshot: snap.id, name: "copy-1" });
    });

    test("template and snapshot together, or neither, are refused before any request", async () => {
        const both = { template: "ubuntu-node", snapshot: U } as unknown as CreateSandboxInput;
        await assert.rejects(redu.sandboxes.create(both), TypeError);
        await assert.rejects(redu.sandboxes.create({} as unknown as CreateSandboxInput), TypeError);
        assert.equal(fake.seen.length, 0);
    });

    test("the input type itself refuses both, and a rule with hosts and cidrs (compile-time checks)", () => {
        // @ts-expect-error a create takes a template or a snapshot, not both
        const both: CreateSandboxInput = { template: "ubuntu-node", snapshot: U };
        // @ts-expect-error a rule gives hosts or cidrs, not both
        const rule: EgressRule = { action: "allow", hosts: ["pypi.org"], cidrs: ["192.0.2.0/24"] };
        const portsAlone: EgressRule = { action: "deny", ports: [25, "8000-8999"] };
        assert.ok(both && rule && portsAlone);
    });

    test("404 snapshot_not_found for another account's snapshot; 409 snapshot_unavailable while it is being taken", async () => {
        const theirs = fake.addSnapshot("proj-b");
        assert.equal((await refusal(redu.sandboxes.create({ snapshot: theirs.id }))).code, "snapshot_not_found");
        const creating = fake.addSnapshot("proj-a", { status: "creating" });
        const e = await refusal(redu.sandboxes.create({ snapshot: creating.id }));
        assert.equal(e.status, 409);
        assert.equal(e.code, "snapshot_unavailable");
        assert.ok(e.hint);
    });

    test("503 snapshot_server_unavailable is thrown as it is, and the create is never sent again", async () => {
        const snap = fake.addSnapshot("proj-a");
        fake.nextCreateFailure = ANSWERS.SNAPSHOT_SERVER_UNAVAILABLE;
        const e = await refusal(redu.sandboxes.create({ snapshot: snap.id }));
        assert.equal(e.status, 503);
        assert.equal(e.code, "snapshot_server_unavailable");
        assert.equal(fake.requestsTo("POST", /^\/v1\/sandboxes$/).length, 1);
    });

    test("a 202 that ends 503 snapshot_server_unavailable is thrown at once, never read again as a lost answer", async () => {
        const snap = fake.addSnapshot("proj-a");
        fake.pendingReads.create = 2;
        fake.nextCreateFailure = ANSWERS.SNAPSHOT_SERVER_UNAVAILABLE;
        const e = await refusal(redu.sandboxes.create({ snapshot: snap.id }, { waitTimeoutMs: 2000 }));
        assert.equal(e.code, "snapshot_server_unavailable");
        assert.match(String(e.workflowId), /^sandbox-create-/);
        assert.equal(fake.requestsTo("GET", /\/requests\//).length, 3);
    });
});

describe("egress rules at create", () => {
    test("the policy is sent as given, and every read shows it as redu normalized it, with when it was set", async () => {
        const s = await redu.sandboxes.create({
            template: "ubuntu-node",
            egress: {
                default_action: "deny",
                rules: [
                    { action: "allow", hosts: ["PyPI.org.", "*.pythonhosted.org"], ports: ["443"] },
                    { action: "allow", cidrs: ["198.51.100.0/24", "203.0.113.7"], ports: ["8000-8999"] },
                ],
            },
        });
        const sent = fake.requestsTo("POST", /^\/v1\/sandboxes$/)[0]!.body as Record<string, unknown>;
        assert.deepEqual(sent.egress, {
            default_action: "deny",
            rules: [
                { action: "allow", hosts: ["PyPI.org.", "*.pythonhosted.org"], ports: ["443"] },
                { action: "allow", cidrs: ["198.51.100.0/24", "203.0.113.7"], ports: ["8000-8999"] },
            ],
        });
        const want = {
            default_action: "deny",
            rules: [
                { action: "allow", hosts: ["pypi.org", "*.pythonhosted.org"], ports: [443] },
                { action: "allow", cidrs: ["198.51.100.0/24", "203.0.113.7/32"], ports: ["8000-8999"] },
            ],
            updated_at: s.created_at,
        };
        assert.deepEqual(s.egress, want);
        assert.deepEqual((await redu.sandboxes.get(s.id)).egress, want);
    });

    test("a sandbox made without rules reads allow-all, with no time; no egress field is sent", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        assert.deepEqual(s.egress, { default_action: "allow", rules: [], updated_at: null });
        assert.equal("egress" in (fake.requestsTo("POST", /^\/v1\/sandboxes$/)[0]!.body as object), false);
    });

    test("rules refused as written: 400 validation_error with the schema's own sentence and where", async () => {
        const e = await refusal(redu.sandboxes.create({
            template: "ubuntu-node",
            egress: { default_action: "allow", rules: [{ action: "deny", hosts: ["a.example"], cidrs: ["192.0.2.0/24"] } as unknown as EgressRule] },
        }));
        assert.equal(e.status, 400);
        assert.equal(e.code, "validation_error");
        assert.equal(e.message, "A rule gives hosts or cidrs, not both: write two rules");
        assert.deepEqual((e.details as Array<{ path: unknown }>)[0]!.path, ["egress", "rules", 0]);
    });

    test("a create from a snapshot takes egress rules too", async () => {
        const snap = fake.addSnapshot("proj-a");
        const s = await redu.sandboxes.create({ snapshot: snap.id, egress: { default_action: "deny" } });
        assert.deepEqual(s.egress, { default_action: "deny", rules: [], updated_at: s.created_at });
    });
});

describe("snapshots", () => {
    test("takeSnapshot: 201 with the snapshot; the name is sent; no Idempotency-Key unless given", async () => {
        const s = fake.addSandbox("proj-a");
        const snap = await redu.sandboxes.takeSnapshot(s.id, { name: "before-upgrade" });
        assert.equal(snap.sandbox_id, s.id);
        assert.equal(snap.name, "before-upgrade");
        assert.equal(snap.status, "available");
        assert.equal(snap.template, "ubuntu-node");
        assert.equal(typeof snap.size_bytes, "number");
        const r = fake.requestsTo("POST", /\/snapshots$/)[0]!;
        assert.deepEqual(r.body, { name: "before-upgrade" });
        assert.equal(r.headers["idempotency-key"], undefined);
        await redu.sandboxes.takeSnapshot(s.id, {}, { idempotencyKey: "snap-1" });
        assert.equal(fake.requestsTo("POST", /\/snapshots$/)[1]!.headers["idempotency-key"], "snap-1");
        assert.deepEqual(fake.requestsTo("POST", /\/snapshots$/)[1]!.body, {});
    });

    test("a 202 is waited on through sandbox-snapshot-<sandbox id> until its 201 with the snapshot", async () => {
        const s = fake.addSandbox("proj-a");
        fake.pendingWave.take = 2;
        const snap = await redu.sandboxes.takeSnapshot(s.id);
        assert.equal(snap.sandbox_id, s.id);
        const reads = fake.requestsTo("GET", /\/requests\//);
        assert.equal(reads.length, 3);
        assert.equal(reads[0]!.path, `/v1/sandboxes/requests/sandbox-snapshot-${s.id}`);
    });

    test("wait: false hands back the 202; waitForRequest then answers take_snapshot with the snapshot", async () => {
        const s = fake.addSandbox("proj-a");
        fake.pendingWave.take = 1;
        const p = await redu.sandboxes.takeSnapshot(s.id, undefined, { wait: false }) as PendingRequest;
        assert.equal(p.status, "pending");
        assert.equal(p.workflow_id, `sandbox-snapshot-${s.id}`);
        const st = await redu.sandboxes.waitForRequest(p.workflow_id);
        assert.ok(st.done && st.kind === "take_snapshot");
        assert.equal(st.snapshot.sandbox_id, s.id);
    });

    test("409 snapshot_in_progress while a take of the same sandbox runs, with where to wait for it", async () => {
        const s = fake.addSandbox("proj-a");
        fake.pendingWave.take = 3;
        await redu.sandboxes.takeSnapshot(s.id, undefined, { wait: false });
        const e = await refusal(redu.sandboxes.takeSnapshot(s.id));
        assert.equal(e.status, 409);
        assert.equal(e.code, "snapshot_in_progress");
        assert.match(String(e.hint), new RegExp(`sandbox-snapshot-${s.id}`));
    });

    test("the take's refusals are thrown with their codes: busy, not possible, limit reached, not found", async () => {
        const s = fake.addSandbox("proj-a");
        fake.nextSnapshotFailure = ANSWERS.SNAPSHOT_SANDBOX_BUSY;
        assert.equal((await refusal(redu.sandboxes.takeSnapshot(s.id))).code, "sandbox_busy_for_snapshot");
        await redu.sandboxes.suspend(s.id);
        assert.equal((await refusal(redu.sandboxes.takeSnapshot(s.id))).code, "snapshot_not_possible");
        await redu.sandboxes.resume(s.id);
        fake.snapshotLimit = 1;
        await redu.sandboxes.takeSnapshot(s.id);
        const limit = await refusal(redu.sandboxes.takeSnapshot(s.id));
        assert.equal(limit.code, "snapshot_limit_reached");
        assert.equal(limit.status, 409);
        const theirs = fake.addSandbox("proj-b");
        assert.equal((await refusal(redu.sandboxes.takeSnapshot(theirs.id))).code, "sandbox_not_found");
    });

    test("503 snapshot_not_taken: nothing kept; thrown with its code, never sent again", async () => {
        const s = fake.addSandbox("proj-a");
        fake.nextSnapshotFailure = ANSWERS.SNAPSHOT_NOT_TAKEN;
        const e = await refusal(redu.sandboxes.takeSnapshot(s.id));
        assert.equal(e.status, 503);
        assert.equal(e.code, "snapshot_not_taken");
        assert.equal(fake.requestsTo("POST", /\/snapshots$/).length, 1);
    });

    test("503 snapshot_outcome_unknown is a code of its own (it may exist), thrown and never sent again", async () => {
        const s = fake.addSandbox("proj-a");
        fake.nextSnapshotFailure = ANSWERS.SNAPSHOT_OUTCOME_UNKNOWN;
        const e = await refusal(redu.sandboxes.takeSnapshot(s.id));
        assert.equal(e.status, 503);
        assert.equal(e.code, "snapshot_outcome_unknown");
        assert.notEqual(e.code, "snapshot_not_taken");
        assert.match(String(e.hint), /before you take another/);
        assert.equal(fake.requestsTo("POST", /\/snapshots$/).length, 1);
    });

    test("503 snapshot_outcome_unknown: a snapshot it took is never listed, yet counts against the limit", async () => {
        // a snapshot's take records no row for such a take, and only rows are listed
        // so a list without it cannot say that nothing was taken
        const s = fake.addSandbox("proj-a");
        fake.snapshotLimit = 1;
        fake.nextSnapshotFailure = ANSWERS.SNAPSHOT_OUTCOME_UNKNOWN;
        fake.outcomeUnknownTook = true;
        assert.equal((await refusal(redu.sandboxes.takeSnapshot(s.id))).code, "snapshot_outcome_unknown");
        assert.deepEqual(await redu.sandboxes.listSnapshots(), []);
        const next = await refusal(redu.sandboxes.takeSnapshot(s.id));
        assert.equal(next.code, "snapshot_limit_reached");
    });

    test("what the client says of snapshot_outcome_unknown never sends the caller to the list: such a snapshot is never listed", () => {
        // The known positive: the advice this test refuses, as the client gave it before (it led a caller to read an empty
        // list as "nothing was taken", and to take another).
        assert.match("the snapshot MAY exist: `listSnapshots()` before you take another", LIST_FIRST);
        assert.match("list your snapshots (listSnapshots) before you take another", LIST_FIRST);
        assert.doesNotMatch("it is never listed (listSnapshots cannot show it). Wait before you take another", LIST_FIRST);
        for (const [file, mark] of [
            ["docs/reference.md", "| `503 snapshot_outcome_unknown` |"],
            ["src/sandboxes.ts", "503 snapshot_outcome_unknown:"],
            ["src/errors.ts", "snapshot_outcome_unknown: the take"],
        ] as const) {
            const words = prose(file, mark);
            assert.match(words, /never listed/i, `${file}: ${words}`);
            assert.doesNotMatch(words, LIST_FIRST, `${file}: ${words}`);
        }
    });

    test("a take whose request ends 503 snapshot_outcome_unknown is thrown at once with its workflowId", async () => {
        const s = fake.addSandbox("proj-a");
        fake.pendingWave.take = 1;
        fake.nextSnapshotFailure = ANSWERS.SNAPSHOT_OUTCOME_UNKNOWN;
        const e = await refusal(redu.sandboxes.takeSnapshot(s.id, undefined, { waitTimeoutMs: 2000 }));
        assert.equal(e.code, "snapshot_outcome_unknown");
        assert.equal(e.workflowId, `sandbox-snapshot-${s.id}`);
        // one 202, then the outcome: a 503 of redu's own is never read again as an answer that did not come
        assert.equal(fake.requestsTo("GET", /\/requests\//).length, 2);
    });

    test("a lost answer to a take is thrown, never sent again; the snapshot may exist, and listSnapshots shows it", async () => {
        const s = fake.addSandbox("proj-a");
        fake.inject({ method: "POST", path: /\/snapshots$/, dropAfter: true });
        const e = await refusal(redu.sandboxes.takeSnapshot(s.id));
        assert.equal(e.code, "network_error");
        assert.equal(fake.requestsTo("POST", /\/snapshots$/).length, 1);
        assert.deepEqual((await redu.sandboxes.listSnapshots()).map((x) => x.sandbox_id), [s.id]);
    });

    test("listSnapshots: the caller's, oldest first; a 202 is asked again", async () => {
        const a = fake.addSnapshot("proj-a", { name: "a" });
        fake.addSnapshot("proj-b");
        const b = fake.addSnapshot("proj-a", { name: "b", status: "creating" });
        fake.pendingWave.snapshots = 1;
        const list = await redu.sandboxes.listSnapshots();
        assert.deepEqual(list.map((x) => x.id), [a.id, b.id]);
        assert.equal(list[1]!.status, "creating");
        assert.equal(fake.requestsTo("GET", /\/snapshots$/).length, 2);
    });

    test("getSnapshot: 200; 404 snapshot_not_found for another account's; 400 for an id that is not a UUID", async () => {
        const mine = fake.addSnapshot("proj-a");
        assert.equal((await redu.sandboxes.getSnapshot(mine.id)).id, mine.id);
        const theirs = fake.addSnapshot("proj-b");
        const e = await refusal(redu.sandboxes.getSnapshot(theirs.id));
        assert.equal(e.status, 404);
        assert.equal(e.code, "snapshot_not_found");
        assert.equal((await refusal(redu.sandboxes.getSnapshot("nope"))).code, "validation_error");
    });

    test("deleteSnapshot: 204 with no body; it is gone from the list; 404 after", async () => {
        const snap = fake.addSnapshot("proj-a");
        await redu.sandboxes.deleteSnapshot(snap.id);
        const r = fake.requestsTo("DELETE", /\/snapshots\//)[0]!;
        assert.equal(r.body, undefined);
        assert.deepEqual(await redu.sandboxes.listSnapshots(), []);
        assert.equal((await refusal(redu.sandboxes.deleteSnapshot(snap.id))).code, "snapshot_not_found");
    });

    test("deleteSnapshot: a 202 is waited on until its 204; wait: false hands it back", async () => {
        const one = fake.addSnapshot("proj-a");
        fake.pendingWave.snapshotDelete = 2;
        await redu.sandboxes.deleteSnapshot(one.id);
        assert.equal(fake.requestsTo("GET", /\/requests\/sandbox-snapshot-delete-/).length, 3);
        const two = fake.addSnapshot("proj-a");
        fake.pendingWave.snapshotDelete = 1;
        const p = (await redu.sandboxes.deleteSnapshot(two.id, { wait: false })) as PendingRequest;
        assert.ok(p.workflow_id.startsWith(`sandbox-snapshot-delete-${two.id}-`));
        const st = await redu.sandboxes.waitForRequest(p.workflow_id);
        assert.ok(st.done && st.kind === "delete_snapshot");
    });

    test("409 snapshot_deleting for a snapshot still being taken, at once or at the request's end", async () => {
        const creating = fake.addSnapshot("proj-a", { status: "creating" });
        assert.equal((await refusal(redu.sandboxes.deleteSnapshot(creating.id))).code, "snapshot_deleting");
        fake.pendingWave.snapshotDelete = 1;
        const e = await refusal(redu.sandboxes.deleteSnapshot(creating.id));
        assert.equal(e.code, "snapshot_deleting");
        assert.match(String(e.workflowId), /^sandbox-snapshot-delete-/);
    });
});

describe("fork", () => {
    test("201: a new sandbox with forked_from, the original's template; no options sends {}", async () => {
        const s = fake.addSandbox("proj-a", { template: "ubuntu-python" });
        const f = await redu.sandboxes.fork(s.id);
        assert.notEqual(f.id, s.id);
        assert.equal(f.forked_from, s.id);
        assert.equal(f.template, "ubuntu-python");
        const r = fake.requestsTo("POST", /\/fork$/)[0]!;
        assert.deepEqual(r.body, {});
        assert.equal(r.headers["idempotency-key"], undefined);
    });

    test("the given options are sent exactly; an idempotencyKey goes in Idempotency-Key", async () => {
        const s = fake.addSandbox("proj-a");
        const f = await redu.sandboxes.fork(s.id, { name: "try-b", timeout_s: 600, env: { MODE: "b" }, max_spend: 0.5 }, { idempotencyKey: "fork-1" });
        assert.equal(f.name, "try-b");
        const r = fake.requestsTo("POST", /\/fork$/)[0]!;
        assert.deepEqual(r.body, { name: "try-b", timeout_s: 600, env: { MODE: "b" }, max_spend: 0.5 });
        assert.equal(r.headers["idempotency-key"], "fork-1");
    });

    test("the copy keeps the original's egress rules; a public original's copy is public, with no names", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node", public: true, egress: { default_action: "deny", rules: [{ action: "allow", hosts: ["pypi.org"] }] } });
        const f = await redu.sandboxes.fork(s.id);
        assert.equal(f.public, true);
        assert.deepEqual(f.dns, []);
        assert.deepEqual(f.egress?.rules, [{ action: "allow", hosts: ["pypi.org"] }]);
        assert.equal(f.egress?.default_action, "deny");
    });

    test("a 202 is waited on through sandbox-fork-<op> until its 201 with the copy; wait: false hands it back", async () => {
        const s = fake.addSandbox("proj-a");
        fake.pendingWave.fork = 2;
        const f = await redu.sandboxes.fork(s.id);
        assert.equal(f.forked_from, s.id);
        assert.equal(fake.requestsTo("GET", /\/requests\/sandbox-fork-/).length, 3);
        fake.pendingWave.fork = 1;
        const p = await redu.sandboxes.fork(s.id, undefined, { wait: false });
        assert.ok("workflow_id" in p && p.workflow_id.startsWith("sandbox-fork-"));
        const st = await redu.sandboxes.waitForRequest(p.workflow_id);
        assert.ok(st.done && st.kind === "fork");
        assert.equal(st.sandbox.forked_from, s.id);
    });

    test("409 fork_not_now, fork_unsupported, sandbox_not_running and 404 sandbox_not_found are thrown with their codes", async () => {
        const s = fake.addSandbox("proj-a");
        fake.nextForkFailure = ANSWERS.FORK_NOT_NOW;
        assert.equal((await refusal(redu.sandboxes.fork(s.id))).code, "fork_not_now");
        fake.nextForkFailure = ANSWERS.FORK_UNSUPPORTED;
        assert.equal((await refusal(redu.sandboxes.fork(s.id))).code, "fork_unsupported");
        const theirs = fake.addSandbox("proj-b");
        assert.equal((await refusal(redu.sandboxes.fork(theirs.id))).code, "sandbox_not_found");
        fake.pendingReads.delete = 5;
        await redu.sandboxes.delete(s.id, { wait: false });
        assert.equal((await refusal(redu.sandboxes.fork(s.id))).code, "sandbox_not_running");
    });

    test("503 fork_no_room at once is thrown and never sent again; at a request's end it is thrown at once", async () => {
        const s = fake.addSandbox("proj-a");
        fake.nextForkFailure = ANSWERS.FORK_NO_ROOM;
        const e = await refusal(redu.sandboxes.fork(s.id));
        assert.equal(e.status, 503);
        assert.equal(e.code, "fork_no_room");
        assert.equal(fake.requestsTo("POST", /\/fork$/).length, 1);
        fake.pendingWave.fork = 1;
        fake.nextForkFailure = ANSWERS.FORK_NO_ROOM;
        const late = await refusal(redu.sandboxes.fork(s.id, undefined, { waitTimeoutMs: 2000 }));
        assert.equal(late.code, "fork_no_room");
        assert.match(String(late.workflowId), /^sandbox-fork-/);
        assert.equal(fake.requestsTo("GET", /\/requests\/sandbox-fork-/).length, 2);
    });

    test("a lost answer to a fork is thrown, never sent again (a second fork makes a second copy)", async () => {
        const s = fake.addSandbox("proj-a");
        fake.inject({ method: "POST", path: /\/fork$/, dropAfter: true });
        const e = await refusal(redu.sandboxes.fork(s.id));
        assert.equal(e.code, "network_error");
        assert.equal(fake.requestsTo("POST", /\/fork$/).length, 1);
    });

    test("waiting past waitTimeoutMs: wait_timeout with a hint not to fork again", async () => {
        const s = fake.addSandbox("proj-a");
        fake.pendingWave.fork = 1000;
        const e = await refusal(redu.sandboxes.fork(s.id, {}, { waitTimeoutMs: 30 }));
        assert.equal(e.code, "wait_timeout");
        assert.match(String(e.hint), /two copies/);
    });
});

const connect = (host: string, port = 443) => ({
    type: "connect", host, claimed_host: null, address: "198.51.100.7", requested_address: null, port, protocol: "tls",
});

describe("the connection log", () => {
    test("egressLog: since and limit in the query; one page as redu answers it, other records scanned past", async () => {
        const s = fake.addSandbox("proj-a");
        fake.logEgress(s.id, [connect("pypi.org"), "other", { type: "denied", connect_seq: 1, rule: "default" }, "other"]);
        const page = await redu.sandboxes.egressLog(s.id, { since: 0, limit: 10 });
        assert.equal(fake.seen.at(-1)!.query.get("since"), "0");
        assert.equal(fake.seen.at(-1)!.query.get("limit"), "10");
        assert.deepEqual(page.events.map((e) => [e.type, e.seq]), [["connect", 1], ["denied", 3]]);
        assert.equal(page.next_since, 4);
        assert.equal(page.more, false);
        const d = page.events[1]!;
        assert.ok(d.type === "denied" && d.rule === "default" && d.connect_seq === 1);
    });

    test("egressLog: limit cuts a page (more: true), the next page starts from next_since", async () => {
        const s = fake.addSandbox("proj-a");
        fake.logEgress(s.id, [connect("a.example"), connect("b.example"), connect("c.example")]);
        const p1 = await redu.sandboxes.egressLog(s.id, { limit: 2 });
        assert.deepEqual(p1.events.map((e) => e.seq), [1, 2]);
        assert.equal(p1.more, true);
        const p2 = await redu.sandboxes.egressLog(s.id, { since: p1.next_since, limit: 2 });
        assert.deepEqual(p2.events.map((e) => e.seq), [3]);
        assert.equal(p2.more, false);
        assert.equal(fake.seen.at(-1)!.query.get("since"), "2");
    });

    test("egressLog: a 202 and a dropped answer are read again; 404 sandbox_not_found; a bad since is refused before sending", async () => {
        const s = fake.addSandbox("proj-a");
        fake.pendingWave.egressLog = 1;
        fake.inject({ method: "GET", path: /\/egress\/log$/, drop: true });
        assert.deepEqual((await redu.sandboxes.egressLog(s.id)).events, []);
        assert.equal(fake.requestsTo("GET", /\/egress\/log$/).length, 3);
        const theirs = fake.addSandbox("proj-b");
        assert.equal((await refusal(redu.sandboxes.egressLog(theirs.id))).code, "sandbox_not_found");
        const n = fake.seen.length;
        await assert.rejects(redu.sandboxes.egressLog(s.id, { since: -1 }), TypeError);
        await assert.rejects(redu.sandboxes.egressLog(s.id, { limit: 0 }), TypeError);
        assert.equal(fake.seen.length, n);
    });

    test("egressEvents follows next_since page after page, every event once and in order, to more: false", async () => {
        const s = fake.addSandbox("proj-a");
        fake.logEgress(s.id, [connect("a.example"), "other", connect("b.example"), { type: "closed", connect_seq: 1, bytes_out: 10, bytes_in: 20, duration_ms: 5 }, connect("c.example")]);
        const events = await collect(redu.sandboxes.egressEvents(s.id, { limit: 2 }));
        assert.deepEqual(events.map((e) => e.seq), [1, 3, 4, 5]);
        // the second page ends the log (more: false): no third request
        const sinces = fake.requestsTo("GET", /\/egress\/log$/).map((r) => r.query.get("since"));
        assert.deepEqual(sinces, ["0", "3"]);
        assert.ok(fake.requestsTo("GET", /\/egress\/log$/).every((r) => r.query.get("limit") === "2"));
    });

    test("an empty page that says more: true (a stretch of records that are not connections) is followed, not the end", async () => {
        const s = fake.addSandbox("proj-a");
        fake.egressScanMax = 3;
        fake.logEgress(s.id, ["other", "other", "other", "other", connect("late.example")]);
        const events = await collect(redu.sandboxes.egressEvents(s.id));
        assert.deepEqual(events.map((e) => (e as Extract<EgressEvent, { type: "connect" }>).host), ["late.example"]);
        const pages = fake.requestsTo("GET", /\/egress\/log$/);
        assert.equal(pages.length, 2);
        assert.deepEqual(pages.map((r) => r.query.get("since")), ["0", "3"]);
    });

    test("an empty log: no events, one request", async () => {
        const s = fake.addSandbox("proj-a");
        assert.deepEqual(await collect(redu.sandboxes.egressEvents(s.id)), []);
        assert.equal(fake.requestsTo("GET", /\/egress\/log$/).length, 1);
    });

    test("since: the follow starts after it", async () => {
        const s = fake.addSandbox("proj-a");
        fake.logEgress(s.id, [connect("a.example"), connect("b.example"), connect("c.example")]);
        assert.deepEqual((await collect(redu.sandboxes.egressEvents(s.id, { since: 2 }))).map((e) => e.seq), [3]);
    });

    test("an answer without `more` ends at its first empty page", async () => {
        const s = fake.addSandbox("proj-a");
        const path = new RegExp(`/${s.id}/egress/log$`);
        fake.inject({ method: "GET", path, respond: { status: 200, json: { events: [{ ...connect("a.example"), seq: 1, at: null }], next_since: 1 } } });
        fake.inject({ method: "GET", path, respond: { status: 200, json: { events: [], next_since: 1 } } });
        const events = await collect(redu.sandboxes.egressEvents(s.id));
        assert.deepEqual(events.map((e) => e.seq), [1]);
        assert.equal(fake.requestsTo("GET", /\/egress\/log$/).length, 2);
    });

    test("the no-loop guard: a next_since that does not move past since ends the follow, with no event twice", async () => {
        const s = fake.addSandbox("proj-a");
        const path = new RegExp(`/${s.id}/egress/log$`);
        // a broken answer, the same each time: more: true, and next_since stuck at 7
        fake.inject({
            method: "GET", path, times: 50,
            respond: { status: 200, json: { events: [{ ...connect("a.example"), seq: 7, at: null }], next_since: 7, more: true } },
        });
        const events = await collect(redu.sandboxes.egressEvents(s.id));
        assert.deepEqual(events.map((e) => e.seq), [7]);
        // since=0 answered next_since 7 (moved: asked again), since=7 answered next_since 7 again (stuck: ended)
        assert.deepEqual(fake.requestsTo("GET", /\/egress\/log$/).map((r) => r.query.get("since")), ["0", "7"]);
    });

    test("a next_since that goes backwards ends the follow too", async () => {
        const s = fake.addSandbox("proj-a");
        const path = new RegExp(`/${s.id}/egress/log$`);
        fake.inject({ method: "GET", path, respond: { status: 200, json: { events: [], next_since: 3, more: true } } });
        fake.inject({ method: "GET", path, times: 50, respond: { status: 200, json: { events: [], next_since: 1, more: true } } });
        assert.deepEqual(await collect(redu.sandboxes.egressEvents(s.id)), []);
        assert.equal(fake.requestsTo("GET", /\/egress\/log$/).length, 2);
    });
});

describe("reading a request redu holds up to 10 s", () => {
    test("the read is never cut before REQUEST_READ_MIN_TIMEOUT_MS, whatever requestTimeoutMs says", async () => {
        assert.equal(REQUEST_READ_MIN_TIMEOUT_MS, 60_000);
        const short = client({ requestTimeoutMs: 100 });
        const s = fake.addSandbox("proj-a");
        fake.pendingWave.take = 1;
        fake.requestHoldMs = 400;
        const snap = await short.sandboxes.takeSnapshot(s.id);
        assert.equal(snap.sandbox_id, s.id);
        // one held read (its 202 after 400 ms, past the 100 ms timeout), then the 201; the held read was not cut (a read
        // cut at 100 ms would be read again at once, and the take would end before the hold did: so wait it out)
        assert.equal(fake.requestsTo("GET", /\/requests\//).length, 2);
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.equal(fake.cutReads, 0);
    });

    test("the fake sees a held read that its client cut (the known positive of the check above)", async () => {
        const s = fake.addSandbox("proj-a");
        fake.pendingWave.take = 2;
        fake.requestHoldMs = 300;
        const p = await redu.sandboxes.takeSnapshot(s.id, undefined, { wait: false }) as PendingRequest;
        await assert.rejects(fetch(`${fake.url}/v1/sandboxes/requests/${p.workflow_id}`, {
            headers: { "x-api-key": "key-ok" }, signal: AbortSignal.timeout(50),
        }));
        await new Promise((resolve) => setTimeout(resolve, 450));
        assert.equal(fake.cutReads, 1);
    });

    test("a held read counts toward the poll interval: the next read goes out at once", async () => {
        const slow = client({ pollIntervalMs: 300 });
        const s = fake.addSandbox("proj-a");
        fake.pendingWave.fork = 3;
        fake.requestHoldMs = 400;
        await slow.sandboxes.fork(s.id);
        const at = fake.requestsTo("GET", /\/requests\//).map((r) => r.at);
        assert.equal(at.length, 4);
        // each read was held 400 ms; with the poll interval slept after it as well, the gaps would be 700 ms
        for (let i = 1; i < at.length; i++) assert.ok(at[i]! - at[i - 1]! < 550, `gap ${at[i]! - at[i - 1]!} ms`);
    });

    test("an API that answers 202 at once is still read every pollIntervalMs, never in a tight loop", async () => {
        const slow = client({ pollIntervalMs: 300 });
        const s = fake.addSandbox("proj-a");
        fake.pendingWave.fork = 3;
        await slow.sandboxes.fork(s.id);
        const at = fake.requestsTo("GET", /\/requests\//).map((r) => r.at);
        assert.equal(at.length, 4);
        for (let i = 1; i < at.length; i++) assert.ok(at[i]! - at[i - 1]! >= 250, `gap ${at[i]! - at[i - 1]!} ms`);
    });
});
