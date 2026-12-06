# redu sandbox SDK for TypeScript: reference

Everything the client does, method by method. The short version is the [README](../README.md).

A TypeScript client for the redu.cloud API. Version 0.1 covers sandboxes: isolated machines started from a template, for
running commands.

- No runtime dependencies: it uses the global `fetch` of Node 18 or later (or any fetch you pass in).
- ESM, with type declarations.
- Documentation of sandboxes: https://docs.redu.cloud/Services/sandboxes
- License: Apache-2.0 (see [LICENSE](../LICENSE)).

An account that sandboxes are not open to gets `403 sandboxes_not_available` on every sandbox route.

## Install

```sh
npm install @redu-cloud/sandbox-sdk
```

## Quick start

```ts
import { Redu } from "@redu-cloud/sandbox-sdk";

const redu = new Redu({ apiKey: process.env.REDU_API_KEY });

const sandbox = await redu.sandboxes.create({ template: "ubuntu-node", timeout_s: 600 });
try {
    const result = await redu.sandboxes.exec(sandbox.id, { command: "node -v" });
    console.log(result.exit_code, result.stdout);
} finally {
    await redu.sandboxes.delete(sandbox.id);
}
```

## Credentials

| Option | Sent as | Notes |
|---|---|---|
| `apiKey` | `x-api-key` | The key needs `sandbox:*`, or the route's own `sandbox:<action>`. A full-access `*` key does not include sandboxes: `403 insufficient_scope`. |
| `token` | `Authorization: Bearer` | A signed-in session's access token. Pass a function to hand a fresh token to each request. |

Give one of them. With neither, the client reads `REDU_API_KEY` from the environment. `baseUrl` defaults to
`REDU_API_BASE`, else `https://console.redu.cloud`.

`await redu.sandboxesEnabled()` tells whether sandboxes are on for the caller's account (from `GET /v1/capabilities`).

## Sandboxes

| Method | Route | Answer |
|---|---|---|
| `templates()` | `GET /v1/sandboxes/templates` | `Template[]` (name, vcpus, memory_mb, disk_gb) |
| `list()` | `GET /v1/sandboxes` | your live sandboxes |
| `get(id)` | `GET /v1/sandboxes/{id}` | one sandbox |
| `create(input, opts?)` | `POST /v1/sandboxes` | the sandbox once it is running, with its first command's `exec` or `execError` when it carried one |
| `exec(id, input, opts?)` | `POST /v1/sandboxes/{id}/exec` | exit code, stdout, stderr |
| `delete(id, opts?)` | `DELETE /v1/sandboxes/{id}` | resolves once it is gone |
| `addPublicName(id, { port, domain? }, opts?)` | `POST /v1/sandboxes/{id}/dns` | `{ id, domain, port, url }` once it serves |
| `removePublicName(id, dnsId, opts?)` | `DELETE /v1/sandboxes/{id}/dns/{dns_id}` | resolves once it no longer serves |
| `openTerminal(id, input?, opts?)` | `POST /v1/sandboxes/{id}/terminal` | a websocket session `{ kind: "websocket", url, token, ... }`, or the web terminal `{ kind: "web", url, username, password, ... }` |
| `closeTerminal(id, opts?)` | `DELETE /v1/sandboxes/{id}/terminal` | what the close found, `platform_terminals` included |
| `getLifecycle(id)` | `GET /v1/sandboxes/{id}/lifecycle` | its idle pause, its end and its spend in one view |
| `setLifecycle(id, { timeout_s?, max_spend?, idle_pause_s? }, opts?)` | `PUT /v1/sandboxes/{id}/lifecycle` | the lifecycle after the change, and `changed` |
| `limits()` | `GET /v1/sandboxes/limits` | the account's limits, what is used and what is left; how long its sandboxes may live (`max_lifetime_s`, `no_end`) and its free sandbox's hours (`free_sandbox`) |
| `listEnded({ limit?, cursor? })` | `GET /v1/sandboxes?state=ended` | one page of the sandboxes that ended in the last 7 days, and `next_cursor` |
| `getEnded(id)` | `GET /v1/sandboxes/{id}?state=ended` | one ended sandbox |
| `buildTemplate(input, opts?)` | `POST /v1/sandboxes/templates/builds` | the build, once accepted (`queued`) |
| `listTemplateBuilds()` | `GET /v1/sandboxes/templates/builds` | your builds, newest first |
| `getTemplateBuild(buildId)` | `GET /v1/sandboxes/templates/builds/{build_id}` | one build, with its log |
| `cancelTemplateBuild(buildId)` | `DELETE /v1/sandboxes/templates/builds/{build_id}` | `cancelling`, `finishing`, `forgotten` or `pending` |
| `deleteTemplate(templateId, opts?)` | `DELETE /v1/sandboxes/templates/{template_id}` | resolves once it is gone |
| `setSecrets(id, secrets, opts?)`, `removeSecrets(id, opts?)` | `PUT`, `DELETE /v1/sandboxes/{id}/secrets` | `{ id, secrets: [{ name, hosts }] }`, never a value |
| `getSsh(id)` | `GET /v1/sandboxes/{id}/ssh` | its SSH server, keys, host keys and how to connect |
| `addSshKey(id, key, opts?)`, `removeSshKey(id, fingerprint, opts?)`, `removeAllSshKeys(id, opts?)` | `POST`, `DELETE /v1/sandboxes/{id}/ssh/keys` | the sandbox's SSH after the change |
| `openSsh(id, { idle_timeout_s? }, opts?)` | `POST /v1/sandboxes/{id}/ssh` | one connection: `{ url, token, known_hosts, ssh, ... }` |
| `extend(id, timeoutS, opts?)` | `POST /v1/sandboxes/{id}/extend` | the sandbox with its new `expires_at` (null: no end) |
| `pause(id, opts?)`, `resume(id, opts?)`, `suspend(id, opts?)` | `POST /v1/sandboxes/{id}/pause`, `/resume`, `/suspend` (pause and resume at the sandbox's endpoint first when it may: Direct pause and resume) | `{ id, action, status, already?, from?, expires_at, via? }` |
| `readFile(id, path)` | `GET /v1/sandboxes/{id}/files?path=` | the bytes of a file of at most 8 MiB |
| `readFileRange(id, path, offset?, length?)` | the same, with a `Range` | one part: `{ data, offset, next, size }` |
| `readFileRanges(id, path, opts?)`, `readLargeFile(id, path, opts?)` | the same, part after part | each part as it comes, or the whole file |
| `writeFile(id, path, data, { mode? })` | `PUT /v1/sandboxes/{id}/files?path=` | `{ path, bytes }` |
| `startCommand(id, input, opts?)` | `POST /v1/sandboxes/{id}/commands` | the command, running in the background |
| `listCommands(id)` | `GET /v1/sandboxes/{id}/commands` | the running ones and the last 32 that ended |
| `getCommand(id, commandId, opts?)` | `GET /v1/sandboxes/{id}/commands/{command_id}` | the command and its output past the offsets |
| `followCommand(id, commandId, opts?)`, `waitForCommand(...)` | the same, until it ends | its output as it comes, or all of it at the end |
| `stopCommand(id, commandId, signal?)` | `DELETE /v1/sandboxes/{id}/commands/{command_id}` | the command, signalled |
| `takeSnapshot(id, { name? }, opts?)` | `POST /v1/sandboxes/{id}/snapshots` | the `Snapshot` once it is taken |
| `listSnapshots()` | `GET /v1/sandboxes/snapshots` | your snapshots, oldest first |
| `getSnapshot(snapshotId)` | `GET /v1/sandboxes/snapshots/{snapshot_id}` | one snapshot |
| `deleteSnapshot(snapshotId, opts?)` | `DELETE /v1/sandboxes/snapshots/{snapshot_id}` | resolves once it is gone |
| `fork(id, input?, opts?)` | `POST /v1/sandboxes/{id}/fork` | the new sandbox, a running copy |
| `changeEgress(id, { default_action, rules? }, opts?)` | `PUT /v1/sandboxes/{id}/egress` | `{ id, egress, connections_closed }` once the sandbox has the new rules |
| `egressLog(id, { since?, limit? })` | `GET /v1/sandboxes/{id}/egress/log` | one page: `{ events, next_since, more }` |
| `egressEvents(id, { since?, limit? })` | the same, page after page | each connection event, to the log's end |
| `resize(id, { vcpus?, memory_mb? }, opts?)` | `POST /v1/sandboxes/{id}/resize` | the sandbox at its new size, `resize: { from, to }`, `price` |
| `auditLog(id, { since?, limit?, kind? })` | `GET /v1/sandboxes/{id}/audit` | one page: `{ events, raw, next_since, more }` |
| `auditEvents(id, { since?, limit?, kind? })` | the same, page after page | each record as `{ event, raw }`, to the log's end |
| `verifyAuditChain(raws, { after?, chain? })` | none: a check run here | `{ ok, checked, withheld, last, problem }` |
| `getRequest(workflowId)` | `GET /v1/sandboxes/requests/{workflow_id}` | one read of a request that answered 202 |
| `waitForRequest(workflowId)` | the same, until it ends | how it ended |

Extend, pause, suspend, resume, files and background commands need the redu API version that adds them (the API of
20 Nov 2026). An API from before answers them `404 not_found`. Snapshots, fork, egress rules and the connection log need
the later API version of 20 Nov 2026 that adds them. An API from before answers their routes `404 not_found` (the
snapshot list `400 validation_error`: it reads `snapshots` as a sandbox id), and refuses `snapshot` or `egress` in a
create (`400 validation_error`). A create's size and `network_id`, resize and the audit log need the API version of
21 Nov 2026; an API from before answers their routes `404 not_found` and refuses the new create fields
(`400 validation_error`). `changeEgress`, a create's `volumes`, a sandbox's `resize_range` and the storage prices need
the later API version of 21 Nov 2026; an API from before answers the change `404 not_found`, refuses `volumes`
(`400 validation_error`), and leaves out the new fields. A sandbox's lifecycle, the limits, ended sandboxes, templates
built from images, secrets, SSH and the terminal over the platform's websocket need the API version of 27 Nov 2026; an
API from before answers their routes `404 not_found` and refuses `idle_pause_s` or `secrets` in a create
(`400 validation_error`). Sandboxes with no end (`timeout_s: 0`), a create's `free`, and the limits' `no_end`,
`max_lifetime_s` and `free_sandbox` need the API version of 1 Dec 2026; an API from before refuses `timeout_s: 0` and
`free` (`400 validation_error`) and leaves the new fields out. A create's first command (`exec`) needs the API version of
3 Dec 2026; an API from before refuses the field (`400 validation_error`).

### create

```ts
const sandbox = await redu.sandboxes.create({
    template: "ubuntu-node",     // a name or id from templates()
    name: "build-42",            // optional
    timeout_s: 3600,             // 60 up to max_lifetime_s (limits()), or 0 for no end; deleted by itself when it runs out (default 3600)
    env: { NODE_ENV: "test" },   // optional
    public: true,                // optional: it can then have public names
    max_spend: 2,                // optional, GBP: see "Spend cap"
});
```

redu answers 201 once the sandbox is running. When it is still being made after about 40 seconds, redu answers 202
with a `workflow_id`, and the client waits for it through `GET /v1/sandboxes/requests/{workflow_id}`. Pass
`{ wait: false }` to get the 202 back instead (a `PendingRequest`), and read it later with `getRequest` or
`waitForRequest`.

The client never sends a create twice by itself: a create whose answer was lost may still be running, and a second
one makes a second sandbox (`list()` shows the first one once it is ready). An `idempotencyKey` lets you repeat a
create safely once the first one has answered: redu stores that answer for the key for 24 hours.

Instead of `template`, give `snapshot` (an id from `listSnapshots()`): the sandbox starts with the snapshot's files,
memory and running programs, at its size, and its `from_snapshot` names it. Give exactly one of the two.
`404 snapshot_not_found`, `409 snapshot_unavailable` (still being taken, being deleted, or failed), `503
snapshot_server_unavailable` (the server that keeps it cannot start it now: nothing was made, try again later).

```ts
const copy = await redu.sandboxes.create({ snapshot: snap.id, name: "from-snap", timeout_s: 600 });
```

From a template, a create can also set the sandbox's size, each left out for the template's own: `vcpus` (1 to 4),
`memory_mb` (1024, 2048, 4096 or 8192) and `disk_gb` (at least this much disk, 1 to 10). A vCPU count or memory
size other than the template's takes the slower path (seconds rather than a fraction of one). Every read shows the
sandbox's `vcpus`, `memory_mb` and `disk_gb`, the size it is billed at. `400 size_unsupported` (the template cannot be
made at that size), `409 quota_exceeded` (your sandbox limits cannot hold it now). A sandbox made from a snapshot has
the snapshot's size: the client refuses a size with `snapshot` before sending.

`network_id` puts the sandbox on one of your private networks (`GET /v1/private_networks`), so it reaches your machines
there; all its traffic leaves through that network. It gets a security group of its own that lets nothing in, and it is
not public (no public names, no terminal). `public: true` and `network_id` do not go together: the client refuses both
before sending. `404 network_not_found`, `409 network_unusable` (no IPv4 subnet), `409 security_group_quota_exceeded`.

```ts
const big = await redu.sandboxes.create({ template: "ubuntu-node", vcpus: 2, memory_mb: 2048, disk_gb: 8 });
const inside = await redu.sandboxes.create({ template: "ubuntu-node", network_id: "<id from GET /v1/private_networks>" });
console.log(big.vcpus, big.memory_mb, big.disk_gb, inside.network_id);
```

`volumes` attaches and mounts one or two of your volumes (`SANDBOX_VOLUMES_MAX`, from a template only: the client
refuses `volumes` with `snapshot` before sending). Each is `{ id, mount_path?, format? }`: `id` from
`GET /v1/volumes/list`; `mount_path` an absolute path outside the system's own directories (default
`/mnt/volumes/<id>`, no two at the same place or one inside the other); `format` (default true) formats a volume with no
filesystem, partition table or other signature, so its data is gone, and mounts one with a signature as it is (false: a
volume with none fails the create). Every read shows `volumes: [{ volume_id, mount_path, status }]`. When the sandbox
is deleted, or ends, its volumes are detached and keep their data; a volume keeps its own price while attached. A
sandbox with volumes cannot be snapshotted, forked or suspended (`409 sandbox_has_volumes`: pause it instead). An API key
needs `volume:attach` or `volume:*` beside its sandbox scope (`403 insufficient_scope`).

```ts
const withData = await redu.sandboxes.create({
    template: "ubuntu-node",
    volumes: [{ id: "<id from GET /v1/volumes/list>", mount_path: "/work", format: false }],
});
console.log(withData.volumes);   // [{ volume_id, mount_path: "/work", status: "attached" }]
```

| Code | What it means |
|---|---|
| `404 volume_not_found` | no such volume in your account |
| `409 volume_in_use` | it is attached to something else: a machine or another sandbox |
| `409 volume_not_available` | it is being made, changed or deleted, or it failed |
| `400 volume_unsupported` | it is encrypted, or it can be attached to several machines at once |
| `400 too_many_volumes` | the template takes fewer volumes |
| `409 volumes_unavailable` | volumes cannot be attached to sandboxes yet on this cloud |
| `502 volume_attach_failed` | they could not be attached: no sandbox was made, and the volumes stay available |

In each of them nothing was made.

#### First command (`exec`)

A create can carry the sandbox's first command, so an agent's start (a create and its first command) is one call.
`exec` takes exec()'s body and rules (exactly one of `argv` and `command`; `env`, `cwd`, `stdin`, `timeout_ms` 1000 to
30000), checked as exec() checks it before anything is sent. redu runs it once the sandbox is made, from a template or a
snapshot, and the sandbox it answers carries what became of it:

- `sandbox.exec`: the command's result, the `ExecResult` exec() resolves with (`exit_code`, `signal`, `stdout`,
  `stderr`, `stdout_truncated`, `stderr_truncated`, `duration_ms`), when it ran to its end. A non-zero `exit_code` is a
  result, as with exec().
- `sandbox.execError`: when it did not run, or its result is not known, the `RedusError` exec() would throw for it,
  **given on the sandbox instead of thrown**: the sandbox was made, and a thrown create would lose it. redu's `code`,
  `message` and `hint`, and `ran` as on exec()'s errors. Its `status` is the create's (201) and it has no
  `idempotencyKey`.

```ts
const sandbox = await redu.sandboxes.create({ template: "ubuntu-node", exec: { command: "node -v" } });
if (sandbox.exec) {
    console.log(sandbox.exec.exit_code, sandbox.exec.stdout);
} else if (sandbox.execError?.ran === "no") {
    await redu.sandboxes.exec(sandbox.id, { command: "node -v" });   // nothing ran: run it in the sandbox that was made
}
```

| `execError.code` | `ran` | What to do |
|---|---|---|
| `exec_not_started`, `sandbox_not_running`, `sandbox_busy`, `denied_by_sandbox_rules` | `no` | nothing ran: run it with exec() once the hint's reason is gone |
| `exec_result_lost` | `yes` | it ran and its result was lost: check its effects before running it again |
| `exec_outcome_unknown`, any other code, `unexpected_answer` (an answer that says nothing of it) | `unknown` | it may have run, or may still be running: check its effects first |

In every case the sandbox exists: never create it again for its command (that makes a second sandbox). The client never
runs the command again by itself. A create answered 202 runs its command once the sandbox is made, and the request's
read carries the same `exec` or `execError` (waitForRequest and getRequest give them as create does). A repeated
`idempotencyKey` replays the first answer, the command's outcome included, and runs nothing.

An API key needs `sandbox:exec` (or `sandbox:*`) beside its create scope for a create with `exec`: without it the whole
create is refused, `403 insufficient_scope` (thrown, `details.required_scope` is `sandbox:exec`), and nothing is made.
The whole create body is at most 100 KB: send a larger command (a long `stdin`, many long arguments) with exec(), which
takes up to 1 MB.

### Egress rules

`egress` at create limits the connections a sandbox may open. Rules are tried in order and the first match decides;
`default_action` decides the rest. Left out, everything is allowed.

```ts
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
console.log(locked.egress);   // { default_action, rules, updated_at }, as redu normalized them
```

A rule gives `hosts` or `cidrs` (not both: write two rules), with `ports` or not, or `ports` alone. A host rule matches
the name a TLS or HTTP connection carries: an exact name, or `*.example.com` for every name under it. `cidrs` are IPv4
networks. At most 32 rules, 256 host names, 128 ranges, and 32 ports per rule; a policy the server refuses is `400
validation_error` with its reason. Every sandbox shows `egress`: one made without rules reads
`{ default_action: "allow", rules: [], updated_at: null }`. A fork keeps its original's rules.

`changeEgress` replaces the rules of a running or paused sandbox, live: the same body, rules and limits as at create.
Nothing restarts; the open connections the new rules refuse are closed. `{ default_action: "allow" }` removes every rule.

```ts
const changed = await redu.sandboxes.changeEgress(sandbox.id, {
    default_action: "deny",
    rules: [{ action: "allow", hosts: ["pypi.org", "files.pythonhosted.org"], ports: [443] }],
});
console.log(changed.egress, changed.connections_closed);   // every read shows these rules from now on
```

A 202 is waited on through `GET /v1/sandboxes/requests/sandbox-egress-rules-{id}`, unless `{ wait: false }`. Sending
the same rules again is safe; the client never sends them twice by itself.

| Code | What it means |
|---|---|
| `409 egress_change_busy` | a change of its rules is under way: wait for it, then send yours again |
| `409 egress_change_unavailable` | a running sandbox's rules cannot be changed on this platform yet: create a sandbox with the rules you need |
| `409 egress_change_unsupported` | it started before its rules could be changed while it runs: it keeps them until it ends |
| `409 egress_not_filtered` | its connections are not filtered, so rules would never apply to it |
| `409 sandbox_suspended` | resume it first |
| `409 sandbox_changing` | another change of it (a resize, a suspend or a resume) is under way: try again in a moment |
| `409 sandbox_ending`, `409 sandbox_not_running` | it is being deleted or has ended, or it does not run |
| `400 egress_rules_refused` | the rules were refused as written |
| `502 egress_change_outcome_unknown` | the change may have been made: send the same rules again; until then reads show the rules last confirmed |

Nothing changed in any of them but the last.

### Spend cap (`max_spend`)

`max_spend` is a cap in GBP for one sandbox (at least 0.10, at most 1000; a smaller one is refused with
`400 validation_error`). When what the sandbox has cost reaches it, the sandbox is deleted, and nothing is charged above
it. The sandbox can keep running past its cap for up to one usage interval of the sandbox service plus a minute before
it is deleted; that run is not charged. A sandbox made with one shows `spend` (so far) and `max_spend`, and
`spend_updated_at`: when the usage `spend` comes from was read (null before the first read). redu reads usage about
every minute and the sandbox service reports it at its own interval, so `spend` can trail what the sandbox has cost.
With the same API version, each template from `templates()` has a `price` (`SandboxPrice`: GBP per busy vCPU-hour and
per GB-hour of memory while it runs, the disk included, and what an hour costs idle and fully busy). A paused or
suspended sandbox costs storage only: its memory at the storage rate. From the later API version of 21 Nov 2026 the
price also has `storage_per_gb_month` (the storage rate), `paused_or_suspended_per_hour` and
`paused_or_suspended_per_month`, and each snapshot has its own `price` (`SnapshotPrice`: `per_gb_month`, and
`per_month`, a month of it at its size, null while its size is not known).

**`max_spend` needs the redu API version that adds sandbox spend caps.** An API without it refuses the field
(`400 validation_error`, since the create's schema is strict), and its sandboxes carry no `spend`. A key with a monthly
sandbox cap that has been reached gets `402 spend_cap_reached` on create (same version).

### exec

```ts
const r = await redu.sandboxes.exec(sandbox.id, {
    argv: ["node", "-e", "console.log(1 + 1)"],   // or command: "echo hi" (run by /bin/sh -c)
    env: { A: "1" }, cwd: "/root", stdin: "...",
    timeout_ms: 30000,                            // 1000 to 30000
});
// r.exit_code, r.signal, r.stdout, r.stderr, r.stdout_truncated, r.stderr_truncated, r.duration_ms,
// r.idempotency_key, r.attempts
```

A command runs for at most 30 seconds. Start longer work in the background and read its output later with another
command (`nohup sh -c '...' > /tmp/out.log 2>&1 &`, then `tail -c 65536 /tmp/out.log`). stdout and stderr are cut at
64 KiB each.

A command is not safe to run twice, so every call carries an `Idempotency-Key` (yours, or a new random one), and the
answers decide what happens next:

| Answer | Did it run? | What the client does |
|---|---|---|
| 200 | yes | returns the result |
| 202 (no result after about 40 s) | may have | sends it again with the **same** key, which never runs it twice and answers from the first run |
| no answer (lost connection, timeout, a proxy's error page) | may have | the same: sends it again with the same key |
| a 2xx whose body is not JSON (`unexpected_answer`) | may have: the request got through | the same: sends it again with the same key; on the last attempt it throws with `ran: "unknown"` |
| 502 `exec_outcome_unknown` | may have | sends it once more with the same key; a second one is final (`ran: "unknown"`) |
| 502 `exec_result_lost` | yes | throws (`ran: "yes"`): check its effects before running it again |
| 503 `exec_not_started`, 429 `sandbox_busy` | no | the key keeps this answer for about a day, so with its own key the client tries once more under a new key; with your key it throws (`ran: "no"`) |
| 409 `idempotency_key_reused` | no | throws: the same key was used for another command |
| any other error | no, or unknown after an earlier lost answer | throws |

At most `maxAttempts` requests (default 4) are sent per call. Every exec error carries `ran` and `idempotencyKey`, so
you know whether running it again is safe and under which key it was tried. To repeat a command yourself after a
`ran: "unknown"`, call `exec` again with the same input and `{ idempotencyKey: err.idempotencyKey }`.

A sandbox's first command can also come with its create (`exec` in create: see "First command"): its result is then
`sandbox.exec`, and a failure the same `RedusError` with `ran`, given as `sandbox.execError` instead of thrown.

### Direct commands

A sandbox this client creates on one of your private networks (`network_id`) can take its commands straight from your
other sandboxes on that network, without the API: its create answers `direct: { address, token }` (in that answer
only, and only to an API key with `sandbox:exec` or `sandbox:*`; never to a signed-in session's `token`), and `exec`
then sends the command to `http://{address}/exec` with the token, in Node, on a kept connection. The result
is the same, with `direct: true` (and `idempotency_key: ""`: the sandbox's endpoint takes no key). Such a command has no
audit row of the platform's, no rate limit and no key scope check; the sandbox's own audit log keeps it.

The token is a credential: the client keeps it in memory only, never logs it and never sends it to the API, and leaves
`sandbox.direct` as a property that is not enumerable (JSON, a spread and `console.log` leave it out).

| At the sandbox's endpoint | What the client does |
|---|---|
| 200 | returns the result |
| no connection (refused, unreachable, or none within 300 ms): nothing was sent | sends this command to the API, and tries the endpoint again on a later command after 1 s, then 2 s, 4 s and so on up to 30 s; a command that reaches it resets that |
| 409 (the sandbox paused, asleep with no way to wake it from there, not running or suspended), 429, 5xx: nothing ran | sends this command to the API, and tries the endpoint again on the next one |
| 401 (a wrong, replaced or revoked token), or anything else unexpected: nothing ran | sends the command to the API, and the sandbox's next commands too |
| 400 `invalid_request`, 403 `denied_by_rule` | throws (`ran: "no"`), as the API would |
| the connection breaks after the command was sent, or no answer within its timeout and 15 s | throws `network_error` with `ran: "unknown"`, never sends it to the API (it would run twice); the sandbox's next commands go to the API |

A command with your own `idempotencyKey` goes to the API, the only place a key is kept. `direct: false`, or
`REDU_DIRECT=0` in the environment, sends every command through the API.

#### Direct pause and resume

When the create's `direct.ops` holds `"pause"` or `"resume"` (an API key with `sandbox:pause` or `sandbox:resume`, or
`sandbox:*`), `pause()` and `resume()` go to `http://{address}/pause` or `/resume` first, with the same token and no
body: a few milliseconds instead of a round trip through the API. The sandbox applies the same account checks as the
API, so the call answers there only while they pass; anything else is simply sent to the API, which runs every check.

| At the sandbox's endpoint | What the client does |
|---|---|
| 200 | returns the API's result (`id`, `action`, `status`, `already?`, `expires_at` as the client last saw it) with `via: "direct"` |
| no connection within 300 ms, no answer within 2 s, a broken connection, or any refusal (403, 409, 429, 5xx) | sends the same call to the API (a pause or a resume is safe to repeat) |
| 401 | sends it to the API, and stops using the endpoint for that sandbox |
| 404 (an endpoint from before pause and resume) | sends it to the API, and sends that sandbox's pauses and resumes to the API from then on; its commands keep going direct |

A sandbox paused this way is resumed directly, or through the API; one paused through the API is resumed only there.
It still reads `running` in `get()`, `list()` and the console, as a sandbox asleep after `idle_pause_s` does, until it
is resumed, or paused through the API: keep the result of `pause()` (`status: "paused"`) if you need to know.
A paused or asleep sandbox answers a direct command 409 when it may not be woken from there: the client sends that
command to the API and keeps the endpoint. Idle connections to an endpoint are closed after 25 s (the endpoint closes
them at 30 s).

### Public names

A sandbox made with `public: true` can have one public https name per port. The program must listen on
`0.0.0.0:<port>` and keep running after the command that starts it.

```ts
await redu.sandboxes.exec(sandbox.id, {
    command: "nohup node -e \"require('http').createServer((q, s) => s.end('ok')).listen(8000, '0.0.0.0')\" > /tmp/http.log 2>&1 &",
});
const name = await redu.sandboxes.addPublicName(sandbox.id, { port: 8000 });
console.log(name.url);            // https://...redu.cloud
await redu.sandboxes.removePublicName(sandbox.id, name.id);
```

Without `domain` a name is generated under redu.cloud; a domain of your own must be verified for your account first.

### Terminal

`openTerminal` gives a root shell in the sandbox. Where the platform offers terminals over its websocket, any live
sandbox gets one, private ones included; elsewhere a sandbox made with `public: true` gets the web terminal.

```ts
const t = await redu.sandboxes.openTerminal(sandbox.id, { cols: 120, rows: 40 });
if (t.kind === "websocket") {
    console.log(t.url, t.subprotocols);           // open within 60 seconds, once, with a websocket client of your own
} else {
    console.log(t.url, t.username, t.password);   // the web terminal: anyone with the url and the password has the shell
}
const closed = await redu.sandboxes.closeTerminal(sandbox.id);
console.log(closed.terminal, closed.platform_terminals);   // "stopped" | "none" | "not_stopped", "ended" | "not_closed"
```

A websocket terminal (`kind: "websocket"`) carries a one-time `token`, good for 60 seconds and one session: open `url`
offering `subprotocols` (or with the token as a bearer token); binary messages are the terminal's input and output.
`idle_timeout_s` (60 to 3600) is how long it may sit with no byte either way. When redu answers 202 (a suspended
sandbox is woken first) it keeps no token for later, so the client opens it again, up to 3 requests in all
(`SESSION_OPEN_ATTEMPTS`, then `still_pending`); `{ wait: false }` hands the 202 back. The client never puts the token
in an error. `closeTerminal` ends these too (`platform_terminals: "ended"`), where the platform can.

The web terminal's password is answered once and redu keeps it nowhere: keep it, or open the terminal again for a new
one (the old one stops working, the url stays). When redu answers 202, the password comes with the 202 and the url with
the request's end; the client waits and joins the two (`{ wait: false }` hands back the 202, a `PendingTerminal`
holding the password). The client never sends an open twice by itself, and never puts the password in an error.
`"not_stopped"` means the terminal may run again with its old password once the sandbox runs: close it again then, or
delete the sandbox.

### Lifetime, extend and no end

```ts
const limits = await redu.sandboxes.limits();
console.log(limits.max_lifetime_s, limits.no_end);         // the largest timeout_s above 0; whether 0 (no end) may be asked

const x = await redu.sandboxes.extend(sandbox.id, 7200);   // 60 up to max_lifetime_s seconds from now
console.log(x.expires_at, x.previous_expires_at, x.extended, x.capped, x.max_expires_at);

if (limits.no_end) {
    const kept = await redu.sandboxes.create({ template: "ubuntu-node", timeout_s: 0 });   // a sandbox with no end
    console.log(kept.expires_at);                                                         // null: no end
    await redu.sandboxes.extend(sandbox.id, 0);                                           // takes its end away
}
```

A sandbox is deleted by itself `timeout_s` seconds after its create (3600 by default). `timeout_s` is 60 up to the
account's `max_lifetime_s` from `limits()`: 2592000 (30 days) for an account with no card, up to 31536000 (365 days).
`extend` makes it end `timeoutS` seconds from now, never sooner than it already would (`extended: false` then), and at
most its longest life after it was created: the account's, and 30 days for the free sandbox whatever the account
(`max_expires_at`, null when there is none; `capped: true` when that cut the ask). Calling it again is safe, so it
works as a keep-alive; send no `idempotencyKey` for that, since a repeated key replays the first answer and extends
nothing. A sandbox costs while it lives. `409 sandbox_deleting`, `402 max_spend_reached` or `spend_cap_reached`, and
`404 sandbox_not_found` once it has ended.

`timeout_s: 0` at a create, or `extend(id, 0)`, asks for a sandbox with NO END, where `limits()` answers `no_end: true`
(an account with a card), never with volumes attached, and never for the free sandbox. It then runs until it is
deleted, or until its `max_spend`, its API key's monthly cap or a suspended account ends it: every read shows
`expires_at: null` and `max_expires_at: null`, which never means it has ended. It is billed by use as any sandbox, and
`idle_pause_s` still puts it to sleep. The platform's maintenance (an update or a planned restart of the server it runs
on) pauses it for a few minutes and brings it back as it was, with its address, public names and secrets; open
connections, terminals and SSH sessions are cut, and calls to it fail during those minutes (try again after). A sandbox
lives on one server with its memory and disk, so a hardware failure there can still end it: the platform then deletes
it, and it ends as `lost` (see "Limits and ended sandboxes"). A fork and `setLifecycle` take a finite `timeout_s` only:
extend the sandbox with 0 for no end. The client sends `timeout_s` as given and leaves every check to redu.

| Code | What it means |
|---|---|
| `403 no_end_needs_card` | the account has no card: add a payment method, or give `timeout_s` in seconds (30 days at most) |
| `403 free_sandbox_options` | the free sandbox never has no end (see "The free sandbox") |
| `400 validation_error` on `timeout_s` | no end is not offered, the sandbox has volumes, or `timeout_s` is above the account's longest life (or the free sandbox's 30 days): the message says which |
| `503 no_end_unavailable` | no end cannot be given right now: no sandbox was kept, and an existing one keeps the end it had |

In each of them nothing was made or changed.

### Pause, suspend, resume

```ts
await redu.sandboxes.pause(sandbox.id);     // CPUs stop, memory kept: storage rate only, never CPU; no commands
await redu.sandboxes.suspend(sandbox.id);   // memory and disk saved, memory freed: storage rate only
const r = await redu.sandboxes.resume(sandbox.id);
console.log(r.status, r.from);              // "running", "disk" after a suspend
```

Each answers `{ id, action, status, already?, from?, expires_at }`; `already: true` when it was in that state. A paused
sandbox refuses commands (`409 sandbox_not_running`); a suspended one is resumed by its next command (its result says
`resumed: true`). Both are still deleted at `expires_at` and still count against your limits. A 202 is waited on.
Codes: `409 sandbox_suspended` (a suspended sandbox cannot be paused), `409 sandbox_cannot_suspend` (a command or file
transfer runs in it, or it was just created: try again in a minute, or pause it), `409 sandbox_resume_unavailable` (no
room right now: it stays suspended with its memory and files), `409 sandbox_state_busy` (another change of it is under
way). No `Idempotency-Key` is ever sent with these: redu's replay cache keys on the credential and the key, whatever the
route, so a reused key would replay a pause's answer for a resume.

### Files

```ts
await redu.sandboxes.writeFile(sandbox.id, "/root/app/main.py", "print('hi')\n", { mode: "644" });
const bytes = await redu.sandboxes.readFile(sandbox.id, "/root/app/main.py");      // at most 8 MiB
const big = await redu.sandboxes.readLargeFile(sandbox.id, "/root/data.bin");     // any size, in 8 MiB ranges
for await (const part of redu.sandboxes.readFileRanges(sandbox.id, "/root/data.bin")) {
    console.log(part.offset, part.data.length, part.size);
}
```

Paths are absolute (at most 4096 characters). `readFile` answers `413 file_too_large` for a file over 8 MiB (its message
says the size): read it with `readLargeFile`, or part by part with `readFileRanges` or `readFileRange(id, path, offset,
length)`, which follows the `Content-Range` of each answer. `416 range_not_satisfiable` past the end, `404
file_not_found` when the sandbox has no such file. `writeFile` takes bytes or a string (written as UTF-8) of at most
12517376 bytes (12 MiB less 64 KiB; a larger one is refused before anything is sent), replaces a file that is there,
and creates missing parent folders. Reading binary files needs a fetch whose answers have `arrayBuffer()` (Node's does).

### Background commands

```ts
const cmd = await redu.sandboxes.startCommand(sandbox.id, { command: "npm run build", cwd: "/root/app" });
for await (const out of redu.sandboxes.followCommand(sandbox.id, cmd.id)) {
    process.stdout.write(out.stdout);
}
const end = await redu.sandboxes.waitForCommand(sandbox.id, cmd.id);   // or all of it at the end
console.log(end.command.exit_code, end.stdout, end.stdout_lost);
await redu.sandboxes.stopCommand(sandbox.id, cmd.id, "KILL");          // TERM by default
```

A background command runs for up to an hour (`timeout_ms`, default and most 3600000), at most 16 at once per sandbox
(`429 sandbox_busy`). `startCommand` follows exec's rules for a lost answer and its `Idempotency-Key` (the table above):
the same key never starts it twice, and its errors carry `ran` and `idempotencyKey`. `getCommand(id, commandId, {
stdoutOffset, stderrOffset, waitMs })` reads the output past the offsets, waiting up to `waitMs` (20000 at most) for more;
ask again from `stdout_next` and `stderr_next`. `followCommand` does that until the command has ended and all its output
is read (`timeoutMs` stops following with `wait_timeout`; the command runs on). The sandbox keeps the last 1 MiB of each
stream: what was written faster than it was read is counted in `stdout_lost` and `stderr_lost`. A command's
`duration_ms` can carry a fraction. `404 command_not_found` once it is forgotten (the last 32 ended ones are kept).

### Snapshots

```ts
const snap = await redu.sandboxes.takeSnapshot(sandbox.id, { name: "before-upgrade" });
console.log(snap.id, snap.status, snap.size_bytes);
const all = await redu.sandboxes.listSnapshots();      // oldest first: creating, available, deleting or error
const one = await redu.sandboxes.getSnapshot(snap.id);
await redu.sandboxes.deleteSnapshot(snap.id);           // sandboxes made from it keep running
```

A snapshot holds a running or paused sandbox's files, memory and running programs. The sandbox pauses for about a
second while it is written. It is kept until you delete it, also after the sandbox is gone, on the server the sandbox
ran on: it is not a backup. It costs storage by its size from when it is taken until it is deleted (its `price`). One
take per sandbox at a time (`409 snapshot_in_progress`). A 202 is waited on, as for a create, and the client never sends
a take twice by itself. A sandbox with volumes cannot be snapshotted (`409 sandbox_has_volumes`).

| Code | What it means |
|---|---|
| `409 sandbox_busy_for_snapshot` | a command or a file transfer runs in it: take it between commands; nothing was taken |
| `409 snapshot_not_possible` | it is not running or paused: resume a suspended one first |
| `409 snapshot_limit_reached` | your account holds the most snapshots it can: delete one |
| `503 snapshot_not_taken` | nothing was kept: safe to take again |
| `503 snapshot_outcome_unknown` | the answer was lost and the snapshot MAY have been taken: if it was, it is never listed (`listSnapshots()` cannot show it), yet it counts against your snapshot limit. Wait a few minutes before you take another; if `snapshot_limit_reached` answers while fewer snapshots are listed, write to support@redu.cloud |
| `409 snapshot_deleting` | on delete: it is still being taken, or another delete holds it; try again in a minute |

A take whose answer never came (`network_error`) or that you stopped waiting for (`wait_timeout`) may also have taken
the snapshot: list first (a take that ends `snapshot_outcome_unknown` is the exception: it is never listed).

### Fork

```ts
const copy = await redu.sandboxes.fork(sandbox.id, { name: "try-b", timeout_s: 1800, env: { MODE: "b" }, max_spend: 1 });
console.log(copy.id, copy.forked_from);   // a new sandbox; forked_from is the original
```

A fork is a new sandbox that is a running copy of a running or paused one as it is now: its files, memory and running
programs, at its template and size. The original goes on. The copy has its own lifetime (`timeout_s`, default 3600,
60 up to `max_lifetime_s`; never 0: extend the copy for no end), its own `max_spend` and only the `env` given here; it
keeps the original's egress rules, and is public when the original is (with no names yet). Programs keep running in the
copy, so anything they do outside happens twice. A 202 is waited on; the client never sends a fork twice by itself (a
second one makes a second copy). `409 fork_not_now` (a command or a file transfer runs in it), `409 fork_unsupported`,
`409 sandbox_not_running`, `503 fork_no_room` (its server is full: try again in a few minutes).

### Connection log

```ts
const page = await redu.sandboxes.egressLog(sandbox.id, { since: 0, limit: 200 });
console.log(page.events.length, page.next_since, page.more);
for await (const e of redu.sandboxes.egressEvents(sandbox.id)) {
    if (e.type === "connect") console.log(e.seq, e.host ?? e.address, e.port);
    if (e.type === "denied") console.log(e.seq, "denied by rule", e.rule);
}
```

The log lists each outbound connection (`connect`), a rule's denial (`denied`, with the rule's number or `"default"`),
its end (`closed`, with bytes each way), a failure (`failed`), and connections refused before any rule (`refused`:
`too_many_open`, `too_fast` or `local_address`). `since` is the log's own counter (0 for its start); ask again from
`next_since` while `more` is true. A page can be empty with `more: true`: the log also holds records that are not
connections, which are never shown. `egressEvents` does that for you and ends at the log's end as it is now. It never
asks twice from the same place: a page whose `next_since` does not move ends it. To read on later, pass the last
event's `seq` as `since`.

### Resize

```ts
const r = await redu.sandboxes.resize(sandbox.id, { vcpus: 2, memory_mb: 2048 });
console.log(r.resize.from, r.resize.to, r.price.busy_per_hour);
```

A running sandbox's vCPUs (1 to 4) and memory (up to 8192 MB) change live: nothing restarts, and its files and
programs stay. Memory moves in 2 MB steps within the range its template allows. The answer is the sandbox at its new
size, with `resize: { from, to }` and its `price` at that size; it is billed at the new size from then on. A 202 is
waited on through `GET /v1/sandboxes/requests/sandbox-resize-{id}`, unless `{ wait: false }`. The size is a target, not
a step, so calling it again for the same size is safe; the client never sends it twice by itself. `409
resize_not_available` (its template cannot be resized), `409 resize_busy` (one is under way), `409 resize_refused` (no
room right now: try again in a minute), `409 sandbox_not_running` (resume it first), `400 resize_out_of_range`, `429
resize_limit_reached`, `502 resize_failed` (nothing changed), `502 resize_incomplete` and `502 resize_outcome_unknown`
(`get()` shows the size it has, which is what it is billed at). `403 free_sandbox_size`: the free sandbox keeps its
size (a paid sandbox, or a paid fork of it, can be any size).

A sandbox's own range is in its `resize_range` when the platform reports one: `{ min_vcpus, max_vcpus, min_memory_mb,
max_memory_mb, memory_step_mb }`, set by the size it was created at and fixed while it lives. Ask inside it (memory from
`min_memory_mb` in steps of `memory_step_mb`), or it is `400 resize_out_of_range`. Without one (the field absent), the
bounds above apply. `resize_range: null` is the platform reporting that the sandbox cannot be resized.

### Audit log

```ts
import { verifyAuditChain, type AuditEntry } from "@redu-cloud/sandbox-sdk";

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
```

The sandbox's own event log, oldest first: each command and file read or write sent to it through the API, its
outbound connections, the programs started and ended inside it, the rule decisions that refuse something, and the
machine's own life. Never a command's env, its output or a file's content. Each event is a record as the sandbox
service wrote it, passed through unchanged: `seq`, `t_ns`, `mono_ns`, `sandbox_id`, `source`, `kind`, `trust`, `data`,
`prev` and `h`. A record redu cannot answer whole comes in its place as `{ seq, at, kind, source, trust, prev, h,
withheld, bytes }` (`platform_detail`, `too_large` or `not_json`). `trust: "guest"` records come from inside the
sandbox, so a program with root there can stop or forge them.

`kind` takes a kind or a family of kinds (`exec`, `exec.request`, `file`, `egress`, `proc`, `rule`, `vm`), or a list of
up to 10. `auditEvents` follows `next_since` to the log's end as it is now and never asks twice from the same place.
A read changes nothing, so a 202, a lost answer or a `429 too_many_log_reads` (at most 2 log reads of your account at
once) is read again, the 429 after its Retry-After. `502 event_log_unreadable`: the log cannot be read past that since.

`t_ns` and `mono_ns` are past 2^53, which `JSON.parse` rounds: their exact digits are in each record's own text
(`page.raw[i]`, or `raw` of an `auditEvents` entry). `verifyAuditChain` checks those texts as the API describes:
seq counts 1, 2, 3 without gaps; `prev` is the `h` before it (64 zeros for seq 1); `h` is the SHA-256 of the record
without `h`, written as Python's `json.dumps(record, sort_keys=True, separators=(",", ":"))` writes it. It stops at
the first problem (`not_a_record`, `seq_gap`, `prev_mismatch` or `hash_mismatch`). A withheld record's own `h` cannot
be checked, but the order across it is. Check from `since: 0`, or pass `after` (the `last` of the check of the page
before) to go on from a later page. For records read with `kind`, pass `chain: false`: only each record's own `h` can
be checked. The chain has no key or signature: it shows a record changed or removed in the middle, not a log cut at
its end or replaced as a whole.

### Lifecycle

What puts a sandbox to sleep and what ends it, in one place: its idle pause, its end, and its spend against its cap.

```ts
const l = await redu.sandboxes.getLifecycle(sandbox.id);
console.log(l.idle_pause_s, l.expires_at, l.max_expires_at, l.spend, l.max_spend);
const after = await redu.sandboxes.setLifecycle(sandbox.id, { idle_pause_s: 300, max_spend: 5, timeout_s: 7200 });
console.log(after.changed);   // { idle_pause_s: { from, to }, max_spend: { from, to }, expires_at: { from, to, capped, extended } }
```

`idle_pause_s` (0 to 86400 seconds; 0 never pauses it) also goes in a create or a fork: the sandbox is paused after that
long without activity, costs storage only while paused (its memory at the storage rate), and resumes on its next
command. In `setLifecycle` a field left out stays as it is: `timeout_s` works as extend does (60 up to `max_lifetime_s`;
no end is asked of extend, and a sandbox with no end keeps it), `max_spend` must be above what it has cost so far
(`null` removes the cap; `409 max_spend_below_spend`). `expires_at` and `max_expires_at` are null for a sandbox with no
end. One change of a sandbox's lifecycle runs at a time (`409 lifecycle_busy`). A change that failed after its idle
pause or its cap was applied says so in the error's `details.applied`; sending the same change again is safe. The free
sandbox costs nothing, so it takes no `max_spend` (`403 free_sandbox_options`, `null` included), and it lives at most 30
days after its create (a `timeout_s` above 2592000 for it is a `400 validation_error` on `timeout_s`).

### Limits and ended sandboxes

```ts
const limits = await redu.sandboxes.limits();
console.log(limits.available.vcpus, limits.used.sandboxes, limits.snapshots);
console.log(limits.max_lifetime_s, limits.no_end, limits.free_sandbox?.hours_left);   // absent from an API from before them

let page = await redu.sandboxes.listEnded({ limit: 20 });
for (;;) {
    for (const s of page.sandboxes) console.log(s.id, s.ended_at, s.end_reason, s.spend);
    if (!page.next_cursor) break;
    page = await redu.sandboxes.listEnded({ limit: 20, cursor: page.next_cursor });
}
```

Besides the limits and what counts against them, `limits()` says how long the account's sandboxes may live
(`max_lifetime_s`: the largest `timeout_s` above 0), whether it may ask for a sandbox with no end (`no_end`), and its
free sandbox's state and hours (`free_sandbox`). Each of the three is optional: an API from before them leaves them out,
and `free_sandbox` is left out when it could not be read. `free_sandbox` has `available` (when false, `reason` says why:
`{ code, message, hint }`), `size`, `hours_per_month`, `hours_used`, `hours_left`, `month`, `resets_at`, `sandbox_id`
(the live one, or null), `counted`, `at_limit` and `max_lifetime_s` (its own longest life, 30 days), each optional too.

Ended sandboxes are the ones that ended in the last 7 days, newest end first, from redu's own record: `end_reason` is
`deleted`, `expired`, `max_spend`, `key_spend_cap`, `lost` (a sandbox with no end that a hardware failure ended: the
platform deleted it) or null. `getEnded(id)` reads one (`404 sandbox_not_found` otherwise).

### The free sandbox

```ts
const free = (await redu.sandboxes.limits()).free_sandbox;   // absent: redu says nothing of it
if (free) console.log(free.available, free.reason?.code, free.hours_used, free.hours_left, free.resets_at, free.max_lifetime_s);
```

Every account with the free tier has one free sandbox: 1 vCPU and 1 GB of memory from a template, never charged, 50
hours a calendar month (UTC; running and paused time count, suspended time does not), one at a time. An account with no
card has it during its 7-day trial; an account with a card has it every month, beside its paid sandboxes. A create's
`free` asks for it (`true`) or for a paid sandbox (`false`); left out, an account with no card asks for its free sandbox
and any other for a paid one. The client sends `free` only when you give it. It never has no end, and it lives at most
30 days after its create, extends included, whatever the account (`free_sandbox.max_lifetime_s`). It takes no
snapshot, other size, `disk_gb`, `public`, `network_id`, `volumes`, `max_spend` or `timeout_s: 0`.

The platform creates the free sandbox only for requests that come through the redu MCP: from this client a create that
asks for it (`free: true`, or an account with no card leaving `free` out) answers `403 free_sandbox_mcp_only` once
nothing else refuses it. Once made, it is used here as any sandbox (its reads show `free: true`), and what runs it
again or keeps it (resume, extend, setLifecycle, setSecrets, addSshKey, openSsh) answers `402 free_sandbox_hours_used`
once the month's hours are used. It keeps its size (a resize answers `403 free_sandbox_size`) and takes no `max_spend`
(`403 free_sandbox_options` in `setLifecycle`, `null` included); `extend(id, 0)` of it answers
`403 free_sandbox_options`, and a `timeout_s` past its 30 days, at an extend or `setLifecycle`, a `400 validation_error`
on `timeout_s`.

| Code | What it means |
|---|---|
| `403 free_sandbox_mcp_only` | the free sandbox is created through the redu MCP only |
| `403 free_sandbox_options` | the create asked for something it does not take (a snapshot, another size, `disk_gb`, `public`, `network_id`, `volumes`, `max_spend` or `timeout_s: 0`); or `extend(id, 0)` of it, or a `max_spend` for it in `setLifecycle` |
| `403 free_sandbox_exists` | the account has its free sandbox already: use it, or delete it to make another |
| `409 free_sandbox_creating` | the account's free sandbox is being created |
| `402 free_sandbox_hours_used` | the month's 50 hours are used: a new one can be made from the 1st (UTC) |
| `403 free_sandbox_size` | a resize of it: it keeps its size (a paid sandbox, or a paid fork of it, can be any size) |
| `403 free_sandbox_unavailable` | the account has no free sandbox now: its setup is not complete |

### Templates from container images

```ts
let build = await redu.sandboxes.buildTemplate({ name: "my-python", image: "python:3.12", memory_mb: 2048 });
while (build.status !== "done" && build.status !== "failed") {
    await new Promise((r) => setTimeout(r, 15_000));
    build = await redu.sandboxes.getTemplateBuild(build.id);   // with its log
}
if (build.template_id) {
    const s = await redu.sandboxes.create({ template: build.template_id });
    console.log(s.id);
    await redu.sandboxes.deleteTemplate(build.template_id);
}
```

A build is accepted (`queued`) and then goes on by itself, through pulling, unpacking, building, uploading and
registering, to `done` (with its `template_id`) or `failed` (with its `error`). One build runs at a time per account
(`409 template_build_in_progress`). `registry_auth: { username, password }` is for a private image: it is used for that
one build, kept nowhere, and never echoed by this client. A built template is billed as stored data, as a snapshot is,
from when its build is done until `deleteTemplate` deletes it (`409 template_in_use` while snapshots need it: the
error's `details.snapshots` names them). `cancelTemplateBuild(build.id)` cancels a running build (`cancelling`, or
`finishing` once it is registering) and forgets one that ended (`forgotten`).

### Secrets

```ts
const withKey = await redu.sandboxes.create({
    template: "ubuntu-node",
    secrets: [{ name: "OPENAI_API_KEY", value: process.env.OPENAI_API_KEY ?? "", hosts: ["api.openai.com"] }],
});
await redu.sandboxes.setSecrets(withKey.id, []);   // replaces them all, values included; [] removes them
await redu.sandboxes.removeSecrets(withKey.id);
```

A secret is bound to hosts: the sandbox sees a placeholder in its env variable, and the platform puts the real value
into requests to those hosts only, so code in the sandbox never reads it. Answers name each secret and its hosts, never
its value, and this client never echoes one, in an answer or an error. A value is never shown back, so `setSecrets`
sends the whole list, values included, each time. One change at a time (`409 secrets_change_busy`).

A value lives in the sandbox's own memory. To keep the sandbox through the platform's maintenance (an update or a
planned restart), it is written into the sandbox's saved state on the server it runs on, readable by the platform only,
and removed when the sandbox is brought back.

### SSH

```ts
const ssh = await redu.sandboxes.addSshKey(sandbox.id, "ssh-ed25519 AAAA... me@laptop");
console.log(ssh.connect.ssh_config, ssh.known_hosts);   // for ~/.ssh/config and ~/.ssh/known_hosts
const once = await redu.sandboxes.openSsh(sandbox.id);
console.log(once.ssh);                                  // a ready ssh command for one connection, within 60 seconds
await redu.sandboxes.removeSshKey(sandbox.id, ssh.keys[0]?.fingerprint ?? "");
await redu.sandboxes.removeAllSshKeys(sandbox.id);
```

SSH reaches any live sandbox of yours through the platform, private ones included, when its template has an SSH server
(`409 ssh_unsupported` otherwise). Adding or removing a key needs an API key with `sandbox:ssh`; `openSsh` needs
`sandbox:ssh_connect`. `openSsh` answers a one-time token, opened again on a 202 as a websocket terminal is.
`removeAllSshKeys` also stops the SSH server and ends the sessions open through the platform.

## Errors

Every refusal or failure is a `RedusError` (also exported as `ReduError`):

```ts
import { RedusError } from "@redu-cloud/sandbox-sdk";

try {
    await redu.sandboxes.get(id);
} catch (e) {
    if (e instanceof RedusError && e.code === "sandbox_not_found") {
        // e.status 404, e.message and e.hint are redu's own sentences
    } else {
        throw e;
    }
}
```

| Field | Meaning |
|---|---|
| `status` | the HTTP status, or 0 when no answer came back |
| `code` | redu's stable code (`quota_exceeded`, `sandbox_not_public`, ...), or one of the client's own: `network_error`, `wait_timeout`, `still_pending`, `unexpected_answer` |
| `message`, `hint` | redu's sentences, unchanged |
| `details` | the rest of redu's error (a validation error's issues, a scope error's `required_scope`) |
| `retryAfterS` | from Retry-After |
| `workflowId` | when the error is how a request ended after its 202 (a create, a delete, a name's or a terminal's change, an extend, a pause, suspend or resume, a fork, a snapshot's take or delete, a resize, a change of egress rules, a lifecycle change, a change of secrets or SSH keys, a template build's start or a template's delete) |
| `ran`, `idempotencyKey` | on exec and startCommand errors (see the table above) |

A `429 rate_limited` is sent again by the client after its Retry-After (up to `maxRateLimitRetries`, default 2):
redu's rate limits answer before any route runs, so nothing was done.

## Options

```ts
new Redu({
    apiKey, token, baseUrl,
    fetch,                    // any fetch; default: Node's own node:https with kept connections in Node, else the global fetch
    direct: true,             // direct commands (above); false or REDU_DIRECT=0: every command through the API
    warmup: true,             // in Node, open the API connection now (one GET /health); false or REDU_WARMUP=0: on first use
    keepWarmMs: 0,            // in Node, keep the API connection open this long after each request (one GET /health a quiet minute, at most 30 min); REDU_KEEP_WARM_MS sets it
    requestTimeoutMs: 120000, // one HTTP request; redu holds a sandbox request up to about 40 s
    pollIntervalMs: 5000,     // between reads of a request that answered 202
    maxRateLimitRetries: 2,
    userAgent: "my-agent/1.0",
});
```

In Node the client talks to the API through `node:https` with kept-alive connections (measured from inside a sandbox, a
small request answered 1.5 to 3 ms sooner than through `fetch`), keeps an idle connection 75 s, and opens its first one
when it is made, so the first request does not pay for it. `redu.close()` closes the connections it keeps (optional: a
kept connection never keeps the process running).

redu holds a read of a request that answered 202 for up to 10 s while it runs, so such a read is never cut before 60 s
(`REQUEST_READ_MIN_TIMEOUT_MS`), whatever `requestTimeoutMs` says, and the time it took counts toward
`pollIntervalMs`: the next read follows a held read at once.

## Development

```sh
npm install     # dev dependencies only (typescript, @types/node)
npm run build   # writes dist/
npm test        # builds into build/ and runs the unit tests (node:test, one file at a time)
npm run live    # the live check: only when REDU_API_KEY is set (scripts/live.mjs)
```

To use a checkout in another project, build it and run `npm install /path/to/redu-sandbox-sdk-ts` there. `npm publish`
runs `prepublishOnly` first: a clean build of `dist/` and every unit test.

GitHub Actions runs `npm test` on every push and pull request (`.github/workflows/test.yml`, Node 22).

The unit tests run against `test/fake-redu.ts`, a local HTTP server that answers as the redu API's sandbox routes do.
When those routes change, change the fake with them. `test/fixtures/audit-chain.json` holds audit records hashed by
Python exactly as the sandbox service hashes them (the same file is in every redu sandbox SDK), and `float-repr.json`
pairs of a double and Python's repr of it.

The live check creates one sandbox, runs two commands, and deletes it. `REDU_LIVE_PUBLIC=1` also gives it a public
name; `REDU_LIVE_MAX_SPEND=0.5` also sends `max_spend` (only against an API with spend caps).

## License

Apache-2.0: see [LICENSE](../LICENSE). Copyright 2026 REDU CLOUD LTD.
