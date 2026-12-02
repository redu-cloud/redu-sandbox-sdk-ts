/**
 * The one error this client throws for a refusal or a failure.
 *
 * redu answers every error of /v1 as `{ "error": { "code", "message", "hint"? } }`, so `code` is the stable thing to
 * branch on; `message` and `hint` are sentences for a person or an agent to read. A few answers come from in front of
 * that envelope and are not JSON (a signed-in session's refused token is a plain-text 403 "Access denied" from the auth
 * layer, a proxy's 502 or 504 is an HTML page): those get a code from their status, with the words the error envelope
 * gives a bare status (STATUS_CODE_NAMES below).
 */

/** Whether a command ran, as far as its answer says. Only set on errors of `sandboxes.exec`. */
export type Ran = "yes" | "no" | "unknown";

/** The codes this client itself gives an error that did not come from redu's envelope. */
export type ClientErrorCode =
    /** No HTTP answer at all: the connection failed, or the request was cut at `requestTimeoutMs`. */
    | "network_error"
    /**
     * A request that answered 202 (a create, a delete, a name's or a terminal's change, an extend, a pause, suspend or
     * resume, a fork, a snapshot's take or delete, a resize, a change of egress rules) was still running when the client
     * stopped waiting for it, or followCommand reached its timeoutMs.
     */
    | "wait_timeout"
    /** A read (templates, list, get, snapshots, the connection log, the audit log) kept answering "pending" after every retry. */
    | "still_pending"
    /** redu answered 2xx with a body this client does not recognise. */
    | "unexpected_answer";

/**
 * Codes redu answers on the sandbox routes, for autocompletion. Any other string can still arrive: redu adds codes, and
 * `code` is typed as a plain string so that a new one never breaks a caller.
 */
export type KnownErrorCode =
    | ClientErrorCode
    // The sandbox routes' own answers
    | "sandboxes_not_available" | "sandbox_not_found" | "template_not_found" | "template_unavailable" | "sandbox_not_running"
    | "sandbox_deleting" | "quota_exceeded" | "sandbox_busy" | "invalid_request" | "sandboxes_unavailable"
    | "exec_outcome_unknown" | "exec_not_started" | "exec_result_lost" | "sandbox_not_public" | "address_quota_exceeded"
    | "sandbox_ending" | "name_in_use" | "sandbox_request_failed"
    // Requests, keys and public names
    | "unauthorized" | "account_not_ready" | "sandbox_request_not_found" | "idempotency_key_reused" | "port_already_named"
    | "sandbox_dns_not_found" | "invalid_domain" | "domain_check_failed" | "DOMAIN_TAKEN" | "DOMAIN_UNVERIFIED"
    // Validation and body errors, and the gates in front of the routes (scopes, billing, rate limits)
    | "validation_error" | "bad_json" | "payload_too_large" | "insufficient_scope" | "key_expired" | "rate_limited"
    | "billing_setup_incomplete" | "budget_limit_reached" | "billing_inactive" | "trial_exhausted" | "account_suspended"
    | "card_declined" | "account_under_review"
    // Per-sandbox and per-key spend caps (needs the redu API version that adds max_spend)
    | "spend_cap_reached" | "max_spend_reached"
    // The web terminal
    | "terminal_busy" | "terminal_not_started" | "terminal_unsupported" | "terminal_port_in_use"
    // Pause, suspend and resume
    | "sandbox_suspended" | "sandbox_cannot_suspend" | "sandbox_resume_unavailable" | "sandbox_state_busy"
    // Files and background commands
    | "file_not_found" | "file_too_large" | "range_not_satisfiable" | "command_not_found"
    // Snapshots. snapshot_outcome_unknown: the take's answer was
    // lost and the snapshot MAY exist, and then it is never listed, yet counts against the snapshot limit (wait a few
    // minutes before you take another); snapshot_not_taken: nothing was kept
    | "snapshot_not_found" | "snapshot_limit_reached" | "sandbox_busy_for_snapshot" | "snapshot_not_possible"
    | "snapshot_not_taken" | "snapshot_outcome_unknown" | "snapshot_unavailable" | "snapshot_server_unavailable"
    | "snapshot_deleting" | "snapshot_in_progress"
    // Fork
    | "fork_not_now" | "fork_unsupported" | "fork_no_room"
    // A create's size and private network
    | "size_unsupported" | "network_not_found" | "network_unusable" | "security_group_quota_exceeded"
    // Resize: resize_failed nothing changed;
    // resize_incomplete and resize_outcome_unknown: get() shows the size it has, which is what it is billed at
    | "resize_not_available" | "resize_out_of_range" | "resize_refused" | "resize_failed" | "resize_incomplete"
    | "resize_outcome_unknown" | "resize_limit_reached" | "resize_busy"
    // The logs: event_log_unreadable past a since; too_many_log_reads, 2 at once
    | "event_log_unreadable" | "too_many_log_reads"
    // A running or paused sandbox's egress change:
    // nothing changed in any of them but egress_change_outcome_unknown, which may have changed them (send the same again)
    | "egress_change_unavailable" | "egress_change_unsupported" | "egress_not_filtered" | "sandbox_changing"
    | "egress_change_busy" | "egress_rules_refused" | "egress_change_outcome_unknown"
    // Volumes at create: nothing was made in any of them; sandbox_has_volumes refuses a
    // snapshot, a fork or a suspend of a sandbox with volumes
    | "volume_not_found" | "volume_in_use" | "volume_not_available" | "volume_unsupported" | "too_many_volumes"
    | "volumes_unavailable" | "volume_attach_failed" | "sandbox_has_volumes"
    // A sandbox with no end (timeout_s 0): 403 no_end_needs_card for an account with no card; 503 no_end_unavailable
    // when no end cannot be given right now (no sandbox is kept, and an existing one keeps the end it had)
    | "no_end_needs_card" | "no_end_unavailable"
    // The free sandbox (create's free): 403 free_sandbox_options (what it does not take: a create's other options, no end
    // at its create or an extend, a max_spend), free_sandbox_mcp_only, free_sandbox_exists, free_sandbox_size (a resize
    // of it) and free_sandbox_unavailable (the account has no free sandbox: its setup is not complete), 409
    // free_sandbox_creating, 402 free_sandbox_hours_used
    | "free_sandbox_options" | "free_sandbox_mcp_only" | "free_sandbox_exists" | "free_sandbox_creating"
    | "free_sandbox_hours_used" | "free_sandbox_size" | "free_sandbox_unavailable"
    // A bare status with no envelope
    | "bad_request" | "forbidden" | "not_found" | "conflict" | "internal_error" | "bad_gateway" | "service_unavailable";

export interface RedusErrorInit {
    status: number;
    code: string;
    message: string;
    hint?: string | undefined;
    details?: unknown;
    retryAfterS?: number | undefined;
    workflowId?: string | undefined;
    ran?: Ran | undefined;
    idempotencyKey?: string | undefined;
    method?: string | undefined;
    path?: string | undefined;
    cause?: unknown;
}

/**
 * A refusal or failure of a redu request.
 *
 *  - `status`: the HTTP status, or 0 when no answer came back (code `network_error`).
 *  - `code`: redu's stable code (`sandbox_not_found`, `quota_exceeded`, ...), or one of ClientErrorCode.
 *  - `message`, `hint`: redu's own sentences, unchanged.
 *  - `details`: the rest of redu's `error` object (a validation error's issues, a scope error's required_scope).
 *  - `workflowId`: set when the error is how a request (a create, a delete, a fork, a snapshot's take, ...) ended after
 *    it answered 202.
 *  - `ran`, `idempotencyKey`: set on a command's error, so a caller knows whether running it again is safe.
 */
export class RedusError extends Error {
    readonly status: number;
    readonly code: KnownErrorCode | (string & {});
    readonly hint: string | undefined;
    readonly details: unknown;
    readonly retryAfterS: number | undefined;
    readonly workflowId: string | undefined;
    readonly ran: Ran | undefined;
    readonly idempotencyKey: string | undefined;
    readonly method: string | undefined;
    readonly path: string | undefined;

    constructor(init: RedusErrorInit) {
        super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
        this.name = "RedusError";
        this.status = init.status;
        this.code = init.code;
        this.hint = init.hint;
        this.details = init.details;
        this.retryAfterS = init.retryAfterS;
        this.workflowId = init.workflowId;
        this.ran = init.ran;
        this.idempotencyKey = init.idempotencyKey;
        this.method = init.method;
        this.path = init.path;
    }

    /** The same error with more of what the caller needs to know (the request's workflow id, whether a command ran). */
    with(extra: Pick<RedusErrorInit, "workflowId" | "ran" | "idempotencyKey">): RedusError {
        return new RedusError({
            status: this.status, code: this.code, message: this.message, hint: this.hint, details: this.details,
            retryAfterS: this.retryAfterS, method: this.method, path: this.path, cause: this.cause,
            workflowId: extra.workflowId ?? this.workflowId,
            ran: extra.ran ?? this.ran,
            idempotencyKey: extra.idempotencyKey ?? this.idempotencyKey,
        });
    }

    toJSON(): Record<string, unknown> {
        const out: Record<string, unknown> = { name: this.name, status: this.status, code: this.code, message: this.message };
        if (this.hint !== undefined) out.hint = this.hint;
        if (this.details !== undefined) out.details = this.details;
        if (this.retryAfterS !== undefined) out.retryAfterS = this.retryAfterS;
        if (this.workflowId !== undefined) out.workflowId = this.workflowId;
        if (this.ran !== undefined) out.ran = this.ran;
        if (this.idempotencyKey !== undefined) out.idempotencyKey = this.idempotencyKey;
        return out;
    }
}

/** The same class under the name without the "s", for callers who expect it. */
export { RedusError as ReduError };

export function isRedusError(e: unknown): e is RedusError {
    return e instanceof RedusError;
}

/**
 * What redu's error envelope calls a bare status (its STATUS_CODE_NAMES), for an answer that has no envelope. 402 and
 * 504 are not in that list: redu answers every 402 with its own code, and a 504 comes from a proxy in front of it.
 */
export const STATUS_CODE_NAMES: Readonly<Record<number, string>> = {
    400: "bad_request",
    401: "unauthorized",
    402: "payment_required",
    403: "forbidden",
    404: "not_found",
    405: "method_not_allowed",
    409: "conflict",
    413: "payload_too_large",
    422: "validation_error",
    429: "rate_limited",
    500: "internal_error",
    502: "bad_gateway",
    503: "service_unavailable",
    504: "gateway_timeout",
};

export function codeForStatus(status: number): string {
    return STATUS_CODE_NAMES[status] ?? "error";
}
