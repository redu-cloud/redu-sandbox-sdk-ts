/**
 * The client against a fake redu that answers as the redu API's sandbox routes do. Each test names the real behaviour
 * it checks.
 */
import { test, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { FakeRedu, ANSWERS } from "./fake-redu.js";
import { Redu, RedusError, ReduError, isPending, requestKindOf } from "../src/index.js";
import type { SandboxPrice } from "../src/index.js";

let fake: FakeRedu;
let redu: Redu;

const client = (o: Record<string, unknown> = {}) =>
    new Redu({ baseUrl: fake.url, apiKey: "key-ok", pollIntervalMs: 5, requestTimeoutMs: 3000, ...o });

/** The RedusError a promise rejects with (fails the test when it resolves, or rejects with something else). */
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

describe("construction and credentials", () => {
    test("an API key goes in x-api-key (the API admits a key only from that header)", async () => {
        await redu.sandboxes.list();
        const r = fake.seen.at(-1)!;
        assert.equal(r.headers["x-api-key"], "key-ok");
        assert.equal(r.headers.authorization, undefined);
        assert.match(String(r.headers["user-agent"]), /^redu-sandbox-sdk-ts\//);
    });

    test("a session token goes in Authorization: Bearer, and may be a function for a fresh one", async () => {
        let calls = 0;
        const viaToken = new Redu({ baseUrl: fake.url, token: () => { calls++; return "session-token"; }, pollIntervalMs: 5 });
        assert.deepEqual(await viaToken.sandboxes.list(), []);
        assert.equal(fake.seen.at(-1)!.headers.authorization, "Bearer session-token");
        assert.equal(fake.seen.at(-1)!.headers["x-api-key"], undefined);
        assert.equal(calls, 1);
    });

    test("apiKey and token together, or neither, are refused before any request", () => {
        const saved = process.env.REDU_API_KEY;
        delete process.env.REDU_API_KEY;
        try {
            assert.throws(() => new Redu({ baseUrl: fake.url }), /No credential/);
            assert.throws(() => new Redu({ baseUrl: fake.url, apiKey: "a", token: "b" }), /not both/);
        } finally {
            if (saved !== undefined) process.env.REDU_API_KEY = saved;
        }
        assert.equal(fake.seen.length, 0);
    });

    test("REDU_API_KEY is the default credential, and the base URL loses its trailing slash", async () => {
        const saved = process.env.REDU_API_KEY;
        process.env.REDU_API_KEY = "key-ok";
        try {
            const r = new Redu({ baseUrl: `${fake.url}/` });
            assert.equal(r.baseUrl, fake.url);
            await r.sandboxes.list();
            assert.equal(fake.seen.at(-1)!.headers["x-api-key"], "key-ok");
        } finally {
            if (saved === undefined) delete process.env.REDU_API_KEY; else process.env.REDU_API_KEY = saved;
        }
    });

    test("ReduError is the same class as RedusError", () => {
        assert.equal(ReduError, RedusError);
    });
});

describe("errors are typed RedusErrors with status, code, message, hint", () => {
    test("an unknown API key: 401 unauthorized ('Invalid API Key', given its code by the error envelope)", async () => {
        const e = await refusal(client({ apiKey: "nope" }).sandboxes.list());
        assert.equal(e.status, 401);
        assert.equal(e.code, "unauthorized");
        assert.equal(e.message, "Invalid API Key");
    });

    test("a refused session token: the auth layer's plain-text 403 'Access denied' becomes code forbidden", async () => {
        const e = await refusal(new Redu({ baseUrl: fake.url, token: "expired" }).sandboxes.list());
        assert.equal(e.status, 403);
        assert.equal(e.code, "forbidden");
        assert.equal(e.message, "Access denied");
    });

    test("a full-access '*' key: 403 insufficient_scope with required_scope in details", async () => {
        const e = await refusal(client({ apiKey: "key-star" }).sandboxes.templates());
        assert.equal(e.status, 403);
        assert.equal(e.code, "insufficient_scope");
        assert.ok(e.hint && /sandbox:\*/.test(e.hint));
        assert.deepEqual((e.details as Record<string, unknown>).granted_scopes, ["*"]);
    });

    test("an account the preview does not admit: 403 sandboxes_not_available", async () => {
        const e = await refusal(client({ apiKey: "key-closed" }).sandboxes.list());
        assert.equal(e.status, 403);
        assert.equal(e.code, "sandboxes_not_available");
    });

    test("a sandbox that is not the caller's: 404 sandbox_not_found with its hint", async () => {
        const theirs = fake.addSandbox("proj-b");
        const e = await refusal(redu.sandboxes.get(theirs.id));
        assert.equal(e.status, 404);
        assert.equal(e.code, "sandbox_not_found");
        assert.equal(e.message, ANSWERS.SANDBOX_NOT_FOUND.message);
        assert.equal(e.hint, ANSWERS.SANDBOX_NOT_FOUND.hint);
        assert.equal(e.method, "GET");
    });

    test("a validation error keeps its issues in details", async () => {
        const e = await refusal(redu.sandboxes.get("not-a-uuid"));
        assert.equal(e.status, 400);
        assert.equal(e.code, "validation_error");
        assert.equal(e.message, "A sandbox id is a UUID (see GET /v1/sandboxes)");
        assert.ok(Array.isArray(e.details));
    });

    test("a proxy's HTML 502 is code bad_gateway with our sentence, never the page", async () => {
        fake.inject({ path: /\/v1\/sandboxes$/, method: "POST", respond: { status: 502, text: "<html><body>Bad Gateway</body></html>" } });
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node" }));
        assert.equal(e.status, 502);
        assert.equal(e.code, "bad_gateway");
        assert.doesNotMatch(e.message, /<html>/);
    });

    test("toJSON carries the fields a log needs", async () => {
        const e = await refusal(redu.sandboxes.get(crypto.randomUUID()));
        const j = e.toJSON();
        assert.equal(j.code, "sandbox_not_found");
        assert.equal(j.status, 404);
        assert.equal(typeof j.hint, "string");
    });
});

describe("rate limits", () => {
    test("429 rate_limited is sent again after its Retry-After: the limiters answer before any route", async () => {
        // express-rate-limit's message { error: "Too many requests..." } becomes code rate_limited
        fake.inject({ path: /\/v1\/sandboxes$/, respond: { status: 429, json: { error: { code: "rate_limited", message: "Too many requests, please try again later." } }, headers: { "retry-after": "0" } } });
        assert.deepEqual(await redu.sandboxes.list(), []);
        assert.equal(fake.requestsTo("GET", /\/v1\/sandboxes$/).length, 2);
    });

    test("a Retry-After over 60 s is handed to the caller, with retryAfterS", async () => {
        fake.inject({ path: /\/v1\/sandboxes$/, respond: { status: 429, json: { error: "Too many requests, please try again later." }, headers: { "retry-after": "600" } } });
        const e = await refusal(redu.sandboxes.list());
        assert.equal(e.code, "rate_limited");
        assert.equal(e.retryAfterS, 600);
    });
});

describe("reads: templates, list, get", () => {
    test("templates: 200 { templates }", async () => {
        const t = await redu.sandboxes.templates();
        assert.deepEqual(t, fake.templates);
    });

    test("a read's 202 is asked again, since requests/{workflow_id} does not read its id", async () => {
        fake.pendingReads.templates = 2;
        const t = await redu.sandboxes.templates();
        assert.equal(t.length, 1);
        assert.equal(fake.requestsTo("GET", /\/templates$/).length, 3);
        assert.equal(fake.requestsTo("GET", /\/requests\//).length, 0);
    });

    test("a read that stays pending three times is still_pending", async () => {
        fake.pendingReads.list = 5;
        const e = await refusal(redu.sandboxes.list());
        assert.equal(e.code, "still_pending");
        assert.equal(e.status, 202);
        assert.match(String(e.workflowId), /^sandbox-list-/);
    });

    test("a read whose connection drops is read again (a read changes nothing)", async () => {
        const s = fake.addSandbox("proj-a");
        fake.inject({ path: /\/v1\/sandboxes\/[0-9a-f-]+$/, drop: true });
        const got = await redu.sandboxes.get(s.id);
        assert.equal(got.id, s.id);
    });

    test("list shows only the caller's live sandboxes", async () => {
        const mine = fake.addSandbox("proj-a");
        fake.addSandbox("proj-b");
        const l = await redu.sandboxes.list();
        assert.deepEqual(l.map((s) => s.id), [mine.id]);
    });
});

describe("create", () => {
    test("201 with the running sandbox; only the given fields are sent", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node", name: "demo", timeout_s: 600 });
        assert.equal(s.status, "running");
        assert.equal(s.name, "demo");
        assert.deepEqual(fake.seen.at(-1)!.body, { template: "ubuntu-node", name: "demo", timeout_s: 600 });
    });

    test("202 is waited on through GET /v1/sandboxes/requests/{workflow_id} until its 201", async () => {
        fake.pendingReads.create = 2;
        const s = await redu.sandboxes.create({ template: "ubuntu-node", public: true });
        assert.equal(s.public, true);
        const reads = fake.requestsTo("GET", /\/v1\/sandboxes\/requests\/sandbox-create-/);
        assert.equal(reads.length, 3); // two 202s, then the 201
        assert.equal(fake.requestsTo("POST", /\/v1\/sandboxes$/).length, 1);
    });

    test("wait: false hands the 202 back, and getRequest reads it", async () => {
        fake.pendingReads.create = 1;
        const p = await redu.sandboxes.create({ template: "ubuntu-node" }, { wait: false });
        assert.ok(isPending(p));
        if (!isPending(p)) return;
        assert.match(p.workflow_id, /^sandbox-create-/);
        assert.match(p.message, /^Still running\. GET \/v1\/sandboxes\/requests\//);
        assert.equal(requestKindOf(p.workflow_id), "create");
        const first = await redu.sandboxes.getRequest(p.workflow_id);
        assert.equal(first.done, false);
        const second = await redu.sandboxes.getRequest(p.workflow_id);
        assert.equal(second.done, true);
        assert.ok(second.done && second.kind === "create" && typeof second.sandbox.id === "string");
    });

    test("a create that ends in a failure is thrown as that failure, with its workflowId", async () => {
        fake.pendingReads.create = 1;
        fake.nextCreateFailure = ANSWERS.SANDBOX_QUOTA_EXCEEDED;
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node" }));
        assert.equal(e.status, 409);
        assert.equal(e.code, "quota_exceeded");
        assert.match(String(e.workflowId), /^sandbox-create-/);
    });

    test("a request read that misses (a dropped connection, a proxy 504) is read again within the wait", async () => {
        fake.pendingReads.create = 1;
        fake.inject({ path: /\/requests\//, drop: true });
        fake.inject({ path: /\/requests\//, respond: { status: 504, text: "gateway timeout" } });
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        assert.equal(typeof s.id, "string");
    });

    test("one 500 sandbox_request_failed on the read is read again; a second is the request's outcome", async () => {
        const body = { error: { code: ANSWERS.SANDBOX_FAILED.code, message: ANSWERS.SANDBOX_FAILED.message, hint: ANSWERS.SANDBOX_FAILED.hint } };
        fake.pendingReads.create = 1;
        fake.inject({ path: /\/requests\//, respond: { status: 500, json: body } });
        assert.equal(typeof (await redu.sandboxes.create({ template: "ubuntu-node" })).id, "string");

        fake.pendingReads.create = 1;
        fake.inject({ path: /\/requests\//, respond: { status: 500, json: body }, times: 2 });
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node" }));
        assert.equal(e.code, "sandbox_request_failed");
        assert.match(String(e.workflowId), /^sandbox-create-/);
    });

    test("a request that is not the caller's: 404 sandbox_request_not_found (getSandboxRequest reads the memo's project)", async () => {
        fake.pendingReads.create = 3;
        const p = await redu.sandboxes.create({ template: "ubuntu-node" }, { wait: false });
        assert.ok(isPending(p));
        const e = await refusal(client({ apiKey: "key-other" }).sandboxes.waitForRequest((p as { workflow_id: string }).workflow_id));
        assert.equal(e.status, 404);
        assert.equal(e.code, "sandbox_request_not_found");
    });

    test("waiting past waitTimeoutMs is wait_timeout with the workflowId and a hint not to create another", async () => {
        fake.pendingReads.create = 1000;
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node" }, { waitTimeoutMs: 30 }));
        assert.equal(e.code, "wait_timeout");
        assert.match(String(e.workflowId), /^sandbox-create-/);
        assert.match(String(e.hint), /there will be two/);
    });

    test("a lost answer to a create is thrown, never repeated (a second create makes a second sandbox)", async () => {
        fake.inject({ method: "POST", path: /\/v1\/sandboxes$/, dropAfter: true });
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node" }));
        assert.equal(e.code, "network_error");
        assert.equal(e.status, 0);
        assert.equal(fake.requestsTo("POST", /\/v1\/sandboxes$/).length, 1);
    });

    test("idempotencyKey is sent as Idempotency-Key", async () => {
        await redu.sandboxes.create({ template: "ubuntu-node" }, { idempotencyKey: "create-1" });
        assert.equal(fake.seen.at(-1)!.headers["idempotency-key"], "create-1");
    });

    test("a strict schema: an unknown template is 400 template_not_found", async () => {
        const e = await refusal(redu.sandboxes.create({ template: "nope" }));
        assert.equal(e.status, 400);
        assert.equal(e.code, "template_not_found");
    });

    test("a billing gate's 402 is thrown as it is", async () => {
        fake.inject({ method: "POST", path: /\/v1\/sandboxes$/, respond: { status: 402, json: { error: {
            code: "billing_setup_incomplete", message: "Your billing setup is not complete, so resources cannot be created yet.",
            hint: "Finish account verification and billing setup, then try again." } } } });
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node" }));
        assert.equal(e.status, 402);
        assert.equal(e.code, "billing_setup_incomplete");
    });
});

describe("max_spend (needs the API version with spend caps)", () => {
    test("an API without spend caps refuses the field: 400 validation_error (createSandboxSchema is strict)", async () => {
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node", max_spend: 5 }));
        assert.equal(e.code, "validation_error");
        assert.match(e.message, /max_spend/);
    });

    test("with spend caps: sent, and the sandbox shows spend and max_spend", async () => {
        fake.spendCaps = true;
        const s = await redu.sandboxes.create({ template: "ubuntu-node", max_spend: 5 });
        assert.deepEqual(fake.seen.at(-1)!.body, { template: "ubuntu-node", max_spend: 5 });
        assert.equal(s.max_spend, 5);
        assert.equal(s.spend, 0);
        // Typed (this line does not compile without Sandbox.spend_updated_at): null until the first usage read.
        const updated: string | null | undefined = s.spend_updated_at;
        assert.equal(updated, null);
        const again = await redu.sandboxes.get(s.id);
        assert.ok("spend_updated_at" in again);
    });

    test("with spend caps: a cap under GBP 0.10 is refused (400 validation_error), and GBP 0.10 itself is taken", async () => {
        fake.spendCaps = true;
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node", max_spend: 0.05 }));
        assert.equal(e.status, 400);
        assert.equal(e.code, "validation_error");
        assert.match(e.message, /at least GBP 0\.10/);
        const s = await redu.sandboxes.create({ template: "ubuntu-node", max_spend: 0.1 });
        assert.equal(s.max_spend, 0.1);
    });

    test("with billing: each template has its price, typed as SandboxPrice", async () => {
        fake.spendCaps = true;
        const [t] = await redu.sandboxes.templates();
        // These lines do not compile without Template.price and SandboxPrice.
        const price: SandboxPrice | undefined = t.price;
        assert.ok(price);
        assert.equal(price.currency, "GBP");
        assert.equal(price.cpu_per_vcpu_hour_busy, 0.038);
        assert.equal(price.memory_per_gb_hour, 0.012);
        assert.equal(price.included_disk_gb, 10);
        // the brief: a 1 vCPU / 1 GB sandbox costs GBP 0.012 an hour idle and GBP 0.05 an hour busy
        assert.equal(price.idle_per_hour, 0.012);
        assert.equal(price.busy_per_hour, 0.05);
    });

    test("without billing: templates have no price", async () => {
        const [t] = await redu.sandboxes.templates();
        assert.equal(t.price, undefined);
    });

    test("a key over its monthly cap: 402 spend_cap_reached is thrown with its hint", async () => {
        fake.inject({ method: "POST", path: /\/v1\/sandboxes$/, respond: { status: 402, json: { error: {
            code: "spend_cap_reached", message: "This API key has reached its sandbox spend cap for this month.",
            hint: "Raise the cap on a new key, or wait for next month." } } } });
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node" }));
        assert.equal(e.status, 402);
        assert.equal(e.code, "spend_cap_reached");
        assert.equal(typeof e.hint, "string");
    });
});

describe("exec", () => {
    let id: string;
    beforeEach(() => { id = fake.addSandbox("proj-a").id; });

    test("200 with the exit code and output; every call carries an Idempotency-Key", async () => {
        const r = await redu.sandboxes.exec(id, { command: "echo hi" });
        assert.equal(r.exit_code, 0);
        assert.equal(r.stdout, "ran: echo hi\n");
        assert.equal(r.attempts, 1);
        const sent = fake.seen.at(-1)!;
        assert.match(String(sent.headers["idempotency-key"]), /^sdk-/);
        assert.equal(sent.headers["idempotency-key"], r.idempotency_key);
        assert.deepEqual(sent.body, { command: "echo hi" });
    });

    test("argv and the options are sent as given; the caller's own key is used", async () => {
        const r = await redu.sandboxes.exec(id, { argv: ["node", "-v"], env: { A: "1" }, cwd: "/tmp", stdin: "x", timeout_ms: 5000 }, { idempotencyKey: "mine-1" });
        assert.equal(r.idempotency_key, "mine-1");
        assert.deepEqual(fake.seen.at(-1)!.body, { argv: ["node", "-v"], env: { A: "1" }, cwd: "/tmp", stdin: "x", timeout_ms: 5000 });
    });

    test("argv and command together, or neither, are refused before any request", async () => {
        await assert.rejects(redu.sandboxes.exec(id, { argv: ["a"], command: "b" }), TypeError);
        await assert.rejects(redu.sandboxes.exec(id, {}), TypeError);
        assert.equal(fake.requestsTo("POST", /\/exec$/).length, 0);
    });

    test("202 (no result after about 40 s) is sent again with the SAME key, and the command runs once", async () => {
        fake.execPlans.push(["pending", { result: { stdout: "done\n" } }]);
        const r = await redu.sandboxes.exec(id, { command: "sleep 35; echo done" });
        assert.equal(r.stdout, "done\n");
        assert.equal(r.attempts, 2);
        const keys = fake.requestsTo("POST", /\/exec$/).map((q) => q.headers["idempotency-key"]);
        assert.equal(keys.length, 2);
        assert.equal(keys[0], keys[1]);
        assert.equal(fake.runsStarted, 1);
    });

    test("a lost connection after the command was started is sent again with the same key: one run", async () => {
        fake.inject({ path: /\/exec$/, dropAfter: true });
        const r = await redu.sandboxes.exec(id, { command: "touch /tmp/x" });
        assert.equal(r.exit_code, 0);
        assert.equal(r.attempts, 2);
        assert.equal(fake.runsStarted, 1);
    });

    test("a proxy's 502 page says nothing about the command: sent again with the same key", async () => {
        fake.inject({ path: /\/exec$/, respond: { status: 502, text: "<html>bad gateway</html>" } });
        const r = await redu.sandboxes.exec(id, { command: "true" });
        assert.equal(r.attempts, 2);
        assert.equal(fake.runsStarted, 1);
    });

    test("a 2xx whose body is not JSON got through, so the command may have run: sent again with the same key, one run", async () => {
        fake.execPlans.push([{ result: { stdout: "once\n" } }]);
        fake.inject({ path: /\/exec$/, replaceAfter: { status: 200, text: "<html><body>ok</body></html>" } });
        const r = await redu.sandboxes.exec(id, { command: "echo once" });
        assert.equal(r.stdout, "once\n");
        assert.equal(r.attempts, 2);
        const keys = fake.requestsTo("POST", /\/exec$/).map((q) => q.headers["idempotency-key"]);
        assert.equal(keys[0], keys[1]);
        assert.equal(fake.runsStarted, 1);
    });

    test("a 2xx whose body is not JSON on the last attempt: ran unknown, never no", async () => {
        fake.inject({ path: /\/exec$/, replaceAfter: { status: 200, text: "<html><body>ok</body></html>" } });
        const e = await refusal(redu.sandboxes.exec(id, { command: "echo once" }, { maxAttempts: 1 }));
        assert.equal(e.code, "unexpected_answer");
        assert.equal(e.status, 200);
        assert.equal(e.ran, "unknown");
        assert.equal(fake.runsStarted, 1);
    });

    test("502 exec_outcome_unknown once: one more read with the key gets the result", async () => {
        fake.execPlans.push([{ answer: ANSWERS.SANDBOX_EXEC_OUTCOME_UNKNOWN }, { result: { stdout: "late\n" } }]);
        const r = await redu.sandboxes.exec(id, { command: "x" });
        assert.equal(r.stdout, "late\n");
        assert.equal(fake.runsStarted, 1);
    });

    test("502 exec_outcome_unknown twice is how the run ended: ran unknown, with the key", async () => {
        fake.execPlans.push([{ answer: ANSWERS.SANDBOX_EXEC_OUTCOME_UNKNOWN }]);
        const e = await refusal(redu.sandboxes.exec(id, { command: "x" }));
        assert.equal(e.code, "exec_outcome_unknown");
        assert.equal(e.status, 502);
        assert.equal(e.ran, "unknown");
        assert.match(String(e.idempotencyKey), /^sdk-/);
        assert.equal(fake.requestsTo("POST", /\/exec$/).length, 2);
    });

    test("502 exec_result_lost: it ran; thrown at once with ran yes, never repeated", async () => {
        fake.execPlans.push([{ answer: ANSWERS.SANDBOX_RESULT_LOST }]);
        const e = await refusal(redu.sandboxes.exec(id, { command: "cat big" }));
        assert.equal(e.code, "exec_result_lost");
        assert.equal(e.ran, "yes");
        assert.equal(fake.requestsTo("POST", /\/exec$/).length, 1);
    });

    test("503 exec_not_started under the client's own key: tried once more under a NEW key (the old key keeps its answer)", async () => {
        fake.execPlans.push([{ answer: ANSWERS.SANDBOX_EXEC_NOT_STARTED }]);
        const r = await redu.sandboxes.exec(id, { command: "x" });
        assert.equal(r.exit_code, 0);
        const keys = fake.requestsTo("POST", /\/exec$/).map((q) => q.headers["idempotency-key"]);
        assert.equal(keys.length, 2);
        assert.notEqual(keys[0], keys[1]);
        assert.equal(r.idempotency_key, keys[1]);
    });

    test("503 exec_not_started under the caller's key: thrown with ran no and the keyed hint", async () => {
        fake.execPlans.push([{ answer: ANSWERS.SANDBOX_EXEC_NOT_STARTED }]);
        const e = await refusal(redu.sandboxes.exec(id, { command: "x" }, { idempotencyKey: "mine-2" }));
        assert.equal(e.code, "exec_not_started");
        assert.equal(e.ran, "no");
        assert.equal(e.idempotencyKey, "mine-2");
        assert.match(String(e.hint), /new Idempotency-Key/);
        assert.equal(fake.requestsTo("POST", /\/exec$/).length, 1);
    });

    test("429 sandbox_busy is not a rate limit: a new key once, then thrown with ran no", async () => {
        fake.execPlans.push([{ answer: ANSWERS.SANDBOX_BUSY }], [{ answer: ANSWERS.SANDBOX_BUSY }]);
        const e = await refusal(redu.sandboxes.exec(id, { command: "x" }));
        assert.equal(e.status, 429);
        assert.equal(e.code, "sandbox_busy");
        assert.equal(e.ran, "no");
        assert.equal(fake.requestsTo("POST", /\/exec$/).length, 2);
    });

    test("409 idempotency_key_reused for the same key with another command", async () => {
        await redu.sandboxes.exec(id, { command: "one" }, { idempotencyKey: "k" });
        const e = await refusal(redu.sandboxes.exec(id, { command: "two" }, { idempotencyKey: "k" }));
        assert.equal(e.status, 409);
        assert.equal(e.code, "idempotency_key_reused");
        assert.equal(e.ran, "no");
    });

    test("the same key and the same command is answered from the first run, never run twice", async () => {
        const a = await redu.sandboxes.exec(id, { command: "date" }, { idempotencyKey: "same" });
        const b = await redu.sandboxes.exec(id, { command: "date" }, { idempotencyKey: "same" });
        assert.deepEqual(b.stdout, a.stdout);
        assert.equal(fake.runsStarted, 1);
    });

    test("a 404 after a lost answer says nothing about the first run: ran unknown", async () => {
        fake.inject({ path: /\/exec$/, dropAfter: true });
        fake.inject({ path: /\/exec$/, respond: { status: 404, json: { error: { code: "sandbox_not_found", message: ANSWERS.SANDBOX_NOT_FOUND.message, hint: ANSWERS.SANDBOX_NOT_FOUND.hint } } } });
        const e = await refusal(redu.sandboxes.exec(id, { command: "x" }));
        assert.equal(e.code, "sandbox_not_found");
        assert.equal(e.ran, "unknown");
    });

    test("after a lost answer, the run's own 'nothing ran' outcome (409 sandbox_not_running) is ran no", async () => {
        fake.execPlans.push([{ answer: ANSWERS.SANDBOX_NOT_RUNNING }]);
        fake.inject({ path: /\/exec$/, dropAfter: true });
        const e = await refusal(redu.sandboxes.exec(id, { command: "x" }));
        assert.equal(e.code, "sandbox_not_running");
        assert.equal(e.ran, "no");
        assert.equal(fake.runsStarted, 1);
    });

    test("a 404 on the first request: nothing ran", async () => {
        const e = await refusal(redu.sandboxes.exec(crypto.randomUUID(), { command: "x" }));
        assert.equal(e.code, "sandbox_not_found");
        assert.equal(e.ran, "no");
    });

    test("pending on every attempt: still_pending with ran unknown and a hint naming the key", async () => {
        fake.execPlans.push(["pending"]);
        const e = await refusal(redu.sandboxes.exec(id, { command: "sleep 99" }, { maxAttempts: 3 }));
        assert.equal(e.code, "still_pending");
        assert.equal(e.ran, "unknown");
        assert.ok(String(e.hint).includes(String(e.idempotencyKey)));
        assert.equal(fake.requestsTo("POST", /\/exec$/).length, 3);
        assert.equal(fake.runsStarted, 1);
    });

    test("no answer at all within requestTimeoutMs is network_error, and is retried with the same key", async () => {
        const slow = new Redu({ baseUrl: fake.url, apiKey: "key-ok", pollIntervalMs: 5, requestTimeoutMs: 50, fetch: async (url, init) => {
            if (fake.requestsTo("POST", /\/exec$/).length === 0 && init.method === "POST") {
                // the first request reaches redu (the run starts) and its answer never comes back in time
                const { signal: _cut, ...reaches } = init;
                void fetch(url, reaches).catch(() => undefined);
                return await new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
            }
            return fetch(url, init);
        } });
        const r = await slow.sandboxes.exec(id, { command: "x" });
        assert.equal(r.attempts, 2);
        assert.equal(fake.runsStarted, 1);
    });
});

describe("delete", () => {
    test("204 once the sandbox is gone, with no body sent (deleteSandboxBodySchema refuses any field)", async () => {
        const s = fake.addSandbox("proj-a");
        await redu.sandboxes.delete(s.id);
        const sent = fake.seen.at(-1)!;
        assert.equal(sent.method, "DELETE");
        assert.equal(sent.body, undefined);
        assert.deepEqual(await redu.sandboxes.list(), []);
    });

    test("202 is waited on until its 204", async () => {
        const s = fake.addSandbox("proj-a");
        fake.pendingReads.delete = 2;
        await redu.sandboxes.delete(s.id);
        assert.equal(fake.requestsTo("GET", /\/requests\/sandbox-delete-/).length, 3);
        assert.deepEqual(await redu.sandboxes.list(), []);
    });

    test("wait: false hands back the 202; waitForRequest then resolves done", async () => {
        const s = fake.addSandbox("proj-a");
        fake.pendingReads.delete = 1;
        const p = await redu.sandboxes.delete(s.id, { wait: false });
        assert.ok(isPending(p));
        const done = await redu.sandboxes.waitForRequest((p as { workflow_id: string }).workflow_id);
        assert.equal(done.done, true);
        assert.equal(done.kind, "delete");
    });

    test("a sandbox that is not there: 404 sandbox_not_found", async () => {
        const e = await refusal(redu.sandboxes.delete(crypto.randomUUID()));
        assert.equal(e.code, "sandbox_not_found");
    });
});

describe("public names", () => {
    test("201 with { id, domain, port, url }, and the name shows on the sandbox", async () => {
        const s = fake.addSandbox("proj-a", { public: true, dns: [] });
        const n = await redu.sandboxes.addPublicName(s.id, { port: 3000 });
        assert.equal(n.port, 3000);
        assert.equal(n.url, `https://${n.domain}`);
        assert.deepEqual(fake.seen.at(-1)!.body, { port: 3000 });
        const again = await redu.sandboxes.get(s.id);
        assert.deepEqual(again.dns, [n]);
    });

    test("a sandbox made without public: 409 sandbox_not_public", async () => {
        const s = fake.addSandbox("proj-a");
        const e = await refusal(redu.sandboxes.addPublicName(s.id, { port: 3000 }));
        assert.equal(e.status, 409);
        assert.equal(e.code, "sandbox_not_public");
    });

    test("a port that has a name: 409 port_already_named", async () => {
        const s = fake.addSandbox("proj-a", { public: true, dns: [] });
        await redu.sandboxes.addPublicName(s.id, { port: 8080 });
        const e = await refusal(redu.sandboxes.addPublicName(s.id, { port: 8080 }));
        assert.equal(e.code, "port_already_named");
    });

    test("202 is waited on through the request until its 201 with the name", async () => {
        const s = fake.addSandbox("proj-a", { public: true, dns: [] });
        fake.pendingReads.dnsAdd = 1;
        const n = await redu.sandboxes.addPublicName(s.id, { port: 5173, domain: "app.example.com" });
        assert.equal(n.domain, "app.example.com");
        assert.equal(fake.requestsTo("GET", new RegExp(`/requests/sandbox-dns-add-${s.id}-5173$`)).length, 2);
    });

    test("removePublicName: 204, and 202 waited on; an unknown name is 404 sandbox_dns_not_found", async () => {
        const s = fake.addSandbox("proj-a", { public: true, dns: [] });
        const a = await redu.sandboxes.addPublicName(s.id, { port: 3000 });
        const b = await redu.sandboxes.addPublicName(s.id, { port: 3001 });
        await redu.sandboxes.removePublicName(s.id, a.id);
        fake.pendingReads.dnsRemove = 1;
        await redu.sandboxes.removePublicName(s.id, Number(b.id));
        assert.deepEqual((await redu.sandboxes.get(s.id)).dns, []);
        const e = await refusal(redu.sandboxes.removePublicName(s.id, "99999"));
        assert.equal(e.code, "sandbox_dns_not_found");
    });

    test("a name left on a deleted sandbox can still be removed (deleteSandboxDns reads the row deleted or not)", async () => {
        const s = fake.addSandbox("proj-a", { public: true, dns: [] });
        const n = await redu.sandboxes.addPublicName(s.id, { port: 3000 });
        fake.rows.get(s.id)!.deleted = true;
        await redu.sandboxes.removePublicName(s.id, n.id);
        assert.equal(fake.seen.at(-1)!.method, "DELETE");
    });
});

describe("capabilities", () => {
    test("sandboxesEnabled reads the sandboxes block of GET /v1/capabilities", async () => {
        assert.equal(await redu.sandboxesEnabled(), true);
        assert.equal(await client({ apiKey: "key-closed" }).sandboxesEnabled(), false);
    });
});
