# Start speed, sandbox to sandbox

An agent running in a redu sandbox starts more sandboxes. This example times exactly that: it starts sandbox A, and A
starts sandbox B N times through this SDK.

```sh
npm install && npm run build
REDU_API_KEY=... node examples/sandbox-from-sandbox/run.mjs
NETWORK_ID=<one of your private networks> N=20 LOCAL=1 REDU_API_KEY=... node examples/sandbox-from-sandbox/run.mjs
```

## What it measures

- **start**: from A sending the create request to the answer of B's first command (`argv ["true"]`).
- **create** and **first command**: each part on its own.
- **round trip**: A's request to the API's `/health`, on a kept connection, with nothing behind it.

Each B is deleted right after its first command; deletes are not timed. With `NETWORK_ID`, A and every B are on that
private network. With `LOCAL=1`, the same starts are also timed from the machine that runs `run.mjs`.

## How the key gets into A

`run.mjs` creates A with the key as a secret bound to the API's host. Programs in A see only a placeholder in
`REDU_API_KEY`; the platform puts the key into A's requests to that host on the way out. The key is never written into A.

## Files

- `run.mjs`: starts A, writes the built SDK (`dist/`) and `inner.mjs` into it, runs `inner.mjs` there as a background
  command, prints the results, deletes A.
- `inner.mjs`: runs in A; times the starts and prints one JSON line.

Once the SDK is published, `inner.mjs` can import `@redu-cloud/sandbox-sdk` instead of `./sdk/index.js`.
