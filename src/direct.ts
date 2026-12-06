/**
 * DIRECT COMMANDS (the API of 2 Dec 2026).
 *
 * A sandbox created on one of your private networks can take commands straight from your other sandboxes on that
 * network: redu's create answers `direct: { address, token }` (once, in that answer only, and only to an API key that may
 * run commands, never to a signed-in session), and POST http://{address}/exec with `Authorization: Bearer {token}` runs a
 * command in the sandbox without going through the API. This client keeps that endpoint per sandbox id, in memory only
 * (never logged, never sent to the API), from create() until delete(), and sends exec() there first.
 *
 * What it gives up, by the platform's ruling: a command sent this way has no audit row of the platform's, no rate limit
 * and no API key scope check (the sandbox keeps it in its own event log). What it keeps: the command's body and its
 * result are the API's, field for field (ExecResult).
 *
 * When the endpoint cannot be used, the command goes to the API instead. That is safe whenever nothing ran:
 *   - no connection (refused, unreachable, or not made within DIRECT_CONNECT_TIMEOUT_MS: nothing was sent): THIS command
 *     goes to the API, and the endpoint is tried again on a later command after a backoff (DIRECT_RETRY_FIRST_MS, then
 *     doubled each time it fails again, at most DIRECT_RETRY_MAX_MS; a command that goes through resets it). Measured on
 *     production (3 Dec 2026, 09:42 to 09:49 UTC, 100 rounds from inside a sandbox): 14 new sandboxes could not be
 *     reached at their first command, because each got an address a sandbox deleted seconds before had held, and the
 *     client's network still knew the old one's hardware address for a few seconds. Inside the backoff nothing is tried;
 *   - 409 (a sandbox paused, asleep with no way to wake it from there: sandbox_paused, or not running, or suspended), 429 busy,
 *     503 sandbox_saved, or 5xx: the endpoint ran nothing; THIS command goes to the API and the endpoint stays in use (a
 *     direct pause, or a sandbox asleep, would otherwise end direct commands for that sandbox for good);
 *   - 401 (a wrong, replaced or revoked token): the endpoint is not used again for that sandbox, for anything;
 *   - any other answer (404, 405, 411, 413, 431: a request this client should never make): not used again either.
 * 400 invalid_request and 403 denied_by_rule are thrown, as the API would answer them (ran "no").
 * A connection that breaks AFTER the command was sent (its answer lost or cut, or no answer within the command's
 * timeout and a margin) is NOT sent again to the API: the command may have run, and the API would run it a second
 * time. It is thrown as network_error with ran "unknown", as the API path does when its retries run out. The one
 * exception is a kept connection that the sandbox closed as the request went out (a reset of a reused connection before
 * any byte of an answer): sent once more on a new connection, as Node's own documentation advises for kept connections.
 *
 * Off with the client's option `direct: false`, or REDU_DIRECT=0 (or false, off, no) in the environment; Node only (in
 * any other runtime every command goes to the API). A command given an idempotencyKey goes to the API, the only place a
 * key is kept.
 *
 * DIRECT PAUSE AND RESUME (the API of 5 Dec 2026). A create whose
 * `direct.ops` holds "pause" or "resume" (an API key with sandbox:pause or sandbox:resume) gives a token that may also
 * pause and resume the sandbox: POST http://{address}/pause or /resume, no body. The sandbox runs the same account
 * checks as the API (it accepts the call only while redu says they pass), so ANY refusal just means "ask the API":
 *   - connected within DIRECT_CONNECT_TIMEOUT_MS and answered within DIRECT_STATE_ANSWER_MS: 200 is the API's result
 *     (id, action, status, already) with `via: "direct"` and the expires_at this client last saw;
 *   - any other answer, no connection, or a connection that broke after the request went out: the same call to the API
 *     (both are safe to repeat: a change that landed reads as already there);
 *   - 401 retires the endpoint for everything; 404 (an endpoint from before pause and resume) turns those two off for
 *     that sandbox, and its commands keep going to it.
 * Kept connections are closed after DIRECT_IDLE_MS idle, under the endpoint's own 30 s.
 */
import { RedusError } from "./errors.js";
import { concat, isNode, nodeHttp, type NodeHttp } from "./nodeHttp.js";
import type { ExecResult, SandboxDirect, SandboxStateResult } from "./types.js";

/** A sandbox's direct command endpoint, as redu's create answers it (Sandbox.direct). Its `token` is a credential. */
export type DirectEndpoint = SandboxDirect;

/** What a direct token may do: exec always; pause and resume when the create's answer says so. */
export type DirectOp = "exec" | "pause" | "resume";
const OPS: readonly DirectOp[] = ["exec", "pause", "resume"];

/** A connection to a sandbox's endpoint not made within this long goes to the API instead (nothing was sent). */
export const DIRECT_CONNECT_TIMEOUT_MS = 300;
/** After a connection that could not be made, the endpoint is tried again on a command this long later, at the first. */
export const DIRECT_RETRY_FIRST_MS = 1_000;
/** ... doubled each time it fails again, never longer than this. */
export const DIRECT_RETRY_MAX_MS = 30_000;
/** Added to a command's own timeout_ms (30000 by default) for its answer to come back. */
export const DIRECT_ANSWER_MARGIN_MS = 15_000;
/**
 * How long this client keeps an idle connection to an endpoint: 25 s. The endpoint itself closes a connection idle for
 * 30 s (the endpoint's own limit), so this client closes it first and never sends on a connection the
 * endpoint is closing. A command that goes out on one just as it closes anyway is sent once more on a new connection (a
 * reset of a reused connection before any byte of an answer, above).
 */
export const DIRECT_IDLE_MS = 25_000;
/** A direct pause or resume not answered within this long goes to the API (it is safe to repeat). */
export const DIRECT_STATE_ANSWER_MS = 2_000;
/** Connections to one endpoint at most: the endpoint runs 16 commands at once and answers 429 to more. */
export const DIRECT_MAX_SOCKETS = 16;
/** stdout and stderr are cut at this many bytes each, as the API cuts them. */
const OUTPUT_CAP_BYTES = 64 * 1024;
/** The command's default timeout when it gives none (the API's and the endpoint's). */
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const ADDRESS = new RegExp(`^(${OCTET}\\.${OCTET}\\.${OCTET}\\.${OCTET}):([1-9]\\d{0,4})$`);
const TOKEN = /^[A-Za-z0-9_-]{32,256}$/;

/**
 * A create answer's `direct`, or null when it is not one: an address that is not "<IPv4>:<port>" in plain decimal (no
 * name: the token goes to that address and nowhere else), or a token that is not 32 to 256 url-safe characters.
 */
export function parseDirect(raw: unknown): DirectEndpoint | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const { address, token, ops } = raw as Record<string, unknown>;
    if (typeof address !== "string" || typeof token !== "string" || !TOKEN.test(token)) return null;
    const m = ADDRESS.exec(address);
    if (!m || Number(m[2]) > 65535) return null;
    // its operations, known names only (absent, or not a list of them: exec only, as before)
    const known = Array.isArray(ops) ? OPS.filter((o) => ops.includes(o)) : [];
    return known.some((o) => o !== "exec") ? { address, token, ops: known.includes("exec") ? known : ["exec", ...known] } : { address, token };
}

/** A text cut at `maxBytes` of UTF-8, on a character's boundary (the API's capUtf8). */
function capUtf8(value: string, maxBytes: number): { text: string; cut: boolean } {
    if (value.length * 3 <= maxBytes) return { text: value, cut: false };
    const bytes = new TextEncoder().encode(value);
    if (bytes.length <= maxBytes) return { text: value, cut: false };
    let end = maxBytes;
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
    return { text: new TextDecoder().decode(bytes.subarray(0, end)), cut: true };
}

const int = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The endpoint's 200 as the API answers a command (redu's execInSandbox: the same fields, read the same way). */
export function resultOf(raw: unknown): ExecResult | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || !("exit_code" in raw)) return null;
    const r = raw as Record<string, unknown>;
    const out = capUtf8(typeof r.stdout === "string" ? r.stdout : "", OUTPUT_CAP_BYTES);
    const err = capUtf8(typeof r.stderr === "string" ? r.stderr : "", OUTPUT_CAP_BYTES);
    return {
        exit_code: int(r.exit_code),
        signal: int(r.signal),
        stdout: out.text,
        stderr: err.text,
        stdout_truncated: r.stdout_truncated === true || out.cut,
        stderr_truncated: r.stderr_truncated === true || err.cut,
        duration_ms: num(r.duration_ms),
    };
}

/** What a direct command came to: its result, or "send it to the API" (nothing ran). Anything else is thrown. */
export type DirectOutcome =
    | { kind: "ran"; result: ExecResult; attempts: number }
    | { kind: "api" };

/** What a direct pause or resume came to: the API's result shape, or "send it to the API". Never thrown. */
export type DirectStateOutcome = { kind: "done"; result: SandboxStateResult } | { kind: "api" };

/** One request's end, before it is read: an answer, or a failure with what is known of how far the request got. */
type Exchange =
    | { kind: "answer"; status: number; text: string }
    | { kind: "failed"; connected: boolean; reused: boolean; answerStarted: boolean; code: string; timedOut: boolean };

/** The endpoints this client knows, by sandbox id, and the connections to them. */
export class DirectCommands {
    private readonly endpoints = new Map<string, DirectEndpoint>();
    /** The pause and resume each sandbox's token carries (its create's direct.ops), until a 404 turns them off. */
    private readonly stateOps = new Map<string, Set<"pause" | "resume">>();
    /** Each sandbox's expires_at as this client last saw it (its create's, extend's or state change's answer). */
    private readonly expires = new Map<string, string | null>();
    /** A sandbox whose endpoint could not be connected to: not tried before `until`; `waitMs`, its last backoff. */
    private readonly backoff = new Map<string, { until: number; waitMs: number }>();
    private agent: import("node:http").Agent | null = null;

    constructor(readonly enabled: boolean, private readonly requestTimeoutMs: number) {}

    /** Keeps a create answer's endpoint for this sandbox (nothing when it is off, or the answer has none). */
    remember(id: string, d: DirectEndpoint | null, expiresAt?: string | null): void {
        if (!this.enabled || !d) return;
        this.endpoints.set(id, d);
        const state = (d.ops ?? []).filter((o): o is "pause" | "resume" => o === "pause" || o === "resume");
        if (state.length) this.stateOps.set(id, new Set(state));
        if (expiresAt !== undefined) this.expires.set(id, expiresAt);
    }

    /** The sandbox's expires_at as an answer of the API said it (a direct pause or resume answers it as last seen). */
    sawExpiresAt(id: string, expiresAt: unknown): void {
        if (this.endpoints.has(id) && (typeof expiresAt === "string" || expiresAt === null)) this.expires.set(id, expiresAt);
    }

    /** Forgets this sandbox's endpoint: its commands go to the API from now on. */
    forget(id: string): void {
        this.endpoints.delete(id);
        this.backoff.delete(id);
        this.stateOps.delete(id);
        this.expires.delete(id);
    }

    /** Whether a pause or a resume of this sandbox goes to its endpoint first. */
    hasState(id: string, op: "pause" | "resume"): boolean {
        return this.enabled && this.endpoints.has(id) && this.stateOps.get(id)?.has(op) === true;
    }

    /** When this sandbox's endpoint may be tried again, and its last backoff, or null when it is not backing off. */
    backoffOf(id: string): { until: number; waitMs: number } | null {
        const b = this.backoff.get(id);
        return b ? { ...b } : null;
    }

    /** A connection that could not be made: the next try after twice the last backoff (the first: DIRECT_RETRY_FIRST_MS). */
    private backOff(id: string): void {
        const last = this.backoff.get(id)?.waitMs;
        const waitMs = last === undefined ? DIRECT_RETRY_FIRST_MS : Math.min(last * 2, DIRECT_RETRY_MAX_MS);
        this.backoff.set(id, { until: Date.now() + waitMs, waitMs });
    }

    /** Whether a command to this sandbox goes to its endpoint first. */
    has(id: string): boolean {
        return this.enabled && this.endpoints.has(id);
    }

    /** Closes the connections kept to the endpoints. */
    close(): void {
        this.agent?.destroy();
        this.agent = null;
    }

    private agentOf(m: NodeHttp): import("node:http").Agent {
        this.agent ??= new m.http.Agent({
            keepAlive: true, keepAliveMsecs: 1000, maxSockets: DIRECT_MAX_SOCKETS, maxFreeSockets: DIRECT_MAX_SOCKETS,
            // free sockets are closed after DIRECT_IDLE_MS idle (the agent's own timeout), under the endpoint's 30 s
            timeout: DIRECT_IDLE_MS, scheduling: "lifo",
        });
        return this.agent;
    }

    /**
     * Runs a command at the sandbox's endpoint. `body` is the API's exec body as this client builds it (commandBody), and
     * `path` the API's route, for the errors. See the module's comment for what goes back to the API and what is thrown.
     */
    async exec(id: string, body: Record<string, unknown>, path: string): Promise<DirectOutcome> {
        const d = this.endpoints.get(id);
        // inside its backoff after a connection that could not be made: the API, and nothing tried
        const b = this.backoff.get(id);
        if (b && Date.now() < b.until) return { kind: "api" };
        const m = d && isNode() ? await nodeHttp() : null;
        if (!d || !m) return { kind: "api" };
        const cmdTimeout = typeof body.timeout_ms === "number" && Number.isFinite(body.timeout_ms) ? body.timeout_ms : DEFAULT_COMMAND_TIMEOUT_MS;
        const answerTimeout = Math.min(this.requestTimeoutMs, cmdTimeout + DIRECT_ANSWER_MARGIN_MS);
        const payload = new TextEncoder().encode(JSON.stringify(body));
        for (let attempt = 1; attempt <= 2; attempt++) {
            const x = await this.send(m, d, payload, answerTimeout);
            if (x.kind === "answer") {
                this.backoff.delete(id);                     // it was reached: no backoff left
                if (x.status === 200) {
                    let parsed: unknown;
                    try { parsed = JSON.parse(x.text); } catch { parsed = undefined; }
                    const result = resultOf(parsed);
                    if (result) return { kind: "ran", result, attempts: attempt };
                    // it ran (200), and its result cannot be read: the API would run it again
                    this.forget(id);
                    throw new RedusError({
                        status: 200, code: "unexpected_answer", method: "POST", path, ran: "yes",
                        message: "The command ran in the sandbox, sent straight to it, and its answer could not be read.",
                        hint: "Check its effects with another command before running it again.",
                    });
                }
                if (x.status === 400 || x.status === 403) throw refusalOf(x.status, x.text, path);
                // every other answer ran nothing: THIS command goes to the API. 409 (paused, asleep with no way to wake it from there,
                // not running, suspended), 429 and 5xx keep the endpoint; 401 (a revoked or replaced token) and anything
                // unexpected retire it
                if (!keepsEndpoint(x.status)) this.forget(id);
                return { kind: "api" };
            }
            if (!x.connected) {
                // nothing reached the sandbox: the API runs THIS command, and the endpoint is tried again after a backoff
                this.backOff(id);
                return { kind: "api" };
            }
            if (x.reused && !x.answerStarted && !x.timedOut && attempt === 1 && (x.code === "ECONNRESET" || x.code === "EPIPE")) {
                continue; // a kept connection the sandbox closed as the request went out: once more, on a new one
            }
            this.forget(id);
            throw new RedusError({
                status: 0, code: "network_error", method: "POST", path, ran: "unknown",
                message: x.timedOut
                    ? `The command was sent straight to the sandbox and no answer came back within ${Math.round(answerTimeout / 1000)} s.`
                    : "The command was sent straight to the sandbox and the connection broke before its answer came back.",
                hint: "It may have run: check its effects with another command before running it again. This sandbox's next commands go through the API.",
            });
        }
        this.forget(id);
        return { kind: "api" };
    }

    /**
     * POST /pause or /resume at the sandbox's endpoint (no body): its 200 as the API's result, or "api" for anything else
     * (see the module's comment). Never throws: the API answers whatever the endpoint could not.
     */
    async changeState(id: string, op: "pause" | "resume"): Promise<DirectStateOutcome> {
        const d = this.endpoints.get(id);
        const b = this.backoff.get(id);
        if (!d || !this.hasState(id, op) || (b && Date.now() < b.until)) return { kind: "api" };
        const m = isNode() ? await nodeHttp() : null;
        if (!m) return { kind: "api" };
        for (let attempt = 1; attempt <= 2; attempt++) {
            const x = await this.send(m, d, new Uint8Array(0), DIRECT_STATE_ANSWER_MS, `/${op}`);
            if (x.kind === "answer") {
                this.backoff.delete(id);
                if (x.status === 200) {
                    let parsed: any;
                    try { parsed = JSON.parse(x.text); } catch { parsed = undefined; }
                    const state = parsed?.state;
                    if ((state === "paused" || state === "running") && (op === "pause" ? state === "paused" : state === "running")) {
                        return {
                            kind: "done",
                            result: {
                                id, action: op, status: state, ...(parsed.already === true ? { already: true as const } : {}),
                                expires_at: this.expires.get(id) ?? null, via: "direct",
                            },
                        };
                    }
                    return { kind: "api" };
                }
                if (x.status === 401) this.forget(id);                       // its token no longer stands: for everything
                else if (x.status === 404) this.stateOps.delete(id);          // an endpoint from before pause and resume
                return { kind: "api" };
            }
            if (!x.connected) {
                this.backOff(id);
                return { kind: "api" };
            }
            if (x.reused && !x.answerStarted && !x.timedOut && attempt === 1 && (x.code === "ECONNRESET" || x.code === "EPIPE")) {
                continue; // a kept connection the endpoint closed as the request went out: once more, on a new one
            }
            // broken after it went out, or no answer in time: the API (a pause or resume is safe to repeat)
            return { kind: "api" };
        }
        return { kind: "api" };
    }

    /** One request to the endpoint. Never rejects; never puts the token into anything it returns. */
    private send(m: NodeHttp, d: DirectEndpoint, payload: Uint8Array, answerTimeoutMs: number, path = "/exec"): Promise<Exchange> {
        const at = d.address.lastIndexOf(":");
        const host = d.address.slice(0, at);
        const port = Number(d.address.slice(at + 1));
        return new Promise<Exchange>((resolve) => {
            let connected = false;
            let reused = false;
            let answerStarted = false;
            let timedOut = false;
            let settled = false;
            let connectTimer: ReturnType<typeof setTimeout> | undefined;
            const finish = (x: Exchange) => {
                if (settled) return;
                settled = true;
                clearTimeout(answerTimer);
                if (connectTimer) clearTimeout(connectTimer);
                resolve(x);
            };
            const req = m.http.request({
                host, port, method: "POST", path, agent: this.agentOf(m),
                headers: {
                    authorization: `Bearer ${d.token}`, accept: "application/json",
                    ...(payload.byteLength ? { "content-type": "application/json" } : {}),
                    "content-length": String(payload.byteLength),
                },
            }, (res) => {
                answerStarted = true;
                const chunks: Uint8Array[] = [];
                let ended = false;
                res.on("data", (c: Uint8Array) => chunks.push(c));
                res.once("end", () => {
                    ended = true;
                    finish({ kind: "answer", status: res.statusCode ?? 0, text: new TextDecoder().decode(concat(chunks)) });
                });
                const cut = () => finish({ kind: "failed", connected: true, reused, answerStarted: true, code: "ECONNRESET", timedOut });
                res.once("error", cut);
                res.once("close", () => { if (!ended) cut(); });
            });
            const answerTimer = setTimeout(() => {
                timedOut = true;
                req.destroy(Object.assign(new Error("no answer in time"), { code: "ETIMEDOUT" }));
            }, answerTimeoutMs);
            req.on("socket", (s) => {
                // TCP_NODELAY (Node's default for its HTTP client too): a command's small request goes out at once
                s.setNoDelay(true);
                if ((s as { connecting?: boolean }).connecting) {
                    connectTimer = setTimeout(() => {
                        req.destroy(Object.assign(new Error("no connection in time"), { code: "ECONNECTTIMEOUT" }));
                    }, DIRECT_CONNECT_TIMEOUT_MS);
                    s.once("connect", () => {
                        connected = true;
                        if (connectTimer) clearTimeout(connectTimer);
                    });
                } else {
                    connected = true;
                    reused = (req as { reusedSocket?: boolean }).reusedSocket === true;
                }
            });
            req.once("error", (e: NodeJS.ErrnoException) => {
                finish({ kind: "failed", connected, reused, answerStarted, code: typeof e?.code === "string" ? e.code : "", timedOut });
            });
            req.end(payload);
        });
    }
}

/**
 * Whether an answer of the endpoint to a command keeps it in use for the sandbox's next commands: 409 (a sandbox paused,
 * asleep with no way to wake it from there, not running or suspended), 429 and 5xx (503 sandbox_saved included). 401 (a wrong,
 * replaced or revoked token) and anything unexpected do not.
 */
export function keepsEndpoint(status: number): boolean {
    return status === 409 || status === 429 || (status >= 500 && status <= 599);
}

/** A 400 or 403 of the endpoint, as the API answers the same command: its code and message (never the token). */
function refusalOf(status: number, text: string, path: string): RedusError {
    let code = status === 400 ? "invalid_request" : "denied_by_rule";
    let message = status === 400 ? "The sandbox refused the command's body." : "The sandbox's rules refuse this command.";
    try {
        const e = (JSON.parse(text) as { error?: { code?: unknown; message?: unknown } }).error;
        if (typeof e?.code === "string" && /^[a-z_]{1,64}$/.test(e.code)) code = e.code;
        if (typeof e?.message === "string" && e.message.length > 0 && e.message.length <= 500) message = e.message;
    } catch {
        // the status's own words
    }
    return new RedusError({ status, code, message, method: "POST", path, ran: "no" });
}
