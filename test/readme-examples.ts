/**
 * The README's examples, type-checked by `npm test` (tsc builds this file; it is never run). If the API of the client
 * changes, this stops compiling and the README is fixed with it.
 */
import { Redu, RedusError, verifyAuditChain, type AuditEntry, type PendingRequest, type Sandbox, type Snapshot } from "../src/index.js";

export async function quickStart(): Promise<void> {
    const redu = new Redu({ apiKey: process.env.REDU_API_KEY });
    const sandbox = await redu.sandboxes.create({ template: "ubuntu-node", timeout_s: 600 });
    try {
        const result = await redu.sandboxes.exec(sandbox.id, { command: "node -v" });
        console.log(result.exit_code, result.stdout);
    } finally {
        await redu.sandboxes.delete(sandbox.id);
    }
}

/** The README's quick start (the reference's own examples follow). */
export async function readmeQuickStart(): Promise<void> {
    const redu = new Redu();   // reads REDU_API_KEY

    const sandbox = await redu.sandboxes.create({
        template: "ubuntu-node",
        exec: { command: "node -v" },   // its first command, in the same call
    });
    console.log(sandbox.exec?.stdout);

    try {
        const result = await redu.sandboxes.exec(sandbox.id, { command: "echo hello" });
        console.log(result.exit_code, result.stdout);

        await redu.sandboxes.writeFile(sandbox.id, "/tmp/note.txt", "hi");
        console.log(new TextDecoder().decode(await redu.sandboxes.readFile(sandbox.id, "/tmp/note.txt")));
    } finally {
        await redu.sandboxes.delete(sandbox.id);
    }
}

/** The README's options. */
export function readmeOptions(apiKey: string, baseUrl: string): Redu {
    return new Redu({
        apiKey,                    // default: REDU_API_KEY
        baseUrl,                   // default: REDU_API_BASE, else https://console.redu.cloud
        requestTimeoutMs: 120000,
        maxRateLimitRetries: 2,
        direct: true,              // direct commands (Node)
        keepWarmMs: 0,             // keep the API connection open this long after each request (Node, at most 30 min)
    });
}

export async function create(redu: Redu): Promise<Sandbox> {
    return redu.sandboxes.create({
        template: "ubuntu-node",
        name: "build-42",
        timeout_s: 3600,
        env: { NODE_ENV: "test" },
        public: true,
        max_spend: 2,
    });
}

export async function createWithExec(redu: Redu): Promise<void> {
    const sandbox = await redu.sandboxes.create({
        template: "ubuntu-node",
        exec: { command: "node -v" },   // exec()'s body: argv or command, env, cwd, stdin, timeout_ms
    });
    if (sandbox.exec) {
        console.log(sandbox.exec.exit_code, sandbox.exec.stdout);   // it ran to its end
    } else if (sandbox.execError?.ran === "no") {
        // nothing ran (exec_not_started, sandbox_busy, sandbox_not_running, denied_by_sandbox_rules): the sandbox was made,
        // so run the command in it, never create it again
        await redu.sandboxes.exec(sandbox.id, { command: "node -v" });
    } else if (sandbox.execError) {
        // ran "yes" or "unknown": check the command's effects with another command before running it again
        console.log(sandbox.execError.code, sandbox.execError.hint);
    }
}

export async function createNoWait(redu: Redu): Promise<Sandbox | PendingRequest> {
    return redu.sandboxes.create({ template: "ubuntu-node" }, { wait: false });
}

export async function exec(redu: Redu, sandbox: Sandbox): Promise<void> {
    const r = await redu.sandboxes.exec(sandbox.id, {
        argv: ["node", "-e", "console.log(1 + 1)"],
        env: { A: "1" }, cwd: "/root", stdin: "...",
        timeout_ms: 30000,
    });
    const fields: unknown[] = [r.exit_code, r.signal, r.stdout, r.stderr, r.stdout_truncated, r.stderr_truncated, r.duration_ms, r.idempotency_key, r.attempts];
    console.log(fields);
    try {
        await redu.sandboxes.exec(sandbox.id, { command: "echo hi" });
    } catch (e) {
        if (e instanceof RedusError && e.ran === "unknown" && e.idempotencyKey) {
            await redu.sandboxes.exec(sandbox.id, { command: "echo hi" }, { idempotencyKey: e.idempotencyKey });
        }
    }
}

export async function names(redu: Redu, sandbox: Sandbox): Promise<void> {
    await redu.sandboxes.exec(sandbox.id, {
        command: "nohup node -e \"require('http').createServer((q, s) => s.end('ok')).listen(8000, '0.0.0.0')\" > /tmp/http.log 2>&1 &",
    });
    const name = await redu.sandboxes.addPublicName(sandbox.id, { port: 8000 });
    console.log(name.url);
    await redu.sandboxes.removePublicName(sandbox.id, name.id);
}

export async function errors(redu: Redu, id: string): Promise<void> {
    try {
        await redu.sandboxes.get(id);
    } catch (e) {
        if (e instanceof RedusError && e.code === "sandbox_not_found") {
            console.log(e.status, e.message, e.hint);
        } else {
            throw e;
        }
    }
}

export function options(): Redu {
    return new Redu({
        apiKey: "k",
        fetch: globalThis.fetch,
        requestTimeoutMs: 120000,
        pollIntervalMs: 5000,
        maxRateLimitRetries: 2,
        userAgent: "my-agent/1.0",
    });
}

export async function enabled(redu: Redu): Promise<boolean> {
    return redu.sandboxesEnabled();
}

export async function terminal(redu: Redu, sandbox: Sandbox): Promise<void> {
    const t = await redu.sandboxes.openTerminal(sandbox.id, { cols: 120, rows: 40 });
    if (t.kind === "websocket") {
        console.log(t.url, t.subprotocols);
    } else {
        console.log(t.url, t.username, t.password);
    }
    const closed = await redu.sandboxes.closeTerminal(sandbox.id);
    console.log(closed.terminal, closed.platform_terminals);
}

export async function lifecycle(redu: Redu, sandbox: Sandbox): Promise<void> {
    const l = await redu.sandboxes.getLifecycle(sandbox.id);
    console.log(l.idle_pause_s, l.expires_at, l.max_expires_at, l.spend, l.max_spend);
    const after = await redu.sandboxes.setLifecycle(sandbox.id, { idle_pause_s: 300, max_spend: 5, timeout_s: 7200 });
    console.log(after.changed);
}

export async function limitsAndEnded(redu: Redu): Promise<void> {
    const limits = await redu.sandboxes.limits();
    console.log(limits.available.vcpus, limits.used.sandboxes, limits.snapshots);
    console.log(limits.max_lifetime_s, limits.no_end, limits.free_sandbox?.hours_left);   // absent from an API from before them

    let page = await redu.sandboxes.listEnded({ limit: 20 });
    for (;;) {
        for (const s of page.sandboxes) console.log(s.id, s.ended_at, s.end_reason, s.spend);
        if (!page.next_cursor) break;
        page = await redu.sandboxes.listEnded({ limit: 20, cursor: page.next_cursor });
    }
}

export async function templateBuild(redu: Redu): Promise<void> {
    let build = await redu.sandboxes.buildTemplate({ name: "my-python", image: "python:3.12", memory_mb: 2048 });
    while (build.status !== "done" && build.status !== "failed") {
        await new Promise((r) => setTimeout(r, 15_000));
        build = await redu.sandboxes.getTemplateBuild(build.id);
    }
    if (build.template_id) {
        const s = await redu.sandboxes.create({ template: build.template_id });
        console.log(s.id);
        await redu.sandboxes.deleteTemplate(build.template_id);
    }
}

export async function secrets(redu: Redu): Promise<void> {
    const withKey = await redu.sandboxes.create({
        template: "ubuntu-node",
        secrets: [{ name: "OPENAI_API_KEY", value: process.env.OPENAI_API_KEY ?? "", hosts: ["api.openai.com"] }],
    });
    await redu.sandboxes.setSecrets(withKey.id, []);
    await redu.sandboxes.removeSecrets(withKey.id);
}

export async function ssh(redu: Redu, sandbox: Sandbox): Promise<void> {
    const ssh = await redu.sandboxes.addSshKey(sandbox.id, "ssh-ed25519 AAAA... me@laptop");
    console.log(ssh.connect.ssh_config, ssh.known_hosts);
    const once = await redu.sandboxes.openSsh(sandbox.id);
    console.log(once.ssh);
    await redu.sandboxes.removeSshKey(sandbox.id, ssh.keys[0]?.fingerprint ?? "");
    await redu.sandboxes.removeAllSshKeys(sandbox.id);
}

export async function lifetime(redu: Redu, sandbox: Sandbox): Promise<void> {
    const limits = await redu.sandboxes.limits();
    console.log(limits.max_lifetime_s, limits.no_end);         // the largest timeout_s above 0; whether 0 (no end) may be asked

    const x = await redu.sandboxes.extend(sandbox.id, 7200);   // 60 up to max_lifetime_s seconds from now
    console.log(x.expires_at, x.previous_expires_at, x.extended, x.capped, x.max_expires_at);

    if (limits.no_end) {
        const kept = await redu.sandboxes.create({ template: "ubuntu-node", timeout_s: 0 });   // a sandbox with no end
        console.log(kept.expires_at);                                                         // null: no end
        await redu.sandboxes.extend(sandbox.id, 0);                                           // takes its end away
    }
}

export async function freeSandbox(redu: Redu): Promise<void> {
    const free = (await redu.sandboxes.limits()).free_sandbox;   // absent: redu says nothing of it
    if (free) console.log(free.available, free.reason?.code, free.hours_used, free.hours_left, free.resets_at, free.max_lifetime_s);
}

export async function states(redu: Redu, sandbox: Sandbox): Promise<void> {
    await redu.sandboxes.pause(sandbox.id);
    await redu.sandboxes.suspend(sandbox.id);
    const r = await redu.sandboxes.resume(sandbox.id);
    console.log(r.status, r.from);
}

export async function files(redu: Redu, sandbox: Sandbox): Promise<void> {
    await redu.sandboxes.writeFile(sandbox.id, "/root/app/main.py", "print('hi')\n", { mode: "644" });
    const bytes = await redu.sandboxes.readFile(sandbox.id, "/root/app/main.py");
    const big = await redu.sandboxes.readLargeFile(sandbox.id, "/root/data.bin");
    for await (const part of redu.sandboxes.readFileRanges(sandbox.id, "/root/data.bin")) {
        console.log(part.offset, part.data.length, part.size);
    }
    console.log(bytes.length, big.length);
}

export async function fromSnapshot(redu: Redu, snap: Snapshot): Promise<Sandbox> {
    return redu.sandboxes.create({ snapshot: snap.id, name: "from-snap", timeout_s: 600 });
}

export async function egressRules(redu: Redu): Promise<void> {
    const locked = await redu.sandboxes.create({
        template: "ubuntu-node",
        egress: {
            default_action: "deny",
            rules: [
                { action: "allow", hosts: ["registry.npmjs.org", "*.github.com"], ports: [443] },
                { action: "allow", cidrs: ["198.51.100.0/24"], ports: ["5432", "8000-8999"] },
            ],
        },
    });
    console.log(locked.egress);
}

export async function changeEgress(redu: Redu, sandbox: Sandbox): Promise<void> {
    const changed = await redu.sandboxes.changeEgress(sandbox.id, {
        default_action: "deny",
        rules: [{ action: "allow", hosts: ["pypi.org", "files.pythonhosted.org"], ports: [443] }],
    });
    console.log(changed.egress, changed.connections_closed);
}

export async function volumes(redu: Redu): Promise<void> {
    const withData = await redu.sandboxes.create({
        template: "ubuntu-node",
        volumes: [{ id: "<id from GET /v1/volumes/list>", mount_path: "/work", format: false }],
    });
    console.log(withData.volumes);
}

export async function snapshots(redu: Redu, sandbox: Sandbox): Promise<void> {
    const snap = await redu.sandboxes.takeSnapshot(sandbox.id, { name: "before-upgrade" });
    console.log(snap.id, snap.status, snap.size_bytes);
    const all = await redu.sandboxes.listSnapshots();
    const one = await redu.sandboxes.getSnapshot(snap.id);
    await redu.sandboxes.deleteSnapshot(snap.id);
    console.log(all.length, one.id);
}

export async function fork(redu: Redu, sandbox: Sandbox): Promise<void> {
    const copy = await redu.sandboxes.fork(sandbox.id, { name: "try-b", timeout_s: 1800, env: { MODE: "b" }, max_spend: 1 });
    console.log(copy.id, copy.forked_from);
}

export async function connectionLog(redu: Redu, sandbox: Sandbox): Promise<void> {
    const page = await redu.sandboxes.egressLog(sandbox.id, { since: 0, limit: 200 });
    console.log(page.events.length, page.next_since, page.more);
    for await (const e of redu.sandboxes.egressEvents(sandbox.id)) {
        if (e.type === "connect") console.log(e.seq, e.host ?? e.address, e.port);
        if (e.type === "denied") console.log(e.seq, "denied by rule", e.rule);
    }
}

export async function commands(redu: Redu, sandbox: Sandbox): Promise<void> {
    const cmd = await redu.sandboxes.startCommand(sandbox.id, { command: "npm run build", cwd: "/root/app" });
    for await (const out of redu.sandboxes.followCommand(sandbox.id, cmd.id)) {
        process.stdout.write(out.stdout);
    }
    const end = await redu.sandboxes.waitForCommand(sandbox.id, cmd.id);
    console.log(end.command.exit_code, end.stdout, end.stdout_lost);
    await redu.sandboxes.stopCommand(sandbox.id, cmd.id, "KILL");
}

export async function sizeAndNetwork(redu: Redu): Promise<void> {
    const big = await redu.sandboxes.create({ template: "ubuntu-node", vcpus: 2, memory_mb: 2048, disk_gb: 8 });
    const inside = await redu.sandboxes.create({ template: "ubuntu-node", network_id: "<id from GET /v1/private_networks>" });
    console.log(big.vcpus, big.memory_mb, big.disk_gb, inside.network_id);
}

export async function resize(redu: Redu, sandbox: Sandbox): Promise<void> {
    const r = await redu.sandboxes.resize(sandbox.id, { vcpus: 2, memory_mb: 2048 });
    console.log(r.resize.from, r.resize.to, r.price.busy_per_hour);
}

export async function auditLog(redu: Redu, sandbox: Sandbox): Promise<void> {
    // one page, checked from the log's start
    const page = await redu.sandboxes.auditLog(sandbox.id, { since: 0, limit: 200 });
    const check = verifyAuditChain(page.raw);
    if (!check.ok) console.log(check.problem);   // { index, seq, reason, message }

    // the next page, checked on from the last record of the one before
    const next = await redu.sandboxes.auditLog(sandbox.id, { since: page.next_since });
    if (check.last) console.log(verifyAuditChain(next.raw, { after: check.last }).ok);

    // or the whole log, page after page
    const entries: AuditEntry[] = [];
    for await (const entry of redu.sandboxes.auditEvents(sandbox.id)) {
        console.log(entry.event.seq, entry.event.kind);
        entries.push(entry);
    }
    console.log(verifyAuditChain(entries).ok);
}
