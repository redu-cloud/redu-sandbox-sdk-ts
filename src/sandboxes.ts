import { RedusError, type Ran } from "./errors.js";
import { Transport, isNoAnswer, sleep, type HttpAnswer, type RequestOptions } from "./http.js";
import { auditEventTexts } from "./auditChain.js";
import { DirectCommands, parseDirect } from "./direct.js";
import type {
    AuditEntry, AuditEvent, AuditLogPage, Command, CommandEnd, CommandInput, CommandOutput, CommandSignal,
    CreateSandboxInput, EgressChanged, EgressEvent, EgressLogPage, EgressPolicy, ExecInput, ExecResult, ExtendedSandbox, FileRange, ForkSandboxInput,
    PendingRequest, PendingTerminal, PublicName, PublicNameInput, RequestKind, ResizedSandbox, ResizeInput, Sandbox,
    SandboxStateAction, SandboxStateResult, Snapshot, StartedCommand, TakeSnapshotInput, Template, Terminal,
    TerminalClosed, WrittenFile, SandboxLifecycle, LifecycleInput, LifecycleChanged, SandboxLimits, EndedSandbox,
    EndedSandboxPage, TemplateBuild, TemplateBuildInput, TemplateBuildCancel, SecretInput, SandboxSecrets, SandboxSsh,
    SshSession, SshSessionInput, TerminalInput, TerminalSession, OpenedTerminal,
} from "./types.js";

/**
 * Every /v1/sandboxes route, answered as the redu API answers it (the routes as of 19 Nov 2026; snapshots, fork, egress
 * rules and the connection log as of 20 Nov 2026; create's size and network_id, resize and the audit log as of 21 Nov
 * 2026; a running sandbox's egress change and volumes at create as of the later API of 21 Nov 2026). An account that
 * sandboxes are not open to gets 403 sandboxes_not_available on every route.
 */

/**
 * The codes the sandbox routes answer a failure of their own with, and the bind layer's refusals of a name. A 5xx with
 * one of these is redu's answer about the request. A 5xx without one (a proxy's page, a gateway timeout) says nothing
 * about it.
 */
export const SANDBOX_ANSWER_CODES: ReadonlySet<string> = new Set([
    "sandboxes_not_available", "sandbox_not_found", "template_not_found", "template_unavailable", "sandbox_not_running",
    "sandbox_deleting", "quota_exceeded", "sandbox_busy", "invalid_request", "sandboxes_unavailable", "exec_outcome_unknown",
    "exec_not_started", "exec_result_lost", "sandbox_not_public", "address_quota_exceeded", "sandbox_ending", "name_in_use",
    "sandbox_request_failed", "DOMAIN_TAKEN", "DOMAIN_UNVERIFIED", "TARGET_NOT_ALLOWED", "domain_check_failed",
    // the web terminal
    "terminal_busy", "terminal_download_failed", "terminal_checksum_mismatch", "terminal_port_in_use", "terminal_unsupported",
    "terminal_not_started",
    // pause, suspend, resume, extend, files and background commands
    "sandbox_suspended", "sandbox_cannot_suspend", "sandbox_resume_unavailable", "sandbox_state_busy", "max_spend_reached",
    "file_not_found", "file_too_large", "range_not_satisfiable", "command_not_found",
    // snapshots and fork. Four of them are 503s: without them
    // here, a 503 snapshot_outcome_unknown read at a request's end would be taken for no answer and read again
    "snapshot_not_found", "snapshot_limit_reached", "sandbox_busy_for_snapshot", "snapshot_not_possible", "snapshot_not_taken",
    "snapshot_outcome_unknown", "snapshot_unavailable", "snapshot_server_unavailable", "snapshot_deleting", "snapshot_in_progress",
    "fork_not_now", "fork_unsupported", "fork_no_room",
    // create's size and network_id, resize, and the logs. Four of them are 502s: without them here, a 502 resize_failed
    // at a resize's end would be read again as a lost answer until wait_timeout, and a 502 event_log_unreadable read
    // again three times
    "resize_not_available", "resize_out_of_range", "resize_refused", "resize_failed", "resize_incomplete",
    "resize_outcome_unknown", "resize_limit_reached", "resize_busy", "size_unsupported", "network_not_found",
    "network_unusable", "security_group_quota_exceeded", "event_log_unreadable", "too_many_log_reads",
    // a change of egress rules and volumes at create. Two of them are 502s: without them here, a 502
    // egress_change_outcome_unknown or volume_attach_failed at a request's end would be read again as a lost answer
    // until wait_timeout
    "egress_change_unavailable", "egress_change_unsupported", "egress_not_filtered", "sandbox_changing",
    "egress_change_busy", "egress_rules_refused", "egress_change_outcome_unknown", "volume_not_found", "volume_in_use",
    "volume_not_available", "volume_unsupported", "too_many_volumes", "volumes_unavailable", "volume_attach_failed",
    "sandbox_has_volumes",
    // a sandbox's lifecycle and the account's limits.
    // idle_pause_outcome_unknown is a 502 and usage_not_current a 503: without them here they would be read again as a
    // lost answer
    "lifecycle_busy", "idle_pause_not_changeable", "idle_pause_change_unsupported", "idle_pause_outcome_unknown",
    "max_spend_below_spend", "usage_not_current", "spend_cap_reached",
    // templates built from container images
    "template_build_in_progress", "template_build_not_found", "template_build_rate_limited", "template_build_refused",
    "template_builds_unavailable", "template_in_use", "template_limit_reached", "template_name_taken",
    // secrets bound to hosts: two of them are 502s
    "secrets_change_busy", "secrets_unavailable", "secrets_unsupported", "secrets_refused", "secrets_need_egress_filtering",
    "secrets_failed", "secrets_outcome_unknown",
    // SSH and the terminals through the platform: two of them are 502s
    "ssh_keys_busy", "ssh_unavailable", "ssh_unsupported", "ssh_keys_revoked", "ssh_key_refused", "ssh_failed",
    "ssh_outcome_unknown", "denied_by_sandbox_rules", "terminal_unavailable", "sessions_not_closable",
    "command_stop_unconfirmed",
    // a sandbox with no end (no_end_needs_card, 403; no_end_unavailable, 503: without it
    // here, a 503 no_end_unavailable at a create's or an extend's end would be read again as a lost answer until
    // wait_timeout) and the free sandbox (403 options, mcp_only, exists, size and unavailable, 409
    // creating, 402 hours_used)
    "no_end_needs_card", "no_end_unavailable", "free_sandbox_options", "free_sandbox_mcp_only", "free_sandbox_exists",
    "free_sandbox_creating", "free_sandbox_hours_used", "free_sandbox_size", "free_sandbox_unavailable",
]);

/**
 * How long each kind of request can run at most, as the API limits it (create 40m, delete 30m, a name's add 20m, a
 * name's removal 15m). Waiting longer cannot help: the request has ended by then.
 */
export const REQUEST_LIMIT_MS: Readonly<Record<RequestKind, number>> = {
    create: 40 * 60_000,
    delete: 30 * 60_000,
    add_public_name: 20 * 60_000,
    remove_public_name: 15 * 60_000,
    // a terminal's open 30m (a name's add 20m + 10) and its close 15m: one id for both, so the longer
    terminal: 30 * 60_000,
    // an extend: 10m
    extend: 10 * 60_000,
    // a pause 10m, a suspend or a resume 35m: one id per sandbox for all three, so the longer
    state: 35 * 60_000,
    // a fork 45m, a snapshot's take 40m, a snapshot's delete 30m
    fork: 45 * 60_000,
    take_snapshot: 40 * 60_000,
    delete_snapshot: 30 * 60_000,
    // a resize: 20m
    resize: 20 * 60_000,
    // a change of egress rules: 15m
    change_egress: 15 * 60_000,
    // a lifecycle change 25m, a change of secrets 55m, a template build's start 12m, a template's delete 10m; a change
    // of SSH keys 55m, a removal of every key 170m (one kind for both)
    lifecycle: 25 * 60_000,
    secrets: 55 * 60_000,
    ssh_keys: 170 * 60_000,
    template_build: 12 * 60_000,
    delete_template: 10 * 60_000,
};

/**
 * The shortest timeout of a read of a request (GET /v1/sandboxes/requests/{workflow_id}), whatever requestTimeoutMs
 * says: redu holds that read up to 10 s while the request runs,
 * never longer than its routes' own wait (about 40 s), so a read is never cut while redu still holds it.
 */
export const REQUEST_READ_MIN_TIMEOUT_MS = 60_000;

/** The most connection events one read of the log answers. */
export const EGRESS_LOG_MAX_LIMIT = 500;
/** The most records one read of the audit log answers. */
export const AUDIT_LOG_MAX_LIMIT = 500;

/** The most one file read answers with: 8 MiB (a longer file is read in ranges). */
export const FILE_READ_MAX_BYTES = 8 * 1024 * 1024;
/** The largest file writeFile sends: 12 MiB less 64 KiB (12517376 bytes), as the API takes it. */
export const FILE_WRITE_MAX_BYTES = 12 * 1024 * 1024 - 64 * 1024;
/** The longest wait_ms getCommand takes: 20 s. */
export const COMMAND_WAIT_MAX_MS = 20_000;
/** The most volumes a create attaches: the server refuses more (400 validation_error). */
export const SANDBOX_VOLUMES_MAX = 2;
/** The memory sizes a create or a template build may ask, in MiB: 1024 is the smallest. */
export const SANDBOX_MEMORY_MB: readonly number[] = [1024, 2048, 4096, 8192];
/** The most ended sandboxes one page answers; 50 when no limit is asked. */
export const ENDED_PAGE_MAX_LIMIT = 100;
/**
 * How many times a session through the platform (openSsh, a websocket terminal) is asked for in all when redu answers
 * 202: its token is good for a minute and opens one session, so redu keeps none for later and says to open it again.
 */
export const SESSION_OPEN_ATTEMPTS = 3;

/** What a request is, from its workflow id (the shapes the API gives them). */
export function requestKindOf(workflowId: string): RequestKind | null {
    const id = workflowId.toLowerCase();
    if (id.startsWith("sandbox-create-")) return "create";
    if (id.startsWith("sandbox-delete-")) return "delete";
    if (id.startsWith("sandbox-dns-add-")) return "add_public_name";
    if (id.startsWith("sandbox-dns-remove-")) return "remove_public_name";
    if (id.startsWith("sandbox-terminal-")) return "terminal";
    if (id.startsWith("sandbox-extend-")) return "extend";
    if (id.startsWith("sandbox-state-")) return "state";
    if (id.startsWith("sandbox-fork-")) return "fork";
    if (id.startsWith("sandbox-resize-")) return "resize";
    if (id.startsWith("sandbox-egress-rules-")) return "change_egress";
    if (id.startsWith("sandbox-lifecycle-")) return "lifecycle";
    if (id.startsWith("sandbox-secrets-")) return "secrets";
    if (id.startsWith("sandbox-ssh-keys-") || id.startsWith("sandbox-ssh-revoke-")) return "ssh_keys";
    // a build's start only: its read (sandbox-template-build-get-...) and its delete are not requests read there
    if (/^sandbox-template-build-[0-9a-f-]{36}$/.test(id)) return "template_build";
    if (/^sandbox-template-delete-[0-9a-f-]{36}-[0-9a-f-]{36}$/.test(id)) return "delete_template";
    // A take is sandbox-snapshot-<sandbox id> and a delete sandbox-snapshot-delete-<snapshot id>-<uuid>: they share a
    // prefix, so they are told apart by their whole shapes, as the API does.
    if (/^sandbox-snapshot-delete-[0-9a-f-]{36}-[0-9a-f-]{36}$/.test(id)) return "delete_snapshot";
    if (/^sandbox-snapshot-[0-9a-f-]{36}$/.test(id)) return "take_snapshot";
    return null;
}

/** A 202 of redu's: no answer within its wait. A sandbox carries an id, and a command's result an exit code. */
export function isPending(body: unknown): body is PendingRequest {
    if (!body || typeof body !== "object") return false;
    const b = body as Record<string, unknown>;
    return b.status === "pending" && typeof b.workflow_id === "string" && !("id" in b) && !("exit_code" in b);
}

/** One read of a request: still running, or how it ended. A failure is thrown as the RedusError it ended with. */
export type RequestState =
    | { done: false; kind: RequestKind | null; workflow_id: string; message: string }
    | { done: true; kind: "create"; workflow_id: string; sandbox: Sandbox }
    | { done: true; kind: "add_public_name"; workflow_id: string; name: PublicName }
    | { done: true; kind: "delete" | "remove_public_name"; workflow_id: string }
    /** A terminal's open: its password is not in a request's end (it came once, with the open's 202). */
    | { done: true; kind: "open_terminal"; workflow_id: string; terminal: Terminal }
    | { done: true; kind: "close_terminal"; workflow_id: string; closed: TerminalClosed }
    | { done: true; kind: "extend"; workflow_id: string; sandbox: ExtendedSandbox }
    | { done: true; kind: "state"; workflow_id: string; state: SandboxStateResult }
    /** A fork: the new sandbox, a running copy of the original. */
    | { done: true; kind: "fork"; workflow_id: string; sandbox: Sandbox }
    | { done: true; kind: "take_snapshot"; workflow_id: string; snapshot: Snapshot }
    | { done: true; kind: "delete_snapshot"; workflow_id: string }
    /** A resize: the sandbox at its new size. */
    | { done: true; kind: "resize"; workflow_id: string; sandbox: ResizedSandbox }
    /** A change of egress rules: the rules the sandbox has now, and how many connections they closed. */
    | { done: true; kind: "change_egress"; workflow_id: string; changed: EgressChanged }
    /** A lifecycle change: the lifecycle after it, and what it changed. */
    | { done: true; kind: "lifecycle"; workflow_id: string; lifecycle: LifecycleChanged }
    /** A change of secrets: the secrets the sandbox has now (names and hosts). */
    | { done: true; kind: "secrets"; workflow_id: string; secrets: SandboxSecrets }
    /** A change of SSH keys: the sandbox's SSH now. */
    | { done: true; kind: "ssh_keys"; workflow_id: string; ssh: SandboxSsh }
    /** A template build's start: the build once redu accepted it (it then goes on by itself). */
    | { done: true; kind: "template_build"; workflow_id: string; build: TemplateBuild }
    | { done: true; kind: "delete_template"; workflow_id: string };

export interface WaitOptions {
    /**
     * When false, a request redu has not finished within its wait (about 40 s) is handed back as its 202 (a
     * PendingRequest with its workflow_id) instead of being waited on. Default true.
     */
    wait?: boolean;
    /** How long to wait for a 202's request to end, in ms. Default: the longest the request can run (REQUEST_LIMIT_MS). */
    waitTimeoutMs?: number;
}

export interface CreateOptions extends WaitOptions {
    /**
     * Sent as Idempotency-Key. redu stores a create's first 2xx answer (201, or its 202 with the workflow_id) under the
     * key and the credential for 24 hours, so repeating the create with the same key AFTER
     * it answered gets that answer again instead of a second sandbox. A repeat while the first is still waiting for its
     * answer is not covered: it makes a second sandbox. This client never repeats a create by itself.
     */
    idempotencyKey?: string;
}

export type AddPublicNameOptions = CreateOptions;

/**
 * takeSnapshot's options, as create's: an Idempotency-Key, and how a 202 is waited on. The client never sends a take
 * twice by itself: a take whose answer was lost may still be running, and may have taken the snapshot.
 */
export type TakeSnapshotOptions = CreateOptions;

/**
 * fork's options, as create's: an Idempotency-Key, and how a 202 is waited on. The client never sends a fork twice by
 * itself: a fork whose answer was lost may still be running, and a second one makes a second copy.
 */
export type ForkOptions = CreateOptions;

export interface EgressLogOptions {
    /** The log's own counter to read after: 0 (the default) for its start, or the last page's next_since. */
    since?: number;
    /** At most this many events per page: 1 to 500 (EGRESS_LOG_MAX_LIMIT); the server's default is 200. */
    limit?: number;
}

export interface EndedListOptions {
    /** At most this many per page: 1 to 100 (ENDED_PAGE_MAX_LIMIT); the server's default is 50. */
    limit?: number;
    /** The last page's next_cursor. */
    cursor?: string;
}

export interface AuditLogOptions {
    /** The log's own counter to read after: 0 (the default) for its start, or the last page's next_since. */
    since?: number;
    /** At most this many records per page: 1 to 500 (AUDIT_LOG_MAX_LIMIT); the server's default is 200. */
    limit?: number;
    /**
     * Only these kinds: a kind or a family of kinds (exec, exec.request, file, file.write, egress, proc, rule, vm), or
     * up to 10 of them. Left out, every kind. With it, the chain cannot be checked, only each record's own h
     * (verifyAuditChain's `chain: false`).
     */
    kind?: string | readonly string[];
}

export interface ExtendOptions extends WaitOptions {
    /**
     * Sent as Idempotency-Key. Leave it out for a keep-alive: redu replays the first answer to a repeated key for 24
     * hours, so an extend repeated under one key extends nothing. Extending again without a key is always safe: it never
     * shortens the sandbox's life.
     */
    idempotencyKey?: string;
}

export interface FileReadOptions {
    /** The offset to start at. Default 0. */
    offset?: number;
    /** How many bytes to ask for in each part. Default (and at most) 8 MiB, FILE_READ_MAX_BYTES. */
    chunkBytes?: number;
}

export interface WriteFileOptions {
    /** Its permission bits in octal: "644", "0755", or a number such as 0o644. Default: the sandbox's own. */
    mode?: string | number;
}

export interface GetCommandOptions {
    /** Bytes of stdout already read: the answer holds what follows. Give the last answer's stdout_next. Default 0. */
    stdoutOffset?: number;
    stderrOffset?: number;
    /** 0 to 20000: wait up to this long for output past the offsets, or the command's end. Default 0. */
    waitMs?: number;
}

export interface FollowCommandOptions {
    stdoutOffset?: number;
    stderrOffset?: number;
    /** How long each read waits for output, 0 to 20000 ms. Default 20000. */
    waitMs?: number;
    /** Stop following after this long, with a wait_timeout error (the command runs on). Default: until it ends. */
    timeoutMs?: number;
}

export interface ExecOptions {
    /**
     * The command's Idempotency-Key. Default: a new random key per call. redu binds the key to the first command started
     * with it in the account for about a day, and answers a repeat from that command without running it again,
     * which is what lets this client repeat a command whose answer was lost.
     * With a key of your own, a failure that ran nothing (exec_not_started, sandbox_busy) is thrown to you, since that
     * key keeps that answer for about a day; with the default key the client tries once more under a new key.
     */
    idempotencyKey?: string;
    /** How many requests one call may send in all (repeats after a lost answer included). Default 4. */
    maxAttempts?: number;
}

/**
 * A command's result, with the key it ran under and how many requests it took. `direct: true`: it was sent straight to
 * the sandbox's own endpoint (direct commands: direct.ts), which takes no key, so `idempotency_key` is "" then.
 */
export type ExecOutcome = ExecResult & { idempotency_key: string; attempts: number; direct?: true };

/** The codes of a command's run that say it ran nothing and that stay its key's answer. */
const RAN_NOTHING_KEY_BOUND = new Set(["exec_not_started", "sandbox_busy"]);
/** Codes that only a command's own run answers with (the sandbox service's own refusals), never the route before it. */
const RUN_OUTCOME_RAN_NOTHING = new Set(["exec_not_started", "sandbox_busy", "sandbox_not_running"]);
/**
 * A create's first command's error codes (its 201's exec.error.code, the API of 3 Dec 2026) and whether the command
 * ran, as exec()'s errors say it: these four ran nothing, exec_result_lost ran, exec_outcome_unknown may have. Any other
 * code is "unknown" (Sandboxes.withExec): never "no" unless redu said so.
 */
const CREATE_EXEC_RAN: Readonly<Record<string, Ran>> = {
    exec_not_started: "no", sandbox_not_running: "no", sandbox_busy: "no", denied_by_sandbox_rules: "no",
    exec_result_lost: "yes", exec_outcome_unknown: "unknown",
};

function newKey(): string {
    const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (c && typeof c.randomUUID === "function") return `sdk-${c.randomUUID()}`;
    // Node 18 without the global webcrypto: 122 random bits from Math.random are not a secret, only a unique name.
    let s = "";
    for (let i = 0; i < 32; i++) s += Math.floor(Math.random() * 16).toString(16);
    return `sdk-${s}`;
}

const seg = (v: string, what: string): string => {
    if (typeof v !== "string" || v.length === 0) throw new TypeError(`${what} must be a non-empty string.`);
    return encodeURIComponent(v);
};

function unexpected(a: HttpAnswer, method: string, path: string, what: string): RedusError {
    return new RedusError({
        status: a.status, code: "unexpected_answer", method, path,
        message: `redu answered HTTP ${a.status} to ${what} with a body this client does not recognise.`,
        details: a.body,
    });
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The body of exec and startCommand: exactly one of argv and command, and only the options given. */
function commandBody(input: ExecInput | CommandInput, method: string): Record<string, unknown> {
    if (!isObj(input)) throw new TypeError(`${method} takes an object with argv or command.`);
    if ((input.argv === undefined) === (input.command === undefined)) {
        throw new TypeError("Give exactly one of argv (a program and its arguments) and command (a shell command line).");
    }
    const body: Record<string, unknown> = input.argv !== undefined ? { argv: input.argv } : { command: input.command };
    if (input.env !== undefined) body.env = input.env;
    if (input.cwd !== undefined) body.cwd = input.cwd;
    if (input.stdin !== undefined) body.stdin = input.stdin;
    if (input.timeout_ms !== undefined) body.timeout_ms = input.timeout_ms;
    return body;
}

/** A path in the sandbox, as the files routes take it: absolute, at most 4096 characters, no NUL. */
function filePath(path: string): string {
    if (typeof path !== "string" || !path.startsWith("/")) throw new TypeError("path must be an absolute path, starting with /.");
    if (path.length > 4096) throw new TypeError("path must be at most 4096 characters.");
    if (path.includes("\0")) throw new TypeError("path must not contain a NUL character.");
    return encodeURIComponent(path);
}

const wholeNumber = (v: unknown, what: string, min: number): number => {
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min) throw new TypeError(`${what} must be a whole number of ${min} or more.`);
    return v;
};

/** Content-Range: bytes <first>-<last>/<size or *>. */
function contentRange(v: string | null): { first: number; last: number; size: number | null } | null {
    const m = v ? /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(v.trim()) : null;
    if (!m) return null;
    return { first: Number(m[1]), last: Number(m[2]), size: m[3] === "*" ? null : Number(m[3]) };
}

function concat(parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
}

/**
 * A read refused 429 sandbox_busy: too many of the account's commands are running or being waited on at once (a read
 * with wait_ms counts as one; the API's "Background commands"), and redu's hint is to retry in a moment. A read
 * changes nothing, so it is read again, as an answer that never came is.
 */
const isBusyRead = (e: RedusError): boolean => e.status === 429 && e.code === "sandbox_busy";

/**
 * A log read refused 429 too_many_log_reads: at most 2 reads of the account's logs run at once, connection logs and
 * audit logs together. Nothing started, so it is read again after its Retry-After (5 s).
 */
const isLogReadsBusy = (e: RedusError): boolean => e.status === 429 && e.code === "too_many_log_reads";

const isCommand = (v: unknown): v is Command => isObj(v) && typeof v.id === "string" && typeof v.status === "string";

/** A snapshot carries the sandbox it was taken of; a sandbox never does. */
const isSnapshot = (v: unknown): v is Snapshot => isObj(v) && typeof v.id === "string" && typeof v.sandbox_id === "string";

/** A change of egress rules' answer: the sandbox's id and its rules as every read shows them. */
const isEgressChanged = (v: unknown): v is EgressChanged => isObj(v) && typeof v.id === "string" && isObj(v.egress);

/** A sandbox's lifecycle: its id, and its status and idle_pause_changeable as every lifecycle answer has them. */
const isLifecycle = (v: unknown): v is SandboxLifecycle => isObj(v) && typeof v.id === "string" && typeof v.idle_pause_changeable === "boolean";
const isSecrets = (v: unknown): v is SandboxSecrets => isObj(v) && typeof v.id === "string" && Array.isArray(v.secrets);
const isSsh = (v: unknown): v is SandboxSsh => isObj(v) && typeof v.id === "string" && Array.isArray(v.keys);
const isBuild = (v: unknown): v is TemplateBuild => isObj(v) && typeof v.id === "string" && typeof v.image === "string" && typeof v.status === "string";
/** A session through the platform's websocket carries its one-time token. */
const isSession = (v: unknown): v is TerminalSession => isObj(v) && v.kind === "websocket" && typeof v.url === "string" && typeof v.token === "string";

/** The fields of an object that are set, by name, as a request body takes them (none: no body at all). */
function fieldsOf(input: object, names: readonly string[]): Record<string, unknown> | undefined {
    const body: Record<string, unknown> = {};
    for (const n of names) {
        const v = (input as Record<string, unknown>)[n];
        if (v !== undefined) body[n] = v;
    }
    return Object.keys(body).length > 0 ? body : undefined;
}

/**
 * A list of secrets as a body takes it: each one's name, value and hosts only. A refusal names the secret by its place
 * and name, never its value.
 */
function secretsBody(secrets: unknown, what: string): Array<{ name: string; value: string; hosts: string[] }> {
    if (!Array.isArray(secrets)) throw new TypeError(`${what} must be a list of { name, value, hosts }.`);
    return secrets.map((x: unknown, i) => {
        if (!isObj(x) || typeof x.name !== "string" || typeof x.value !== "string" || !Array.isArray(x.hosts)) {
            throw new TypeError(`${what}[${i}] must be { name, value, hosts }: name and value strings, hosts a list of host names.`);
        }
        return { name: x.name, value: x.value, hosts: x.hosts as string[] };
    });
}

/** The signals stopCommand sends. */
const SIGNALS: ReadonlySet<string> = new Set(["TERM", "KILL", "INT", "HUP", "QUIT", "USR1", "USR2"]);

export class Sandboxes {
    /**
     * `direct`: the sandboxes' direct command endpoints this client keeps (direct.ts), from create() to delete(). Left
     * out: none, every command through the API.
     */
    constructor(private readonly t: Transport, private readonly direct: DirectCommands = new DirectCommands(false, t.o.requestTimeoutMs)) {}

    private get poll(): number {
        return this.t.o.pollIntervalMs;
    }

    /**
     * A read (templates, list, get): its 202 has a workflow id that GET /v1/sandboxes/requests does not read (it reads
     * only a create's, a delete's and a name's), and says "Ask again in a moment". So a 202 is asked again, and so is
     * an answer that never came (a read changes nothing), up to three times in all. A command's read refused 429
     * sandbox_busy (too many commands run or are waited on at once) is read again the same way (isBusyRead), and so is
     * a log's read refused 429 too_many_log_reads, after its Retry-After (isLogReadsBusy).
     */
    private async read(path: string, what: string, opts: RequestOptions = {}): Promise<HttpAnswer> {
        const attempts = 3;
        let last: RedusError | null = null;
        for (let i = 0; i < attempts; i++) {
            if (i > 0) {
                const after = last && isLogReadsBusy(last) && last.retryAfterS !== undefined ? last.retryAfterS * 1000 : 0;
                await sleep(Math.max(this.poll, after));
            }
            try {
                const a = await this.t.request("GET", path, opts);
                if (a.status === 202 && isPending(a.body)) {
                    last = new RedusError({
                        status: 202, code: "still_pending", method: "GET", path, workflowId: a.body.workflow_id,
                        message: `redu had no answer for ${what} after ${attempts} tries.`,
                        hint: "The sandbox service is slow right now. Try again in a minute.",
                    });
                    continue;
                }
                return a;
            } catch (e) {
                if (e instanceof RedusError && (isNoAnswer(e, SANDBOX_ANSWER_CODES) || isBusyRead(e) || isLogReadsBusy(e))) { last = e; continue; }
                throw e;
            }
        }
        throw last!;
    }

    /** GET /v1/sandboxes/templates: the templates a sandbox can be made from, each with the size its sandboxes get. */
    async templates(): Promise<Template[]> {
        const path = "/v1/sandboxes/templates";
        const a = await this.read(path, "the templates");
        if (a.status !== 200 || !isObj(a.body) || !Array.isArray(a.body.templates)) throw unexpected(a, "GET", path, "the templates");
        return a.body.templates as Template[];
    }

    /** GET /v1/sandboxes: the caller's live sandboxes. */
    async list(): Promise<Sandbox[]> {
        const path = "/v1/sandboxes";
        const a = await this.read(path, "the list of sandboxes");
        if (a.status !== 200 || !isObj(a.body) || !Array.isArray(a.body.sandboxes)) throw unexpected(a, "GET", path, "the list");
        return a.body.sandboxes as Sandbox[];
    }

    /** GET /v1/sandboxes/{id}: one sandbox. 404 sandbox_not_found once it is deleted or has ended. */
    async get(id: string): Promise<Sandbox> {
        const path = `/v1/sandboxes/${seg(id, "id")}`;
        const a = await this.read(path, "the sandbox");
        if (a.status !== 200 || !isObj(a.body) || typeof a.body.id !== "string") throw unexpected(a, "GET", path, "the sandbox");
        return a.body as unknown as Sandbox;
    }

    /**
     * POST /v1/sandboxes: a sandbox, once it is running (201). When redu answers 202 (still being made after about 40 s),
     * the request is waited on through GET /v1/sandboxes/requests/{workflow_id}, unless `wait: false`.
     *
     * From a template, or from a snapshot of yours (`snapshot`: exactly one of the two): it then starts with the
     * snapshot's files, memory and running programs (404 snapshot_not_found, 409 snapshot_unavailable while it is not
     * available, 503 snapshot_server_unavailable when the server that keeps it cannot start it now). `egress` limits the
     * connections it may open; left out, everything is allowed. From a template, `vcpus`, `memory_mb` and `disk_gb` set
     * its size (each left out is the template's own); `network_id` puts it on one of your private networks instead of
     * the sandbox network (not with `public: true`); `volumes` attaches and mounts one or two of your volumes.
     *
     * `timeout_s` is sent as given: 60 up to the account's `max_lifetime_s` (limits()), or 0 for a sandbox with no end
     * where limits() answers `no_end: true` (its `expires_at` is then null; 403 no_end_needs_card for an account with no
     * card, 503 no_end_unavailable when no end cannot be given right now). `free` is sent only when given (see
     * CreateSandboxOptions.free: the platform makes the free sandbox only through the redu MCP, and never with no end: it
     * lives at most 30 days after its create, and timeout_s 0 for it is 403 free_sandbox_options).
     *
     * Not repeated by this client on a lost answer: the create may still be running, and a second one makes a second
     * sandbox (list() shows the first once it is ready). See CreateOptions.idempotencyKey.
     *
     * `exec` (the API of 3 Dec 2026) runs the sandbox's first command once it is made, in the same call: exec()'s body,
     * checked as exec() checks it before sending. The sandbox answered then carries `exec`, the command's result as
     * exec() resolves with it, or `execError`, the RedusError exec() would throw for it (with `ran`), EXPOSED and never
     * thrown, since the sandbox was made: a command that did not run never fails the create, and is never run again by
     * this client. A key without sandbox:exec (or sandbox:*) is refused the whole create: 403 insufficient_scope, thrown,
     * nothing made.
     */
    create(input: CreateSandboxInput, opts?: CreateOptions & { wait?: true }): Promise<Sandbox>;
    create(input: CreateSandboxInput, opts: CreateOptions & { wait: false }): Promise<Sandbox | PendingRequest>;
    create(input: CreateSandboxInput, opts?: CreateOptions): Promise<Sandbox | PendingRequest>;
    async create(input: CreateSandboxInput, opts: CreateOptions = {}): Promise<Sandbox | PendingRequest> {
        if (!isObj(input)) throw new TypeError("create takes an object with a template or a snapshot.");
        // createSandboxSchema: exactly one of template and snapshot (a create from a snapshot is recorded with its template)
        if ((input.template === undefined) === (input.snapshot === undefined)) {
            throw new TypeError("Give exactly one of template (a name or id from templates()) and snapshot (an id from listSnapshots()).");
        }
        // a create's other combinations: a snapshot's size is its own, and public and network_id exclude each other
        const sized = input as { vcpus?: unknown; memory_mb?: unknown; disk_gb?: unknown };
        if (input.snapshot !== undefined && (sized.vcpus !== undefined || sized.memory_mb !== undefined || sized.disk_gb !== undefined)) {
            throw new TypeError("A sandbox made from a snapshot has the snapshot's size: leave out vcpus, memory_mb and disk_gb.");
        }
        const volumes = (input as { volumes?: unknown }).volumes;
        if (input.snapshot !== undefined && volumes !== undefined) {
            throw new TypeError("A sandbox made from a snapshot cannot be given volumes at its create: create it from a template.");
        }
        if (input.public === true && input.network_id !== undefined) {
            throw new TypeError("Give public or network_id, not both: public puts the sandbox on your default network.");
        }
        const body: Record<string, unknown> = input.template !== undefined ? { template: input.template } : { snapshot: input.snapshot };
        if (input.name !== undefined) body.name = input.name;
        if (input.timeout_s !== undefined) body.timeout_s = input.timeout_s;
        if (input.env !== undefined) body.env = input.env;
        if (input.public !== undefined) body.public = input.public;
        if (input.max_spend !== undefined) body.max_spend = input.max_spend;
        if (input.egress !== undefined) body.egress = input.egress;
        if (sized.vcpus !== undefined) body.vcpus = sized.vcpus;
        if (sized.memory_mb !== undefined) body.memory_mb = sized.memory_mb;
        if (sized.disk_gb !== undefined) body.disk_gb = sized.disk_gb;
        if (input.network_id !== undefined) body.network_id = input.network_id;
        if (volumes !== undefined) body.volumes = volumes;
        if (input.idle_pause_s !== undefined) body.idle_pause_s = input.idle_pause_s;
        if (input.secrets !== undefined) body.secrets = secretsBody(input.secrets, "secrets");
        if (input.free !== undefined) body.free = input.free;
        // its first command: exec()'s own body and checks (exactly one of argv and command), refused before sending
        const asked = input.exec !== undefined;
        if (asked) body.exec = commandBody(input.exec!, "create's exec");
        const path = "/v1/sandboxes";
        const a = await this.t.request("POST", path, {
            body, ...(opts.idempotencyKey ? { headers: { "idempotency-key": opts.idempotencyKey } } : {}),
        });
        if (a.status === 201 && isObj(a.body) && typeof a.body.id === "string") return this.withExec(this.withDirect(a.body as unknown as Sandbox), asked);
        if (a.status === 202 && isPending(a.body)) {
            if (opts.wait === false) return a.body;
            const s = await this.waitForRequest(a.body.workflow_id, opts.waitTimeoutMs);
            if (s.done && s.kind === "create") return this.withExec(s.sandbox, asked);
        }
        throw unexpected(a, "POST", path, "the create");
    }

    /**
     * A created sandbox's first command (create's `exec`) as this client gives it: `exec` when it ran to its end (the
     * ExecResult exec() resolves with), else `execError`, the RedusError exec() would throw for it, EXPOSED and never
     * thrown, since the sandbox was made. redu answers `exec` as the result, or as { error: { code, message, hint } }:
     * the error's `ran` is read from its code (CREATE_EXEC_RAN; any other code may have run). `asked`: the create carried
     * one, so a sandbox that says nothing of it is not known (ran "unknown"), never "did not run". A sandbox read once
     * already (getRequest gave it) is left as it is.
     */
    private withExec(s: Sandbox, asked: boolean): Sandbox {
        if (s.execError !== undefined) return s;
        const raw = (s as { exec?: unknown }).exec;
        const path = "/v1/sandboxes";
        const failed = (init: { code: string; message: string; hint?: string | undefined; ran: Ran; details?: unknown }): Sandbox => {
            delete (s as { exec?: unknown }).exec;
            s.execError = new RedusError({ status: 201, method: "POST", path, ...init });
            return s;
        };
        if (raw === undefined) {
            if (!asked) return s;
            return failed({
                code: "unexpected_answer", ran: "unknown",
                message: "redu answered the create without what became of its first command.",
                hint: "The sandbox was made. The command may have run: check its effects with exec() before running it again.",
            });
        }
        if (isObj(raw) && raw.error !== undefined) {
            const e = isObj(raw.error) ? raw.error : {};
            const code = typeof e.code === "string" && e.code.length > 0 ? e.code : "unexpected_answer";
            const { code: _code, message, hint, ...rest } = e;
            return failed({
                code, ran: Object.prototype.hasOwnProperty.call(CREATE_EXEC_RAN, code) ? CREATE_EXEC_RAN[code]! : "unknown",
                message: typeof message === "string" ? message : "The sandbox was made, and its first command did not end as asked.",
                hint: typeof hint === "string" ? hint : undefined,
                ...(Object.keys(rest).length ? { details: rest } : {}),
            });
        }
        // its result, as exec() resolves with it
        if (isObj(raw) && "exit_code" in raw) return s;
        return failed({
            code: "unexpected_answer", ran: "unknown", details: raw,
            message: "redu answered the create's first command with a body this client does not recognise.",
            hint: "The sandbox was made. The command may have run: check its effects with exec() before running it again.",
        });
    }

    /**
     * A created sandbox with its direct command endpoint, when its create answered one (direct.ts): kept for its
     * commands (in memory only), and left on the sandbox as `direct`, NOT ENUMERABLE, so JSON.stringify, a spread and
     * console.log leave the token out unless it is asked for by name. An answer that is not an endpoint is dropped.
     */
    private withDirect(s: Sandbox): Sandbox {
        const raw = (s as { direct?: unknown }).direct;
        if (raw === undefined) return s;
        const d = parseDirect(raw);
        delete (s as { direct?: unknown }).direct;
        if (d) {
            this.direct.remember(s.id, d, (s as { expires_at?: string | null }).expires_at ?? null);
            Object.defineProperty(s, "direct", { value: d, enumerable: false, writable: false, configurable: true });
        }
        return s;
    }

    /**
     * POST /v1/sandboxes/{id}/exec: one command, answered with its exit code and output once it has ended (at most 30 s:
     * start longer work in the background and read its output later).
     *
     * Every call carries an Idempotency-Key, and the answers' own rules decide what happens next (the
     * API's own texts on a command's answers and its key):
     *   - 202 (no result after about 40 s), a lost connection, or a proxy's error page: sent again with the SAME key,
     *     which never runs the command twice and answers from its first run;
     *   - 502 exec_outcome_unknown: sent once more with the same key; a second one is how the run ended (ran "unknown");
     *   - 502 exec_result_lost: thrown, ran "yes": check its effects before running it again;
     *   - 503 exec_not_started and 429 sandbox_busy: nothing ran, and the key keeps that answer for about a day, so the
     *     client tries once more under a NEW key when the key is its own, and otherwise throws (ran "no");
     *   - any other refusal: thrown, ran "no", or "unknown" when an earlier request of this call may have started it.
     * The error's `ran` and `idempotencyKey` say whether running it again is safe, and under which key it was tried.
     */
    async exec(id: string, input: ExecInput, opts: ExecOptions = {}): Promise<ExecOutcome> {
        const path = `/v1/sandboxes/${seg(id, "id")}/exec`;
        const body = commandBody(input, "exec");
        // Straight to the sandbox when this client created it with a direct endpoint (direct.ts), unless the caller gave
        // a key (only the API keeps one); "api" when nothing ran there, and the API runs it below.
        if (opts.idempotencyKey === undefined && this.direct.has(id)) {
            const r = await this.direct.exec(id, body, path);
            if (r.kind === "ran") return { ...r.result, idempotency_key: "", attempts: r.attempts, direct: true };
        }
        return this.keyed(path, body, opts, "the command", "exec", (a) =>
            a.status === 200 && isObj(a.body) && "exit_code" in a.body ? a.body as unknown as ExecResult : undefined);
    }

    /**
     * The rules every command start follows (exec, startCommand): each request carries an Idempotency-Key, and the
     * answers' own rules decide what happens next (see exec). `accept` reads a successful answer.
     */
    private async keyed<T extends object>(
        path: string, body: Record<string, unknown>, opts: ExecOptions, what: string, method: string,
        accept: (a: HttpAnswer) => T | undefined,
    ): Promise<T & { idempotency_key: string; attempts: number }> {
        const ownKey = opts.idempotencyKey !== undefined;
        if (ownKey && (typeof opts.idempotencyKey !== "string" || opts.idempotencyKey.length === 0)) {
            throw new TypeError("idempotencyKey must be a non-empty string.");
        }
        let key = opts.idempotencyKey ?? newKey();
        const maxAttempts = Math.max(1, Math.floor(opts.maxAttempts ?? 4));
        // An earlier request under this key may have started the command (its answer was lost, or was a 202).
        let mayHaveStarted = false;
        let outcomeUnknownSeen = false;
        let renewed = false;
        let last: RedusError | null = null;

        const fail = (e: RedusError, ran: Ran): RedusError => e.with({ ran, idempotencyKey: key });

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            let a: HttpAnswer;
            try {
                a = await this.t.request("POST", path, { body, headers: { "idempotency-key": key } });
            } catch (e) {
                if (!(e instanceof RedusError)) throw e;
                // A 2xx whose body is not JSON (Transport.once: unexpected_answer) got through, so the command may
                // have run: the same as a lost answer, never ran "no".
                const gotThrough = e.status >= 200 && e.status < 300;
                if (isNoAnswer(e, SANDBOX_ANSWER_CODES) || gotThrough) {
                    // No answer of redu's: the command may have been sent. The same key never runs it twice.
                    mayHaveStarted = true;
                    last = fail(e, "unknown");
                    if (attempt < maxAttempts) await sleep(this.poll);
                    continue;
                }
                if (e.code === "exec_outcome_unknown") {
                    // A run can end this way, and the route can also lose sight of a run that goes on: one repeat with
                    // the key tells the two apart (redu-mcp sandboxes.js, run_sandbox_command).
                    last = fail(e, "unknown");
                    if (outcomeUnknownSeen) throw last;
                    outcomeUnknownSeen = true;
                    mayHaveStarted = true;
                    continue;
                }
                if (e.code === "exec_result_lost") throw fail(e, "yes");
                if (RAN_NOTHING_KEY_BOUND.has(e.code)) {
                    // The key's own run ran nothing, and keeps this answer about a day.
                    if (!ownKey && !renewed && attempt < maxAttempts) {
                        renewed = true;
                        key = newKey();
                        mayHaveStarted = false;
                        outcomeUnknownSeen = false;
                        last = fail(e, "no");
                        await sleep(this.poll);
                        continue;
                    }
                    throw fail(e, "no");
                }
                // A refusal. After a request whose answer was lost, only a run's own outcome says nothing ran; a
                // refusal from before the run (404 once the sandbox is deleted, a gate) says nothing about that run.
                throw fail(e, mayHaveStarted && !RUN_OUTCOME_RAN_NOTHING.has(e.code) ? "unknown" : "no");
            }
            const value = accept(a);
            if (value !== undefined) return { ...value, idempotency_key: key, attempts: attempt };
            if (a.status === 202 && isPending(a.body)) {
                // Sent within 30 s of its request or never, and one already sent may still start later:
                // asking again with the key answers from that run once it has a result.
                mayHaveStarted = true;
                last = new RedusError({
                    status: 202, code: "still_pending", method: "POST", path, workflowId: a.body.workflow_id,
                    ran: "unknown", idempotencyKey: key, message: a.body.message,
                    hint: `Call ${method} again with exactly the same command and idempotencyKey "${key}": that never runs it twice. Check its effects before running it under a new key.`,
                });
                continue;
            }
            throw unexpected(a, "POST", path, what).with({ ran: "unknown", idempotencyKey: key });
        }
        throw last!;
    }

    /**
     * DELETE /v1/sandboxes/{id}: resolves once the sandbox is gone (204). A 202 is waited on through
     * GET /v1/sandboxes/requests/{workflow_id}, unless `wait: false`, which hands the PendingRequest back.
     */
    delete(id: string, opts?: WaitOptions & { wait?: true }): Promise<void>;
    delete(id: string, opts: WaitOptions & { wait: false }): Promise<void | PendingRequest>;
    delete(id: string, opts?: WaitOptions): Promise<void | PendingRequest>;
    async delete(id: string, opts: WaitOptions = {}): Promise<void | PendingRequest> {
        const path = `/v1/sandboxes/${seg(id, "id")}`;
        // its direct endpoint forgotten first: none of its commands goes there again
        this.direct.forget(id);
        // No body: the API refuses any field.
        const a = await this.t.request("DELETE", path);
        if (a.status === 204) return;
        if (a.status === 202 && isPending(a.body)) {
            if (opts.wait === false) return a.body;
            await this.waitForRequest(a.body.workflow_id, opts.waitTimeoutMs);
            return;
        }
        throw unexpected(a, "DELETE", path, "the delete");
    }

    /**
     * POST /v1/sandboxes/{id}/dns: a public https name for one port of a sandbox made with `public: true` (201 with its
     * id, domain, port and url once it serves). The program must listen on 0.0.0.0:{port}. A 202 is waited on unless
     * `wait: false`. 409 sandbox_not_public for a sandbox made without public, 409 port_already_named for a port that
     * has one or is getting one.
     */
    addPublicName(id: string, input: PublicNameInput, opts?: AddPublicNameOptions & { wait?: true }): Promise<PublicName>;
    addPublicName(id: string, input: PublicNameInput, opts: AddPublicNameOptions & { wait: false }): Promise<PublicName | PendingRequest>;
    addPublicName(id: string, input: PublicNameInput, opts?: AddPublicNameOptions): Promise<PublicName | PendingRequest>;
    async addPublicName(id: string, input: PublicNameInput, opts: AddPublicNameOptions = {}): Promise<PublicName | PendingRequest> {
        const path = `/v1/sandboxes/${seg(id, "id")}/dns`;
        if (!isObj(input)) throw new TypeError("addPublicName takes an object with a port.");
        const body: Record<string, unknown> = { port: input.port };
        if (input.domain !== undefined) body.domain = input.domain;
        const a = await this.t.request("POST", path, {
            body, ...(opts.idempotencyKey ? { headers: { "idempotency-key": opts.idempotencyKey } } : {}),
        });
        if (a.status === 201 && isObj(a.body) && typeof a.body.domain === "string") return a.body as unknown as PublicName;
        if (a.status === 202 && isPending(a.body)) {
            if (opts.wait === false) return a.body;
            const s = await this.waitForRequest(a.body.workflow_id, opts.waitTimeoutMs);
            if (s.done && s.kind === "add_public_name") return s.name;
        }
        throw unexpected(a, "POST", path, "the public name");
    }

    /**
     * DELETE /v1/sandboxes/{id}/dns/{dns_id}: one public name removed (dns_id is a PublicName's id). Resolves once it no
     * longer serves; a 202 is waited on unless `wait: false`. Also works on a deleted sandbox that kept a name.
     */
    removePublicName(id: string, dnsId: string | number, opts?: WaitOptions & { wait?: true }): Promise<void>;
    removePublicName(id: string, dnsId: string | number, opts: WaitOptions & { wait: false }): Promise<void | PendingRequest>;
    removePublicName(id: string, dnsId: string | number, opts?: WaitOptions): Promise<void | PendingRequest>;
    async removePublicName(id: string, dnsId: string | number, opts: WaitOptions = {}): Promise<void | PendingRequest> {
        const path = `/v1/sandboxes/${seg(id, "id")}/dns/${seg(String(dnsId), "dnsId")}`;
        const a = await this.t.request("DELETE", path);
        if (a.status === 204) return;
        if (a.status === 202 && isPending(a.body)) {
            if (opts.wait === false) return a.body;
            await this.waitForRequest(a.body.workflow_id, opts.waitTimeoutMs);
            return;
        }
        throw unexpected(a, "DELETE", path, "the removal");
    }

    // -- web terminal --------------------------------------------------------------------------------------------------

    /**
     * POST /v1/sandboxes/{id}/terminal: a root shell in the sandbox.
     *
     * Where the platform offers terminals over its websocket, any live sandbox gets one, private ones included: a
     * TerminalSession (`kind: "websocket"`) with a `url` and a one-time `token`, good for 60 seconds and one session.
     * Connect with a websocket client of your own: open `url` offering `subprotocols` (or with `token` as a bearer
     * token). `input` sets its size (`cols`, `rows`, 1 to 1000) and how long it may sit idle (`idle_timeout_s`, 60 to
     * 3600 s). When redu answers 202 (a suspended sandbox is woken first), it keeps no token for later and says to open
     * it again, so the client does, up to SESSION_OPEN_ATTEMPTS requests in all (then still_pending); `wait: false` hands
     * the 202 back instead. The token is never put in an error by this client.
     *
     * Elsewhere, a sandbox made with `public: true` gets the web terminal (a root shell in the browser): a Terminal
     * (`kind: "web"`) with its url, username and password, once it serves. The password is answered ONCE (redu keeps it
     * nowhere): keep it, or open the terminal again for a new one (the old one stops working, the url stays). Anyone
     * with the url and the password has the shell. When redu answers 202, the password comes with that 202 and the url
     * with the request's end: by default the client waits and joins the two; `wait: false` hands back a PendingTerminal
     * holding the password. Never sent again by the client on a lost answer, and no Idempotency-Key is sent (redu never
     * stores this route's answer). 409 sandbox_not_public, 409 terminal_busy while it is being opened or closed.
     */
    openTerminal(id: string, input?: TerminalInput, opts?: WaitOptions & { wait?: true }): Promise<OpenedTerminal>;
    openTerminal(id: string, input: TerminalInput | undefined, opts: WaitOptions & { wait: false }): Promise<OpenedTerminal | PendingTerminal | PendingRequest>;
    openTerminal(id: string, input?: TerminalInput, opts?: WaitOptions): Promise<OpenedTerminal | PendingTerminal | PendingRequest>;
    async openTerminal(id: string, input: TerminalInput = {}, opts: WaitOptions = {}): Promise<OpenedTerminal | PendingTerminal | PendingRequest> {
        const path = `/v1/sandboxes/${seg(id, "id")}/terminal`;
        if (!isObj(input)) throw new TypeError("openTerminal takes an object with cols, rows or idle_timeout_s, or nothing.");
        // strict, and no body is fine (the web terminal takes none of them)
        const body = fieldsOf(input, ["cols", "rows", "idle_timeout_s"]);
        let workflowId: string | undefined;
        let status = 0;
        for (let attempt = 1; attempt <= SESSION_OPEN_ATTEMPTS; attempt++) {
            if (attempt > 1) await sleep(this.poll);
            const a = await this.t.request("POST", path, body ? { body } : {});
            status = a.status;
            if (a.status === 201 && isSession(a.body)) return a.body;
            if (a.status === 201 && isObj(a.body) && typeof a.body.url === "string") return a.body as unknown as Terminal;
            if (a.status === 202 && isPending(a.body) && typeof (a.body as Partial<PendingTerminal>).password === "string") {
                // the web terminal: its password now, its url at the request's end
                const p = a.body as PendingTerminal;
                if (opts.wait === false) return p;
                workflowId = p.workflow_id;
                const s = await this.waitForRequest(p.workflow_id, opts.waitTimeoutMs);
                if (s.done && s.kind === "open_terminal") {
                    const t: Terminal = { ...s.terminal, password: p.password };
                    if (!t.username && typeof p.username === "string") t.username = p.username;
                    if (!t.note && typeof p.note === "string") t.note = p.note;
                    return t;
                }
                break;
            }
            if (a.status === 202 && isPending(a.body)) {
                // a terminal over the websocket that was not ready within redu's wait: its token is not kept, open it again
                if (opts.wait === false) return a.body;
                workflowId = a.body.workflow_id;
                if (attempt < SESSION_OPEN_ATTEMPTS) continue;
                throw new RedusError({
                    status: 202, code: "still_pending", method: "POST", path, workflowId,
                    message: `redu had no terminal ready after ${SESSION_OPEN_ATTEMPTS} tries.`,
                    hint: "A suspended sandbox is woken first, which can take a minute or two: open the terminal again in a moment.",
                });
            }
            break;
        }
        // Never `unexpected(a)`: this route's 201 and 202 carry the terminal's password or token, and an error's details
        // go to logs (toJSON). The request's id is kept, so that its end can still be read.
        throw new RedusError({
            status, code: "unexpected_answer", method: "POST", path, workflowId,
            message: `redu answered HTTP ${status} to the terminal's open with a body this client does not recognise.`,
        });
    }

    /**
     * DELETE /v1/sandboxes/{id}/terminal: the terminal stopped and its public name removed, answered with what the stop
     * found. Only `terminal: "stopped"` says a running terminal was stopped; "not_stopped" means it may run again with
     * its old password once the sandbox runs (close it again then, or delete the sandbox). A 202 is waited on unless
     * `wait: false`.
     */
    closeTerminal(id: string, opts?: WaitOptions & { wait?: true }): Promise<TerminalClosed>;
    closeTerminal(id: string, opts: WaitOptions & { wait: false }): Promise<TerminalClosed | PendingRequest>;
    closeTerminal(id: string, opts?: WaitOptions): Promise<TerminalClosed | PendingRequest>;
    async closeTerminal(id: string, opts: WaitOptions = {}): Promise<TerminalClosed | PendingRequest> {
        const path = `/v1/sandboxes/${seg(id, "id")}/terminal`;
        // No body: the route refuses any field.
        const a = await this.t.request("DELETE", path);
        if (a.status === 200 && isObj(a.body) && typeof a.body.terminal === "string") return a.body as unknown as TerminalClosed;
        if (a.status === 202 && isPending(a.body)) {
            if (opts.wait === false) return a.body;
            const s = await this.waitForRequest(a.body.workflow_id, opts.waitTimeoutMs);
            if (s.done && s.kind === "close_terminal") return s.closed;
        }
        throw unexpected(a, "DELETE", path, "the terminal's close");
    }

    // -- lifetime: extend ----------------------------------------------------------------------------------------------

    /**
     * POST /v1/sandboxes/{id}/extend: the sandbox then lives `timeoutS` seconds from now, never less than it already
     * would: 60 up to the account's `max_lifetime_s` (limits()), and at most that long after it was created
     * (`max_expires_at`, null when there is no latest end; `capped` says the account's longest life cut the ask). The
     * free sandbox lives at most 30 days after its create, whatever the account (limits() `free_sandbox.max_lifetime_s`):
     * a `timeoutS` above 2592000 for it is a 400 validation_error on timeout_s. Answered with the sandbox and its new
     * `expires_at`, `previous_expires_at` and `extended` (false when it already lived longer, or already had no end). A
     * 202 is waited on through GET /v1/sandboxes/requests/{workflow_id} unless `wait: false`.
     *
     * `timeoutS` 0 takes its end away (NO END) where limits() answers `no_end: true`, for a sandbox with no volumes, never
     * the free sandbox: its `expires_at` is then null, and it runs until it is deleted, or until a spend cap or a
     * suspended account ends it. 403 no_end_needs_card for an account with no card; 403 free_sandbox_options for the free
     * sandbox; a 400 validation_error on timeout_s that says why otherwise; 503 no_end_unavailable when no end cannot be
     * given right now (it keeps the end it had). The value is sent as given: redu checks it.
     *
     * Safe to call again, so it works as a keep-alive: send no idempotencyKey then (a repeated key replays the first
     * answer and extends nothing). Not repeated by the client on a lost answer: call it again. It keeps costing while it
     * lives. 409 sandbox_deleting; 402 max_spend_reached or spend_cap_reached; 404 sandbox_not_found once it has ended.
     */
    extend(id: string, timeoutS: number, opts?: ExtendOptions & { wait?: true }): Promise<ExtendedSandbox>;
    extend(id: string, timeoutS: number, opts: ExtendOptions & { wait: false }): Promise<ExtendedSandbox | PendingRequest>;
    extend(id: string, timeoutS: number, opts?: ExtendOptions): Promise<ExtendedSandbox | PendingRequest>;
    async extend(id: string, timeoutS: number, opts: ExtendOptions = {}): Promise<ExtendedSandbox | PendingRequest> {
        const path = `/v1/sandboxes/${seg(id, "id")}/extend`;
        if (typeof timeoutS !== "number" || !Number.isFinite(timeoutS)) throw new TypeError("timeoutS must be a number of seconds.");
        const a = await this.t.request("POST", path, {
            body: { timeout_s: timeoutS }, ...(opts.idempotencyKey ? { headers: { "idempotency-key": opts.idempotencyKey } } : {}),
        });
        if (a.status === 200 && isObj(a.body) && typeof a.body.id === "string") {
            this.direct.sawExpiresAt(id, a.body.expires_at);
            return a.body as unknown as ExtendedSandbox;
        }
        if (a.status === 202 && isPending(a.body)) {
            if (opts.wait === false) return a.body;
            const s = await this.waitForRequest(a.body.workflow_id, opts.waitTimeoutMs);
            if (s.done && s.kind === "extend") {
                this.direct.sawExpiresAt(id, (s.sandbox as { expires_at?: unknown }).expires_at);
                return s.sandbox;
            }
        }
        throw unexpected(a, "POST", path, "the extend");
    }

    // -- state: pause, resume, suspend ----------------------------------------------------------------------------------

    /**
     * POST /v1/sandboxes/{id}/pause: its CPUs stop and it keeps its memory, so everything in it carries on as it was
     * after resume. While paused it runs no commands (409 sandbox_not_running) and its public names do not answer. It
     * costs storage only, as a suspended sandbox does: its memory at the storage rate (its template's
     * `price.paused_or_suspended_per_hour`), never CPU or memory by the hour. It is still deleted at its expires_at.
     * Pausing a paused sandbox answers `already: true`. 409 sandbox_suspended (a suspended sandbox cannot be paused),
     * 409 sandbox_state_busy while another pause, suspend or resume of it runs. Done at the sandbox's own endpoint (`via:
     * "direct"`), the sandbox still reads `running` in get() and list() until it is resumed or paused through the API.
     */
    pause(id: string, opts?: WaitOptions & { wait?: true }): Promise<SandboxStateResult>;
    pause(id: string, opts: WaitOptions & { wait: false }): Promise<SandboxStateResult | PendingRequest>;
    pause(id: string, opts?: WaitOptions): Promise<SandboxStateResult | PendingRequest>;
    async pause(id: string, opts: WaitOptions = {}): Promise<SandboxStateResult | PendingRequest> {
        return this.changeState(id, "pause", opts);
    }

    /**
     * POST /v1/sandboxes/{id}/resume: a paused or suspended sandbox runs again as it was (`from: "disk"` after a
     * suspend); its names answer again, and it is billed again as a running sandbox: its memory by the hour, and its
     * CPU while busy (paused or suspended, it cost storage only). Resuming a running sandbox answers `already: true`.
     * 409 sandbox_resume_unavailable: no room right now, it stays suspended with its memory and files (try again in a
     * few minutes). Needs an account that can pay, as a create does (402 otherwise).
     */
    resume(id: string, opts?: WaitOptions & { wait?: true }): Promise<SandboxStateResult>;
    resume(id: string, opts: WaitOptions & { wait: false }): Promise<SandboxStateResult | PendingRequest>;
    resume(id: string, opts?: WaitOptions): Promise<SandboxStateResult | PendingRequest>;
    async resume(id: string, opts: WaitOptions = {}): Promise<SandboxStateResult | PendingRequest> {
        return this.changeState(id, "resume", opts);
    }

    /**
     * POST /v1/sandboxes/{id}/suspend: its memory and disk are saved and its memory freed. While suspended it costs
     * storage only, as a paused sandbox does: its memory at the storage rate, never CPU or memory by the hour. Its
     * programs stop and its names do not answer until resume, or its next command (which resumes it first). It still
     * counts against the account's limits and is still deleted at its expires_at. 409 sandbox_cannot_suspend while a
     * command or file transfer runs in it, or a moment after its create (try again in a minute; if it keeps answering
     * this, pause it instead).
     */
    suspend(id: string, opts?: WaitOptions & { wait?: true }): Promise<SandboxStateResult>;
    suspend(id: string, opts: WaitOptions & { wait: false }): Promise<SandboxStateResult | PendingRequest>;
    suspend(id: string, opts?: WaitOptions): Promise<SandboxStateResult | PendingRequest>;
    async suspend(id: string, opts: WaitOptions = {}): Promise<SandboxStateResult | PendingRequest> {
        return this.changeState(id, "suspend", opts);
    }

    /**
     * The three state changes. No body, and never an Idempotency-Key: redu keys its replay cache on the credential and
     * the key whatever the route, so a reused key would replay a pause's answer for a resume. Not repeated by the client
     * on a lost answer: calling again is safe (a sandbox already in the state answers `already: true`).
     * A pause or a resume goes to the sandbox's own endpoint first when its create gave this client a token that may do
     * it (direct.ts, DIRECT PAUSE AND RESUME): answered there, the API's result with `via: "direct"`; anything else, the
     * API, which runs every check.
     */
    private async changeState(id: string, action: SandboxStateAction, opts: WaitOptions): Promise<SandboxStateResult | PendingRequest> {
        const path = `/v1/sandboxes/${seg(id, "id")}/${action}`;
        if (action !== "suspend" && this.direct.hasState(id, action)) {
            const r = await this.direct.changeState(id, action);
            if (r.kind === "done") return r.result;
        }
        const a = await this.t.request("POST", path);
        if (a.status === 200 && isObj(a.body) && typeof a.body.status === "string" && typeof a.body.action === "string") {
            this.direct.sawExpiresAt(id, a.body.expires_at);
            return a.body as unknown as SandboxStateResult;
        }
        if (a.status === 202 && isPending(a.body)) {
            if (opts.wait === false) return a.body;
            const s = await this.waitForRequest(a.body.workflow_id, opts.waitTimeoutMs);
            if (s.done && s.kind === "state") {
                this.direct.sawExpiresAt(id, s.state.expires_at);
                return s.state;
            }
        }
        throw unexpected(a, "POST", path, `the ${action}`);
    }

    // -- resize ----------------------------------------------------------------------------------------------------------

    /**
     * POST /v1/sandboxes/{id}/resize: a running sandbox's vCPUs (1 to 4) and memory (up to 8192 MB, in 2 MB steps within
     * the range its template allows), live: nothing restarts, and its files and programs stay. Answered with the
     * sandbox at its new size, `resize: { from, to }` and its `price` at that size; it is billed at the new size from
     * then on. A 202 is waited on through GET /v1/sandboxes/requests/sandbox-resize-{id} unless `wait: false`.
     *
     * The size is a target, not a step, so calling it again for the same size is safe; the client never sends it twice
     * by itself, and never with an Idempotency-Key (a repeated key would replay the first answer). 409
     * resize_not_available (its template cannot be resized: nothing changed), resize_busy (one is under way),
     * resize_refused (no room right now: try again in a minute), sandbox_not_running (resume it first), quota_exceeded;
     * 400 resize_out_of_range; 429 resize_limit_reached; 502 resize_failed (nothing changed), resize_incomplete and
     * resize_outcome_unknown (get() shows the size it has, which is what it is billed at). 403 free_sandbox_size: the
     * free sandbox keeps its size (a paid sandbox, or a paid fork of it, can be any size).
     */
    resize(id: string, input: ResizeInput, opts?: WaitOptions & { wait?: true }): Promise<ResizedSandbox>;
    resize(id: string, input: ResizeInput, opts: WaitOptions & { wait: false }): Promise<ResizedSandbox | PendingRequest>;
    resize(id: string, input: ResizeInput, opts?: WaitOptions): Promise<ResizedSandbox | PendingRequest>;
    async resize(id: string, input: ResizeInput, opts: WaitOptions = {}): Promise<ResizedSandbox | PendingRequest> {
        const path = `/v1/sandboxes/${seg(id, "id")}/resize`;
        if (!isObj(input) || (input.vcpus === undefined && input.memory_mb === undefined)) {
            throw new TypeError("resize takes an object with vcpus, memory_mb or both.");
        }
        const body: Record<string, unknown> = {};
        if (input.vcpus !== undefined) body.vcpus = input.vcpus;
        if (input.memory_mb !== undefined) body.memory_mb = input.memory_mb;
        const a = await this.t.request("POST", path, { body });
        if (a.status === 200 && isObj(a.body) && typeof a.body.id === "string") return a.body as unknown as ResizedSandbox;
        if (a.status === 202 && isPending(a.body)) {
            if (opts.wait === false) return a.body;
            const s = await this.waitForRequest(a.body.workflow_id, opts.waitTimeoutMs);
            if (s.done && s.kind === "resize") return s.sandbox;
        }
        throw unexpected(a, "POST", path, "the resize");
    }

    // -- a change of egress rules ------------------------------------------------------------------------------------

    /**
     * PUT /v1/sandboxes/{id}/egress: replaces the egress rules of a running or paused sandbox, live, with the same body,
     * rules and limits as `egress` at create. Nothing restarts; the open connections the new rules refuse are closed.
     * `{ default_action: "allow" }` removes every rule. Answered with the sandbox's id, its `egress` as every read shows
     * it from now on, and `connections_closed`. A 202 is waited on through GET
     * /v1/sandboxes/requests/sandbox-egress-rules-{id} unless `wait: false`.
     *
     * Sending the same rules again is safe, but the client never sends them twice by itself. One change of a sandbox's
     * rules runs at a time: 409 egress_change_busy. 409 egress_change_unavailable (the platform cannot change a running
     * sandbox's rules yet: create one with the rules you need), egress_change_unsupported (it started before its rules
     * could be changed), egress_not_filtered, sandbox_suspended (resume it first), sandbox_changing (another change of
     * it is under way: try again in a moment), sandbox_ending, sandbox_not_running; 400 egress_rules_refused; 502
     * egress_change_outcome_unknown (the change may have been made: send the same rules again).
     */
    changeEgress(id: string, policy: EgressPolicy, opts?: WaitOptions & { wait?: true }): Promise<EgressChanged>;
    changeEgress(id: string, policy: EgressPolicy, opts: WaitOptions & { wait: false }): Promise<EgressChanged | PendingRequest>;
    changeEgress(id: string, policy: EgressPolicy, opts?: WaitOptions): Promise<EgressChanged | PendingRequest>;
    async changeEgress(id: string, policy: EgressPolicy, opts: WaitOptions = {}): Promise<EgressChanged | PendingRequest> {
        const path = `/v1/sandboxes/${seg(id, "id")}/egress`;
        if (!isObj(policy) || policy.default_action === undefined) {
            throw new TypeError('changeEgress takes an object with default_action ("allow" or "deny") and rules.');
        }
        const body: Record<string, unknown> = { default_action: policy.default_action };
        if (policy.rules !== undefined) body.rules = policy.rules;
        const a = await this.t.request("PUT", path, { body });
        if (a.status === 200 && isEgressChanged(a.body)) return a.body;
        if (a.status === 202 && isPending(a.body)) {
            if (opts.wait === false) return a.body;
            const s = await this.waitForRequest(a.body.workflow_id, opts.waitTimeoutMs);
            if (s.done && s.kind === "change_egress") return s.changed;
        }
        throw unexpected(a, "PUT", path, "the change of egress rules");
    }

    // -- files -----------------------------------------------------------------------------------------------------------

    /**
     * GET /v1/sandboxes/{id}/files?path=: a whole file of at most 8 MiB. A longer one is 413 file_too_large (its message
     * says the size): read it with readFileRange, readFileRanges or readLargeFile. 404 file_not_found when the sandbox
     * has no such file. Not repeated by the client on a lost answer.
     */
    async readFile(id: string, path: string): Promise<Uint8Array> {
        const route = `/v1/sandboxes/${seg(id, "id")}/files?path=${filePath(path)}`;
        const a = await this.t.request("GET", route, { raw: true });
        if (a.status === 200 && a.bytes) return a.bytes;
        if (a.status === 206 && a.bytes) return a.bytes;
        throw new RedusError({
            status: a.status, code: "unexpected_answer", method: "GET", path: route,
            message: `redu answered HTTP ${a.status} to the file's read, which this client does not recognise.`,
        });
    }

    /**
     * GET /v1/sandboxes/{id}/files?path= with a Range: `length` bytes from `offset` (to the end when `length` is left
     * out), at most 8 MiB per answer: a longer range is answered with its first 8 MiB, so read `next` to see where the
     * part ended. `size` is the file's size, or null while the sandbox does not know it. 416 range_not_satisfiable when
     * `offset` is at or past the end of the file.
     */
    async readFileRange(id: string, path: string, offset = 0, length?: number): Promise<FileRange> {
        const route = `/v1/sandboxes/${seg(id, "id")}/files?path=${filePath(path)}`;
        wholeNumber(offset, "offset", 0);
        if (length !== undefined) wholeNumber(length, "length", 1);
        const range = `bytes=${offset}-${length !== undefined ? offset + length - 1 : ""}`;
        const a = await this.t.request("GET", route, { raw: true, headers: { range } });
        const data = a.bytes ?? new Uint8Array(0);
        if (a.status === 200) return { data, offset: 0, next: data.length, size: data.length };
        if (a.status === 206) {
            const cr = contentRange(a.headers.get("content-range"));
            const first = cr ? cr.first : offset;
            return { data, offset: first, next: first + data.length, size: cr ? cr.size : null };
        }
        throw new RedusError({
            status: a.status, code: "unexpected_answer", method: "GET", path: route,
            message: `redu answered HTTP ${a.status} to the file's read, which this client does not recognise.`,
        });
    }

    /**
     * A file of any size, read part by part (at most `chunkBytes`, 8 MiB, per request) from `offset`: each part as it
     * comes, so a large file never has to be held whole. Ends at the end of the file (its size, an empty part, or a 416
     * past the end). An empty file yields nothing.
     */
    async *readFileRanges(id: string, path: string, opts: FileReadOptions = {}): AsyncGenerator<FileRange, void, undefined> {
        let offset = wholeNumber(opts.offset ?? 0, "offset", 0);
        const chunk = Math.min(wholeNumber(opts.chunkBytes ?? FILE_READ_MAX_BYTES, "chunkBytes", 1), FILE_READ_MAX_BYTES);
        for (;;) {
            let part: FileRange;
            try {
                part = await this.readFileRange(id, path, offset, chunk);
            } catch (e) {
                // The range starts at or after the end of the file: it has been read to its end.
                if (e instanceof RedusError && e.status === 416) return;
                throw e;
            }
            if (part.data.length === 0) return;
            yield part;
            if (part.next <= offset) return;
            offset = part.next;
            if (part.size !== null && offset >= part.size) return;
        }
    }

    /** A file of any size, read in ranges (readFileRanges) and joined. For a file too large to hold, use readFileRanges. */
    async readLargeFile(id: string, path: string, opts: FileReadOptions = {}): Promise<Uint8Array> {
        const parts: Uint8Array[] = [];
        for await (const p of this.readFileRanges(id, path, opts)) parts.push(p.data);
        return concat(parts);
    }

    /**
     * PUT /v1/sandboxes/{id}/files?path=: `data` (bytes, or a string written as UTF-8) written to `path`, replacing a file
     * that is there and creating missing parent folders; `mode` sets its permission bits. At most 12517376 bytes (12 MiB
     * less 64 KiB): a larger one is refused before anything is sent. Not repeated by the client on a lost answer
     * (writing the same bytes again is safe).
     */
    async writeFile(id: string, path: string, data: Uint8Array | string, opts: WriteFileOptions = {}): Promise<WrittenFile> {
        let route = `/v1/sandboxes/${seg(id, "id")}/files?path=${filePath(path)}`;
        const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
        if (!(bytes instanceof Uint8Array)) throw new TypeError("data must be a Uint8Array or a string.");
        if (bytes.length > FILE_WRITE_MAX_BYTES) {
            throw new RangeError(`A file written to a sandbox is at most ${FILE_WRITE_MAX_BYTES} bytes; this one is ${bytes.length}.`);
        }
        if (opts.mode !== undefined) {
            const mode = typeof opts.mode === "number" ? opts.mode.toString(8).padStart(3, "0") : opts.mode;
            if (typeof mode !== "string" || !/^[0-7]{3,4}$/.test(mode)) throw new TypeError("mode must be 3 or 4 octal digits, such as \"644\" or 0o755.");
            route += `&mode=${mode}`;
        }
        const a = await this.t.request("PUT", route, { rawBody: bytes });
        if (a.status === 200 && isObj(a.body) && typeof a.body.bytes === "number") return a.body as unknown as WrittenFile;
        throw unexpected(a, "PUT", route, "the file's write");
    }

    // -- background commands -------------------------------------------------------------------------------------------

    /**
     * POST /v1/sandboxes/{id}/commands: a command started in the background (at most an hour, `timeout_ms`), answered
     * 202 with its state at once. Its output is read with getCommand, followCommand or waitForCommand; stopCommand ends
     * it. At most 16 run at once per sandbox (429 sandbox_busy).
     *
     * A command is sent within 30 s of its request or never, as with exec, and this call follows exec's rules for a lost
     * answer and its Idempotency-Key: the same key never starts it twice (see exec). Every error carries `ran` and
     * `idempotencyKey`.
     */
    async startCommand(id: string, input: CommandInput, opts: ExecOptions = {}): Promise<StartedCommand> {
        const path = `/v1/sandboxes/${seg(id, "id")}/commands`;
        const body = commandBody(input, "startCommand");
        return this.keyed(path, body, opts, "the command's start", "startCommand", (a) =>
            a.status >= 200 && a.status < 300 && isObj(a.body) && isCommand(a.body.command) ? a.body.command : undefined);
    }

    /** GET /v1/sandboxes/{id}/commands: the running background commands and the last 32 that ended. */
    async listCommands(id: string): Promise<Command[]> {
        const path = `/v1/sandboxes/${seg(id, "id")}/commands`;
        const a = await this.read(path, "the commands");
        if (a.status !== 200 || !isObj(a.body) || !Array.isArray(a.body.commands)) throw unexpected(a, "GET", path, "the commands");
        return a.body.commands as Command[];
    }

    /**
     * GET /v1/sandboxes/{id}/commands/{command_id}: the command and its output past the offsets (each stream from 0 by
     * default). With `waitMs` (up to 20000) redu waits for output past the offsets, or the command's end. Ask again from
     * stdout_next and stderr_next; `*_more` says more is ready at once. 404 command_not_found once it is forgotten (the
     * last 32 ended ones are kept).
     */
    async getCommand(id: string, commandId: string, opts: GetCommandOptions = {}): Promise<CommandOutput> {
        const q: string[] = [];
        if (opts.stdoutOffset !== undefined) q.push(`stdout_offset=${wholeNumber(opts.stdoutOffset, "stdoutOffset", 0)}`);
        if (opts.stderrOffset !== undefined) q.push(`stderr_offset=${wholeNumber(opts.stderrOffset, "stderrOffset", 0)}`);
        if (opts.waitMs !== undefined) q.push(`wait_ms=${wholeNumber(opts.waitMs, "waitMs", 0)}`);
        const path = `/v1/sandboxes/${seg(id, "id")}/commands/${seg(commandId, "commandId")}${q.length ? `?${q.join("&")}` : ""}`;
        const a = await this.read(path, "the command");
        if (a.status !== 200 || !isObj(a.body) || !isCommand(a.body.command)) throw unexpected(a, "GET", path, "the command");
        return a.body as unknown as CommandOutput;
    }

    /**
     * DELETE /v1/sandboxes/{id}/commands/{command_id}: `signal` (TERM by default) sent to the command and what it
     * started, answered with its state; its end then shows in getCommand (status and signal). A command that has ended
     * is answered as it is.
     */
    async stopCommand(id: string, commandId: string, signal: CommandSignal = "TERM"): Promise<Command> {
        if (!SIGNALS.has(signal)) throw new TypeError("signal must be one of TERM, KILL, INT, HUP, QUIT, USR1, USR2.");
        const path = `/v1/sandboxes/${seg(id, "id")}/commands/${seg(commandId, "commandId")}?signal=${signal}`;
        const a = await this.t.request("DELETE", path);
        if (a.status >= 200 && a.status < 300 && isObj(a.body) && isCommand(a.body.command)) return a.body.command;
        throw unexpected(a, "DELETE", path, "the command's stop");
    }

    /**
     * A background command's output as it comes: getCommand again and again from where the last answer ended, each
     * waiting up to `waitMs` for more, until the command has ended and all of its output is read. Yields each answer
     * that carries output, and the last one. `timeoutMs` stops following (wait_timeout) while the command runs on.
     */
    async *followCommand(id: string, commandId: string, opts: FollowCommandOptions = {}): AsyncGenerator<CommandOutput, void, undefined> {
        let stdoutOffset = wholeNumber(opts.stdoutOffset ?? 0, "stdoutOffset", 0);
        let stderrOffset = wholeNumber(opts.stderrOffset ?? 0, "stderrOffset", 0);
        const waitMs = Math.min(wholeNumber(opts.waitMs ?? COMMAND_WAIT_MAX_MS, "waitMs", 0), COMMAND_WAIT_MAX_MS);
        const deadline = opts.timeoutMs !== undefined ? Date.now() + wholeNumber(opts.timeoutMs, "timeoutMs", 0) : Infinity;
        for (;;) {
            // Never wait past the follow's own end: a read waits at most the time that is left of it.
            const left = Math.max(0, Math.ceil(deadline - Date.now()));
            const o = await this.getCommand(id, commandId, { stdoutOffset, stderrOffset, waitMs: Math.min(waitMs, left) });
            const running = o.command.status === "running";
            const ready = o.stdout_more || o.stderr_more;
            if (o.stdout || o.stderr || o.stdout_lost || o.stderr_lost || !running) yield o;
            stdoutOffset = Math.max(stdoutOffset, o.stdout_next);
            stderrOffset = Math.max(stderrOffset, o.stderr_next);
            if (!running && !ready) return;
            if (!ready && Date.now() >= deadline) {
                throw new RedusError({
                    status: 200, code: "wait_timeout", method: "GET", path: `/v1/sandboxes/${encodeURIComponent(id)}/commands/${encodeURIComponent(commandId)}`,
                    message: `The command was still running after ${Math.round((opts.timeoutMs ?? 0) / 1000)} s of following it.`,
                    hint: `It runs on. Follow it again from stdout_offset ${stdoutOffset} and stderr_offset ${stderrOffset}, or stop it with stopCommand.`,
                    details: { stdout_offset: stdoutOffset, stderr_offset: stderrOffset },
                });
            }
        }
    }

    /**
     * followCommand to the command's end, with its output joined: the command (status, exit_code, signal, duration_ms)
     * and its stdout and stderr. Only the last 1 MiB of each stream is kept by the sandbox, so output written faster than
     * it is read can be lost: stdout_lost and stderr_lost count those bytes.
     */
    async waitForCommand(id: string, commandId: string, opts: FollowCommandOptions = {}): Promise<CommandEnd> {
        let last: CommandOutput | null = null;
        let stdout = "";
        let stderr = "";
        let stdoutLost = 0;
        let stderrLost = 0;
        for await (const o of this.followCommand(id, commandId, opts)) {
            stdout += o.stdout;
            stderr += o.stderr;
            stdoutLost += o.stdout_lost;
            stderrLost += o.stderr_lost;
            last = o;
        }
        if (!last) {
            throw new RedusError({
                status: 200, code: "unexpected_answer", method: "GET", path: `/v1/sandboxes/${encodeURIComponent(id)}/commands/${encodeURIComponent(commandId)}`,
                message: "redu ended following the command without its state.",
            });
        }
        return { command: last.command, stdout, stderr, stdout_lost: stdoutLost, stderr_lost: stderrLost };
    }

    // -- snapshots -----------------------------------------------------------------------------------------------------

    /**
     * POST /v1/sandboxes/{id}/snapshots: a snapshot of a running or paused sandbox (its files, memory and running
     * programs), once it is taken (201). The sandbox pauses for about a second while it is written, then goes on. A 202
     * is waited on through GET /v1/sandboxes/requests/{workflow_id} unless `wait: false`. The snapshot is kept until it
     * is deleted, also after the sandbox is gone, on the server the sandbox runs on: it is not a backup.
     *
     * Not repeated by this client on a lost answer: the take may still be running, and may have taken the snapshot.
     * 409 sandbox_busy_for_snapshot (a command or a file transfer runs in it: take it between commands),
     * snapshot_not_possible (not running or paused), snapshot_limit_reached, snapshot_in_progress (one take per sandbox
     * at a time). 503 snapshot_not_taken: nothing was kept, safe to take again. 503 snapshot_outcome_unknown: the
     * snapshot MAY have been taken, and if it was, it is never listed (listSnapshots cannot show it), yet it counts
     * against your snapshot limit. Wait a few minutes before you take another; the error's hint says what to do if
     * snapshot_limit_reached answers while fewer snapshots are listed.
     */
    takeSnapshot(id: string, input?: TakeSnapshotInput, opts?: TakeSnapshotOptions & { wait?: true }): Promise<Snapshot>;
    takeSnapshot(id: string, input: TakeSnapshotInput | undefined, opts: TakeSnapshotOptions & { wait: false }): Promise<Snapshot | PendingRequest>;
    takeSnapshot(id: string, input?: TakeSnapshotInput, opts?: TakeSnapshotOptions): Promise<Snapshot | PendingRequest>;
    async takeSnapshot(id: string, input: TakeSnapshotInput = {}, opts: TakeSnapshotOptions = {}): Promise<Snapshot | PendingRequest> {
        const path = `/v1/sandboxes/${seg(id, "id")}/snapshots`;
        if (!isObj(input)) throw new TypeError("takeSnapshot takes an object with an optional name, or nothing.");
        const body: Record<string, unknown> = {};
        if (input.name !== undefined) body.name = input.name;
        const a = await this.t.request("POST", path, {
            body, ...(opts.idempotencyKey ? { headers: { "idempotency-key": opts.idempotencyKey } } : {}),
        });
        if (a.status === 201 && isSnapshot(a.body)) return a.body;
        if (a.status === 202 && isPending(a.body)) {
            if (opts.wait === false) return a.body;
            const s = await this.waitForRequest(a.body.workflow_id, opts.waitTimeoutMs);
            if (s.done && s.kind === "take_snapshot") return s.snapshot;
        }
        throw unexpected(a, "POST", path, "the snapshot's take");
    }

    /** GET /v1/sandboxes/snapshots: your snapshots, oldest first, each with its status. */
    async listSnapshots(): Promise<Snapshot[]> {
        const path = "/v1/sandboxes/snapshots";
        const a = await this.read(path, "the list of snapshots");
        if (a.status !== 200 || !isObj(a.body) || !Array.isArray(a.body.snapshots)) throw unexpected(a, "GET", path, "the list of snapshots");
        return a.body.snapshots as Snapshot[];
    }

    /** GET /v1/sandboxes/snapshots/{snapshot_id}: one snapshot. 404 snapshot_not_found when it is not yours or is gone. */
    async getSnapshot(snapshotId: string): Promise<Snapshot> {
        const path = `/v1/sandboxes/snapshots/${seg(snapshotId, "snapshotId")}`;
        const a = await this.read(path, "the snapshot");
        if (a.status !== 200 || !isSnapshot(a.body)) throw unexpected(a, "GET", path, "the snapshot");
        return a.body;
    }

    /**
     * DELETE /v1/sandboxes/snapshots/{snapshot_id}: resolves once the snapshot is gone (204). Sandboxes made from it keep
     * running. A 202 is waited on unless `wait: false`. 409 snapshot_deleting while it is still being taken or another
     * delete holds it: try again in a minute. Not repeated by the client on a lost answer: call it again.
     */
    deleteSnapshot(snapshotId: string, opts?: WaitOptions & { wait?: true }): Promise<void>;
    deleteSnapshot(snapshotId: string, opts: WaitOptions & { wait: false }): Promise<void | PendingRequest>;
    deleteSnapshot(snapshotId: string, opts?: WaitOptions): Promise<void | PendingRequest>;
    async deleteSnapshot(snapshotId: string, opts: WaitOptions = {}): Promise<void | PendingRequest> {
        const path = `/v1/sandboxes/snapshots/${seg(snapshotId, "snapshotId")}`;
        // No body: the API refuses any field.
        const a = await this.t.request("DELETE", path);
        if (a.status === 204) return;
        if (a.status === 202 && isPending(a.body)) {
            if (opts.wait === false) return a.body;
            await this.waitForRequest(a.body.workflow_id, opts.waitTimeoutMs);
            return;
        }
        throw unexpected(a, "DELETE", path, "the snapshot's delete");
    }

    // -- fork ----------------------------------------------------------------------------------------------------------

    /**
     * POST /v1/sandboxes/{id}/fork: a NEW sandbox that is a running copy of a running or paused one as it is now (its
     * files, memory and running programs), at its template and size, once it runs (201). The original goes on, pausing a
     * moment while its memory is copied. The copy has its own id (`forked_from` names the original), its own lifetime,
     * env and spend cap (`input`; the original's env and cap are not copied), and keeps the original's egress rules. Its
     * `timeout_s` is finite, 60 up to the account's `max_lifetime_s`: extend the copy with 0 for no end. A 202 is waited
     * on unless `wait: false`.
     *
     * Not repeated by this client on a lost answer: the fork may still be running, and a second one makes a second copy
     * (list() shows the first once it runs). 409 fork_not_now (a command or a file transfer runs in it: fork it between
     * commands), fork_unsupported, sandbox_not_running; 503 fork_no_room (its server is full: try again in a few minutes).
     */
    fork(id: string, input?: ForkSandboxInput, opts?: ForkOptions & { wait?: true }): Promise<Sandbox>;
    fork(id: string, input: ForkSandboxInput | undefined, opts: ForkOptions & { wait: false }): Promise<Sandbox | PendingRequest>;
    fork(id: string, input?: ForkSandboxInput, opts?: ForkOptions): Promise<Sandbox | PendingRequest>;
    async fork(id: string, input: ForkSandboxInput = {}, opts: ForkOptions = {}): Promise<Sandbox | PendingRequest> {
        const path = `/v1/sandboxes/${seg(id, "id")}/fork`;
        if (!isObj(input)) throw new TypeError("fork takes an object with name, timeout_s, env, max_spend or idle_pause_s, or nothing.");
        const body: Record<string, unknown> = {};
        if (input.name !== undefined) body.name = input.name;
        if (input.timeout_s !== undefined) body.timeout_s = input.timeout_s;
        if (input.env !== undefined) body.env = input.env;
        if (input.max_spend !== undefined) body.max_spend = input.max_spend;
        if (input.idle_pause_s !== undefined) body.idle_pause_s = input.idle_pause_s;
        const a = await this.t.request("POST", path, {
            body, ...(opts.idempotencyKey ? { headers: { "idempotency-key": opts.idempotencyKey } } : {}),
        });
        if (a.status === 201 && isObj(a.body) && typeof a.body.id === "string") return a.body as unknown as Sandbox;
        if (a.status === 202 && isPending(a.body)) {
            if (opts.wait === false) return a.body;
            const s = await this.waitForRequest(a.body.workflow_id, opts.waitTimeoutMs);
            if (s.done && s.kind === "fork") return s.sandbox;
        }
        throw unexpected(a, "POST", path, "the fork");
    }

    // -- egress: the connection log ------------------------------------------------------------------------------------

    /**
     * GET /v1/sandboxes/{id}/egress/log?since=&limit=: one page of the sandbox's outbound connections, after `since` (the
     * log's own counter: 0 for its start, or the last page's next_since), at most `limit` events (1 to 500, 200 by
     * default). Ask again from `next_since` while `more` is true. A page can be empty while `more` is true: the log
     * also holds what is not a connection, which is never shown. A read changes nothing, so a 202 or a lost answer is
     * read again (still_pending after three tries).
     */
    async egressLog(id: string, opts: EgressLogOptions = {}): Promise<EgressLogPage> {
        const q = [`since=${wholeNumber(opts.since ?? 0, "since", 0)}`];
        if (opts.limit !== undefined) q.push(`limit=${wholeNumber(opts.limit, "limit", 1)}`);
        const path = `/v1/sandboxes/${seg(id, "id")}/egress/log?${q.join("&")}`;
        const a = await this.read(path, "the connection log");
        if (a.status !== 200 || !isObj(a.body) || !Array.isArray(a.body.events) || typeof a.body.next_since !== "number") {
            throw unexpected(a, "GET", path, "the connection log");
        }
        return a.body as unknown as EgressLogPage;
    }

    /**
     * The sandbox's connection log from `since` to its end as it is now: egressLog page after page, from each page's
     * next_since, yielding each event in order. It ends at a page that says `more: false` (or, from an answer without
     * `more`, at an empty page). It never asks twice from the same place: a page whose next_since does not move past
     * the one asked from ends it, and an event at or before that point is never yielded again. To read on later, start
     * from the last event's `seq`.
     */
    async *egressEvents(id: string, opts: EgressLogOptions = {}): AsyncGenerator<EgressEvent, void, undefined> {
        let since = wholeNumber(opts.since ?? 0, "since", 0);
        for (;;) {
            const page = await this.egressLog(id, { since, ...(opts.limit !== undefined ? { limit: opts.limit } : {}) });
            for (const e of page.events) {
                // Every event of a page comes after `since` (the log's cursor starts there): one that does not was read already.
                if (isObj(e) && typeof e.seq === "number" && e.seq <= since) continue;
                yield e;
            }
            if (page.more === false) return;
            if (page.more !== true && page.events.length === 0) return;
            // The no-loop guard: asking again from where we stand would answer the same page forever.
            if (!(page.next_since > since)) return;
            since = page.next_since;
        }
    }

    // -- the audit log -------------------------------------------------------------------------------------------------

    /**
     * GET /v1/sandboxes/{id}/audit?since=&limit=&kind=: one page of the sandbox's own event log, oldest first: each
     * command and file read or write sent to it through the API, its outbound connections, the programs started and
     * ended inside it, the rule decisions that refuse something, and the machine's own life. Each event is a record as
     * the sandbox service wrote it, passed through unchanged with its chain fields (prev, h), or a record withheld in
     * its place; `raw` holds each one's own text, which verifyAuditChain checks. Ask again from `next_since` while
     * `more` is true. A read changes nothing, so a 202, a lost answer or a 429 too_many_log_reads is read again
     * (still_pending after three tries). 502 event_log_unreadable: the log cannot be read past that since. Read only
     * while the sandbox exists.
     */
    async auditLog(id: string, opts: AuditLogOptions = {}): Promise<AuditLogPage> {
        const q = [`since=${wholeNumber(opts.since ?? 0, "since", 0)}`];
        if (opts.limit !== undefined) q.push(`limit=${wholeNumber(opts.limit, "limit", 1)}`);
        if (opts.kind !== undefined) {
            const kinds = typeof opts.kind === "string" ? [opts.kind] : [...opts.kind];
            if (kinds.length === 0 || kinds.some((k) => typeof k !== "string" || k.length === 0)) {
                throw new TypeError("kind must be a kind, or a list of kinds, each a non-empty string.");
            }
            q.push(`kind=${encodeURIComponent(kinds.join(","))}`);
        }
        const path = `/v1/sandboxes/${seg(id, "id")}/audit?${q.join("&")}`;
        const a = await this.read(path, "the audit log", { text: true });
        const raw = a.status === 200 && typeof a.text === "string" ? auditEventTexts(a.text) : null;
        if (a.status !== 200 || !isObj(a.body) || !Array.isArray(a.body.events) || typeof a.body.next_since !== "number"
            || raw === null || raw.length !== a.body.events.length) {
            throw unexpected(a, "GET", path, "the audit log");
        }
        return { events: a.body.events as AuditEvent[], raw, next_since: a.body.next_since, more: a.body.more === true };
    }

    /**
     * The sandbox's audit log from `since` to its end as it is now: auditLog page after page, from each page's
     * next_since, yielding each event with its own text, in order. It ends at a page that says `more: false`. It never
     * asks twice from the same place: a page whose next_since does not move past the one asked from ends it, and an
     * event at or before that point is never yielded again. To read on later, start from the last event's `seq`.
     */
    async *auditEvents(id: string, opts: AuditLogOptions = {}): AsyncGenerator<AuditEntry, void, undefined> {
        let since = wholeNumber(opts.since ?? 0, "since", 0);
        for (;;) {
            const page = await this.auditLog(id, { ...opts, since });
            for (let i = 0; i < page.events.length; i++) {
                const e = page.events[i]!;
                if (isObj(e) && typeof e.seq === "number" && e.seq <= since) continue;
                yield { event: e, raw: page.raw[i]! };
            }
            if (!page.more) return;
            // The no-loop guard: asking again from where we stand would answer the same page forever.
            if (!(page.next_since > since)) return;
            since = page.next_since;
        }
    }

    // -- lifecycle: idle pause, lifetime and spend cap in one place ----------------------------------------------------

    /**
     * GET /v1/sandboxes/{id}/lifecycle: what puts the sandbox to sleep and what ends it: its idle pause (`idle_pause_s`,
     * and whether it can be changed now), its end (`expires_at`, `max_expires_at`), and its spend against its cap
     * (`spend`, `max_spend`, and the API key's monthly cap). A read: a 202 or a lost answer is read again (still_pending
     * after three tries). 404 sandbox_not_found.
     */
    async getLifecycle(id: string): Promise<SandboxLifecycle> {
        const path = `/v1/sandboxes/${seg(id, "id")}/lifecycle`;
        const a = await this.read(path, "the sandbox's lifecycle");
        if (a.status !== 200 || !isLifecycle(a.body)) throw unexpected(a, "GET", path, "the sandbox's lifecycle");
        return a.body;
    }

    /**
     * PUT /v1/sandboxes/{id}/lifecycle: changes what ends the sandbox in one place, each field by its own rule, a field
     * left out staying as it is: `timeout_s` as extend does (it never shortens its life; finite here, 60 up to the
     * account's `max_lifetime_s`: no end is asked of extend), `max_spend` a new cap above what it has cost so far (null
     * removes it), `idle_pause_s` a new idle pause (0 never pauses it). Answered with the lifecycle after the change and
     * `changed`, what it did. A 202 is waited on through GET /v1/sandboxes/requests/sandbox-lifecycle-{id} unless
     * `wait: false`.
     *
     * Sending the same change again is safe; the client never sends it twice by itself, and never with an
     * Idempotency-Key. One change of a sandbox's lifecycle runs at a time: 409 lifecycle_busy. 409
     * max_spend_below_spend, idle_pause_not_changeable, idle_pause_change_unsupported, sandbox_deleting; 402
     * max_spend_reached, spend_cap_reached; 502 idle_pause_outcome_unknown. A change that failed after its idle pause or
     * its cap was applied says so in the error's `details.applied`. The free sandbox costs nothing, so it takes no
     * `max_spend` (403 free_sandbox_options, null included), and it lives at most 30 days after its create (a `timeout_s`
     * above 2592000 for it is a 400 validation_error on timeout_s).
     */
    setLifecycle(id: string, input: LifecycleInput, opts?: WaitOptions & { wait?: true }): Promise<LifecycleChanged>;
    setLifecycle(id: string, input: LifecycleInput, opts: WaitOptions & { wait: false }): Promise<LifecycleChanged | PendingRequest>;
    setLifecycle(id: string, input: LifecycleInput, opts?: WaitOptions): Promise<LifecycleChanged | PendingRequest>;
    async setLifecycle(id: string, input: LifecycleInput, opts: WaitOptions = {}): Promise<LifecycleChanged | PendingRequest> {
        const path = `/v1/sandboxes/${seg(id, "id")}/lifecycle`;
        const body = isObj(input) ? fieldsOf(input, ["timeout_s", "max_spend", "idle_pause_s"]) : undefined;
        if (!body) throw new TypeError("setLifecycle takes an object with timeout_s, max_spend (null removes the cap) or idle_pause_s.");
        const a = await this.t.request("PUT", path, { body });
        if (a.status === 200 && isLifecycle(a.body)) return a.body as LifecycleChanged;
        if (a.status === 202 && isPending(a.body)) {
            if (opts.wait === false) return a.body;
            const s = await this.waitForRequest(a.body.workflow_id, opts.waitTimeoutMs);
            if (s.done && s.kind === "lifecycle") return s.lifecycle;
        }
        throw unexpected(a, "PUT", path, "the lifecycle change");
    }

    // -- the account's limits and its ended sandboxes ----------------------------------------------------------------

    /**
     * GET /v1/sandboxes/limits: the account's sandbox limits (sandboxes, vCPUs, memory, disk, snapshots), what counts
     * against them now and what is left; where the API says so, how long its sandboxes may live (`max_lifetime_s`),
     * whether it may ask for a sandbox with no end (`no_end`), and its free sandbox's hours and own longest life
     * (`free_sandbox`). Each of these and each field of `free_sandbox` may be absent. A read: a 202 or a lost answer is
     * read again.
     */
    async limits(): Promise<SandboxLimits> {
        const path = "/v1/sandboxes/limits";
        const a = await this.read(path, "the sandbox limits");
        if (a.status !== 200 || !isObj(a.body) || !isObj(a.body.limits) || !isObj(a.body.used)) throw unexpected(a, "GET", path, "the sandbox limits");
        return a.body as unknown as SandboxLimits;
    }

    /**
     * GET /v1/sandboxes?state=ended: one page of the sandboxes that ended in the last 7 days, newest end first, from
     * redu's own record: each with when and why it ended and what it cost. `limit` 1 to 100 (ENDED_PAGE_MAX_LIMIT; 50 by
     * default); `cursor` the last page's next_cursor, which is null on the last page.
     */
    async listEnded(opts: EndedListOptions = {}): Promise<EndedSandboxPage> {
        const q = ["state=ended"];
        if (opts.limit !== undefined) q.push(`limit=${wholeNumber(opts.limit, "limit", 1)}`);
        if (opts.cursor !== undefined) {
            if (typeof opts.cursor !== "string" || opts.cursor.length === 0) throw new TypeError("cursor must be the next_cursor of the last page.");
            q.push(`cursor=${encodeURIComponent(opts.cursor)}`);
        }
        const path = `/v1/sandboxes?${q.join("&")}`;
        const a = await this.read(path, "the ended sandboxes");
        if (a.status !== 200 || !isObj(a.body) || !Array.isArray(a.body.sandboxes)) throw unexpected(a, "GET", path, "the ended sandboxes");
        return { sandboxes: a.body.sandboxes as EndedSandbox[], next_cursor: typeof a.body.next_cursor === "string" ? a.body.next_cursor : null };
    }

    /** GET /v1/sandboxes/{id}?state=ended: one sandbox that ended in the last 7 days. 404 sandbox_not_found otherwise. */
    async getEnded(id: string): Promise<EndedSandbox> {
        const path = `/v1/sandboxes/${seg(id, "id")}?state=ended`;
        const a = await this.read(path, "the ended sandbox");
        if (a.status !== 200 || !isObj(a.body) || typeof a.body.id !== "string") throw unexpected(a, "GET", path, "the ended sandbox");
        return a.body as unknown as EndedSandbox;
    }

    // -- templates built from container images ------------------------------------------------------------------------

    /**
     * POST /v1/sandboxes/templates/builds: a private template of your account built from a container image. Answered
     * with the build (status queued) once redu has accepted it; it then goes on by itself (pulling, unpacking, building,
     * uploading, registering) to done, with its `template_id`, or failed, with its `error`: getTemplateBuild reads it with
     * its log. A 202 is waited on through GET /v1/sandboxes/requests/sandbox-template-build-{uuid} unless `wait: false`.
     * Once it is done, create({ template: build.template_id }) makes sandboxes from it.
     *
     * A built template is billed as stored data, as a snapshot is, from when its build is done until deleteTemplate
     * deletes it; the build itself costs nothing. `registry_auth` is sent once, for this build, and never echoed by this
     * client. One build runs at a time per account (409 template_build_in_progress), so a repeat never starts two; the
     * client never repeats it by itself. 409 template_name_taken, template_limit_reached, template_builds_unavailable;
     * 429 template_build_rate_limited; 400 template_build_refused; 402 spend_cap_reached.
     */
    buildTemplate(input: TemplateBuildInput, opts?: WaitOptions & { wait?: true }): Promise<TemplateBuild>;
    buildTemplate(input: TemplateBuildInput, opts: WaitOptions & { wait: false }): Promise<TemplateBuild | PendingRequest>;
    buildTemplate(input: TemplateBuildInput, opts?: WaitOptions): Promise<TemplateBuild | PendingRequest>;
    async buildTemplate(input: TemplateBuildInput, opts: WaitOptions = {}): Promise<TemplateBuild | PendingRequest> {
        const path = "/v1/sandboxes/templates/builds";
        if (!isObj(input) || typeof input.name !== "string" || typeof input.image !== "string") {
            throw new TypeError("buildTemplate takes an object with a name and an image.");
        }
        const body = fieldsOf(input, ["name", "image", "vcpus", "memory_mb", "disk_gb"])!;
        if (input.registry_auth !== undefined) {
            const r = input.registry_auth as unknown;
            if (!isObj(r) || typeof r.username !== "string" || typeof r.password !== "string") {
                throw new TypeError("registry_auth must be { username, password }, both strings.");
            }
            body.registry_auth = { username: r.username, password: r.password };
        }
        const a = await this.t.request("POST", path, { body });
        if (a.status === 201 && isBuild(a.body)) return a.body;
        if (a.status === 202 && isPending(a.body)) {
            if (opts.wait === false) return a.body;
            const s = await this.waitForRequest(a.body.workflow_id, opts.waitTimeoutMs);
            if (s.done && s.kind === "template_build") return s.build;
        }
        throw unexpected(a, "POST", path, "the template build");
    }

    /** GET /v1/sandboxes/templates/builds: your template builds, newest first, as redu last recorded them. */
    async listTemplateBuilds(): Promise<TemplateBuild[]> {
        const path = "/v1/sandboxes/templates/builds";
        const a = await this.read(path, "the template builds");
        if (a.status !== 200 || !isObj(a.body) || !Array.isArray(a.body.builds)) throw unexpected(a, "GET", path, "the template builds");
        return a.body.builds as TemplateBuild[];
    }

    /** GET /v1/sandboxes/templates/builds/{build_id}: one build as it is now, with its log. 404 template_build_not_found. */
    async getTemplateBuild(buildId: string): Promise<TemplateBuild> {
        const path = `/v1/sandboxes/templates/builds/${seg(buildId, "buildId")}`;
        const a = await this.read(path, "the template build");
        if (a.status !== 200 || !isBuild(a.body)) throw unexpected(a, "GET", path, "the template build");
        return a.body;
    }

    /**
     * DELETE /v1/sandboxes/templates/builds/{build_id}: a build still running is cancelled ("cancelling": it stops at its
     * next step, cleans up and then reads failed; cancel it again to forget it), one that is registering its template
     * can no longer be stopped ("finishing"), and one that ended is forgotten ("forgotten": no longer listed; the template
     * it made stays, billed until deleteTemplate deletes it). "pending": redu had no answer within its wait; cancel it
     * again in a moment (listTemplateBuilds shows the build until it is forgotten). 404 template_build_not_found.
     */
    async cancelTemplateBuild(buildId: string): Promise<TemplateBuildCancel> {
        const path = `/v1/sandboxes/templates/builds/${seg(buildId, "buildId")}`;
        const a = await this.t.request("DELETE", path);
        if (a.status === 204) return { id: buildId, status: "forgotten" };
        if (a.status === 202 && isPending(a.body)) return { id: buildId, status: "pending", workflow_id: a.body.workflow_id, message: a.body.message };
        if (a.status === 202 && isObj(a.body) && (a.body.status === "cancelling" || a.body.status === "finishing")) {
            return { ...(a.body as unknown as TemplateBuildCancel), id: typeof a.body.id === "string" ? a.body.id : buildId };
        }
        throw unexpected(a, "DELETE", path, "the template build's cancel");
    }

    /**
     * DELETE /v1/sandboxes/templates/{template_id}: one of your built templates deleted, and its storage charge ended.
     * Sandboxes made from it keep running. Resolves once it is gone (204); a 202 is waited on through GET
     * /v1/sandboxes/requests/sandbox-template-delete-{template_id}-{uuid} unless `wait: false`. 404 template_not_found for
     * a template your account did not build; 409 template_in_use while snapshots need it (the error's `details.snapshots`
     * names them: delete those first).
     */
    deleteTemplate(templateId: string, opts?: WaitOptions & { wait?: true }): Promise<void>;
    deleteTemplate(templateId: string, opts: WaitOptions & { wait: false }): Promise<void | PendingRequest>;
    deleteTemplate(templateId: string, opts?: WaitOptions): Promise<void | PendingRequest>;
    async deleteTemplate(templateId: string, opts: WaitOptions = {}): Promise<void | PendingRequest> {
        const path = `/v1/sandboxes/templates/${seg(templateId, "templateId")}`;
        const a = await this.t.request("DELETE", path);
        if (a.status === 204) return;
        if (a.status === 202 && isPending(a.body)) {
            if (opts.wait === false) return a.body;
            await this.waitForRequest(a.body.workflow_id, opts.waitTimeoutMs);
            return;
        }
        throw unexpected(a, "DELETE", path, "the template's delete");
    }

    // -- secrets bound to hosts ----------------------------------------------------------------------------------------

    /**
     * PUT /v1/sandboxes/{id}/secrets: the sandbox's secrets bound to hosts replaced by `secrets`, values included (the
     * whole list each time: a value is never shown back, so a change sends them all; [] removes them). Answered with the
     * secrets it has now, names and hosts only. A value lives in the sandbox's own memory; to keep the sandbox through
     * the platform's maintenance it is written into the sandbox's saved state on the server it runs on, readable by the
     * platform only, and removed when the sandbox is brought back. A value is never echoed by this client, in an answer
     * or an error. A 202 is waited on through GET /v1/sandboxes/requests/sandbox-secrets-{id} unless `wait: false`. One
     * change at a time: 409 secrets_change_busy.
     * 409 secrets_unavailable, secrets_unsupported, secrets_need_egress_filtering, sandbox_not_running; 400
     * secrets_refused; 502 secrets_failed, secrets_outcome_unknown (send the same list again).
     */
    setSecrets(id: string, secrets: SecretInput[], opts?: WaitOptions & { wait?: true }): Promise<SandboxSecrets>;
    setSecrets(id: string, secrets: SecretInput[], opts: WaitOptions & { wait: false }): Promise<SandboxSecrets | PendingRequest>;
    setSecrets(id: string, secrets: SecretInput[], opts?: WaitOptions): Promise<SandboxSecrets | PendingRequest>;
    async setSecrets(id: string, secrets: SecretInput[], opts: WaitOptions = {}): Promise<SandboxSecrets | PendingRequest> {
        const path = `/v1/sandboxes/${seg(id, "id")}/secrets`;
        return this.changeSecrets("PUT", path, { secrets: secretsBody(secrets, "secrets") }, opts);
    }

    /**
     * DELETE /v1/sandboxes/{id}/secrets: every secret of the sandbox removed. It always works, whatever the account's
     * billing state. Answered and waited on as setSecrets.
     */
    removeSecrets(id: string, opts?: WaitOptions & { wait?: true }): Promise<SandboxSecrets>;
    removeSecrets(id: string, opts: WaitOptions & { wait: false }): Promise<SandboxSecrets | PendingRequest>;
    removeSecrets(id: string, opts?: WaitOptions): Promise<SandboxSecrets | PendingRequest>;
    async removeSecrets(id: string, opts: WaitOptions = {}): Promise<SandboxSecrets | PendingRequest> {
        return this.changeSecrets("DELETE", `/v1/sandboxes/${seg(id, "id")}/secrets`, undefined, opts);
    }

    private async changeSecrets(method: string, path: string, body: Record<string, unknown> | undefined, opts: WaitOptions): Promise<SandboxSecrets | PendingRequest> {
        const a = await this.t.request(method, path, body ? { body } : {});
        if (a.status === 200 && isSecrets(a.body)) return a.body;
        if (a.status === 202 && isPending(a.body)) {
            if (opts.wait === false) return a.body;
            const s = await this.waitForRequest(a.body.workflow_id, opts.waitTimeoutMs);
            if (s.done && s.kind === "secrets") return s.secrets;
        }
        throw unexpected(a, method, path, "the change of secrets");
    }

    // -- SSH -----------------------------------------------------------------------------------------------------------

    /**
     * GET /v1/sandboxes/{id}/ssh: whether the sandbox's SSH server runs, its authorized keys (type, fingerprint,
     * comment), its host keys with the known_hosts lines that pin them, and how to connect (`connect`: an ssh_config
     * block and the ssh command). A read: a 202 or a lost answer is read again. 409 ssh_unavailable.
     */
    async getSsh(id: string): Promise<SandboxSsh> {
        const path = `/v1/sandboxes/${seg(id, "id")}/ssh`;
        const a = await this.read(path, "the sandbox's SSH");
        if (a.status !== 200 || !isSsh(a.body)) throw unexpected(a, "GET", path, "the sandbox's SSH");
        return a.body;
    }

    /**
     * POST /v1/sandboxes/{id}/ssh/keys: one public key (one line of a .pub file) added, and the sandbox's SSH server
     * started with it (keys only, root). Answered with the sandbox's SSH; a key already there is answered as it is. A 202
     * is waited on through GET /v1/sandboxes/requests/sandbox-ssh-keys-{id} unless `wait: false`. An API key needs
     * sandbox:ssh. 409 ssh_keys_busy, ssh_unavailable, ssh_unsupported (its template has no SSH server), ssh_keys_revoked;
     * 400 ssh_key_refused; 403 denied_by_sandbox_rules; 502 ssh_failed, ssh_outcome_unknown (getSsh, then add it again).
     */
    addSshKey(id: string, key: string, opts?: WaitOptions & { wait?: true }): Promise<SandboxSsh>;
    addSshKey(id: string, key: string, opts: WaitOptions & { wait: false }): Promise<SandboxSsh | PendingRequest>;
    addSshKey(id: string, key: string, opts?: WaitOptions): Promise<SandboxSsh | PendingRequest>;
    async addSshKey(id: string, key: string, opts: WaitOptions = {}): Promise<SandboxSsh | PendingRequest> {
        if (typeof key !== "string" || key.length === 0) throw new TypeError("key must be one public key: the one line of a .pub file.");
        return this.changeSsh("POST", `/v1/sandboxes/${seg(id, "id")}/ssh/keys`, { key }, opts);
    }

    /**
     * DELETE /v1/sandboxes/{id}/ssh/keys?fingerprint=: one key removed by its SHA256 fingerprint (as getSsh lists it, or
     * ssh-keygen -lf prints it). A key already gone is answered as it is. Always works, whatever the account's billing
     * state. Answered and waited on as addSshKey.
     */
    removeSshKey(id: string, fingerprint: string, opts?: WaitOptions & { wait?: true }): Promise<SandboxSsh>;
    removeSshKey(id: string, fingerprint: string, opts: WaitOptions & { wait: false }): Promise<SandboxSsh | PendingRequest>;
    removeSshKey(id: string, fingerprint: string, opts?: WaitOptions): Promise<SandboxSsh | PendingRequest>;
    async removeSshKey(id: string, fingerprint: string, opts: WaitOptions = {}): Promise<SandboxSsh | PendingRequest> {
        const path = `/v1/sandboxes/${seg(id, "id")}/ssh/keys?fingerprint=${seg(fingerprint, "fingerprint")}`;
        return this.changeSsh("DELETE", path, undefined, opts);
    }

    /**
     * DELETE /v1/sandboxes/{id}/ssh/keys?all=true: every key removed and the SSH server stopped, which also ends the SSH
     * sessions open through the platform. It never waits behind another change of the keys. A 202 is waited on through
     * GET /v1/sandboxes/requests/sandbox-ssh-revoke-{id} unless `wait: false`.
     */
    removeAllSshKeys(id: string, opts?: WaitOptions & { wait?: true }): Promise<SandboxSsh>;
    removeAllSshKeys(id: string, opts: WaitOptions & { wait: false }): Promise<SandboxSsh | PendingRequest>;
    removeAllSshKeys(id: string, opts?: WaitOptions): Promise<SandboxSsh | PendingRequest>;
    async removeAllSshKeys(id: string, opts: WaitOptions = {}): Promise<SandboxSsh | PendingRequest> {
        return this.changeSsh("DELETE", `/v1/sandboxes/${seg(id, "id")}/ssh/keys?all=true`, undefined, opts);
    }

    private async changeSsh(method: string, path: string, body: Record<string, unknown> | undefined, opts: WaitOptions): Promise<SandboxSsh | PendingRequest> {
        const a = await this.t.request(method, path, body ? { body } : {});
        if (a.status === 200 && isSsh(a.body)) return a.body;
        if (a.status === 202 && isPending(a.body)) {
            if (opts.wait === false) return a.body;
            const s = await this.waitForRequest(a.body.workflow_id, opts.waitTimeoutMs);
            if (s.done && s.kind === "ssh_keys") return s.ssh;
        }
        throw unexpected(a, method, path, "the change of SSH keys");
    }

    /**
     * POST /v1/sandboxes/{id}/ssh: ONE SSH connection to the sandbox through the platform, any live sandbox of yours,
     * private ones included: a websocket `url` and a one-time `token` (60 seconds, once), the `known_hosts` lines to pin,
     * and a ready `ssh` command for that one connection (it needs websocat). The sandbox's SSH server still asks for one
     * of its keys (addSshKey). `idle_timeout_s`: 60 to 3600 seconds with no byte either way before it closes. When redu
     * answers 202 (a suspended sandbox is woken first), it keeps no token for later, so the client asks again, up to
     * SESSION_OPEN_ATTEMPTS requests in all (then still_pending); `wait: false` hands the 202 back. An API key needs
     * sandbox:ssh_connect. The token is never put in an error by this client. 409 ssh_unavailable, sandbox_not_running.
     */
    openSsh(id: string, input?: SshSessionInput, opts?: { wait?: true }): Promise<SshSession>;
    openSsh(id: string, input: SshSessionInput | undefined, opts: { wait: false }): Promise<SshSession | PendingRequest>;
    openSsh(id: string, input?: SshSessionInput, opts?: { wait?: boolean }): Promise<SshSession | PendingRequest>;
    async openSsh(id: string, input: SshSessionInput = {}, opts: { wait?: boolean } = {}): Promise<SshSession | PendingRequest> {
        const path = `/v1/sandboxes/${seg(id, "id")}/ssh`;
        if (!isObj(input)) throw new TypeError("openSsh takes an object with idle_timeout_s, or nothing.");
        const body = fieldsOf(input, ["idle_timeout_s"]);
        let status = 0;
        let workflowId: string | undefined;
        for (let attempt = 1; attempt <= SESSION_OPEN_ATTEMPTS; attempt++) {
            if (attempt > 1) await sleep(this.poll);
            const a = await this.t.request("POST", path, body ? { body } : {});
            status = a.status;
            if (a.status === 201 && isSession(a.body)) return a.body as SshSession;
            if (a.status === 202 && isPending(a.body)) {
                if (opts.wait === false) return a.body;
                workflowId = a.body.workflow_id;
                continue;
            }
            break;
        }
        if (status === 202) {
            throw new RedusError({
                status: 202, code: "still_pending", method: "POST", path, workflowId,
                message: `redu had no SSH connection ready after ${SESSION_OPEN_ATTEMPTS} tries.`,
                hint: "A suspended sandbox is woken first, which can take a minute or two: open it again in a moment.",
            });
        }
        // Never `unexpected(a)`: a 201 carries the session's token, and an error's details go to logs (toJSON).
        throw new RedusError({
            status, code: "unexpected_answer", method: "POST", path,
            message: `redu answered HTTP ${status} to the SSH connection's open with a body this client does not recognise.`,
        });
    }

    // -- requests ------------------------------------------------------------------------------------------------------

    /**
     * GET /v1/sandboxes/requests/{workflow_id}, read once: still running (done: false), or how it ended. A request that
     * ended in a failure is thrown as the error it ended with (the API answers it "as the
     * request itself would have been"), with `workflowId` set. Only the caller's own requests are found.
     */
    async getRequest(workflowId: string): Promise<RequestState> {
        const path = `/v1/sandboxes/requests/${seg(workflowId, "workflowId")}`;
        const kind = requestKindOf(workflowId);
        let a: HttpAnswer;
        try {
            // redu holds this read up to 10 s while the request runs: never cut it before REQUEST_READ_MIN_TIMEOUT_MS
            a = await this.t.request("GET", path, { timeoutMs: Math.max(this.t.o.requestTimeoutMs, REQUEST_READ_MIN_TIMEOUT_MS) });
        } catch (e) {
            throw e instanceof RedusError ? e.with({ workflowId }) : e;
        }
        if (a.status === 202 && isPending(a.body)) return { done: false, kind, workflow_id: workflowId, message: a.body.message };
        if (a.status === 201 && kind === "create" && isObj(a.body) && typeof a.body.id === "string") {
            // a create that carried a first command: its outcome as create() gives it (exec, or execError)
            return { done: true, kind, workflow_id: workflowId, sandbox: this.withExec(a.body as unknown as Sandbox, false) };
        }
        if (a.status === 201 && kind === "add_public_name" && isObj(a.body) && typeof a.body.domain === "string") {
            return { done: true, kind, workflow_id: workflowId, name: a.body as unknown as PublicName };
        }
        if (a.status === 204 && (kind === "delete" || kind === "remove_public_name")) return { done: true, kind, workflow_id: workflowId };
        // A terminal's open and close share the id: its open ends 201 with the terminal, its close 200.
        if (a.status === 201 && kind === "terminal" && isObj(a.body) && typeof a.body.url === "string") {
            return { done: true, kind: "open_terminal", workflow_id: workflowId, terminal: a.body as unknown as Terminal };
        }
        if (a.status === 200 && kind === "terminal" && isObj(a.body) && typeof a.body.terminal === "string") {
            return { done: true, kind: "close_terminal", workflow_id: workflowId, closed: a.body as unknown as TerminalClosed };
        }
        if (a.status === 200 && kind === "extend" && isObj(a.body) && typeof a.body.id === "string") {
            return { done: true, kind, workflow_id: workflowId, sandbox: a.body as unknown as ExtendedSandbox };
        }
        if (a.status === 200 && kind === "state" && isObj(a.body) && typeof a.body.action === "string") {
            return { done: true, kind, workflow_id: workflowId, state: a.body as unknown as SandboxStateResult };
        }
        // A fork answers 201 with the copy, a snapshot's take 201 with the snapshot, its delete 204.
        if (a.status === 201 && kind === "fork" && isObj(a.body) && typeof a.body.id === "string") {
            return { done: true, kind, workflow_id: workflowId, sandbox: a.body as unknown as Sandbox };
        }
        if (a.status === 201 && kind === "take_snapshot" && isSnapshot(a.body)) {
            return { done: true, kind, workflow_id: workflowId, snapshot: a.body };
        }
        if (a.status === 204 && kind === "delete_snapshot") return { done: true, kind, workflow_id: workflowId };
        // A resize answers 200 with the sandbox at its new size, as the resize itself does.
        if (a.status === 200 && kind === "resize" && isObj(a.body) && typeof a.body.id === "string") {
            return { done: true, kind, workflow_id: workflowId, sandbox: a.body as unknown as ResizedSandbox };
        }
        // A change of egress rules answers 200 with the sandbox's rules, as the change itself does.
        if (a.status === 200 && kind === "change_egress" && isEgressChanged(a.body)) {
            return { done: true, kind, workflow_id: workflowId, changed: a.body };
        }
        // From the API of 27 Nov 2026, a lifecycle change, a change of secrets and a change of SSH keys answer 200 as
        // the change itself does; a template build's start 201 with the build; a template's delete 204
        if (a.status === 200 && kind === "lifecycle" && isLifecycle(a.body)) {
            return { done: true, kind, workflow_id: workflowId, lifecycle: a.body as LifecycleChanged };
        }
        if (a.status === 200 && kind === "secrets" && isSecrets(a.body)) return { done: true, kind, workflow_id: workflowId, secrets: a.body };
        if (a.status === 200 && kind === "ssh_keys" && isSsh(a.body)) return { done: true, kind, workflow_id: workflowId, ssh: a.body };
        if (a.status === 201 && kind === "template_build" && isBuild(a.body)) return { done: true, kind, workflow_id: workflowId, build: a.body };
        if (a.status === 204 && kind === "delete_template") return { done: true, kind, workflow_id: workflowId };
        if (kind === "terminal") {
            // A terminal's answers may carry its password: never copied into an error's details.
            throw new RedusError({
                status: a.status, code: "unexpected_answer", method: "GET", path, workflowId,
                message: `redu answered HTTP ${a.status} to the request with a body this client does not recognise.`,
            });
        }
        throw unexpected(a, "GET", path, "the request").with({ workflowId });
    }

    /**
     * getRequest() until the request has ended, reading every pollIntervalMs. redu holds a read of a request still
     * running up to 10 s before its 202, and that time counts toward the interval:
     * the next read follows a held read at once, and an API that answers at once is still read every pollIntervalMs.
     * A read that got no answer of redu's (a lost connection, a proxy's page, a rate limit) is read again within the
     * wait. redu's own 500 sandbox_request_failed cannot say whether the read failed or the request did, so it is read
     * once more, and a second one is the request's outcome. Any other error is how the request ended, or a refusal of the
     * read (404 sandbox_request_not_found: not the caller's, or no longer kept), and is thrown.
     */
    async waitForRequest(workflowId: string, timeoutMs?: number): Promise<RequestState> {
        const kind = requestKindOf(workflowId);
        const limit = timeoutMs ?? (kind ? REQUEST_LIMIT_MS[kind] : REQUEST_LIMIT_MS.create);
        const deadline = Date.now() + limit;
        let failedOnce = false;
        let last: RedusError | null = null;
        for (;;) {
            const readStarted = Date.now();
            try {
                const s = await this.getRequest(workflowId);
                failedOnce = false;
                last = null;
                if (s.done) return s;
            } catch (e) {
                if (!(e instanceof RedusError)) throw e;
                if (e.code === "rate_limited" || isNoAnswer(e, SANDBOX_ANSWER_CODES)) {
                    last = e;
                } else if (e.code === "sandbox_request_failed" && !failedOnce) {
                    failedOnce = true;
                    last = e;
                } else {
                    throw e;
                }
            }
            // The time this read took (redu may have held it) counts toward the interval.
            const rest = Math.max(0, this.poll - (Date.now() - readStarted));
            if (Date.now() + rest > deadline) {
                const later = "Read it later with getRequest(workflowId) or waitForRequest(workflowId).";
                throw new RedusError({
                    status: last?.status ?? 202, code: "wait_timeout", method: "GET", path: `/v1/sandboxes/requests/${encodeURIComponent(workflowId)}`,
                    workflowId, cause: last ?? undefined,
                    message: `The request was still running after ${Math.round(limit / 1000)} s of waiting.`,
                    hint: kind === "create" ? `${later} Do not create another sandbox meanwhile, or there will be two.`
                        : kind === "fork" ? `${later} Do not fork again meanwhile, or there will be two copies.`
                        : kind === "take_snapshot" ? `${later} The snapshot may still be taken: listSnapshots() shows it once it is.`
                        : kind === "resize" ? `${later} Do not resize it again meanwhile (409 resize_busy): get() shows its size once it is resized.`
                        : kind === "change_egress" ? `${later} Do not change its egress rules again meanwhile (409 egress_change_busy): get() shows its rules once they are changed.`
                        : kind === "lifecycle" ? `${later} Do not change its lifecycle again meanwhile (409 lifecycle_busy): getLifecycle() shows it once it is changed.`
                        : kind === "secrets" ? `${later} Do not change its secrets again meanwhile (409 secrets_change_busy): get() lists them (names and hosts) once they are changed.`
                        : kind === "ssh_keys" ? `${later} Do not change its SSH keys again meanwhile (409 ssh_keys_busy): getSsh() shows its keys once they are changed.`
                        : kind === "template_build" ? `${later} Do not build it again meanwhile: listTemplateBuilds() lists it once it is accepted.`
                        : later,
                });
            }
            await sleep(rest);
        }
    }
}
