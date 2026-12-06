# redu sandbox SDK for TypeScript

Start isolated sandboxes on [redu.cloud](https://redu.cloud) and run commands in them: files, background commands,
pause and resume, snapshots and forks. Node 18 or later, or any runtime with `fetch`. No runtime dependencies.

```sh
npm install @redu-cloud/sandbox-sdk
```

## Quick start

```ts
import { Redu } from "@redu-cloud/sandbox-sdk";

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
```

## API key

Create a key in the redu console with the scope `sandbox:*` (or just the `sandbox:<action>` scopes you need) and set
`REDU_API_KEY`, or pass `new Redu({ apiKey })`. A full-access `*` key does not include sandboxes. An account that
sandboxes are not open to gets `403 sandboxes_not_available`.

## What it covers

| Area | Methods |
|---|---|
| Sandboxes | `create`, `get`, `list`, `delete`, `templates`, `limits`, `extend`, `resize` |
| Commands | `exec` (waits for the result), `startCommand`, `followCommand`, `waitForCommand`, `stopCommand` |
| Files | `writeFile`, `readFile`, `readFileRange`, `readLargeFile` |
| Pause and resume | `pause`, `resume`, `suspend`, `setLifecycle` (pause by itself when idle) |
| Snapshots and forks | `takeSnapshot`, `listSnapshots`, `deleteSnapshot`, `fork` |
| Network | `changeEgress`, `addPublicName`, `removePublicName`, `egressLog` |
| Access | `setSecrets`, `openTerminal`, `openSsh`, `addSshKey` |
| Audit and templates | `auditLog`, `auditEvents`, `buildTemplate`, `deleteTemplate` |

`create` also takes a size (`vcpus`, `memory_mb`, `disk_gb`), one of your private networks (`network_id`), egress rules,
secrets bound to hosts, a spend cap (`max_spend`) and a lifetime (`timeout_s`).

## Direct commands (Node)

A sandbox this client creates on one of your private networks takes `exec()` straight from your other sandboxes on that
network, in a few milliseconds and without a round trip through the API. `pause()` and `resume()` go the same way where
your account has them switched on. Whatever cannot be done there goes to the API by itself. It needs a key with
`sandbox:exec` or `sandbox:*`; `new Redu({ direct: false })` turns it off.

## Errors

Every refusal is a `RedusError` with `status`, `code` (redu's stable code, such as `sandbox_not_found`), `message` and
`hint`. A command's error also says whether it `ran`: `"no"` is safe to send again; after `"yes"` or `"unknown"`, check
its effects first. A `429` is sent again by itself after its Retry-After.

## Options

```ts
new Redu({
    apiKey,                    // default: REDU_API_KEY
    baseUrl,                   // default: REDU_API_BASE, else https://console.redu.cloud
    requestTimeoutMs: 120000,
    maxRateLimitRetries: 2,
    direct: true,              // direct commands (Node)
    keepWarmMs: 0,             // keep the API connection open this long after each request (Node, at most 30 min)
});
```

In Node the client keeps its connection to the API open between calls (75 s when idle); `redu.close()` closes it.

## More

- [Reference](https://github.com/redu-cloud/redu-sandbox-sdk-ts/blob/main/docs/reference.md): every method, option and error code, with examples
- [Sandboxes on redu](https://docs.redu.cloud/Services/sandboxes)
- [Example: start speed from one sandbox to another](https://github.com/redu-cloud/redu-sandbox-sdk-ts/tree/main/examples/sandbox-from-sandbox)

Apache-2.0. Copyright 2026 REDU CLOUD LTD.
