import { RedusError, codeForStatus } from "./errors.js";
import { KEEP_WARM_MAX_MS, NodeClient, isNode } from "./nodeHttp.js";

/**
 * The part of `fetch` this client uses, so that any fetch works (Node 18+'s global one, undici's, a test's). Nothing
 * else is needed at run time: the package has no dependencies.
 */
export type FetchLike = (url: string, init: {
    method: string;
    headers: Record<string, string>;
    /** A JSON body as text, or a file's bytes (writeFile). */
    body?: string | Uint8Array;
    signal?: AbortSignal;
}) => Promise<{
    status: number;
    headers: { get(name: string): string | null };
    text(): Promise<string>;
    /** The body's bytes. Needed only to read files (readFile and the other file reads): a fetch without it cannot. */
    arrayBuffer?(): Promise<ArrayBuffer>;
}>;

/** A bearer token, or a function that returns a fresh one for each request (a session token expires). */
export type TokenSource = string | (() => string | Promise<string>);

export interface ClientOptions {
    /**
     * An API key, sent as `x-api-key`. A key reaches sandboxes only when it was granted `sandbox:*` or the route's own
     * `sandbox:<action>`: a full-access "*" key does not include them. Defaults to the REDU_API_KEY environment
     * variable when neither apiKey nor token is given.
     */
    apiKey?: string;
    /** A signed-in session's access token, sent as `Authorization: Bearer`. Give apiKey or token, not both. */
    token?: TokenSource;
    /** Where the API is. Default: REDU_API_BASE from the environment, else https://console.redu.cloud. */
    baseUrl?: string;
    /**
     * The fetch to use. Default: in Node, Node's own node:https (node:http for an http:// base) with kept-alive
     * connections, which answers a small request about 1.5 to 3 ms sooner than fetch does (measured from inside a
     * sandbox, 2 Dec 2026); elsewhere the global fetch.
     */
    fetch?: FetchLike;
    /**
     * Direct commands (Node only): exec() sends a command straight to a sandbox this client created on one of your
     * private networks, at the endpoint its create answered (`direct`), instead of through the API; anything that ran
     * nothing there goes to the API instead (see direct.ts). Default true; false, or REDU_DIRECT=0 in the environment,
     * sends every command through the API.
     */
    direct?: boolean;
    /**
     * Opens the connection to the API when the client is made (Node, without options.fetch): one GET /health, its answer
     * ignored, so the first request finds a kept connection instead of opening one (37 to 41 ms from inside a sandbox).
     * Default true; false, or REDU_WARMUP=0 in the environment, opens it with the first request.
     */
    warmup?: boolean;
    /**
     * Keeps the API connection open this long after each request, in ms (Node, without options.fetch): one GET /health
     * after every 60 s with no request, its answer ignored, so an agent that is quiet for minutes between calls does not
     * pay a new connection on its next one (70 to 111 ms more from inside a sandbox after more than 75 quiet seconds).
     * Default 0 (off); REDU_KEEP_WARM_MS in the environment sets it when this is not given; at most 30 minutes.
     */
    keepWarmMs?: number;
    /**
     * How long one HTTP request may take before it is cut, in ms. Default 120000: redu holds a sandbox request up to
     * about 40 s before it answers 202, and this leaves room for that.
     * A read of a request that answered 202 (GET /v1/sandboxes/requests/{workflow_id}) is never cut before
     * REQUEST_READ_MIN_TIMEOUT_MS (60 s), whatever this says: redu holds that read up to 10 s while the request runs,
     * never longer than its routes' own wait.
     */
    requestTimeoutMs?: number;
    /**
     * How often a request that answered 202 is read again, in ms. Default 5000. The time a read itself took counts: redu
     * holds a read of a request still running up to 10 s, and the next read follows such a read at once.
     */
    pollIntervalMs?: number;
    /**
     * How many times a request refused by redu's rate limits (429 rate_limited) is sent again after its Retry-After.
     * Safe for every route: the limits answer before any route runs. Default 2.
     */
    maxRateLimitRetries?: number;
    /** Sent as User-Agent where the runtime allows it. */
    userAgent?: string;
}

export interface ResolvedOptions {
    baseUrl: string;
    fetch: FetchLike;
    /** Node's own client when it is the one in use (no options.fetch, in Node): its connections, and its warm-up. */
    node: NodeClient | null;
    /** Whether exec() may send a command straight to a sandbox's endpoint (options.direct, REDU_DIRECT). */
    direct: boolean;
    /** Whether the client opens its API connection when it is made (options.warmup, REDU_WARMUP). */
    warmup: boolean;
    /** How long the connection is kept open after each request, in ms (options.keepWarmMs, REDU_KEEP_WARM_MS); 0: off. */
    keepWarmMs: number;
    requestTimeoutMs: number;
    pollIntervalMs: number;
    maxRateLimitRetries: number;
    userAgent: string;
    credential: { kind: "apiKey"; apiKey: string } | { kind: "token"; token: TokenSource };
}

export const SDK_VERSION = "0.2.0";
export const DEFAULT_BASE_URL = "https://console.redu.cloud";

/** The longest Retry-After this client waits out by itself, in seconds; a longer one is thrown to the caller. */
const MAX_RETRY_AFTER_S = 60;

function env(name: string): string | undefined {
    const p = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    const v = p?.env?.[name];
    return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** Whether an environment switch says off: 0, false, off or no (any case). */
function envOff(name: string): boolean {
    const v = (env(name) ?? "").trim().toLowerCase();
    return v === "0" || v === "false" || v === "off" || v === "no";
}

/** REDU_KEEP_WARM_MS: a number of ms above 0, else 0 (off). */
function envKeepWarmMs(): number {
    const v = Number(env("REDU_KEEP_WARM_MS"));
    return Number.isFinite(v) && v > 0 ? v : 0;
}

export function resolveOptions(o: ClientOptions = {}): ResolvedOptions {
    if (o.apiKey !== undefined && o.token !== undefined) {
        throw new TypeError("Give apiKey or token, not both.");
    }
    let credential: ResolvedOptions["credential"];
    if (o.token !== undefined) {
        if (typeof o.token !== "function" && (typeof o.token !== "string" || o.token.length === 0)) {
            throw new TypeError("token must be a non-empty string, or a function that returns one.");
        }
        credential = { kind: "token", token: o.token };
    } else {
        const apiKey = o.apiKey ?? env("REDU_API_KEY");
        if (typeof apiKey !== "string" || apiKey.length === 0) {
            throw new TypeError("No credential: give apiKey or token, or set REDU_API_KEY.");
        }
        credential = { kind: "apiKey", apiKey };
    }
    if (o.direct !== undefined && typeof o.direct !== "boolean") throw new TypeError("direct must be true or false.");
    if (o.warmup !== undefined && typeof o.warmup !== "boolean") throw new TypeError("warmup must be true or false.");
    // In Node, Node's own client unless a fetch is given; elsewhere the global fetch
    const node = o.fetch === undefined && isNode() ? new NodeClient() : null;
    const f = o.fetch ?? node?.fetch ?? (globalThis as { fetch?: FetchLike }).fetch;
    if (typeof f !== "function") throw new TypeError("No fetch available: use Node 18 or later, or pass options.fetch.");
    const positive = (v: number | undefined, d: number, what: string): number => {
        if (v === undefined) return d;
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new TypeError(`${what} must be a number of 0 or more.`);
        return v;
    };
    return {
        baseUrl: (o.baseUrl ?? env("REDU_API_BASE") ?? DEFAULT_BASE_URL).replace(/\/+$/, ""),
        fetch: f,
        node,
        direct: (o.direct ?? true) && !envOff("REDU_DIRECT"),
        warmup: (o.warmup ?? true) && !envOff("REDU_WARMUP"),
        keepWarmMs: Math.min(KEEP_WARM_MAX_MS, positive(o.keepWarmMs, envKeepWarmMs(), "keepWarmMs")),
        requestTimeoutMs: positive(o.requestTimeoutMs, 120_000, "requestTimeoutMs"),
        pollIntervalMs: positive(o.pollIntervalMs, 5_000, "pollIntervalMs"),
        maxRateLimitRetries: positive(o.maxRateLimitRetries, 2, "maxRateLimitRetries"),
        userAgent: o.userAgent ?? `redu-sandbox-sdk-ts/${SDK_VERSION}`,
        credential,
    };
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface HttpAnswer {
    status: number;
    /** The parsed JSON body, or undefined for an empty one (a 204). Undefined for a request made with `raw`. */
    body: unknown;
    /** The body's bytes, for a request made with `raw` (a file's content). */
    bytes?: Uint8Array;
    /** The body's text as it came, for a request made with `text` (the audit log, whose records are checked from it). */
    text?: string;
    headers: { get(name: string): string | null };
}

export interface RequestOptions {
    body?: unknown;
    /** Bytes sent as they are, as application/octet-stream (a file's content). Not with `body`. */
    rawBody?: Uint8Array;
    /** Hand back a 2xx answer's bytes as they are, instead of parsing them as JSON (a file's content). */
    raw?: boolean;
    /** Hand back a 2xx answer's text too, besides its parsed JSON (the audit log). */
    text?: boolean;
    headers?: Record<string, string>;
    /** This request's own timeout in ms, instead of requestTimeoutMs (a read of a request: REQUEST_READ_MIN_TIMEOUT_MS). */
    timeoutMs?: number;
}

/** Retry-After in seconds (redu's limiters send seconds: express-rate-limit), or undefined. */
function retryAfterOf(headers: { get(name: string): string | null }): number | undefined {
    const v = headers.get("retry-after");
    if (v === null) return undefined;
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) return n;
    const at = Date.parse(v);
    return Number.isFinite(at) ? Math.max(0, Math.ceil((at - Date.now()) / 1000)) : undefined;
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
    if (text.length === 0) return { ok: true, value: undefined };
    try {
        return { ok: true, value: JSON.parse(text) };
    } catch {
        return { ok: false };
    }
}

/**
 * The error of a non-2xx answer. redu's envelope (`{ error: { code, message, hint? } }`) is read as it is; an `error`
 * that is a bare string (the error envelope turns those into the envelope, but a gate placed before it might not) gets
 * its code from the status; an answer that is not JSON (the auth layer's plain-text 403 "Access denied", a proxy's
 * page) gets its code from the status and a sentence of ours, with a short plain text kept as the message.
 */
export function errorFromAnswer(status: number, text: string, headers: { get(name: string): string | null }, method: string, path: string): RedusError {
    const retryAfterS = retryAfterOf(headers);
    const parsed = parseJson(text);
    const base = { status, retryAfterS, method, path };
    if (parsed.ok && parsed.value && typeof parsed.value === "object" && "error" in parsed.value) {
        const err = (parsed.value as { error: unknown }).error;
        if (typeof err === "string") return new RedusError({ ...base, code: codeForStatus(status), message: err });
        if (err && typeof err === "object") {
            const { code, message, hint, details, ...rest } = err as Record<string, unknown>;
            return new RedusError({
                ...base,
                code: typeof code === "string" && code.length > 0 ? code : codeForStatus(status),
                message: typeof message === "string" ? message : `redu answered HTTP ${status}.`,
                hint: typeof hint === "string" ? hint : undefined,
                details: details !== undefined ? details : Object.keys(rest).length > 0 ? rest : undefined,
            });
        }
    }
    const contentType = headers.get("content-type") ?? "";
    const plain = !parsed.ok && /^text\/plain/i.test(contentType) && text.length > 0 && text.length <= 200 ? text.trim() : null;
    return new RedusError({
        ...base,
        code: codeForStatus(status),
        message: plain ?? `redu answered HTTP ${status} without its own error body (for example a proxy's error page).`,
    });
}

/** Whether an error carries no answer of redu's: no HTTP answer at all, or a 5xx whose body was not redu's envelope. */
export function isNoAnswer(e: RedusError, knownCodes: ReadonlySet<string>): boolean {
    if (e.status === 0) return true;
    return e.status >= 500 && !knownCodes.has(e.code);
}

export class Transport {
    constructor(readonly o: ResolvedOptions) {}

    private async authHeaders(): Promise<Record<string, string>> {
        const c = this.o.credential;
        // The API takes an API key only when it arrives as x-api-key, so a key
        // is always sent there; a session token goes in Authorization.
        if (c.kind === "apiKey") return { "x-api-key": c.apiKey };
        const token = typeof c.token === "function" ? await c.token() : c.token;
        if (typeof token !== "string" || token.length === 0) {
            throw new TypeError("The token function returned no token.");
        }
        return { authorization: `Bearer ${token}` };
    }

    /** One HTTP exchange: the answer, or a RedusError (status 0, network_error, when no answer came back). */
    async once(method: string, path: string, opts: RequestOptions = {}): Promise<HttpAnswer> {
        const headers: Record<string, string> = {
            accept: opts.raw ? "application/octet-stream, application/json" : "application/json",
            "user-agent": this.o.userAgent,
            ...(await this.authHeaders()),
            ...(opts.headers ?? {}),
        };
        let body: string | Uint8Array | undefined;
        if (opts.rawBody !== undefined) {
            headers["content-type"] = "application/octet-stream";
            body = opts.rawBody;
        } else if (opts.body !== undefined) {
            headers["content-type"] = "application/json";
            body = JSON.stringify(opts.body);
        }
        const controller = new AbortController();
        let timedOut = false;
        const timeoutMs = opts.timeoutMs ?? this.o.requestTimeoutMs;
        const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
        try {
            let res: Awaited<ReturnType<FetchLike>>;
            let text = "";
            let bytes: Uint8Array | undefined;
            try {
                res = await this.o.fetch(this.o.baseUrl + path, {
                    method, headers, signal: controller.signal, ...(body !== undefined ? { body } : {}),
                });
                if (opts.raw && typeof res.arrayBuffer === "function") {
                    bytes = new Uint8Array(await res.arrayBuffer());
                    if (res.status >= 400) text = new TextDecoder().decode(bytes);
                } else {
                    text = await res.text();
                }
            } catch (cause) {
                throw new RedusError({
                    status: 0, code: "network_error", method, path, cause,
                    message: timedOut
                        ? `No answer from redu within ${Math.round(timeoutMs / 1000)} s.`
                        : "The connection to redu failed before an answer came back.",
                });
            }
            if (res.status >= 400) throw errorFromAnswer(res.status, text, res.headers, method, path);
            if (opts.raw) {
                if (bytes === undefined) {
                    throw new RedusError({
                        status: res.status, code: "unexpected_answer", method, path,
                        message: "This client's fetch gives no arrayBuffer(), so a file's bytes cannot be read with it.",
                        hint: "Use Node 18 or later's global fetch, or pass a fetch whose answers have arrayBuffer().",
                    });
                }
                return { status: res.status, body: undefined, bytes, headers: res.headers };
            }
            const parsed = parseJson(text);
            if (!parsed.ok) {
                throw new RedusError({
                    status: res.status, code: "unexpected_answer", method, path,
                    message: `redu answered HTTP ${res.status} with a body that is not JSON.`,
                });
            }
            return { status: res.status, body: parsed.value, headers: res.headers, ...(opts.text ? { text } : {}) };
        } finally {
            clearTimeout(timer);
            if (this.o.keepWarmMs > 0) this.o.node?.keepWarm(this.o.baseUrl, this.o.userAgent, this.o.keepWarmMs);
        }
    }

    /**
     * once(), sent again after a 429 rate_limited for up to maxRateLimitRetries times. redu's rate limits answer before
     * any route runs (the per-IP and per-user limiters are mounted ahead of the routes), so nothing was done and
     * the same request, with the same Idempotency-Key, is safe to send again. A 429 with any other code (sandbox_busy is
     * the sandbox service's) is not a rate limit and is thrown.
     */
    async request(method: string, path: string, opts: RequestOptions = {}): Promise<HttpAnswer> {
        for (let attempt = 0; ; attempt++) {
            try {
                return await this.once(method, path, opts);
            } catch (e) {
                if (!(e instanceof RedusError) || e.status !== 429 || e.code !== "rate_limited" || attempt >= this.o.maxRateLimitRetries) throw e;
                const waitS = e.retryAfterS ?? this.o.pollIntervalMs / 1000;
                if (waitS > MAX_RETRY_AFTER_S) throw e;
                await sleep(waitS * 1000);
            }
        }
    }
}
