/**
 * The routes and fields of the API of 21 Nov 2026, against the fake redu: a
 * running sandbox's egress change, volumes at create, a sandbox's own resize range, and the storage prices of templates
 * and snapshots.
 */
import { test, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { FakeRedu, ANSWERS } from "./fake-redu.js";
import { Redu, RedusError, REQUEST_LIMIT_MS, SANDBOX_ANSWER_CODES, SANDBOX_VOLUMES_MAX, requestKindOf } from "../src/index.js";
import type {
    CreateSandboxInput, EgressChanged, PendingRequest, SandboxPrice, SandboxResizeRange, Snapshot, SnapshotPrice,
} from "../src/index.js";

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

const lastBody = () => fake.seen.at(-1)!.body as Record<string, unknown>;
const U = "11111111-1111-4111-8111-111111111111";

beforeEach(async () => {
    fake = new FakeRedu();
    await fake.start();
    redu = client();
});
afterEach(async () => {
    await fake.stop();
});

describe("changeEgress", () => {
    test("200: PUT with the policy as given, no Idempotency-Key; the answer and every read show the new rules", async () => {
        const s = fake.addSandbox("proj-a");
        fake.connectionsClosed = 3;
        const c: EgressChanged = await redu.sandboxes.changeEgress(s.id, {
            default_action: "deny",
            rules: [{ action: "allow", hosts: ["PyPI.org."], ports: ["443"] }, { action: "allow", cidrs: ["203.0.113.7"] }],
        });
        const sent = fake.seen.at(-1)!;
        assert.deepEqual([sent.method, sent.path], ["PUT", `/v1/sandboxes/${s.id}/egress`]);
        assert.equal(sent.headers["idempotency-key"], undefined);
        assert.deepEqual(lastBody(), {
            default_action: "deny",
            rules: [{ action: "allow", hosts: ["PyPI.org."], ports: ["443"] }, { action: "allow", cidrs: ["203.0.113.7"] }],
        });
        assert.equal(c.id, s.id);
        assert.equal(c.connections_closed, 3);
        assert.deepEqual([c.egress.default_action, c.egress.rules], ["deny", [
            { action: "allow", hosts: ["pypi.org"], ports: [443] }, { action: "allow", cidrs: ["203.0.113.7/32"] },
        ]]);
        assert.ok(c.egress.updated_at);
        assert.deepEqual((await redu.sandboxes.get(s.id)).egress, c.egress);
    });

    test("{ default_action: \"allow\" } sends only that and removes every rule; connections_closed may be null", async () => {
        const s = fake.addSandbox("proj-a", { egress: { default_action: "deny", rules: [{ action: "allow", ports: [443] }], updated_at: new Date().toISOString() } });
        fake.connectionsClosed = null;
        const c = await redu.sandboxes.changeEgress(s.id, { default_action: "allow" });
        assert.deepEqual(lastBody(), { default_action: "allow" });
        assert.deepEqual([c.egress.default_action, c.egress.rules, c.connections_closed], ["allow", [], null]);
    });

    test("a 202 is waited on through sandbox-egress-rules-<id> until its 200; wait: false hands it back", async () => {
        const s = fake.addSandbox("proj-a");
        const wf = `sandbox-egress-rules-${s.id}`;
        assert.equal(requestKindOf(wf), "change_egress");
        assert.equal(REQUEST_LIMIT_MS.change_egress, 15 * 60_000);
        fake.pendingEgress = 2;
        const c = await redu.sandboxes.changeEgress(s.id, { default_action: "deny" });
        assert.equal(c.egress.default_action, "deny");
        assert.equal(fake.requestsTo("GET", new RegExp(`/requests/${wf}$`)).length, 3);
        fake.pendingEgress = 1;
        const p = await redu.sandboxes.changeEgress(s.id, { default_action: "allow" }, { wait: false });
        assert.equal((p as PendingRequest).workflow_id, wf);
        const st = await redu.sandboxes.waitForRequest(wf);
        assert.ok(st.done && st.kind === "change_egress" && st.changed.egress.default_action === "allow");
        assert.equal(fake.requestsTo("PUT", /\/egress$/).length, 2);
    });

    test("no default_action: refused before any request", async () => {
        const n = fake.seen.length;
        await assert.rejects(redu.sandboxes.changeEgress(U, {} as never), TypeError);
        assert.equal(fake.seen.length, n);
    });

    test("the route's refusals are thrown with their codes, each sent once: busy, unavailable, suspended, ending, not found", async () => {
        const s = fake.addSandbox("proj-a");
        fake.pendingEgress = 5;
        await redu.sandboxes.changeEgress(s.id, { default_action: "deny" }, { wait: false });
        const busy = await refusal(redu.sandboxes.changeEgress(s.id, { default_action: "allow" }));
        assert.deepEqual([busy.status, busy.code], [409, "egress_change_busy"]);
        assert.match(busy.hint!, new RegExp(`sandbox-egress-rules-${s.id}`));
        fake.egressChangeOffered = false;
        const off = await refusal(redu.sandboxes.changeEgress(fake.addSandbox("proj-a").id, { default_action: "deny" }));
        assert.deepEqual([off.status, off.code, off.hint], [409, "egress_change_unavailable", ANSWERS.EGRESS_CHANGE_UNAVAILABLE.hint]);
        fake.egressChangeOffered = true;
        const sus = await refusal(redu.sandboxes.changeEgress(fake.addSandbox("proj-a", { status: "suspended" }).id, { default_action: "deny" }));
        assert.deepEqual([sus.status, sus.code], [409, "sandbox_suspended"]);
        const ending = fake.addSandbox("proj-a");
        fake.rows.get(ending.id)!.deleting = true;
        assert.equal((await refusal(redu.sandboxes.changeEgress(ending.id, { default_action: "deny" }))).code, "sandbox_ending");
        const theirs = fake.addSandbox("proj-b");
        assert.equal((await refusal(redu.sandboxes.changeEgress(theirs.id, { default_action: "deny" }))).code, "sandbox_not_found");
        assert.equal(fake.requestsTo("PUT", /\/egress$/).length, 6);
    });

    test("a policy the schema refuses is 400 validation_error with its sentence", async () => {
        const s = fake.addSandbox("proj-a");
        const e = await refusal(redu.sandboxes.changeEgress(s.id, {
            default_action: "deny", rules: [{ action: "allow", hosts: ["a.example.com"], cidrs: ["192.0.2.0/24"] }] as never,
        }));
        assert.deepEqual([e.status, e.code], [400, "validation_error"]);
        assert.match(e.message, /hosts or cidrs, not both/);
    });

    test("egress_change_unsupported, egress_not_filtered, sandbox_changing and egress_rules_refused are thrown as they are", async () => {
        for (const a of [ANSWERS.EGRESS_CHANGE_UNSUPPORTED, ANSWERS.EGRESS_NOT_FILTERED, ANSWERS.SANDBOX_CHANGING, ANSWERS.EGRESS_REFUSED]) {
            fake.nextEgressFailure = a;
            const e = await refusal(redu.sandboxes.changeEgress(fake.addSandbox("proj-a").id, { default_action: "deny" }));
            assert.deepEqual([e.status, e.code, e.message, e.hint], [a.status, a.code, a.message, a.hint]);
        }
    });

    test("502 egress_change_outcome_unknown is redu's answer: thrown at once and at a request's end, never sent again", async () => {
        const a = ANSWERS.EGRESS_OUTCOME_UNKNOWN;
        assert.ok(SANDBOX_ANSWER_CODES.has(a.code));
        const s = fake.addSandbox("proj-a");
        fake.nextEgressFailure = a;
        assert.equal((await refusal(redu.sandboxes.changeEgress(s.id, { default_action: "deny" }))).code, a.code);
        fake.nextEgressFailure = a;
        fake.pendingEgress = 1;
        const before = fake.requestsTo("GET", /\/requests\//).length;
        const e = await refusal(redu.sandboxes.changeEgress(s.id, { default_action: "deny" }, { waitTimeoutMs: 2000 }));
        assert.deepEqual([e.status, e.code, e.workflowId], [502, a.code, `sandbox-egress-rules-${s.id}`]);
        assert.equal(fake.requestsTo("GET", /\/requests\//).length - before, 2);
        assert.equal(fake.requestsTo("PUT", /\/egress$/).length, 2);
    });

    test("waiting past waitTimeoutMs: wait_timeout with a hint not to change the rules again", async () => {
        const s = fake.addSandbox("proj-a");
        fake.pendingEgress = 1000;
        const e = await refusal(redu.sandboxes.changeEgress(s.id, { default_action: "deny" }, { waitTimeoutMs: 30 }));
        assert.equal(e.code, "wait_timeout");
        assert.match(e.hint!, /egress_change_busy/);
    });
});

describe("volumes at create", () => {
    test("sent as given; the sandbox reads its volumes back, mounted where asked or at /mnt/volumes/<id>", async () => {
        assert.equal(SANDBOX_VOLUMES_MAX, 2);
        const a = fake.addVolume("proj-a");
        const b = fake.addVolume("proj-a");
        const s = await redu.sandboxes.create({
            template: "ubuntu-node", volumes: [{ id: a.id.toUpperCase(), mount_path: "/work/", format: false }, { id: b.id }],
        });
        assert.deepEqual(lastBody(), { template: "ubuntu-node", volumes: [{ id: a.id.toUpperCase(), mount_path: "/work/", format: false }, { id: b.id }] });
        assert.deepEqual(s.volumes, [
            { volume_id: a.id, mount_path: "/work", status: "attached" },
            { volume_id: b.id, mount_path: `/mnt/volumes/${b.id}`, status: "attached" },
        ]);
        assert.deepEqual((await redu.sandboxes.get(s.id)).volumes, s.volumes);
        // deleted, the sandbox lets go of them: a new sandbox can attach them
        await redu.sandboxes.delete(s.id);
        const again = await redu.sandboxes.create({ template: "ubuntu-node", volumes: [{ id: a.id }] });
        assert.equal(again.volumes?.[0]?.volume_id, a.id);
    });

    test("volumes with a snapshot are refused before any request; the input type refuses them too", async () => {
        const n = fake.seen.length;
        const snap = fake.addSnapshot("proj-a");
        await assert.rejects(redu.sandboxes.create({ snapshot: snap.id, volumes: [{ id: U }] } as unknown as CreateSandboxInput), /cannot be given volumes/);
        assert.equal(fake.seen.length, n);
        // @ts-expect-error a sandbox made from a snapshot cannot be given volumes
        const bad: CreateSandboxInput = { snapshot: "x", volumes: [{ id: U }] };
        assert.ok(bad);
    });

    test("the schema's refusals: more than 2, none, a system directory, one id twice, two paths that meet", async () => {
        const ids = [fake.addVolume("proj-a").id, fake.addVolume("proj-a").id, fake.addVolume("proj-a").id];
        for (const [volumes, message] of [
            [ids.map((id) => ({ id })), "At most 2 volumes"],
            [[], "volumes lists at least one volume, or is left out"],
            [[{ id: ids[0]!, mount_path: "/etc/app" }], "mount_path must be outside the system's own directories (/proc, /sys, /dev, /run, /etc, /usr, /bin, /sbin, /lib, /lib64, /boot, /var, /tmp) and not /"],
            [[{ id: ids[0]! }, { id: ids[0]!.toUpperCase() }], "Each volume may be given once"],
            [[{ id: ids[0]!, mount_path: "/data" }, { id: ids[1]!, mount_path: "/data/b" }], "Two volumes cannot be mounted at the same place, or one inside the other"],
        ] as const) {
            const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node", volumes: [...volumes] }));
            assert.deepEqual([e.status, e.code, e.message], [400, "validation_error", message]);
        }
    });

    test("the volume codes are thrown with their status and hint, each create sent once", async () => {
        const theirs = fake.addVolume("proj-b");
        const busy = fake.addVolume("proj-a", { status: "in-use" });
        const making = fake.addVolume("proj-a", { status: "creating" });
        const locked = fake.addVolume("proj-a", { encrypted: true });
        const cases: Array<[CreateSandboxInput, keyof typeof ANSWERS]> = [
            [{ template: "ubuntu-node", volumes: [{ id: theirs.id }] }, "VOLUME_NOT_FOUND"],
            [{ template: "ubuntu-node", volumes: [{ id: busy.id }] }, "VOLUME_IN_USE"],
            [{ template: "ubuntu-node", volumes: [{ id: making.id }] }, "VOLUME_NOT_AVAILABLE"],
            [{ template: "ubuntu-node", volumes: [{ id: locked.id }] }, "VOLUME_UNSUPPORTED"],
        ];
        for (const [input, name] of cases) {
            const e = await refusal(redu.sandboxes.create(input));
            const a = ANSWERS[name];
            assert.deepEqual([e.status, e.code, e.hint], [a.status, a.code, "hint" in a ? a.hint : undefined]);
        }
        fake.templateVolumesMax = 1;
        const two = [{ id: fake.addVolume("proj-a").id }, { id: fake.addVolume("proj-a").id }];
        const many = await refusal(redu.sandboxes.create({ template: "ubuntu-node", volumes: two }));
        assert.deepEqual([many.status, many.code], [400, "too_many_volumes"]);
        fake.templateVolumesMax = 2;
        fake.volumesOffered = false;
        const off = await refusal(redu.sandboxes.create({ template: "ubuntu-node", volumes: [{ id: fake.addVolume("proj-a").id }] }));
        assert.deepEqual([off.status, off.code], [409, "volumes_unavailable"]);
        assert.equal(fake.requestsTo("POST", /^\/v1\/sandboxes$/).length, 6);
        assert.equal(fake.rows.size, 0);
    });

    test("502 volume_attach_failed is redu's answer: thrown at once and at a create's end, with no sandbox made", async () => {
        assert.ok(SANDBOX_ANSWER_CODES.has("volume_attach_failed"));
        const v = fake.addVolume("proj-a");
        fake.volumeAttachFails = true;
        const now = await refusal(redu.sandboxes.create({ template: "ubuntu-node", volumes: [{ id: v.id }] }));
        assert.deepEqual([now.status, now.code], [502, "volume_attach_failed"]);
        fake.volumeAttachFails = true;
        fake.pendingReads.create = 1;
        const before = fake.requestsTo("GET", /\/requests\//).length;
        const later = await refusal(redu.sandboxes.create({ template: "ubuntu-node", volumes: [{ id: v.id }] }, { waitTimeoutMs: 2000 }));
        assert.equal(later.code, "volume_attach_failed");
        assert.match(later.workflowId!, /^sandbox-create-/);
        assert.equal(fake.requestsTo("GET", /\/requests\//).length - before, 2);
        assert.equal(fake.rows.size, 0);
        assert.equal(fake.volumes.get(v.id)!.status, "available");
    });

    test("a sandbox with volumes: its snapshot, fork and suspend are 409 sandbox_has_volumes; a pause is fine", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node", volumes: [{ id: fake.addVolume("proj-a").id }] });
        for (const call of [() => redu.sandboxes.takeSnapshot(s.id), () => redu.sandboxes.fork(s.id), () => redu.sandboxes.suspend(s.id)]) {
            const e = await refusal(call());
            assert.deepEqual([e.status, e.code, e.hint], [409, "sandbox_has_volumes", ANSWERS.SANDBOX_HAS_VOLUMES.hint]);
        }
        assert.equal((await redu.sandboxes.pause(s.id) as { status: string }).status, "paused");
    });
});

describe("resize_range", () => {
    const range: SandboxResizeRange = { min_vcpus: 1, max_vcpus: 2, min_memory_mb: 1024, max_memory_mb: 2048, memory_step_mb: 256 };

    test("a sandbox's own range is read on create and get; a resize outside it is 400 resize_out_of_range", async () => {
        fake.resizeRange = range;
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        assert.deepEqual(s.resize_range, range);
        assert.deepEqual((await redu.sandboxes.get(s.id)).resize_range, range);
        for (const ask of [{ vcpus: 3 }, { memory_mb: 4096 }, { memory_mb: 1100 }]) {
            const e = await refusal(redu.sandboxes.resize(s.id, ask));
            assert.deepEqual([e.status, e.code], [400, "resize_out_of_range"]);
        }
        const r = await redu.sandboxes.resize(s.id, { vcpus: 2, memory_mb: 1280 });
        assert.deepEqual(r.resize.to, { vcpus: 2, memory_mb: 1280 });
    });

    test("an explicit null (the platform reports it cannot be resized) is read as null, not as absent", async () => {
        const s = fake.addSandbox("proj-a", { resize_range: null });
        const got = await redu.sandboxes.get(s.id);
        assert.equal(got.resize_range, null);
        assert.equal("resize_range" in got, true);
        const listed = (await redu.sandboxes.list()).find((x) => x.id === s.id)!;
        assert.equal(listed.resize_range, null);
    });

    test("without one, resize_range is absent", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        assert.equal(s.resize_range, undefined);
        assert.equal("resize_range" in (await redu.sandboxes.get(s.id)), false);
    });
});

describe("storage prices", () => {
    test("each template's price has the storage rate and what an hour and a month paused or suspended cost", async () => {
        fake.spendCaps = true;
        const [t] = await redu.sandboxes.templates();
        const price: SandboxPrice = t!.price!;
        // a 1024 MB sandbox paused or suspended: 1 GB at GBP 0.07 per GB-month, a month of 730 hours
        assert.deepEqual([price.storage_per_gb_month, price.paused_or_suspended_per_hour, price.paused_or_suspended_per_month], [0.07, 0.000095, 0.07]);
        // the resize's price is the same type, at the new size
        const r = await redu.sandboxes.resize(fake.addSandbox("proj-a", { vcpus: 1, memory_mb: 1024 }).id, { memory_mb: 2048 });
        assert.deepEqual([r.price.paused_or_suspended_per_hour, r.price.paused_or_suspended_per_month], [0.000191, 0.14]);
    });

    test("a snapshot's price: taken, listed and read, a month at its size; null while the size is not known", async () => {
        fake.spendCaps = true;
        const s = fake.addSandbox("proj-a");
        const taken: Snapshot = await redu.sandboxes.takeSnapshot(s.id) as Snapshot;
        const want: SnapshotPrice = { currency: "GBP", per_gb_month: 0.07, per_month: 0.0175 };
        assert.deepEqual(taken.price, want); // 256 MiB for a month
        assert.deepEqual((await redu.sandboxes.getSnapshot(taken.id)).price, want);
        const unknown = fake.addSnapshot("proj-a", { size_bytes: null });
        const listed = await redu.sandboxes.listSnapshots();
        assert.deepEqual(listed.find((x) => x.id === taken.id)!.price, want);
        assert.equal(listed.find((x) => x.id === unknown.id)!.price!.per_month, null);
    });

    test("an API without them: no price on a snapshot", async () => {
        const snap = fake.addSnapshot("proj-a");
        assert.equal((await redu.sandboxes.getSnapshot(snap.id)).price, undefined);
    });
});

test("every new code is one of redu's own answers", () => {
    for (const code of ["egress_change_unavailable", "egress_change_unsupported", "egress_not_filtered", "sandbox_changing",
        "egress_change_busy", "egress_rules_refused", "egress_change_outcome_unknown", "volume_not_found", "volume_in_use",
        "volume_not_available", "volume_unsupported", "too_many_volumes", "volumes_unavailable", "volume_attach_failed",
        "sandbox_has_volumes"]) {
        assert.ok(SANDBOX_ANSWER_CODES.has(code), code);
    }
});
