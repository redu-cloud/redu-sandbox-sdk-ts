/**
 * A create's FIRST COMMAND (create's `exec`, the redu API of 3 Dec 2026), against the fake redu:
 *   - the body: `exec` is exec()'s own body, checked as exec() checks it before anything is sent;
 *   - the answer: `sandbox.exec` is the command's result as exec() resolves with it; when it did not run, or its result
 *     is not known, `sandbox.execError` is the RedusError exec() would throw (redu's code, message and hint, and `ran`),
 *     EXPOSED and never thrown, since the sandbox was made; nothing is run again by the client;
 *   - a create answered 202: the request's read carries it, and waitForRequest/getRequest give it the same way;
 *   - a key without sandbox:exec: the whole create is refused (403 insufficient_scope, thrown) and nothing is made.
 */
import { test, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { FakeRedu, ANSWERS } from "./fake-redu.js";
import { Redu, RedusError } from "../src/index.js";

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

const createBody = () => fake.requestsTo("POST", /\/v1\/sandboxes$/).at(-1)!.body as Record<string, unknown>;
const commandRuns = () => fake.requestsTo("POST", /\/exec$/).length;

beforeEach(async () => {
    fake = new FakeRedu();
    await fake.start();
    redu = client();
});
afterEach(async () => {
    await fake.stop();
});

describe("the body: exec()'s own, checked before sending", () => {
    test("command form: sent as given, and nothing the caller did not give", async () => {
        await redu.sandboxes.create({ template: "ubuntu-node", exec: { command: "node -v" } });
        assert.deepEqual(createBody().exec, { command: "node -v" });
        assert.equal(createBody().template, "ubuntu-node");
    });

    test("argv form with env, cwd, stdin and timeout_ms: each sent as given", async () => {
        const exec = { argv: ["node", "-e", "process.stdin.pipe(process.stdout)"], env: { A: "1" }, cwd: "/root", stdin: "in", timeout_ms: 5000 };
        await redu.sandboxes.create({ template: "ubuntu-node", exec });
        assert.deepEqual(createBody().exec, exec);
    });

    test("a create without exec sends no exec, and its sandbox carries neither exec nor execError", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node" });
        assert.equal("exec" in createBody(), false);
        assert.equal("exec" in s, false);
        assert.equal("execError" in s, false);
    });

    test("exec()'s own refusals before sending: both forms, neither, not an object", async () => {
        const bad: unknown[] = [{ argv: ["ls"], command: "ls" }, {}, "ls", null];
        for (const exec of bad) {
            await assert.rejects(redu.sandboxes.create({ template: "ubuntu-node", exec } as never), TypeError, String(exec));
        }
        assert.equal(fake.requestsTo("POST", /\/v1\/sandboxes$/).length, 0);
    });

    test("an exec the server refuses (timeout_ms out of range) is its 400, thrown, and nothing is made", async () => {
        const e = await refusal(redu.sandboxes.create({ template: "ubuntu-node", exec: { command: "x", timeout_ms: 60_000 } }));
        assert.equal(e.status, 400);
        assert.equal(e.code, "validation_error");
        assert.equal(fake.rows.size, 0);
    });
});

describe("the answer: exec, the result as exec() resolves with it", () => {
    test("201: the sandbox with exec (exit code and output), and no execError", async () => {
        const s = await redu.sandboxes.create({ template: "ubuntu-node", exec: { command: "node -v" } });
        assert.equal(s.status, "running");
        assert.deepEqual(s.exec, {
            exit_code: 0, signal: null, stdout: "ran: node -v\n", stderr: "", stdout_truncated: false, stderr_truncated: false, duration_ms: 12.5,
        });
        assert.equal(s.execError, undefined);
        // one call: no command was sent through the exec route
        assert.equal(commandRuns(), 0);
        assert.equal(fake.createExecsRun, 1);
    });

    test("a command that ran and failed is a result (exit_code 1), as with exec(): not an error", async () => {
        fake.nextCreateExec = { result: { exit_code: 1, stderr: "boom\n" } };
        const s = await redu.sandboxes.create({ template: "ubuntu-node", exec: { argv: ["false"] } });
        assert.equal(s.exec?.exit_code, 1);
        assert.equal(s.exec?.stderr, "boom\n");
        assert.equal(s.execError, undefined);
    });

    test("a create answered 202: waited on, and the request's 201 carries the command's result", async () => {
        fake.pendingReads.create = 2;
        const s = await redu.sandboxes.create({ template: "ubuntu-node", exec: { command: "uname" } });
        assert.equal(s.exec?.stdout, "ran: uname\n");
        assert.equal(fake.requestsTo("GET", /\/requests\//).length, 3);
    });

    test("with wait: false, getRequest gives the outcome the same way once the create has ended", async () => {
        fake.pendingReads.create = 1;
        fake.nextCreateExec = { answer: ANSWERS.SANDBOX_BUSY };
        const p = await redu.sandboxes.create({ template: "ubuntu-node", exec: { command: "uname" } }, { wait: false });
        assert.ok("workflow_id" in p);
        const s = await redu.sandboxes.waitForRequest(p.workflow_id);
        assert.ok(s.done && s.kind === "create");
        assert.equal(s.sandbox.exec, undefined);
        assert.equal(s.sandbox.execError?.code, "sandbox_busy");
        assert.equal(s.sandbox.execError?.ran, "no");
    });
});

describe("the error case: execError, the RedusError exec() would throw, exposed and never thrown", () => {
    test("a command that did not run: the sandbox is returned, with execError (redu's code, message and hint, ran no)", async () => {
        fake.nextCreateExec = { answer: ANSWERS.SANDBOX_BUSY };
        const s = await redu.sandboxes.create({ template: "ubuntu-node", exec: { command: "make" } });
        assert.equal(typeof s.id, "string");
        assert.ok(fake.rows.has(s.id), "the sandbox was made");
        assert.equal(s.exec, undefined);
        assert.equal("exec" in s, false);
        const e = s.execError!;
        assert.ok(e instanceof RedusError);
        assert.equal(e.code, "sandbox_busy");
        assert.equal(e.message, ANSWERS.SANDBOX_BUSY.message);
        assert.match(String(e.hint), new RegExp(`POST /v1/sandboxes/${s.id}/exec`));
        assert.equal(e.ran, "no");
        assert.equal(e.status, 201);
        assert.equal(e.method, "POST");
        assert.equal(e.path, "/v1/sandboxes");
        assert.equal(e.idempotencyKey, undefined);
        // the client never runs it again by itself
        assert.equal(commandRuns(), 0);
    });

    test("ran as exec()'s errors say it, code by code: never 'no' unless redu said it ran nothing", async () => {
        const cases: Array<[string, string]> = [
            ["exec_not_started", "no"], ["sandbox_not_running", "no"], ["sandbox_busy", "no"], ["denied_by_sandbox_rules", "no"],
            ["exec_result_lost", "yes"], ["exec_outcome_unknown", "unknown"], ["a_code_from_later", "unknown"], ["__proto__", "unknown"],
        ];
        for (const [code, ran] of cases) {
            fake.nextCreateExec = { answer: { status: 0, code, message: `m ${code}` } };
            const s = await redu.sandboxes.create({ template: "ubuntu-node", exec: { command: "x" } });
            assert.deepEqual([code, s.execError?.code, s.execError?.ran, s.exec], [code, code, ran, undefined]);
        }
    });

    test("a 201 that says nothing of the command although one was asked: not known (ran unknown), never 'did not run'", async () => {
        fake.nextCreateExec = "missing";
        const s = await redu.sandboxes.create({ template: "ubuntu-node", exec: { command: "x" } });
        assert.equal(s.exec, undefined);
        assert.equal(s.execError?.code, "unexpected_answer");
        assert.equal(s.execError?.ran, "unknown");
    });

    test("a sandbox with execError serializes it (toJSON): code, message and ran, for a log", async () => {
        fake.nextCreateExec = { answer: ANSWERS.SANDBOX_EXEC_OUTCOME_UNKNOWN };
        const s = await redu.sandboxes.create({ template: "ubuntu-node", exec: { command: "x" } });
        const j = JSON.parse(JSON.stringify(s)) as { execError: Record<string, unknown> };
        assert.equal(j.execError.code, "exec_outcome_unknown");
        assert.equal(j.execError.ran, "unknown");
        assert.equal(typeof j.execError.message, "string");
    });

    test("after ran 'no', exec() runs the command in the sandbox that was made", async () => {
        fake.nextCreateExec = { answer: ANSWERS.SANDBOX_EXEC_NOT_STARTED };
        const s = await redu.sandboxes.create({ template: "ubuntu-node", exec: { command: "node -v" } });
        assert.equal(s.execError?.ran, "no");
        const r = await redu.sandboxes.exec(s.id, { command: "node -v" });
        assert.equal(r.stdout, "ran: node -v\n");
    });
});

describe("the scope: a create's command needs what exec() needs", () => {
    test("a key granted sandbox:create only: 403 insufficient_scope (required_scope sandbox:exec), thrown, nothing made", async () => {
        const e = await refusal(client({ apiKey: "key-create" }).sandboxes.create({ template: "ubuntu-node", exec: { command: "id" } }));
        assert.equal(e.status, 403);
        assert.equal(e.code, "insufficient_scope");
        assert.equal((e.details as Record<string, unknown>).required_scope, "sandbox:exec");
        assert.deepEqual((e.details as Record<string, unknown>).granted_scopes, ["sandbox:create"]);
        assert.equal(fake.rows.size, 0);
        assert.equal(fake.createExecsRun, 0);
    });

    test("the same key creates without a command; a key with sandbox:exec too creates with one", async () => {
        const plain = await client({ apiKey: "key-create" }).sandboxes.create({ template: "ubuntu-node" });
        assert.equal(plain.exec, undefined);
        const withExec = await client({ apiKey: "key-create-exec" }).sandboxes.create({ template: "ubuntu-node", exec: { command: "id" } });
        assert.equal(withExec.exec?.stdout, "ran: id\n");
    });

    test("a signed-in session is never scope-gated", async () => {
        fake.tokens.set("session-token", { project: "proj-a", sub: "aaaaaaaa-0000-4000-8000-000000000001", allowed: true });
        const s = await new Redu({ baseUrl: fake.url, token: "session-token", pollIntervalMs: 5 }).sandboxes.create({ template: "ubuntu-node", exec: { command: "id" } });
        assert.equal(s.exec?.exit_code, 0);
    });
});
