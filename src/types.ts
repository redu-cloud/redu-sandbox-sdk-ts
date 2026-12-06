/**
 * The shapes /v1/sandboxes answers with and takes, as the redu API defines them (the API of 19 Nov 2026; snapshots,
 * fork and egress rules from the API of 20 Nov 2026; sizes, private networks, resize and the audit log from the API of
 * 21 Nov 2026; a running sandbox's egress change, volumes at create, the resize range and the storage prices from the
 * later API of 21 Nov 2026; sandboxes with no end, the free sandbox and its own longest life, the limits' no_end,
 * max_lifetime_s and free_sandbox, and the end reason "lost" from the API of 1 Dec 2026; a create's first command,
 * `exec`, from the API of 3 Dec 2026). The limits in these comments are the server's; it checks them, this client does
 * not repeat the checks.
 */

import type { RedusError } from "./errors.js";

/** A template, as GET /v1/sandboxes/templates answers it: the size every sandbox made from it gets. */
export interface Template {
    id: string;
    name: string;
    vcpus: number | null;
    memory_mb: number | null;
    disk_gb: number | null;
    /**
     * What a sandbox of this size costs. Needs the redu API version that adds
     * sandbox billing; absent before it.
     */
    price?: SandboxPrice;
}

/** What a template's size costs, in GBP. */
export interface SandboxPrice {
    currency: "GBP";
    /** Per vCPU-hour of busy CPU time: an idle CPU costs nothing. */
    cpu_per_vcpu_hour_busy: number;
    /** Per GB-hour of memory while the sandbox runs (a paused or suspended one costs storage only). */
    memory_per_gb_hour: number;
    /** Disk included in the price. */
    included_disk_gb: number;
    /** An hour running with its CPU idle: its memory only. */
    idle_per_hour: number;
    /** An hour with every vCPU busy all the time, and its memory. */
    busy_per_hour: number;
    /**
     * The storage rate, GBP per GB-month (a GB is 2^30 bytes, a month 730 hours): what a paused or suspended sandbox's
     * memory, and a snapshot's size, cost. This and the two below need the API version of 21 Nov 2026.
     */
    storage_per_gb_month?: number;
    /** An hour paused or suspended: storage only, its memory at the storage rate, never CPU or memory by the hour. */
    paused_or_suspended_per_hour?: number;
    /** A month (730 hours) paused or suspended, at the same rate: what the hour rounds away shows here. */
    paused_or_suspended_per_month?: number;
}

/** What a snapshot costs to keep, in GBP. */
export interface SnapshotPrice {
    currency: "GBP";
    /** The storage rate: GBP per GB-month of its size (a GB is 2^30 bytes, a month 730 hours). */
    per_gb_month: number;
    /** A month of keeping it at its size; null while its size is not known (nothing is charged for it then). */
    per_month: number | null;
}

/**
 * A sandbox's own resize range, set by the size it was created at and fixed while it
 * lives: vcpus from min_vcpus to max_vcpus, memory_mb from min_memory_mb to max_memory_mb in steps of memory_step_mb
 * from min_memory_mb. A resize outside it is 400 resize_out_of_range.
 */
export interface SandboxResizeRange {
    min_vcpus: number;
    max_vcpus: number;
    min_memory_mb: number;
    max_memory_mb: number;
    memory_step_mb: number;
}

/** A volume attached to a sandbox, as every read shows it. */
export interface SandboxVolume {
    volume_id: string;
    /** Where it is mounted in the sandbox. */
    mount_path: string | null;
    /** "attaching", "attached", "detaching" or "error". */
    status: "attaching" | "attached" | "detaching" | "error" | (string & {});
}

/**
 * One of your volumes to attach and mount at create (strict). When the sandbox
 * is deleted, or ends, its volumes are unmounted and detached and keep their data; a volume is never deleted with it.
 */
export interface VolumeInput {
    /** A volume id from GET /v1/volumes/list. */
    id: string;
    /**
     * Where it is mounted: an absolute path of at most 255 characters, with no `..`, outside the system's own
     * directories (/proc, /sys, /dev, /run, /etc, /usr, /bin, /sbin, /lib, /lib64, /boot, /var, /tmp) and not `/`. No two
     * volumes at the same place or one inside the other. Default /mnt/volumes/<id>.
     */
    mount_path?: string;
    /**
     * Default true: a volume with no filesystem, partition table or other signature is formatted (its data is gone),
     * one with a signature is mounted as it is. False: a volume with none fails the create instead.
     */
    format?: boolean;
}

/** A public name of a sandbox: its id (for removePublicName), the name, the port it reaches. */
export interface PublicName {
    id: string;
    domain: string;
    port: number;
    url: string;
}

/** A sandbox as /v1/sandboxes answers it. */
export interface Sandbox {
    id: string;
    name: string | null;
    template: string;
    /** "running" once it can run commands; other values come from the sandbox service (a sandbox being made, paused, ended). */
    status: string;
    created_at: string | null;
    /**
     * When it is deleted by itself, unless it is extended. null: no end (made or extended with `timeout_s: 0`): it runs
     * until it is deleted, or until a spend cap or a suspended account ends it.
     */
    expires_at: string | null;
    /**
     * Its size now, which is what it is billed at: its template's, or what its create asked for, and a resize changes
     * vcpus and memory_mb. A field the API does not report is left out (an API from before 21 Nov 2026 reports none).
     */
    vcpus?: number;
    memory_mb?: number;
    disk_gb?: number;
    /** The private network it was created on (create's `network_id`), when it was. */
    network_id?: string;
    ip_address?: string;
    /** Made with `public: true`: it can have public names. */
    public?: true;
    /** The address inside redu its names forward to, once it has a name. Not reachable from the internet. */
    public_address?: string;
    /** Its public names, on a public sandbox. */
    dns?: PublicName[];
    /**
     * What the sandbox has cost so far, in GBP. Needs the redu API version that adds spend caps (19 Nov
     * 2026); absent before it.
     */
    spend?: number;
    /** The sandbox's own spend cap in GBP, when it was made with one (same API version as `spend`). */
    max_spend?: number | null;
    /**
     * When the usage `spend` is computed from was read (ISO 8601), or null before the first read (same API version as
     * `spend`). redu reads usage about every minute, and the sandbox service reports it at its own interval, so `spend`
     * can trail what the sandbox has cost: compare this time before relying on `spend` against `max_spend`.
     */
    spend_updated_at?: string | null;
    /**
     * The latest it can live, however often it is extended: the account's longest life after it was created
     * (`max_lifetime_s` in limits(); 30 days for an account with no card, and for the free sandbox whatever the account).
     * null: no latest end (a sandbox with no end, or an account whose sandboxes have no longest life). Needs the redu API
     * version that adds extend; absent before it.
     */
    max_expires_at?: string | null;
    /** The snapshot it was created from (create with `snapshot`), when it was. Needs the API version with snapshots. */
    from_snapshot?: string;
    /** The sandbox it is a copy of (fork), when it is one. Needs the API version with fork. */
    forked_from?: string;
    /**
     * What it may connect out to: its rules, the default action, and when they were set. A sandbox created without
     * rules reads `{ default_action: "allow", rules: [], updated_at: null }`. Needs the API version with egress rules;
     * absent before it.
     */
    egress?: SandboxEgress;
    /** The volumes attached to it (create's `volumes`), when it has any. Needs the API version of 21 Nov 2026. */
    volumes?: SandboxVolume[];
    /**
     * The sizes a resize of it may ask, when the platform reports its own range. Absent: the platform reports nothing
     * (as the API answers today), and the general bounds of resize apply. null: the platform reports that this
     * sandbox cannot be resized. Needs the API version of 21 Nov 2026.
     */
    resize_range?: SandboxResizeRange | null;
    /**
     * Seconds without activity before it is paused by itself (create's `idle_pause_s`; 0 never pauses it), as the
     * sandbox service reports it. Absent when it reports none.
     */
    idle_pause_s?: number;
    /** Its secrets bound to hosts: each one's name and hosts, never a value. Absent when the platform says nothing of secrets. */
    secrets?: SecretView[];
    /**
     * The account's free sandbox (create's `free`): never charged, its hours limited each month. It never has no end,
     * lives at most 30 days after its create, and keeps its size. Absent on any other.
     */
    free?: true;
    /**
     * Its direct command endpoint (direct commands, 2 Dec 2026): a sandbox created on a network of your own may take
     * commands straight from your other sandboxes there, at `address` with `token` as its bearer, instead of through
     * the API. Only in its create's answer (never in a read, nor in a replay of an Idempotency-Key), and only to an API
     * key that may run commands (sandbox:exec or sandbox:*), never to a signed-in session. Its `token` is a credential:
     * this client keeps it in memory for exec() (the Redu option `direct`), never logs it and never sends it to the API,
     * and leaves it on the sandbox as a property that is not enumerable (JSON.stringify, a spread and console.log leave
     * it out).
     */
    direct?: SandboxDirect;
    /**
     * A create's FIRST COMMAND (create's `exec`), when it ran to its end: its result, the ExecResult exec() resolves
     * with (exit_code, signal, stdout, stderr and the rest; a non-zero exit_code is a result, as with exec()). Only on
     * the sandbox create() answers, or a create's request read. Absent when no command was asked, and when it did not
     * run or its result is not known: then `execError` says so. Needs the API of 3 Dec 2026.
     */
    exec?: ExecResult;
    /**
     * A create's first command that did not run, or whose result is not known: the RedusError exec() would throw for it,
     * EXPOSED here instead of thrown, because the sandbox WAS made (a thrown create would lose it). `code`, `message`
     * and `hint` are redu's; `ran` says whether running the command again is safe, as on exec()'s errors:
     *   - "no" (exec_not_started, sandbox_not_running, sandbox_busy, denied_by_sandbox_rules): nothing ran; run it with
     *     exec(sandbox.id, ...) once the hint's reason is gone;
     *   - "yes" (exec_result_lost): it ran and its result was lost: check its effects before running it again;
     *   - "unknown" (exec_outcome_unknown, any other code, or an answer that says nothing of it): it may have run, or may
     *     still be running: check its effects first.
     * `status` is the create's own (201), `method` and `path` the create's; it carries no `idempotencyKey` (an exec()
     * key would not find the create's command). Never create the sandbox again for its command: that makes a second
     * one. Absent when the command ran to its end (`exec`), or none was asked.
     */
    execError?: RedusError;
}

/** A sandbox's direct command endpoint (Sandbox.direct). */
export interface SandboxDirect {
    /** "<IPv4>:<port>" on the sandbox's private network. */
    address: string;
    /** A credential: the bearer token of the sandbox's own command endpoint. */
    token: string;
    /**
     * What the token may do, when it may do more than run commands: "exec" and "pause" or "resume" or both (an API key
     * with sandbox:pause or sandbox:resume). Absent: commands only. pause() and resume() then go to the endpoint first.
     */
    ops?: Array<"exec" | "pause" | "resume">;
}

/** What an egress rule, or the default, does with a connection: "allow" or "deny". */
export type EgressAction = "allow" | "deny";

/** A TCP port of an egress rule: a number 1 to 65535, or a range such as "8000-8999". */
export type EgressPort = number | string;

/**
 * One egress rule (strict): an action, and what it matches. Host names, or
 * IPv4 networks (never both in one rule: write two rules), either with ports or not, or ports alone.
 *  - hosts: exact names ("pypi.org"), or "*.example.com" for every name under it (not example.com itself). A host rule
 *    matches the name a TLS or HTTP connection carries.
 *  - cidrs: IPv4 addresses or networks ("203.0.113.7", "198.51.100.0/24"). Sandboxes have no IPv6.
 *  - ports: numbers or ranges ("8000-8999").
 * At most 32 rules, 256 host names and 128 address ranges in all, and 32 ports per rule (the server checks these).
 */
export type EgressRule =
    | { action: EgressAction; hosts: string[]; cidrs?: undefined; ports?: EgressPort[] }
    | { action: EgressAction; cidrs: string[]; hosts?: undefined; ports?: EgressPort[] }
    | { action: EgressAction; ports: EgressPort[]; hosts?: undefined; cidrs?: undefined };

/**
 * What a sandbox may connect out to (POST /v1/sandboxes `egress`): its rules, tried in order with
 * the first match deciding, and `default_action` for a connection no rule matches. Left out of a create, everything is
 * allowed.
 */
export interface EgressPolicy {
    default_action: EgressAction;
    /** Default: none, so `default_action` decides every connection. */
    rules?: EgressRule[];
}

/**
 * A sandbox's egress rules as every read answers them: the names lowercased, the networks
 * canonical, a single port as a number, a range as "a-b".
 */
export interface SandboxEgress {
    default_action: EgressAction;
    rules: EgressRule[];
    /** When the rules were set (ISO 8601), or null: the sandbox has had no rules, so everything is allowed. */
    updated_at: string | null;
}

/** Why a connection was refused before any rule saw it: too many open at once, opened too fast, or a local address. */
export type EgressRefusal = "too_many_open" | "too_fast" | "local_address";

/** A connection the sandbox opened (a connection log event "connect"). */
export interface EgressConnectEvent {
    type: "connect";
    /** The log's own counter: an event after another has a larger seq. */
    seq: number;
    /** When it happened (ISO 8601, with milliseconds), or null. */
    at: string | null;
    /** The name it carried (TLS or HTTP), when the sandbox's name lookup knows it, else null. */
    host: string | null;
    /** A name it carried that the lookup did not know: shown, never matched by a rule. */
    claimed_host: string | null;
    address: string | null;
    /** The address the sandbox asked for, when the name sent it to another of the name's addresses. */
    requested_address: string | null;
    port: number | null;
    protocol: "tls" | "http" | "tcp" | null;
}

/** A connection a rule denied: its connect's seq, and the rule's number (1 for the first) or "default". */
export interface EgressDeniedEvent {
    type: "denied";
    seq: number;
    at: string | null;
    connect_seq: number | null;
    rule: number | "default";
}

/** A connection that closed, with the bytes it sent and received. */
export interface EgressClosedEvent {
    type: "closed";
    seq: number;
    at: string | null;
    connect_seq: number | null;
    bytes_out: number | null;
    bytes_in: number | null;
    duration_ms: number | null;
}

/** A connection that failed. */
export interface EgressFailedEvent {
    type: "failed";
    seq: number;
    at: string | null;
    connect_seq: number | null;
}

/** Connections refused before any rule saw them, with how many of each reason so far. */
export interface EgressRefusedEvent {
    type: "refused";
    seq: number;
    at: string | null;
    reason: EgressRefusal;
    counts: Record<EgressRefusal, number>;
    address?: string;
    port?: number;
}

/** One entry of a sandbox's connection log (GET /v1/sandboxes/{id}/egress/log). */
export type EgressEvent = EgressConnectEvent | EgressDeniedEvent | EgressClosedEvent | EgressFailedEvent | EgressRefusedEvent;

/**
 * The answer to changeEgress: the sandbox, its rules as every read shows them from now
 * on, and how many of its open connections the new rules closed (null when the platform did not say).
 */
export interface EgressChanged {
    id: string;
    egress: SandboxEgress;
    connections_closed: number | null;
}

/** One page of a sandbox's connection log. */
export interface EgressLogPage {
    events: EgressEvent[];
    /** Ask again with since=next_since for what comes after. */
    next_since: number;
    /** More of the log may follow next_since. */
    more: boolean;
}

/** A snapshot's state: "creating" (being taken), "available" (sandboxes can start from it), "deleting" or "error". */
export type SnapshotStatus = "creating" | "available" | "deleting" | "error";

/**
 * A snapshot of a sandbox: its files, memory and running programs at one moment. It is
 * kept until it is deleted, also after the sandbox is gone, on the server the sandbox ran on: it is not a backup.
 */
export interface Snapshot {
    id: string;
    /** The name given when it was taken, or null. */
    name: string | null;
    /** The sandbox it was taken of. */
    sandbox_id: string;
    /** That sandbox's template: a sandbox created from the snapshot is recorded with it. */
    template: string;
    status: SnapshotStatus | (string & {});
    vcpus: number | null;
    memory_mb: number | null;
    disk_gb: number | null;
    /** Bytes it holds on its server: its memory, and the blocks of its disk it used. */
    size_bytes: number | null;
    created_at: string | null;
    /**
     * What it costs to keep: storage by its size, from when it is taken until it is deleted. Needs the API version of
     * the API of 21 Nov 2026.
     */
    price?: SnapshotPrice;
}

/** takeSnapshot's input (strict). */
export interface TakeSnapshotInput {
    /** 1 to 255 printable characters. */
    name?: string;
}

/**
 * POST /v1/sandboxes/{id}/fork (strict): the copy's own name, lifetime, env and
 * spend cap. Its template, size, public-ness and egress rules are the original's.
 */
export interface ForkSandboxInput {
    /** 1 to 255 printable characters. */
    name?: string;
    /**
     * How long the copy lives: 60 seconds up to the account's `max_lifetime_s` (limits()), 3600 by default. Never 0: a
     * copy gets no end by an extend with `timeout_s: 0` once it runs.
     */
    timeout_s?: number;
    /** The only env its commands get: the original's env is not copied. */
    env?: Record<string, string>;
    /** The copy's own spend cap in GBP (at least 0.10, at most 1000): the original's cap is not copied. */
    max_spend?: number;
    /** The copy's own idle pause, 0 to 86400 seconds (0 never pauses it); left out, the copy keeps the original's. */
    idle_pause_s?: number;
}

/**
 * POST /v1/sandboxes/{id}/extend's answer: the sandbox with its new end. Its `expires_at`
 * is null when it has no end.
 */
export interface ExtendedSandbox extends Sandbox {
    /** When it would have ended before this extend (null when it had no end, or the platform did not say). */
    previous_expires_at: string | null;
    /**
     * True when the account's longest life cut the ask (`max_lifetime_s` after its create; 30 days for an account with
     * no card, and for the free sandbox): it cannot live past max_expires_at. Never true for a sandbox with no end.
     */
    capped: boolean;
    /** False when it already lived longer than asked, or already had no end, so its end did not change. */
    extended: boolean;
}

/** A sandbox's vCPUs and memory: what a resize changes. */
export interface SandboxSize {
    vcpus: number;
    memory_mb: number;
}

/**
 * POST /v1/sandboxes/{id}/resize (strict): the size the running sandbox should
 * have, either field or both. A target, never a step, so asking again for the same size is safe.
 */
export interface ResizeInput {
    /** 1 to 4. */
    vcpus?: number;
    /** 128 to 8192 MB, within the range its template allows (memory moves in 2 MB steps: 400 resize_out_of_range). */
    memory_mb?: number;
}

/**
 * The answer to a resize: the sandbox at its new size, the size before and after, and what an
 * hour of it costs now. From then on it is billed at its new size.
 */
export interface ResizedSandbox extends Sandbox {
    resize: { from: SandboxSize; to: SandboxSize };
    price: SandboxPrice;
}

// -- the audit log -------------------------------------------------------------------------------------

/** Who wrote a record: the API, the network, a rule, the machine's own life, or the guest (from inside the sandbox). */
export type AuditSource = "api" | "net" | "rule" | "engine" | "guest";

/**
 * One record of a sandbox's own event log, as the sandbox service wrote it: passed through unchanged,
 * with its chain fields prev and h. trust "host": written by the host from what it saw; trust "guest": reported from
 * inside the sandbox, so a program with root there can stop or forge it.
 *
 * t_ns and mono_ns are nanoseconds past 2^53: JSON.parse rounds them here. Their exact digits are in the record's own
 * text (AuditLogPage.raw, AuditEntry.raw), which is also what verifyAuditChain checks.
 */
export interface AuditRecord {
    seq: number;
    /** The host's wall clock, in ns. */
    t_ns: number;
    /** The host's monotonic clock, in ns. */
    mono_ns: number;
    sandbox_id: string;
    source: AuditSource | (string & {});
    /** exec.request, exec.result, file.write, egress.connect, proc.exec, rule.deny, vm.paused, ... */
    kind: string;
    trust: "host" | "guest" | (string & {});
    data: Record<string, unknown>;
    /** The h of the record before it; 64 zeros for seq 1. */
    prev: string;
    /** The SHA-256 of this record without its h (verifyAuditChain). */
    h: string;
}

/**
 * Why a record is answered withheld: it names the platform's own software ("platform_detail"), its text is over
 * 250 KiB ("too_large"), or it holds a number JSON cannot write ("not_json").
 */
export type AuditWithheldReason = "platform_detail" | "too_large" | "not_json";

/**
 * A record redu answers withheld, in its place in the log: its seq, prev and h as
 * the service wrote them, so the order across it can be checked, though its own h cannot.
 */
export interface AuditWithheld {
    seq: number;
    /** When it was written, ISO with milliseconds. */
    at: string | null;
    kind: string | null;
    source: AuditSource | null;
    trust: "host" | "guest" | null;
    prev: string | null;
    h: string | null;
    withheld: AuditWithheldReason | (string & {});
    /** The size of its text, in bytes. */
    bytes: number;
}

/** An event of the audit log: a record, or a record withheld (it has `withheld`). */
export type AuditEvent = AuditRecord | AuditWithheld;

/** One page of a sandbox's audit log: GET /v1/sandboxes/{id}/audit's 200. */
export interface AuditLogPage {
    /** Oldest first, as JSON.parse reads them (t_ns and mono_ns rounded). */
    events: AuditEvent[];
    /** Each event's own text as redu answered it, in the same order: exact, and what verifyAuditChain checks. */
    raw: string[];
    /** Ask again with since=next_since for what comes after. */
    next_since: number;
    /** More of the log may follow next_since. */
    more: boolean;
}

/** One event of auditEvents: the event, and its own text as redu answered it. */
export interface AuditEntry {
    event: AuditEvent;
    raw: string;
}

/** A change of a sandbox's state. */
export type SandboxStateAction = "pause" | "resume" | "suspend";

/**
 * POST /v1/sandboxes/{id}/pause, /resume or /suspend's answer (SandboxStateResult).
 *  - paused: its CPUs stop and it keeps its memory; runs no commands.
 *  - suspended: its memory and disk are saved to disk and its memory freed; its next command or a resume brings it
 *    back.
 *  - running: it runs again (a resume).
 * A paused or suspended sandbox costs storage only: its memory at the storage rate, never CPU or memory by the hour
 * (SandboxPrice.paused_or_suspended_per_hour). It is still deleted at its expires_at and still counts against the
 * account's limits.
 */
export interface SandboxStateResult {
    id: string;
    action: SandboxStateAction;
    status: "running" | "paused" | "suspended";
    /** It was in that state already: nothing changed. */
    already?: true;
    /** A resume of a suspended sandbox: it came back from disk. */
    from?: "disk";
    /** When it is deleted by itself; null: no end. On a direct pause or resume: as this client last saw it. */
    expires_at: string | null;
    /** "direct": done at the sandbox's own endpoint, straight from this client (not through the API). */
    via?: "direct";
}

/**
 * POST /v1/sandboxes (strict: an unknown field is a 400): from a template, or
 * from a snapshot of yours (exactly one of the two).
 */
export type CreateSandboxInput = CreateFromTemplateInput | CreateFromSnapshotInput;

/** A create from a template. */
export interface CreateFromTemplateInput extends CreateSandboxOptions {
    /** A template's name or id from GET /v1/sandboxes/templates. */
    template: string;
    snapshot?: undefined;
    /**
     * Its vCPUs, 1 to 4; left out, the template's own. A vCPU count or memory size other than the template's is made on
     * the slower path (seconds rather than a fraction of one). 400 size_unsupported when the template cannot be made at
     * that size; 409 quota_exceeded when your sandbox limits cannot hold it now.
     */
    vcpus?: number;
    /** Its memory in MiB: one of 1024, 2048, 4096 or 8192; left out, the template's own. */
    memory_mb?: number;
    /** At least this much disk, 1 to 10 GB: a template with more keeps its own. A larger disk alone is not the slower path. */
    disk_gb?: number;
    /**
     * One or two of your volumes (SANDBOX_VOLUMES_MAX), attached and mounted at create; the create takes the slower path
     * (seconds). A sandbox with volumes cannot be snapshotted, forked or suspended (409 sandbox_has_volumes: pause it).
     * An API key needs volume:attach or volume:* beside its sandbox scope (403 insufficient_scope). 404 volume_not_found,
     * 409 volume_in_use, 409 volume_not_available, 400 volume_unsupported, 400 too_many_volumes, 409 volumes_unavailable,
     * 502 volume_attach_failed (no sandbox is made, the volumes stay available). Needs the API version of 21 Nov 2026.
     */
    volumes?: VolumeInput[];
}

/**
 * A create from a snapshot of yours: the sandbox starts with the snapshot's files, memory and running programs, at its
 * size, on the server that keeps it, and is recorded with the snapshot's template. The snapshot must be available (409
 * snapshot_unavailable otherwise). Needs the redu API version with snapshots.
 */
export interface CreateFromSnapshotInput extends CreateSandboxOptions {
    /** A snapshot id from listSnapshots() or takeSnapshot(). */
    snapshot: string;
    template?: undefined;
    /** A sandbox made from a snapshot has the snapshot's size: no vcpus, memory_mb or disk_gb. */
    vcpus?: undefined;
    memory_mb?: undefined;
    disk_gb?: undefined;
    /** A sandbox made from a snapshot cannot be given volumes at its create. */
    volumes?: undefined;
}

/** What a create takes besides its template or snapshot. */
export interface CreateSandboxOptions {
    /** 1 to 255 printable characters. */
    name?: string;
    /**
     * How long it lives before it is deleted by itself, in seconds: 60 up to the account's `max_lifetime_s` (limits():
     * 2592000, 30 days, for an account with no card; up to 31536000, 365 days), 3600 by default; extend keeps it longer.
     *
     * 0: NO END, where limits() answers `no_end: true` (an account with a card), never with volumes, and never for the
     * free sandbox (`free`), which lives at most 30 days after its create. It then runs until it is deleted, or until its
     * `max_spend`, its API key's monthly cap or a suspended account ends it, and every read shows `expires_at: null`. It
     * is billed by use as any sandbox. 403 no_end_needs_card for an account with no card; 403 free_sandbox_options for
     * the free sandbox; a 400 validation_error on timeout_s that says why where no end is not offered, with volumes, or
     * above the account's longest life; 503 no_end_unavailable when no end cannot be given right now (no sandbox is
     * kept). An API from before no end refuses 0 (400 validation_error). This client sends the value as given and leaves
     * every check to redu.
     */
    timeout_s?: number;
    /** Up to 64 variables, 32 KiB in all; names are letters, digits and _, not starting with a digit. */
    env?: Record<string, string>;
    /** On the account's own network, so that it can have public names (addPublicName). Not with network_id. */
    public?: boolean;
    /**
     * One of your private networks (GET /v1/private_networks), so it reaches your machines there; all its traffic
     * leaves through that network. It gets a security group of its own that lets nothing in, and is not public (no
     * public names, no terminal: 409 sandbox_not_public). Not with `public: true`. 404 network_not_found, 409
     * network_unusable (no IPv4 subnet), 409 security_group_quota_exceeded. Needs the API version of 21 Nov 2026.
     */
    network_id?: string;
    /**
     * A spend cap for this sandbox in GBP (at least 0.10, at most 1000): when what it has cost reaches it, the sandbox is
     * deleted, and nothing is charged above it. It can keep running past the cap for up to one usage interval of the
     * sandbox service plus a minute before it is deleted; that run is not charged. Needs the redu API version that adds
     * spend caps; an API without it refuses the field (400 validation_error, as createSandboxSchema is strict).
     */
    max_spend?: number;
    /**
     * What it may connect out to (TCP): rules tried in order, the first match deciding, and `default_action` for the
     * rest. Left out, everything is allowed. Needs the redu API version with egress rules; an API without it refuses the
     * field (400 validation_error).
     */
    egress?: EgressPolicy;
    /**
     * Seconds without activity (no command, file transfer or connection) before the sandbox is paused by itself, 0 to
     * 86400; 0 never pauses it. A paused sandbox costs storage only (its memory at the storage rate, never CPU or
     * memory by the hour), and resumes on its next command.
     */
    idle_pause_s?: number;
    /**
     * Secrets bound to hosts: up to 16, each an env variable name, a value and the hosts it may be sent to. The sandbox
     * sees a placeholder in that variable, and the platform puts the real value into requests to those hosts only, so
     * code in the sandbox never reads it. A value is never shown back by redu, and never echoed by this client. It lives
     * in the sandbox's own memory; to keep the sandbox through the platform's maintenance (an update or a planned
     * restart), it is written into the sandbox's saved state on the server it runs on, readable by the platform only, and
     * removed when the sandbox is brought back. A name may not also be in `env`.
     */
    secrets?: SecretInput[];
    /**
     * true asks for the account's FREE sandbox: 1 vCPU and 1 GB of memory (1024 MB) from a template, with its template's
     * disk, never charged, 50 hours a calendar month (UTC: running and paused time count, suspended time does not), one
     * at a time. false asks for a paid sandbox. Left out (the default, and then not sent): an account with no card asks
     * for its free sandbox, any other for a paid one. It NEVER has no end, and lives at most 30 days after its create,
     * extends included, whatever the account (limits() `free_sandbox.max_lifetime_s`).
     *
     * The platform makes the free sandbox only for requests that come through the redu MCP: from this client a free
     * create is refused 403 free_sandbox_mcp_only once nothing else refuses it first: the account's free tier (403
     * free_sandbox_unavailable when the account's setup is not complete), or 403 free_sandbox_options for what it does
     * not take (a snapshot, another size, disk_gb, public, network_id, volumes, max_spend, or timeout_s 0). Through the MCP
     * it can also be refused 403 free_sandbox_exists (one at a time: delete it to make another), 409 free_sandbox_creating
     * (another free create is under way), 402 free_sandbox_hours_used (the month's hours are used: a new one from the
     * 1st, UTC), or a 400 validation_error on timeout_s above 30 days. Once made it is used here as any sandbox, and what
     * runs it again or keeps it (resume, extend, setLifecycle, setSecrets, addSshKey, openSsh) answers 402
     * free_sandbox_hours_used once the month's hours are used. It keeps its size (resize: 403 free_sandbox_size) and
     * takes no max_spend (setLifecycle: 403 free_sandbox_options); an extend of it with 0 is 403 free_sandbox_options, and
     * a timeout_s above 2592000 for it, at an extend or setLifecycle, a 400 validation_error on timeout_s. limits() shows
     * its hours (`free_sandbox`). An API from before it refuses the field (400 validation_error).
     */
    free?: boolean;
    /**
     * The sandbox's FIRST COMMAND, run once it is made, in the same call: the body and rules of exec() (exactly one of
     * argv and command; env, cwd, stdin, timeout_ms 1000 to 30000). The sandbox create() answers then carries what
     * became of it: `exec`, its result as exec() resolves with it, or `execError`, the error exec() would throw, given
     * instead of thrown since the sandbox was made (see Sandbox.execError). A command that did not run never fails the
     * create, and this client never runs it again by itself. An API key needs sandbox:exec or sandbox:* beside its create
     * scope: 403 insufficient_scope otherwise, and nothing is made. A create answered 202 runs it once the sandbox is
     * made, and the request's read carries it. The whole create body is at most 100 KB: send a larger command with
     * exec(). Needs the API of 3 Dec 2026; an API from before refuses the field (400 validation_error).
     */
    exec?: ExecInput;
}

/** POST /v1/sandboxes/:id/exec: exactly one of argv and command. */
export interface ExecInput {
    /** A program and its arguments, passed unchanged: 1 to 64 items, argv[0] not empty. */
    argv?: string[];
    /** A command line, run by /bin/sh -c: up to 16384 characters. */
    command?: string;
    env?: Record<string, string>;
    cwd?: string;
    /** At most 64 KiB. */
    stdin?: string;
    /** 1000 to 30000 ms, 30000 by default. A command never runs longer: start long work in the background. */
    timeout_ms?: number;
}

/** One command's end. stdout and stderr are cut at 64 KiB each. */
export interface ExecResult {
    exit_code: number | null;
    signal: number | null;
    stdout: string;
    stderr: string;
    stdout_truncated: boolean;
    stderr_truncated: boolean;
    /** In milliseconds; it can carry a fraction. */
    duration_ms: number | null;
    /** The command resumed the sandbox from suspend before it ran. */
    resumed?: true;
}

/** POST /v1/sandboxes/:id/dns. */
export interface PublicNameInput {
    /** 1 to 65535: the port in the sandbox the name forwards plain HTTP (and WebSockets) to. */
    port: number;
    /** A domain you verified for your account. Without it a name is generated under redu.cloud. */
    domain?: string;
}

/**
 * The 202 of a request with no answer within redu's wait (about 40 s). For a create, a
 * delete, or a public name's add or removal, `workflow_id` is read at GET /v1/sandboxes/requests/{workflow_id}.
 */
export interface PendingRequest {
    status: "pending";
    workflow_id: string;
    message: string;
}

/**
 * What a request that answered 202 is, read from its workflow id. A terminal's open
 * and its close share one id per sandbox ("terminal"), and so do a sandbox's pause, suspend and resume ("state"). A
 * snapshot's take has one id per sandbox too ("take_snapshot": the sandbox's latest take), and so have a resize
 * ("resize": the sandbox's latest resize) and a change of its egress rules ("change_egress": the latest change).
 */
export type RequestKind =
    | "create" | "delete" | "add_public_name" | "remove_public_name" | "terminal" | "extend" | "state"
    | "fork" | "take_snapshot" | "delete_snapshot" | "resize" | "change_egress"
    /** One change of a sandbox's lifecycle at a time (sandbox-lifecycle-{id}): the latest change. */
    | "lifecycle"
    /** One change of a sandbox's secrets at a time (sandbox-secrets-{id}). */
    | "secrets"
    /** A change of a sandbox's SSH keys (sandbox-ssh-keys-{id}), or a removal of every key (sandbox-ssh-revoke-{id}). */
    | "ssh_keys"
    /** A template build's start (sandbox-template-build-{uuid}). */
    | "template_build"
    /** A template's delete (sandbox-template-delete-{template_id}-{uuid}). */
    | "delete_template";

/**
 * A sandbox's web terminal: a root shell in the browser at `url`, behind HTTP basic auth with `username` and
 * `password`. Anyone with the url and the password has the shell.
 */
export interface Terminal {
    /** "web": this is the web terminal (an answer from before the field may leave it out). */
    kind?: "web";
    /** The id of the terminal's public name (port 7681). closeTerminal removes it. */
    dns_id: string;
    domain: string;
    port: number;
    url: string;
    username: string;
    /**
     * Answered once, by the open, and kept nowhere by redu. Open the terminal again for a new one (the old one stops
     * working, the url stays). Absent from a request's end read with getRequest, which never carries it.
     */
    password?: string;
    /** redu's sentence about the terminal. */
    note?: string;
}

/** The 202 of a terminal's open: the request's id, and the username and password, answered here and only here. */
export interface PendingTerminal extends PendingRequest {
    kind?: "web";
    username: string;
    password: string;
    note?: string;
}

/** What DELETE /v1/sandboxes/{id}/terminal found. */
export interface TerminalClosed {
    id: string;
    /**
     * "stopped": a running terminal was stopped. "none": none was running. "not_stopped": it could not be stopped (the
     * sandbox is paused, suspended or not running, or the stop failed): its name is removed, but it may run again with
     * its old password once the sandbox runs (close it again then, or delete the sandbox).
     */
    terminal: "stopped" | "none" | "not_stopped";
    stopped: boolean;
    /** The public name removed, or null when it had none. */
    dns_id: string | null;
    note: string;
    hint?: string;
    /**
     * The terminals opened through the platform (kind "websocket"): "ended" when the close ended them (how many in
     * platform_terminals_ended; a token handed out before no longer opens one), "not_closed" when it could not (they end
     * when their connection closes, after their idle_timeout_s, or when the sandbox is deleted). Absent from an API from
     * before them.
     */
    platform_terminals?: "ended" | "not_closed";
    platform_terminals_ended?: number;
    platform_terminals_note?: string;
}

/** A part of a file read from a sandbox (GET /v1/sandboxes/{id}/files with a Range). */
export interface FileRange {
    /** The bytes, at most 8 MiB per answer. */
    data: Uint8Array;
    /** The offset of the first byte. */
    offset: number;
    /** The offset after the last byte: where the next part starts. */
    next: number;
    /** The file's size, or null when the sandbox does not know it yet (a file that is still growing, a /proc file). */
    size: number | null;
}

/** PUT /v1/sandboxes/{id}/files's answer: the path and how many bytes were written. */
export interface WrittenFile {
    path: string;
    bytes: number;
}

/** POST /v1/sandboxes/{id}/commands: a command started in the background. Exactly one of argv and command. */
export interface CommandInput {
    /** A program and its arguments, passed unchanged. */
    argv?: string[];
    /** A command line, run by /bin/sh -c. */
    command?: string;
    env?: Record<string, string>;
    cwd?: string;
    /** Sent to its standard input, at most 64 KiB. */
    stdin?: string;
    /** It is stopped after this long: at most 3600000 ms (an hour), which is the default. */
    timeout_ms?: number;
}

/** A background command's state: "running", "exited" (exit_code, or signal when a signal ended it) or "lost". */
export type CommandStatus = "running" | "exited" | "lost";

/** A background command, as /v1/sandboxes/{id}/commands answers it. */
export interface Command {
    id: string;
    status: CommandStatus | (string & {});
    /** Its command line, as it runs. */
    cmdline: string;
    /** Its process id in the sandbox, once known. */
    pid: number | null;
    exit_code: number | null;
    signal: number | null;
    /** How it was lost (status "lost"): its connection to the sandbox ended without an exit. */
    error: string | null;
    started_at: string | null;
    ended_at: string | null;
    /** In milliseconds; it can carry a fraction. */
    duration_ms: number | null;
    /** How many bytes it has written to stdout and stderr so far (the sandbox keeps the last 1 MiB of each). */
    stdout_bytes: number;
    stderr_bytes: number;
}

/** A command started in the background, with the Idempotency-Key it started under and how many requests it took. */
export type StartedCommand = Command & { idempotency_key: string; attempts: number };

/** GET /v1/sandboxes/{id}/commands/{command_id}: the command and its output from the offsets asked for. */
export interface CommandOutput {
    command: Command;
    /** Text from stdout_offset to stdout_next (a UTF-8 character is never cut between two answers). */
    stdout: string;
    stderr: string;
    /** The offset this answer's stdout starts at. */
    stdout_offset: number;
    /** The offset to ask from next. */
    stdout_next: number;
    /** Bytes dropped before the offset asked for: only the last 1 MiB of each stream is kept. */
    stdout_lost: number;
    /** More is ready past stdout_next: ask again at once. */
    stdout_more: boolean;
    stderr_offset: number;
    stderr_next: number;
    stderr_lost: number;
    stderr_more: boolean;
}

/** The signals stopCommand sends (TERM by default). */
export type CommandSignal = "TERM" | "KILL" | "INT" | "HUP" | "QUIT" | "USR1" | "USR2";

/** waitForCommand's answer: the command once it has ended, and all of its output read while following it. */
export interface CommandEnd {
    command: Command;
    stdout: string;
    stderr: string;
    /** Bytes of each stream dropped before they were read (only the last 1 MiB of each is kept). */
    stdout_lost: number;
    stderr_lost: number;
}

/** GET /v1/capabilities, the part this client reads: whether sandboxes are on for the caller. */
export interface SandboxesCapability {
    enabled: boolean;
    routes?: string[];
    [key: string]: unknown;
}

// -- a sandbox's lifecycle (GET and PUT /v1/sandboxes/{id}/lifecycle) ---------------------------------------------------

/** An API key's monthly sandbox spend cap and what its sandboxes and snapshots have cost this month, in GBP. */
export interface KeySpendCap {
    cap: number;
    spent: number;
}

/**
 * GET /v1/sandboxes/{id}/lifecycle: what puts the sandbox to sleep and what ends it, in one place.
 */
export interface SandboxLifecycle {
    id: string;
    status: string;
    /** Seconds without activity before it is paused by itself, or null when none was set. 0 never pauses it. */
    idle_pause_s: number | null;
    /** Whether setLifecycle can change its idle pause on this platform now. */
    idle_pause_changeable: boolean;
    created_at: string | null;
    /** When it is deleted by itself, unless it is extended. null: no end. */
    expires_at: string | null;
    /**
     * The latest it can live, however often it is extended: the account's longest life after it was created (30 days
     * for an account with no card, and for the free sandbox). null: no latest end (a sandbox with no end, or no longest
     * life for the account).
     */
    max_expires_at: string | null;
    /** What it has cost so far, in GBP. */
    spend: number;
    /** Its own spend cap in GBP, or null when it has none. */
    max_spend: number | null;
    spend_updated_at: string | null;
    /** The monthly cap of the API key that made it, when it has one. */
    key_spend_cap: KeySpendCap | null;
}

/**
 * PUT /v1/sandboxes/{id}/lifecycle (strict): at least one field. A field left out
 * stays as it is.
 */
export interface LifecycleInput {
    /**
     * It then lives this many seconds from now, as extend does: never less than it already would. 60 up to the
     * account's `max_lifetime_s` (limits()), and at most 2592000 for the free sandbox, which lives at most 30 days after
     * its create; never 0 here: no end is asked of extend (`timeout_s: 0`).
     */
    timeout_s?: number;
    /**
     * A new spend cap in GBP (0.10 to 1000), above what it has cost so far; null removes the cap. The free sandbox costs
     * nothing and takes neither (403 free_sandbox_options).
     */
    max_spend?: number | null;
    /** A new idle pause, 0 to 86400 seconds; 0 never pauses it, and wakes a sandbox that is asleep for idleness. */
    idle_pause_s?: number;
}

/** What a lifecycle change did, each part only when it changed it. */
export interface LifecycleChanges {
    idle_pause_s?: { from: number | null; to: number };
    max_spend?: { from: number | null; to: number | null };
    expires_at?: { from: string | null; to: string | null; capped: boolean; extended: boolean };
}

/** PUT /v1/sandboxes/{id}/lifecycle's answer: the lifecycle after the change, and what the change did. */
export interface LifecycleChanged extends SandboxLifecycle {
    changed: LifecycleChanges;
    /**
     * true: the change was made but the read of the sandbox just after it failed, so this view is the platform's record
     * (getLifecycle again for the live one).
     */
    as_recorded?: true;
}

// -- the account's limits (GET /v1/sandboxes/limits) -----------------------------------------------------------------

export interface SandboxResourceCounts {
    sandboxes: number;
    vcpus: number;
    memory_mb: number;
    disk_gb: number;
}

/** GET /v1/sandboxes/limits: the account's sandbox limits and what counts against them now. */
export interface SandboxLimits {
    limits: SandboxResourceCounts;
    used: SandboxResourceCounts;
    /** limits less used, never below 0. */
    available: SandboxResourceCounts;
    /** The counted sandboxes by state: starting is a sandbox being made. */
    by_status: { starting: number; running: number; paused: number; suspended: number };
    snapshots: { limit: number; used: number };
    /** What counts against the limits, in redu's words. */
    counted: string;
    /** How to have them raised, in redu's words. */
    raise: string;
    /**
     * Whether this account may ask for a sandbox with no end now (`timeout_s: 0` at create or extend): true where the
     * platform offers it and the account has a card. Absent from an API from before no end.
     */
    no_end?: boolean;
    /**
     * The largest `timeout_s` above 0 this account may give, in seconds (2592000, 30 days, for an account with no card;
     * up to 31536000, 365 days); while `no_end` is false also the longest a sandbox lives after its start, extends
     * included. Absent from an API from before it.
     */
    max_lifetime_s?: number;
    /**
     * The account's free sandbox: whether it can have it now, its hours this month and its own longest life. Absent when
     * redu says nothing of it (an API from before it, or a read of it that failed).
     */
    free_sandbox?: FreeSandboxLimits;
}

/**
 * GET /v1/sandboxes/limits `free_sandbox`: the account's free sandbox and its hours this calendar month (UTC).
 * Every field is optional: one redu does not answer is absent, and nothing here
 * depends on any of them.
 */
export interface FreeSandboxLimits {
    /** Whether the account can have its free sandbox now; false: `reason` says why. */
    available?: boolean;
    /** Why it cannot have it now (null: it can), as redu answers a refusal: its code, message and hint. */
    reason?: { code: string; message: string; hint?: string } | null;
    /** Its size: 1 vCPU and 1024 MB. */
    size?: { vcpus: number; memory_mb: number };
    /** 50: the hours a calendar month. */
    hours_per_month?: number;
    /** Hours counted this month (running and paused time; suspended time does not count). */
    hours_used?: number;
    hours_left?: number;
    /** The month counted, YYYY-MM (UTC). */
    month?: string;
    /** When the hours count again from 0: the 1st of the next month, UTC (ISO 8601). */
    resets_at?: string;
    /** The live free sandbox's id, or null. */
    sandbox_id?: string | null;
    /** What counts toward the hours, and what happens at the limit, in redu's words. */
    counted?: string;
    at_limit?: string;
    /**
     * The longest it lives after its create, extends included, in seconds: 2592000 (30 days). It never has no end,
     * whatever `no_end` says of the account's other sandboxes.
     */
    max_lifetime_s?: number;
}

// -- ended sandboxes (GET /v1/sandboxes?state=ended, GET /v1/sandboxes/{id}?state=ended) --------------------------------

/**
 * Why an ended sandbox ended, as far as redu's record tells; null when no reason was recorded.
 *  - deleted: it was deleted;
 *  - expired: it reached its expires_at;
 *  - max_spend, key_spend_cap: its own spend cap ended it, or the monthly cap of the API key that created it;
 *  - lost: a sandbox with no end that a hardware failure ended; the platform deleted it.
 */
export type SandboxEndReason = "deleted" | "expired" | "max_spend" | "key_spend_cap" | "lost";

/** A sandbox that ended in the last 7 days, from redu's own record. */
export interface EndedSandbox {
    id: string;
    name: string | null;
    template: string;
    status: "ended";
    vcpus: number | null;
    memory_mb: number | null;
    disk_gb: number | null;
    created_at: string | null;
    ended_at: string | null;
    end_reason: SandboxEndReason | (string & {}) | null;
    /** What it cost in all, in GBP. */
    spend: number;
    max_spend: number | null;
    /** Until when it can be read here: 7 days after it ended. */
    readable_until: string | null;
    from_snapshot?: string;
    forked_from?: string;
    network_id?: string;
}

/** One page of ended sandboxes, newest end first. `next_cursor` asks for the next page; null on the last one. */
export interface EndedSandboxPage {
    sandboxes: EndedSandbox[];
    next_cursor: string | null;
}

// -- templates built from container images --------------------------------------------------------------------------

/** A template build's status: under way (queued to registering), or ended (done or failed). */
export type TemplateBuildStatus = "queued" | "pulling" | "unpacking" | "building" | "uploading" | "registering" | "done" | "failed";

/** The credentials of a private image's registry, used for one build and kept nowhere. */
export interface RegistryAuth {
    username: string;
    /** A password, or an access token where the registry takes one. */
    password: string;
}

/** POST /v1/sandboxes/templates/builds (strict). */
export interface TemplateBuildInput {
    /** The template's name: 1 to 100 letters, digits, '.', '_' and '-', starting with a letter or a digit. */
    name: string;
    /**
     * The container image: [registry/]repository[:tag][@sha256:digest], Docker Hub when no registry is named, such as
     * python:3.12 or ghcr.io/owner/app:1.0. Never credentials in it: they go in registry_auth.
     */
    image: string;
    /** Its sandboxes' default vCPUs, 1 to 4. */
    vcpus?: number;
    /** Its sandboxes' default memory in MiB: one of 1024, 2048, 4096 or 8192 (1024 when left out). */
    memory_mb?: number;
    /** Its sandboxes' default disk, 1 to 10 GB; it must hold what the image unpacks to. */
    disk_gb?: number;
    /** For a private image only: used for this one build, never stored, logged or answered, never echoed by this client. */
    registry_auth?: RegistryAuth;
}

/** A template build as redu answers it. */
export interface TemplateBuild {
    id: string;
    name: string;
    image: string;
    status: TemplateBuildStatus | (string & {});
    /** The template it made, once it is done: create a sandbox with `template: template_id`. */
    template_id: string | null;
    digest: string | null;
    /** Why it failed, when it did. */
    error: string | null;
    /** The size of the template it made: what it is billed for while it is kept. */
    size_bytes: number | null;
    vcpus: number | null;
    memory_mb: number | null;
    disk_gb: number | null;
    cancel_requested: boolean;
    created_at: string | null;
    started_at: string | null;
    finished_at: string | null;
    /** What a month of keeping its template costs: a built template is billed as a snapshot is, until it is deleted. */
    price: SnapshotPrice;
    /** Its log, on getTemplateBuild only. */
    log?: string;
}

/**
 * What cancelTemplateBuild did: "forgotten" (a build that had ended is no longer listed; the template it made stays),
 * "cancelling" (a running build stops at its next step and then reads failed), "finishing" (too late to stop: it is
 * registering its template), or "pending" (redu had no answer within its wait: cancel it again in a moment).
 */
export interface TemplateBuildCancel {
    id: string;
    status: "forgotten" | "cancelling" | "finishing" | "pending";
    message?: string;
    hint?: string;
    /** On "pending": the request's id (it is not read at /v1/sandboxes/requests: cancel again instead). */
    workflow_id?: string;
}

// -- secrets bound to hosts ----------------------------------------------------------------------------------------

/** One secret bound to hosts. */
export interface SecretInput {
    /** The env variable it is placed in: capitals, digits and _, not starting with a digit, at most 64. */
    name: string;
    /** 1 to 8192 printable ASCII characters. Never logged or echoed by this client. */
    value: string;
    /** 1 to 16 host names it may be sent to, such as api.anthropic.com: no wildcards, no addresses. */
    hosts: string[];
}

/** A secret as redu shows it: its name and hosts, never its value. */
export interface SecretView {
    name: string;
    hosts: string[];
}

/** PUT and DELETE /v1/sandboxes/{id}/secrets's answer: the secrets the sandbox has now. */
export interface SandboxSecrets {
    id: string;
    secrets: SecretView[];
}

// -- SSH ---------------------------------------------------------------------------------------------------------------

/** One authorized key of a sandbox (public data). */
export interface SshKey {
    type: string;
    /** Its SHA256 fingerprint, as ssh-keygen -lf prints it: removeSshKey takes it. */
    fingerprint: string;
    comment: string;
}

export interface SshHostKey {
    type: string;
    fingerprint: string;
    key: string;
}

/** How to connect to a sandbox over SSH through the platform. */
export interface SshConnect {
    user: "root";
    host_key_alias: string;
    /** The ssh command, with ssh_config's block in ~/.ssh/config. */
    ssh: string;
    /** An ssh_config block whose ProxyCommand opens a new session for each connection. */
    ssh_config: string;
    note: string;
}

/** GET /v1/sandboxes/{id}/ssh, and a change of its keys: its SSH server, keys, host keys and how to connect. */
export interface SandboxSsh {
    id: string;
    server: "running" | "stopped";
    keys: SshKey[];
    host_keys: SshHostKey[];
    /** The known_hosts lines that pin its host keys, naming the sandbox's id. */
    known_hosts: string[];
    connect: SshConnect;
}

/** POST /v1/sandboxes/{id}/ssh and the websocket terminal: how long the session may sit idle, 60 to 3600 seconds. */
export interface SshSessionInput {
    idle_timeout_s?: number;
}

/**
 * A session through the platform's websocket: open `url` within 60 seconds, once, with
 * `token` as a bearer token or with `subprotocols`. The token is answered once: this client never logs it.
 */
export interface StreamSession {
    id: string;
    kind: "websocket";
    session_id: string;
    url: string;
    token: string;
    protocol: string;
    /** The websocket subprotocols to offer: the protocol, and one that carries the token. */
    subprotocols: string[];
    expires_at: string;
    idle_timeout_s: number;
    note?: string;
}

/** POST /v1/sandboxes/{id}/ssh: one SSH connection through the platform. */
export interface SshSession extends StreamSession {
    user: "root";
    host_key_alias: string;
    known_hosts: string[];
    /** A ready ssh command for this one connection (it needs websocat). */
    ssh: string;
}

// -- the terminal through the platform -----------------------------------------------------------------------------

/** POST /v1/sandboxes/{id}/terminal: the web terminal ignores them. */
export interface TerminalInput {
    /** 1 to 1000; 80 by default. */
    cols?: number;
    /** 1 to 1000; 24 by default. */
    rows?: number;
    /** 60 to 3600 seconds with no byte either way before it closes. */
    idle_timeout_s?: number;
}

/** A root shell over the platform's websocket: any live sandbox, private ones included. */
export type TerminalSession = StreamSession;

/** What openTerminal answers: a session through the platform's websocket, or the web terminal of a public sandbox. */
export type OpenedTerminal = TerminalSession | Terminal;
