/**
 * Node's own HTTP client, for this SDK when it runs in Node.
 *
 * Measured from inside a redu sandbox (2 Dec 2026; the same sandbox and the same kept
 * connection to the API, interleaved, 41 requests each): a GET cost 5.96 ms through fetch and 4.55 ms through
 * node:https with a kept-alive Agent (p50), a POST with a small JSON body (the shape of a create or a command) 8.34 ms
 * against 5.38 ms. So in Node this client's requests to the API go through node:https (node:http for an http:// base)
 * with kept-alive agents of their own (NodeClient.fetch), and direct commands (direct.ts) through node:http with an
 * agent of their own. Elsewhere (a browser, Deno, Bun) the global fetch, as before.
 *
 * A new connection cost 37 to 41 ms from inside a sandbox (TLS through its egress proxy), so a kept one is worth
 * keeping: an idle connection is kept API_IDLE_MS (fetch's own pool closes one after about 4 s), and the client can open
 * its first one ahead of its first request (warm: one GET /health, its answer ignored; the first request waits for it
 * rather than opening a second connection).
 *
 * node:http and node:https are loaded on first use (a dynamic import), so this package still loads where they do not
 * exist; nothing here runs outside Node.
 */
import type { FetchLike } from "./http.js";

type HttpModule = typeof import("node:http");
type HttpsModule = typeof import("node:https");
type IncomingMessage = import("node:http").IncomingMessage;
type ClientRequest = import("node:http").ClientRequest;
type Agent = import("node:http").Agent;

/** node:http and node:https, once loaded. */
export interface NodeHttp {
    http: HttpModule;
    https: HttpsModule;
}

/**
 * How long the API's public edge keeps an idle client connection: Nginx Proxy Manager's keepalive_timeout, 90 s (read on
 * production on 4 Dec 2026). A sandbox's own egress proxy keeps one longer (300 s for a host its secrets are bound to,
 * 3600 s otherwise).
 */
export const EDGE_IDLE_MS = 90_000;
/**
 * An idle kept connection to the API is closed after this long: 15 s before the edge closes it, so a request never goes
 * out on a connection the edge is closing (a create's POST is not retried on a reset). It was 30 s until 4 Dec 2026: an
 * agent that thought for 30 to 75 s then paid a new connection on its next call, measured 37 to 41 ms from a sandbox
 * (DNS, TCP and TLS to the egress proxy, then TCP and TLS to the edge) against about 4.4 ms on a kept one. TCP
 * keep-alive probes (keepAliveMsecs) keep the connection's NAT entries alive meanwhile.
 */
export const API_IDLE_MS = 75_000;
/**
 * Keep-warm (options.keepWarmMs, 6 Dec 2026): after this long with no request, one GET /health on the kept connection,
 * 15 s before this side would close it idle (API_IDLE_MS), so an agent that is quiet for minutes between calls still
 * finds its connection. Measured from a sandbox: a create after more than 75 quiet seconds spent 70 to 111 ms more than
 * redu's own time on it (a new TCP and TLS connection through the egress proxy and the edge), against 6 to 13 ms after a
 * quiet minute.
 */
export const KEEP_WARM_EVERY_MS = 60_000;
/** The longest a client keeps its connection warm after its last request (options.keepWarmMs is capped at this). */
export const KEEP_WARM_MAX_MS = 30 * 60_000;
/** The longest the first request waits for the warm-up's connection before it opens one of its own. */
export const WARM_WAIT_MS = 2_000;
/** The warm-up request is cut after this long (its answer is ignored either way). */
const WARM_TIMEOUT_MS = 10_000;
/** How many redirects a request follows (only to the same host: see follow()). */
const MAX_REDIRECTS = 3;

/** Whether this runs in Node itself: not Deno or Bun, which carry a `process` of their own. */
export function isNode(): boolean {
    const g = globalThis as { process?: { versions?: Record<string, string | undefined> }; Deno?: unknown; Bun?: unknown };
    const v = g.process?.versions;
    return typeof v?.node === "string" && v.bun === undefined && g.Deno === undefined && g.Bun === undefined;
}

let loading: Promise<NodeHttp | null> | null = null;

/** node:http and node:https, loaded once; null where they cannot be loaded. */
export function nodeHttp(): Promise<NodeHttp | null> {
    loading ??= Promise.all([import("node:http"), import("node:https")])
        .then(([http, https]) => ({ http, https }), () => null);
    return loading;
}

/** A header of an answer as fetch's Headers.get reads it: case-insensitive, several values joined by ", ". */
function headerOf(res: IncomingMessage, name: string): string | null {
    const v = res.headers[name.toLowerCase()];
    if (v === undefined) return null;
    return Array.isArray(v) ? v.join(", ") : String(v);
}

/**
 * A redirect this client follows: only to the same host (an http:// base answered with its https:// address, say), so
 * the API's credentials never go anywhere else; a 303, and a 301 or 302 of a GET or HEAD, as a GET without a body; a
 * 307 or 308 as it was sent. Anything else is answered as it came.
 */
function follow(from: URL, method: string, status: number, location: string | null): { url: URL; method: string; keepBody: boolean } | null {
    if (!location || ![301, 302, 303, 307, 308].includes(status)) return null;
    let to: URL;
    try {
        to = new URL(location, from);
    } catch {
        return null;
    }
    if (to.hostname !== from.hostname || (to.protocol !== "https:" && to.protocol !== "http:")) return null;
    if (status === 307 || status === 308) return { url: to, method, keepBody: true };
    if (status === 303 || method === "GET" || method === "HEAD") return { url: to, method: method === "HEAD" ? "HEAD" : "GET", keepBody: false };
    return null;
}

/** One client's connections to the API: an agent per scheme, made on first use and kept for the client's life. */
export class NodeClient {
    private agents: { http?: Agent; https?: Agent } = {};
    /** The warm-up request while it runs: the first request waits for its connection. */
    private warming: Promise<void> | null = null;
    /** Keep-warm: its timer, until when, and where (keepWarm). */
    private keepWarmTimer: ReturnType<typeof setTimeout> | null = null;
    private keepWarmUntil = 0;
    private keepWarmTo: { baseUrl: string; userAgent: string } | null = null;

    private agentFor(m: NodeHttp, secure: boolean): Agent {
        const key = secure ? "https" : "http";
        let a = this.agents[key];
        if (!a) {
            const options = { keepAlive: true, keepAliveMsecs: 1000, maxFreeSockets: 16, timeout: API_IDLE_MS, scheduling: "lifo" as const };
            a = secure ? new m.https.Agent(options) : new m.http.Agent(options);
            this.agents[key] = a;
        }
        return a;
    }

    /**
     * The API's requests, as fetch answers them (FetchLike): the whole body read before the promise resolves, the
     * signal honoured from the start to the body's end, a redirect to the same host followed (follow()).
     */
    readonly fetch: FetchLike = async (url, init) => {
        const m = await nodeHttp();
        if (!m) {
            const f = (globalThis as { fetch?: FetchLike }).fetch;
            if (typeof f !== "function") throw new TypeError("No HTTP client: node:http could not be loaded and there is no global fetch.");
            return f(url, init);
        }
        if (this.warming) await Promise.race([this.warming, new Promise((r) => setTimeout(r, WARM_WAIT_MS).unref?.())]);
        let target = new URL(url);
        let method = init.method;
        let body: Uint8Array | undefined = init.body === undefined ? undefined
            : typeof init.body === "string" ? new TextEncoder().encode(init.body) : init.body;
        for (let hop = 0; ; hop++) {
            const res = await this.once(m, target, method, init.headers, body, init.signal);
            const next = hop < MAX_REDIRECTS ? follow(target, method, res.status, res.headers.get("location")) : null;
            if (!next) return res;
            target = next.url;
            method = next.method;
            if (!next.keepBody) body = undefined;
        }
    };

    private once(
        m: NodeHttp, u: URL, method: string, headers: Record<string, string>, body: Uint8Array | undefined, signal: AbortSignal | undefined,
    ): Promise<Awaited<ReturnType<FetchLike>> & { arrayBuffer(): Promise<ArrayBuffer> }> {
        const secure = u.protocol === "https:";
        if (!secure && u.protocol !== "http:") return Promise.reject(new TypeError(`Not an http or https URL: ${u.protocol}`));
        const sent: Record<string, string> = { ...headers };
        if (body !== undefined) sent["content-length"] = String(body.byteLength);
        else delete sent["content-type"];
        return new Promise((resolve, reject) => {
            if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
            const req: ClientRequest = (secure ? m.https : m.http).request(u, {
                method, headers: sent, agent: this.agentFor(m, secure), ...(signal ? { signal } : {}),
            }, (res) => {
                const chunks: Uint8Array[] = [];
                let ended = false;
                res.on("data", (c: Uint8Array) => chunks.push(c));
                res.once("end", () => {
                    ended = true;
                    const all = concat(chunks);
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: { get: (name: string) => headerOf(res, name) },
                        text: async () => new TextDecoder().decode(all),
                        arrayBuffer: async () => all.buffer.slice(all.byteOffset, all.byteOffset + all.byteLength) as ArrayBuffer,
                    });
                });
                res.once("error", reject);
                res.once("close", () => { if (!ended) reject(new Error("The answer was cut before its end.")); });
            });
            req.once("error", reject);
            req.end(body);
        });
    }

    /**
     * Opens the first connection to the API ahead of the first request: one GET {base}/health (no credential), its
     * answer read and ignored, every failure ignored, never keeping the process alive. The connection then waits in the
     * pool for the first request, which waits for this one (at most WARM_WAIT_MS) rather than opening a second one.
     */
    warm(baseUrl: string, userAgent: string): void {
        if (this.warming) return;
        const run = async (): Promise<void> => {
            const m = await nodeHttp();
            if (!m) return;
            const u = new URL(`${baseUrl}/health`);
            const secure = u.protocol === "https:";
            if (!secure && u.protocol !== "http:") return;
            await new Promise<void>((done) => {
                const req = (secure ? m.https : m.http).request(u, {
                    method: "GET", agent: this.agentFor(m, secure), headers: { accept: "application/json", "user-agent": userAgent },
                }, (res) => {
                    res.on("error", () => done());
                    res.on("end", () => done());
                    res.resume();
                });
                req.setTimeout(WARM_TIMEOUT_MS, () => req.destroy());
                // never what keeps the process running (a request reusing the socket takes it back: Agent.reuseSocket)
                req.on("socket", (s) => { s.unref(); });
                req.on("error", () => done());
                req.on("close", () => done());
                req.end();
            });
        };
        this.warming = run().catch(() => undefined).finally(() => { this.warming = null; });
    }

    /** Closes every connection this client keeps (idle ones at once). */
    /**
     * After a request (options.keepWarmMs): the connection kept open for `forMs` from now by a warm-up request after every
     * KEEP_WARM_EVERY_MS with no request. Each request moves both: the next warm-up is a full KEEP_WARM_EVERY_MS after it.
     * The timer never keeps the process running.
     */
    keepWarm(baseUrl: string, userAgent: string, forMs: number): void {
        if (!(forMs > 0)) return;
        this.keepWarmUntil = Date.now() + Math.min(forMs, KEEP_WARM_MAX_MS);
        this.keepWarmTo = { baseUrl, userAgent };
        this.armKeepWarm();
    }

    private armKeepWarm(): void {
        if (this.keepWarmTimer) clearTimeout(this.keepWarmTimer);
        this.keepWarmTimer = setTimeout(() => {
            this.keepWarmTimer = null;
            const to = this.keepWarmTo;
            if (!to || Date.now() >= this.keepWarmUntil) return;
            this.warm(to.baseUrl, to.userAgent);
            this.armKeepWarm();
        }, KEEP_WARM_EVERY_MS);
        this.keepWarmTimer.unref?.();
    }

    close(): void {
        if (this.keepWarmTimer) clearTimeout(this.keepWarmTimer);
        this.keepWarmTimer = null;
        this.keepWarmTo = null;
        for (const a of Object.values(this.agents)) a?.destroy();
        this.agents = {};
    }
}

/** Byte arrays joined into one. */
export function concat(parts: Uint8Array[]): Uint8Array {
    if (parts.length === 1) return parts[0];
    const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.byteLength; }
    return out;
}
