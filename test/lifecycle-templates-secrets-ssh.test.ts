/**
 * The routes of the API of 27 Nov 2026, against the fake redu: a sandbox's lifecycle (and idle_pause_s at
 * create and fork), the account's limits, ended sandboxes, templates built from container images, secrets bound to
 * hosts, SSH, and the terminal over the platform's websocket.
 */
import { test, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { FakeRedu, ANSWERS } from "./fake-redu.js";
import {
    Redu, RedusError, REQUEST_LIMIT_MS, SANDBOX_ANSWER_CODES, SANDBOX_MEMORY_MB, SESSION_OPEN_ATTEMPTS, requestKindOf,
} from "../src/index.js";
import type { PendingRequest, SshSession, Terminal, TerminalSession, TemplateBuild } from "../src/index.js";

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

async function typeError(p: Promise<unknown>): Promise<TypeError> {
    try {
        await p;
    } catch (e) {
        assert.ok(e instanceof TypeError, `expected a TypeError, got ${String(e)}`);
        return e;
    }
    assert.fail("expected a TypeError");
}

const U = "11111111-1111-4111-8111-111111111111";
const lastBody = () => fake.seen.at(-1)!.body as Record<string, unknown>;
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";
const SECRET_VALUE = "sk-test-0123456789-never-echoed";

beforeEach(async () => {
    fake = new FakeRedu();
    await fake.start();
    redu = client();
});
afterEach(async () => {
    await fake.stop();
});

describe("sizes", () => {
    test("memory sizes start at 1024 MB", () => {
        assert.deepEqual(SANDBOX_MEMORY_MB, [1024, 2048, 4096, 8192]);
    });

    test("a create with 512 MB is refused by redu (400 validation_error)", async () => {
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node", memory_mb: 512 }));
        assert.deepEqual([e.status, e.code], [400, "validation_error"]);
    });
});

describe("lifecycle", () => {
    test("getLifecycle: the idle pause, the end and the spend in one view", async () => {
        const s = fake.addSandbox("proj-a", { idle_pause_s: 300, spend: 0.2, max_spend: 1 });
        const l = await redu.sandboxes.getLifecycle(s.id);
        assert.equal(fake.seen.at(-1)!.path, `/v1/sandboxes/${s.id}/lifecycle`);
        assert.deepEqual([l.id, l.idle_pause_s, l.idle_pause_changeable, l.spend, l.max_spend, l.key_spend_cap], [s.id, 300, true, 0.2, 1, null]);
        assert.equal(l.expires_at, s.expires_at);
        assert.ok(l.max_expires_at);
    });

    test("getLifecycle: a 202 is read again; 404 sandbox_not_found for another account's", async () => {
        const s = fake.addSandbox("proj-a");
        fake.pendingChange.lifecycleRead = 1;
        assert.equal((await redu.sandboxes.getLifecycle(s.id)).id, s.id);
        assert.equal(fake.requestsTo("GET", /\/lifecycle$/).length, 2);
        const other = fake.addSandbox("proj-b");
        assert.equal((await refusal(redu.sandboxes.getLifecycle(other.id))).code, "sandbox_not_found");
    });

    test("setLifecycle: only the fields given are sent (null removes the cap), with no Idempotency-Key; changed says what it did", async () => {
        const s = fake.addSandbox("proj-a", { max_spend: 2, spend: 0.1 });
        const a = await redu.sandboxes.setLifecycle(s.id, { idle_pause_s: 600 });
        assert.deepEqual(lastBody(), { idle_pause_s: 600 });
        assert.equal(fake.seen.at(-1)!.method, "PUT");
        assert.equal(fake.seen.at(-1)!.headers["idempotency-key"], undefined);
        assert.deepEqual(a.changed, { idle_pause_s: { from: null, to: 600 } });
        assert.equal(a.idle_pause_s, 600);
        const b = await redu.sandboxes.setLifecycle(s.id, { max_spend: null, timeout_s: 7200 });
        assert.deepEqual(lastBody(), { max_spend: null, timeout_s: 7200 });
        assert.deepEqual(b.changed.max_spend, { from: 2, to: null });
        assert.equal(b.changed.expires_at?.extended, true);
        assert.equal(b.max_spend, null);
    });

    test("setLifecycle: a 202 is waited on through sandbox-lifecycle-<id>; wait: false hands it back", async () => {
        const s = fake.addSandbox("proj-a");
        fake.pendingChange.lifecycle = 2;
        const a = await redu.sandboxes.setLifecycle(s.id, { idle_pause_s: 0 });
        assert.deepEqual(a.changed.idle_pause_s, { from: null, to: 0 });
        assert.equal(fake.requestsTo("GET", new RegExp(`/requests/sandbox-lifecycle-${s.id}$`)).length, 3);
        fake.pendingChange.lifecycle = 1;
        const p = await redu.sandboxes.setLifecycle(s.id, { timeout_s: 600 }, { wait: false }) as PendingRequest;
        assert.equal(p.workflow_id, `sandbox-lifecycle-${s.id}`);
        assert.equal(requestKindOf(p.workflow_id), "lifecycle");
        assert.equal(REQUEST_LIMIT_MS.lifecycle, 25 * 60_000);
        const e = await refusal(redu.sandboxes.setLifecycle(s.id, { timeout_s: 600 }));
        assert.deepEqual([e.status, e.code], [409, "lifecycle_busy"]);
        const st = await redu.sandboxes.waitForRequest(p.workflow_id);
        assert.ok(st.done && st.kind === "lifecycle");
        assert.ok(st.lifecycle.changed.expires_at);
    });

    test("setLifecycle: its refusals, and a failure that says what it applied first", async () => {
        const s = fake.addSandbox("proj-a", { spend: 0.5 });
        await typeError(redu.sandboxes.setLifecycle(s.id, {}));
        assert.equal(fake.requestsTo("PUT", /\/lifecycle$/).length, 0);
        const below = await refusal(redu.sandboxes.setLifecycle(s.id, { max_spend: 0.4 }));
        assert.deepEqual([below.status, below.code], [409, "max_spend_below_spend"]);
        fake.idlePauseChangeable = false;
        assert.equal((await refusal(redu.sandboxes.setLifecycle(s.id, { idle_pause_s: 60 }))).code, "idle_pause_not_changeable");
        fake.idlePauseChangeable = true;
        fake.nextChangeFailure.lifecycle = { ...ANSWERS.IDLE_PAUSE_OUTCOME_UNKNOWN, extra: { applied: { max_spend: { from: null, to: 5 } } } };
        const e = await refusal(redu.sandboxes.setLifecycle(s.id, { max_spend: 5, idle_pause_s: 60 }));
        assert.deepEqual([e.status, e.code], [502, "idle_pause_outcome_unknown"]);
        assert.deepEqual((e.details as { applied: unknown }).applied, { max_spend: { from: null, to: 5 } });
        // a 502 of redu's own is its answer, never read again as a lost one
        assert.ok(SANDBOX_ANSWER_CODES.has("idle_pause_outcome_unknown"));
        assert.equal(fake.requestsTo("PUT", /\/lifecycle$/).length, 3);
    });

    test("idle_pause_s at create and at fork; a fork without it keeps the original's", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node", idle_pause_s: 120 });
        assert.equal(lastBody().idle_pause_s, 120);
        assert.equal(s.idle_pause_s, 120);
        const f = await redu.sandboxes.fork(s.id, { idle_pause_s: 30 });
        assert.deepEqual(lastBody(), { idle_pause_s: 30 });
        assert.equal(f.idle_pause_s, 30);
        const g = await redu.sandboxes.fork(s.id);
        assert.equal(g.idle_pause_s, 120);
    });
});

describe("limits and ended sandboxes", () => {
    test("limits(): the limits, what counts against them and what is left", async () => {
        fake.addSandbox("proj-a", { vcpus: 2, memory_mb: 2048, disk_gb: 4 });
        fake.addSandbox("proj-a", { vcpus: 1, memory_mb: 1024, disk_gb: 4, status: "paused" });
        fake.addSandbox("proj-b", { vcpus: 4 });
        fake.pendingChange.limits = 1;
        const l = await redu.sandboxes.limits();
        assert.equal(fake.requestsTo("GET", /\/v1\/sandboxes\/limits$/).length, 2);
        assert.deepEqual(l.used, { sandboxes: 2, vcpus: 3, memory_mb: 3072, disk_gb: 8 });
        assert.deepEqual(l.available, { sandboxes: 8, vcpus: 13, memory_mb: 29696, disk_gb: 92 });
        assert.deepEqual(l.by_status, { starting: 0, running: 1, paused: 1, suspended: 0 });
        assert.deepEqual(l.snapshots, { limit: 10, used: 0 });
        assert.match(l.raise, /support@redu\.cloud/);
    });

    test("listEnded pages with limit and cursor, newest end first; getEnded reads one", async () => {
        const old = fake.addEnded("proj-a", { end_reason: "expired" }, 3 * 3600_000);
        const mid = fake.addEnded("proj-a", { end_reason: "max_spend", spend: 1, max_spend: 1 }, 2 * 3600_000);
        const recent = fake.addEnded("proj-a", {}, 3600_000);
        fake.addEnded("proj-b");
        const p1 = await redu.sandboxes.listEnded({ limit: 2 });
        assert.equal(fake.seen.at(-1)!.query.get("state"), "ended");
        assert.equal(fake.seen.at(-1)!.query.get("limit"), "2");
        assert.deepEqual(p1.sandboxes.map((x) => x.id), [recent.id, mid.id]);
        assert.ok(p1.next_cursor);
        const p2 = await redu.sandboxes.listEnded({ limit: 2, cursor: p1.next_cursor! });
        assert.equal(fake.seen.at(-1)!.query.get("cursor"), p1.next_cursor);
        assert.deepEqual(p2.sandboxes.map((x) => x.id), [old.id]);
        assert.equal(p2.next_cursor, null);
        const all = await redu.sandboxes.listEnded();
        assert.equal(fake.seen.at(-1)!.query.get("limit"), null);
        assert.equal(all.sandboxes.length, 3);
        const one = await redu.sandboxes.getEnded(mid.id);
        assert.equal(fake.seen.at(-1)!.query.get("state"), "ended");
        assert.deepEqual([one.id, one.status, one.end_reason, one.spend, one.max_spend], [mid.id, "ended", "max_spend", 1, 1]);
        assert.ok(one.readable_until);
    });

    test("getEnded: 404 sandbox_not_found for a live sandbox; a limit out of range is refused by redu", async () => {
        const live = fake.addSandbox("proj-a");
        const e = await refusal(redu.sandboxes.getEnded(live.id));
        assert.deepEqual([e.status, e.code], [404, "sandbox_not_found"]);
        assert.equal((await refusal(redu.sandboxes.listEnded({ limit: 101 }))).code, "validation_error");
        await typeError(redu.sandboxes.listEnded({ cursor: "" }));
    });
});

describe("templates built from container images", () => {
    test("buildTemplate: 201 queued; registry_auth is sent once and never answered; list, then get with its log", async () => {
        const b = await redu.sandboxes.buildTemplate({
            name: "my-py", image: "ghcr.io/acme/app:1.0", memory_mb: 2048, registry_auth: { username: "acme", password: "tok-secret" },
        });
        assert.equal(fake.seen.at(-1)!.path, "/v1/sandboxes/templates/builds");
        assert.deepEqual(lastBody(), { name: "my-py", image: "ghcr.io/acme/app:1.0", memory_mb: 2048, registry_auth: { username: "acme", password: "tok-secret" } });
        assert.equal(fake.seen.at(-1)!.headers["idempotency-key"], undefined);
        assert.deepEqual([b.name, b.status, b.template_id, b.memory_mb], ["my-py", "queued", null, 2048]);
        assert.ok(!JSON.stringify(b).includes("tok-secret"));
        assert.equal(b.price.currency, "GBP");
        const listed = await redu.sandboxes.listTemplateBuilds();
        assert.deepEqual(listed.map((x) => x.id), [b.id]);
        fake.finishBuild(b.id);
        const done = await redu.sandboxes.getTemplateBuild(b.id);
        assert.equal(done.status, "done");
        assert.match(done.log ?? "", /registering/);
        assert.ok(done.template_id);
        // create from one's own template, by its id
        const s = await redu.sandboxes.create({ template: done.template_id! });
        assert.equal(s.template, "my-py");
    });

    test("buildTemplate: a 202 is waited on through sandbox-template-build-<uuid> until its 201", async () => {
        fake.pendingChange.build = 2;
        const b = await redu.sandboxes.buildTemplate({ name: "slow", image: "python:3.12" });
        assert.equal(b.status, "queued");
        const reads = fake.requestsTo("GET", /\/requests\/sandbox-template-build-/);
        assert.equal(reads.length, 3);
        assert.equal(requestKindOf(reads[0]!.path.split("/").at(-1)!), "template_build");
        assert.equal(REQUEST_LIMIT_MS.template_build, 12 * 60_000);
        assert.equal(requestKindOf(`sandbox-template-build-get-${U}-${U}`), null);
    });

    test("buildTemplate: one at a time (409 template_build_in_progress), a name once, and its own checks", async () => {
        await redu.sandboxes.buildTemplate({ name: "one", image: "python:3.12" });
        const busy = await refusal(redu.sandboxes.buildTemplate({ name: "two", image: "python:3.12" }));
        assert.deepEqual([busy.status, busy.code], [409, "template_build_in_progress"]);
        await typeError(redu.sandboxes.buildTemplate({ name: "x" } as never));
        const leaked = await typeError(redu.sandboxes.buildTemplate({ name: "x", image: "y", registry_auth: { username: "u", password: 5 } as never }));
        assert.ok(!leaked.message.includes("5"));
        assert.equal((await refusal(redu.sandboxes.buildTemplate({ name: "x", image: "python:3.12", memory_mb: 512 }))).code, "validation_error");
    });

    test("cancelTemplateBuild: cancelling while it runs, finishing while it registers, forgotten once it ended", async () => {
        const b = await redu.sandboxes.buildTemplate({ name: "c1", image: "python:3.12" });
        const c = await redu.sandboxes.cancelTemplateBuild(b.id);
        assert.equal(fake.seen.at(-1)!.method, "DELETE");
        assert.deepEqual([c.id, c.status], [b.id, "cancelling"]);
        assert.ok(c.message);
        fake.finishBuild(b.id, "registering");
        const f = await redu.sandboxes.cancelTemplateBuild(b.id);
        assert.equal(f.status, "finishing");
        assert.ok(f.hint);
        fake.finishBuild(b.id, "failed");
        assert.deepEqual(await redu.sandboxes.cancelTemplateBuild(b.id), { id: b.id, status: "forgotten" });
        const e = await refusal(redu.sandboxes.cancelTemplateBuild(b.id));
        assert.deepEqual([e.status, e.code], [404, "template_build_not_found"]);
    });

    test("deleteTemplate: 204; 409 template_in_use names the snapshots; a 202 is waited on; 404 template_not_found", async () => {
        const b = await redu.sandboxes.buildTemplate({ name: "d1", image: "python:3.12" });
        const done = fake.finishBuild(b.id);
        const t = fake.privateTemplates.get(done.template_id!)!;
        t.snapshots.push({ id: U, name: "before-upgrade" });
        const e = await refusal(redu.sandboxes.deleteTemplate(done.template_id!));
        assert.deepEqual([e.status, e.code], [409, "template_in_use"]);
        assert.deepEqual((e.details as { snapshots: unknown }).snapshots, [{ id: U, name: "before-upgrade" }]);
        t.snapshots.length = 0;
        fake.pendingChange.templateDelete = 1;
        await redu.sandboxes.deleteTemplate(done.template_id!);
        const reads = fake.requestsTo("GET", /\/requests\/sandbox-template-delete-/);
        assert.equal(reads.length, 2);
        assert.equal(requestKindOf(reads[0]!.path.split("/").at(-1)!), "delete_template");
        assert.equal(fake.privateTemplates.size, 0);
        const gone = await refusal(redu.sandboxes.deleteTemplate(done.template_id!));
        assert.deepEqual([gone.status, gone.code], [404, "template_not_found"]);
    });

    test("deleteTemplate with wait: false hands back the 202; a failure at its end is thrown with its snapshots", async () => {
        const b = await redu.sandboxes.buildTemplate({ name: "d2", image: "python:3.12" });
        const done = fake.finishBuild(b.id);
        fake.privateTemplates.get(done.template_id!)!.snapshots.push({ id: U, name: null });
        fake.pendingChange.templateDelete = 1;
        const p = await redu.sandboxes.deleteTemplate(done.template_id!, { wait: false }) as PendingRequest;
        assert.match(p.workflow_id, /^sandbox-template-delete-/);
        const e = await refusal(redu.sandboxes.waitForRequest(p.workflow_id));
        assert.equal(e.code, "template_in_use");
        assert.equal(e.workflowId, p.workflow_id);
        assert.deepEqual((e.details as { snapshots: unknown }).snapshots, [{ id: U, name: null }]);
    });
});

describe("secrets", () => {
    test("at create: sent with the create, and every read shows names and hosts only", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node", secrets: [{ name: "OPENAI_API_KEY", value: SECRET_VALUE, hosts: ["api.openai.com"] }] });
        assert.deepEqual(lastBody().secrets, [{ name: "OPENAI_API_KEY", value: SECRET_VALUE, hosts: ["api.openai.com"] }]);
        assert.deepEqual(s.secrets, [{ name: "OPENAI_API_KEY", hosts: ["api.openai.com"] }]);
        assert.ok(!JSON.stringify(await redu.sandboxes.get(s.id)).includes(SECRET_VALUE));
    });

    test("setSecrets replaces them, removeSecrets removes them; a 202 is waited on through sandbox-secrets-<id>", async () => {
        const s = fake.addSandbox("proj-a");
        const a = await redu.sandboxes.setSecrets(s.id, [{ name: "TOKEN", value: SECRET_VALUE, hosts: ["api.example.com", "API.Example.com."] }]);
        assert.equal(fake.seen.at(-1)!.method, "PUT");
        assert.deepEqual(lastBody(), { secrets: [{ name: "TOKEN", value: SECRET_VALUE, hosts: ["api.example.com", "API.Example.com."] }] });
        assert.deepEqual(a, { id: s.id, secrets: [{ name: "TOKEN", hosts: ["api.example.com"] }] });
        fake.pendingChange.secrets = 1;
        const r = await redu.sandboxes.removeSecrets(s.id);
        assert.equal(fake.requestsTo("DELETE", /\/secrets$/)[0]!.body, undefined);
        assert.deepEqual(r, { id: s.id, secrets: [] });
        assert.equal(requestKindOf(`sandbox-secrets-${s.id}`), "secrets");
        assert.equal(REQUEST_LIMIT_MS.secrets, 55 * 60_000);
    });

    test("a value is never echoed: not in a refusal, a failure, or a TypeError", async () => {
        const s = fake.addSandbox("proj-a");
        const bad = await refusal(redu.sandboxes.setSecrets(s.id, [{ name: "lower", value: SECRET_VALUE, hosts: ["api.example.com"] }]));
        assert.equal(bad.code, "validation_error");
        assert.ok(!JSON.stringify(bad.toJSON()).includes(SECRET_VALUE));
        fake.nextChangeFailure.secrets = ANSWERS.SECRETS_OUTCOME_UNKNOWN;
        const lost = await refusal(redu.sandboxes.setSecrets(s.id, [{ name: "TOKEN", value: SECRET_VALUE, hosts: ["api.example.com"] }]));
        assert.deepEqual([lost.status, lost.code], [502, "secrets_outcome_unknown"]);
        assert.ok(!JSON.stringify(lost.toJSON()).includes(SECRET_VALUE) && !lost.message.includes(SECRET_VALUE));
        // redu's own 502: thrown at once, never sent again
        assert.equal(fake.requestsTo("PUT", /\/secrets$/).length, 2);
        const te = await typeError(redu.sandboxes.setSecrets(s.id, [{ name: "TOKEN", value: SECRET_VALUE } as never]));
        assert.ok(!te.message.includes(SECRET_VALUE));
        const te2 = await typeError(redu.sandboxes.create({ template: "ubuntu-node", secrets: SECRET_VALUE as never }));
        assert.ok(!te2.message.includes(SECRET_VALUE));
    });

    test("409 secrets_change_busy while one runs; 409 secrets_unsupported", async () => {
        const s = fake.addSandbox("proj-a");
        fake.pendingChange.secrets = 3;
        await redu.sandboxes.removeSecrets(s.id, { wait: false });
        assert.equal((await refusal(redu.sandboxes.setSecrets(s.id, []))).code, "secrets_change_busy");
        const t = fake.addSandbox("proj-a");
        fake.nextChangeFailure.secrets = ANSWERS.SECRETS_UNSUPPORTED;
        assert.equal((await refusal(redu.sandboxes.setSecrets(t.id, []))).code, "secrets_unsupported");
    });
});

describe("SSH", () => {
    test("409 ssh_unavailable where the platform has no SSH", async () => {
        const s = fake.addSandbox("proj-a");
        assert.equal((await refusal(redu.sandboxes.getSsh(s.id))).code, "ssh_unavailable");
        assert.equal((await refusal(redu.sandboxes.openSsh(s.id))).code, "ssh_unavailable");
    });

    test("addSshKey, getSsh, removeSshKey by fingerprint, removeAllSshKeys", async () => {
        fake.streams = true;
        const s = fake.addSandbox("proj-a");
        const added = await redu.sandboxes.addSshKey(s.id, KEY);
        assert.equal(fake.seen.at(-1)!.path, `/v1/sandboxes/${s.id}/ssh/keys`);
        assert.deepEqual(lastBody(), { key: KEY });
        assert.equal(added.server, "running");
        assert.equal(added.keys.length, 1);
        const fp = added.keys[0]!.fingerprint;
        assert.match(fp, /^SHA256:/);
        assert.deepEqual([added.keys[0]!.type, added.keys[0]!.comment], ["ssh-ed25519", "me@laptop"]);
        assert.equal(added.connect.user, "root");
        assert.ok(added.connect.ssh_config.includes(s.id));
        assert.equal((await redu.sandboxes.getSsh(s.id)).keys[0]!.fingerprint, fp);
        const removed = await redu.sandboxes.removeSshKey(s.id, fp);
        // the fingerprint's + and / are sent encoded, so they arrive as they are
        assert.equal(fake.seen.at(-1)!.query.get("fingerprint"), fp);
        assert.deepEqual(removed.keys, []);
        await redu.sandboxes.addSshKey(s.id, KEY);
        const none = await redu.sandboxes.removeAllSshKeys(s.id);
        assert.equal(fake.seen.at(-1)!.query.get("all"), "true");
        assert.deepEqual([none.server, none.keys.length], ["stopped", 0]);
    });

    test("a change of keys that answers 202 is waited on: sandbox-ssh-keys-<id>, and sandbox-ssh-revoke-<id> for every key", async () => {
        fake.streams = true;
        const s = fake.addSandbox("proj-a");
        fake.pendingChange.ssh = 1;
        const a = await redu.sandboxes.addSshKey(s.id, KEY);
        assert.equal(a.keys.length, 1);
        assert.equal(fake.requestsTo("GET", new RegExp(`/requests/sandbox-ssh-keys-${s.id}$`)).length, 2);
        fake.pendingChange.ssh = 1;
        const p = await redu.sandboxes.removeAllSshKeys(s.id, { wait: false }) as PendingRequest;
        assert.equal(p.workflow_id, `sandbox-ssh-revoke-${s.id}`);
        assert.equal(requestKindOf(p.workflow_id), "ssh_keys");
        assert.equal(requestKindOf(`sandbox-ssh-keys-${s.id}`), "ssh_keys");
        const st = await redu.sandboxes.waitForRequest(p.workflow_id);
        assert.ok(st.done && st.kind === "ssh_keys" && st.ssh.keys.length === 0);
    });

    test("a key redu refuses: 400 validation_error, and the line is not echoed", async () => {
        fake.streams = true;
        const s = fake.addSandbox("proj-a");
        const e = await refusal(redu.sandboxes.addSshKey(s.id, "-----BEGIN OPENSSH PRIVATE KEY----- abc"));
        assert.equal(e.code, "validation_error");
        assert.ok(!JSON.stringify(e.toJSON()).includes("PRIVATE KEY"));
        await typeError(redu.sandboxes.addSshKey(s.id, ""));
    });

    test("openSsh: 201 with the url, the one-time token, known_hosts and a ready ssh command", async () => {
        fake.streams = true;
        const s = fake.addSandbox("proj-a");
        const o = await redu.sandboxes.openSsh(s.id, { idle_timeout_s: 600 });
        assert.deepEqual(lastBody(), { idle_timeout_s: 600 });
        assert.equal(o.kind, "websocket");
        assert.equal(o.token, fake.sessionTokens.at(-1));
        assert.equal(o.idle_timeout_s, 600);
        assert.equal(o.subprotocols.length, 2);
        assert.equal(o.user, "root");
        assert.ok(o.ssh.includes(o.token));
        assert.ok(o.known_hosts.length > 0);
        await redu.sandboxes.openSsh(s.id);
        assert.equal(fake.seen.at(-1)!.body, undefined);
    });

    test("openSsh: a 202 is opened again, up to SESSION_OPEN_ATTEMPTS in all; wait: false hands it back", async () => {
        fake.streams = true;
        const s = fake.addSandbox("proj-a");
        fake.pendingSessions = 1;
        const o = await redu.sandboxes.openSsh(s.id) as SshSession;
        assert.equal(o.token, fake.sessionTokens.at(-1));
        assert.equal(fake.requestsTo("POST", /\/ssh$/).length, 2);
        fake.pendingSessions = SESSION_OPEN_ATTEMPTS;
        const e = await refusal(redu.sandboxes.openSsh(s.id));
        assert.deepEqual([e.status, e.code], [202, "still_pending"]);
        assert.equal(fake.requestsTo("POST", /\/ssh$/).length, 2 + SESSION_OPEN_ATTEMPTS);
        fake.pendingSessions = 1;
        const p = await redu.sandboxes.openSsh(s.id, {}, { wait: false }) as PendingRequest;
        assert.equal(p.status, "pending");
        assert.match(p.workflow_id, /^sandbox-stream-ssh-/);
    });

    test("an answer this client does not know never carries the token into the error", async () => {
        fake.streams = true;
        const s = fake.addSandbox("proj-a");
        fake.inject({ method: "POST", path: /\/ssh$/, respond: { status: 200, json: { token: "tok-should-not-leak" } } });
        const e = await refusal(redu.sandboxes.openSsh(s.id));
        assert.equal(e.code, "unexpected_answer");
        assert.ok(!JSON.stringify(e.toJSON()).includes("tok-should-not-leak"));
    });
});

describe("terminal over the platform's websocket", () => {
    test("any live sandbox, private ones included: kind websocket, its size and idle timeout sent", async () => {
        fake.streams = true;
        const s = fake.addSandbox("proj-a");
        const t = await redu.sandboxes.openTerminal(s.id, { cols: 120, rows: 40, idle_timeout_s: 300 }) as TerminalSession;
        assert.deepEqual(lastBody(), { cols: 120, rows: 40, idle_timeout_s: 300 });
        assert.equal(t.kind, "websocket");
        assert.equal(t.token, fake.sessionTokens.at(-1));
        assert.equal(t.idle_timeout_s, 300);
        assert.match(t.url, /^wss:\/\//);
        assert.ok(t.note);
        const c = await redu.sandboxes.closeTerminal(s.id);
        assert.deepEqual([c.platform_terminals, c.platform_terminals_ended], ["ended", 1]);
        assert.ok(c.platform_terminals_note);
    });

    test("a 202 is opened again; wait: false hands it back", async () => {
        fake.streams = true;
        const s = fake.addSandbox("proj-a");
        fake.pendingSessions = 2;
        const t = await redu.sandboxes.openTerminal(s.id) as TerminalSession;
        assert.equal(t.kind, "websocket");
        assert.equal(fake.requestsTo("POST", /\/terminal$/).length, 3);
        fake.pendingSessions = 1;
        const p = await redu.sandboxes.openTerminal(s.id, {}, { wait: false }) as PendingRequest;
        assert.match(p.workflow_id, /^sandbox-stream-terminal-/);
    });

    test("without it, a public sandbox still gets the web terminal (kind web); a close says the platform's terminals were not closed", async () => {
        const s = fake.addSandbox("proj-a", { public: true, dns: [] });
        const t = await redu.sandboxes.openTerminal(s.id) as Terminal;
        assert.equal(t.kind, "web");
        assert.equal(t.password, fake.passwords.at(-1));
        const c = await redu.sandboxes.closeTerminal(s.id);
        assert.equal(c.terminal, "stopped");
        assert.equal(c.platform_terminals, "not_closed");
    });
});

describe("error codes", () => {
    test("redu's own 5xx codes of these routes are in SANDBOX_ANSWER_CODES", () => {
        for (const c of ["idle_pause_outcome_unknown", "usage_not_current", "secrets_failed", "secrets_outcome_unknown", "ssh_failed", "ssh_outcome_unknown"]) {
            assert.ok(SANDBOX_ANSWER_CODES.has(c), c);
        }
    });

    test("a build's refusal by code: 429 template_build_rate_limited", async () => {
        fake.nextChangeFailure.build = ANSWERS.TEMPLATE_BUILD_RATE_LIMITED;
        const e = await refusal(redu.sandboxes.buildTemplate({ name: "r", image: "python:3.12" }));
        assert.deepEqual([e.status, e.code], [429, "template_build_rate_limited"]);
        const b: TemplateBuild[] = await redu.sandboxes.listTemplateBuilds();
        assert.equal(b.length, 0);
    });
});
