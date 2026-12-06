/**
 * A local HTTP server that answers /v1/sandboxes as the redu API does, for the unit tests.
 *
 * Its answers follow the redu API as of 1 Dec 2026: each route with its checks in their order, the shapes of its
 * answers, its error codes, messages and hints, and the requests that answer 202 and are read again until they end.
 * The web terminal is ported from redu-sandbox-sdk-go's fake (fake_test.go). Files and background commands answer as
 * the sandbox service's own API does ("Background commands", "GET /v1/sandboxes/{id}/files",
 * "PUT /v1/sandboxes/{id}/files"), since redu forwards those. Memory sizes start at 1024 MB.
 *
 * What the fake does NOT model: how the platform runs a request (a request is "running" for a number of reads the test
 * chooses), the sandbox service, billing gates other than an injected answer, and the real wait of about 40 s (a 202
 * comes at once). A read of a request still running can be held for `requestHoldMs`, as the API holds it up to 10 s.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

interface Answer { status: number; code: string; message: string; hint?: string }

const EXEC_RERUN = "A command is sent to its sandbox within 30 seconds of its request or never, "
    + "and one already sent may still start later: check its effects with another command before running it again.";

/** The sandbox answers, the ones the fake answers with. */
export const ANSWERS = {
    SANDBOX_NOT_FOUND: {
        status: 404, code: "sandbox_not_found", message: "No such sandbox in your account.",
        hint: "GET /v1/sandboxes lists your sandboxes. A sandbox is deleted by itself when its timeout_s runs out.",
    },
    SANDBOX_TEMPLATE_NOT_FOUND: {
        status: 400, code: "template_not_found", message: "No such sandbox template.",
        hint: "GET /v1/sandboxes/templates lists the templates you can use.",
    },
    SANDBOX_NOT_RUNNING: {
        status: 409, code: "sandbox_not_running", message: "The sandbox is not running.",
        hint: "GET /v1/sandboxes/:id shows its status. Create a new sandbox if this one has ended.",
    },
    SANDBOX_QUOTA_EXCEEDED: {
        status: 409, code: "quota_exceeded", message: "Your account has reached its sandbox limits (sandboxes, vCPUs, memory or disk).",
        hint: "Delete a sandbox you no longer need (DELETE /v1/sandboxes/:id), then try again.",
    },
    SANDBOX_BUSY: {
        status: 429, code: "sandbox_busy", message: "Too many commands are running in your sandboxes at once.",
        hint: "Retry in a moment, or run fewer commands at the same time.",
    },
    SANDBOX_UNAVAILABLE: {
        status: 503, code: "sandboxes_unavailable", message: "Sandboxes are not available right now.", hint: "This is temporary. Try again in a few minutes.",
    },
    SANDBOX_EXEC_OUTCOME_UNKNOWN: {
        status: 502, code: "exec_outcome_unknown", message: "The command may have run, or may still run, but its result was lost.", hint: EXEC_RERUN,
    },
    SANDBOX_EXEC_NOT_STARTED: {
        status: 503, code: "exec_not_started", message: "The command was not run: it was never sent to its sandbox.",
        hint: "Nothing ran, so it is safe to run it again. If this keeps happening, try again in a few minutes.",
    },
    SANDBOX_RESULT_LOST: {
        status: 502, code: "exec_result_lost", message: "The command ran, but the sandbox could not return its result.",
        hint: "It ran: check its effects with another command before running it again.",
    },
    SANDBOX_NOT_PUBLIC: {
        status: 409, code: "sandbox_not_public", message: "This sandbox cannot have a public name: it was created without \"public\": true.",
        hint: "Create a sandbox with \"public\": true (POST /v1/sandboxes), then give it a name with POST /v1/sandboxes/:id/dns.",
    },
    SANDBOX_ENDING: {
        status: 409, code: "sandbox_ending", message: "The sandbox is being deleted or has ended, so it cannot have a new public name.",
        hint: "Create a new public sandbox (POST /v1/sandboxes with \"public\": true) and name that one.",
    },
    SANDBOX_DELETING: {
        status: 409, code: "sandbox_deleting", message: "The sandbox is being deleted.",
        hint: "GET /v1/sandboxes/:id shows it until it is gone.",
    },
    SANDBOX_SUSPENDED: { // pause-suspend.md reduBackend 2
        status: 409, code: "sandbox_suspended", message: "The sandbox is suspended to disk, so it cannot be paused.",
        hint: "It is not charged for memory while suspended. POST /v1/sandboxes/:id/resume runs it again.",
    },
    SANDBOX_CANNOT_SUSPEND: { // pause-suspend.md reduBackend 2
        status: 409, code: "sandbox_cannot_suspend", message: "The sandbox cannot be suspended right now.",
        hint: "A command or a file transfer may be running in it, it may be changing state, or it was created a moment ago: try again in a minute. If it keeps answering this, it cannot be suspended: pause it instead (POST /v1/sandboxes/:id/pause).",
    },
    SANDBOX_RESUME_UNAVAILABLE: { // pause-suspend.md reduBackend 2
        status: 409, code: "sandbox_resume_unavailable", message: "The sandbox cannot be resumed right now. It stays suspended, with its memory and files kept.",
        hint: "Try again in a few minutes.",
    },
    // -- lifecycle, ended sandboxes, template builds, secrets, SSH --
    IDLE_PAUSE_NOT_CHANGEABLE: {
        status: 409, code: "idle_pause_not_changeable",
        message: "A sandbox's idle pause cannot be changed while it lives on this platform yet: that needs a platform update. Nothing changed.",
        hint: "Leave idle_pause_s out to change the rest. For another idle pause now, create a sandbox with it (POST /v1/sandboxes with \"idle_pause_s\"), or fork this one with it (POST /v1/sandboxes/:id/fork with \"idle_pause_s\").",
    },
    IDLE_PAUSE_OUTCOME_UNKNOWN: {
        status: 502, code: "idle_pause_outcome_unknown", message: "The idle pause may have been changed, but the answer was lost.",
        hint: "Send the same change again: it is safe. GET /v1/sandboxes/:id/lifecycle shows the idle pause the sandbox has.",
    },
    MAX_SPEND_BELOW_SPEND: { // (the route says both amounts)
        status: 409, code: "max_spend_below_spend", message: "That max_spend is not above what the sandbox has cost so far, with a small margin for the usage not yet reported, so it would be deleted at once. Nothing changed.",
        hint: "GET /v1/sandboxes/:id/lifecycle shows its spend: give a max_spend comfortably above it, or null for no cap. To stop the sandbox now, delete it (DELETE /v1/sandboxes/:id).",
    },
    ENDED_NOT_FOUND: {
        status: 404, code: "sandbox_not_found", message: "No sandbox of your account by this id ended in the last 7 days.",
        hint: "GET /v1/sandboxes?state=ended lists the sandboxes that ended in the last 7 days; GET /v1/sandboxes lists the live ones.",
    },
    TEMPLATE_BUILD_IN_PROGRESS: {
        status: 409, code: "template_build_in_progress", message: "Another template build of your account is still running: one runs at a time. Nothing was built.",
        hint: "GET /v1/sandboxes/templates/builds shows it: wait for it to finish, or cancel it (DELETE /v1/sandboxes/templates/builds/:build_id), then build again.",
    },
    TEMPLATE_NAME_TAKEN: {
        status: 409, code: "template_name_taken", message: "Your account already has a template with that name. Nothing was built.",
        hint: "Pick another name, or delete that template first (DELETE /v1/sandboxes/templates/:template_id).",
    },
    TEMPLATE_BUILD_RATE_LIMITED: {
        status: 429, code: "template_build_rate_limited", message: "Your account has started as many template builds in the last 24 hours as it can. Nothing was started.",
        hint: "Try again later: builds started in the last 24 hours count, finished, failed or cancelled.",
    },
    TEMPLATE_BUILD_NOT_FOUND: {
        status: 404, code: "template_build_not_found", message: "No such template build in your account.",
        hint: "GET /v1/sandboxes/templates/builds lists your builds.",
    },
    PRIVATE_TEMPLATE_NOT_FOUND: {
        status: 404, code: "template_not_found", message: "No such template of yours: only a template your account built can be deleted.",
        hint: "GET /v1/sandboxes/templates/builds lists your builds, each with the template_id of the template it made.",
    },
    TEMPLATE_IN_USE: { // (the route adds the snapshots)
        status: 409, code: "template_in_use", message: "Snapshots of your account were made from sandboxes of this template, and need it. Nothing was deleted.",
        hint: "Delete those snapshots first (DELETE /v1/sandboxes/snapshots/:snapshot_id; snapshots names them), then delete the template.",
    },
    SECRETS_UNSUPPORTED: {
        status: 409, code: "secrets_unsupported", message: "This sandbox started before it could have secrets bound to hosts. Nothing was set.",
        hint: "Create a new sandbox with its secrets (POST /v1/sandboxes with \"secrets\").",
    },
    SECRETS_OUTCOME_UNKNOWN: {
        status: 502, code: "secrets_outcome_unknown", message: "The sandbox's secrets may have been changed, but the answer was lost.",
        hint: "Send the same secrets again: the same list twice is one change. GET /v1/sandboxes/:id lists the names it has.",
    },
    SSH_UNAVAILABLE: {
        status: 409, code: "ssh_unavailable", message: "SSH into sandboxes is not available on this platform yet. Nothing changed.",
        hint: "Run commands with POST /v1/sandboxes/:id/exec, or open a terminal with POST /v1/sandboxes/:id/terminal.",
    },
    SSH_UNSUPPORTED: {
        status: 409, code: "ssh_unsupported", message: "This sandbox cannot take SSH keys: its template has no SSH server, or the machine it runs on cannot set keys yet. Nothing changed.",
        hint: "Open a terminal instead (POST /v1/sandboxes/:id/terminal), or create a sandbox from a template with an SSH server (openssh-server).",
    },
    TERMINAL_NOT_STARTED: { // (terminal)
        status: 502, code: "terminal_not_started", message: "The terminal did not start in the sandbox.",
    },
    SANDBOX_FAILED: {
        status: 500, code: "sandbox_request_failed", message: "The sandbox request failed.",
        hint: "Try again in a moment. If it keeps failing, write to support@redu.cloud.",
    },
    // -- a sandbox with no end, and the free sandbox --
    NO_END_NEEDS_CARD: {
        status: 403, code: "no_end_needs_card",
        message: "A sandbox with no end (timeout_s 0) needs a card on the account. Nothing was made or changed.",
        hint: "Add a payment method on the console billing page (/category/user/payment), or give timeout_s in seconds: a sandbox of an account with no card lives at most 30 days.",
    },
    NO_END_UNAVAILABLE: {
        status: 503, code: "no_end_unavailable", message: "A sandbox with no end cannot be made or kept right now. No sandbox was kept, and an existing one keeps the end it had.",
        hint: "Try again in a few minutes, or give timeout_s in seconds instead (GET /v1/sandboxes/limits says how long) and extend it later.",
    },
    FREE_MCP_ONLY: {
        status: 403, code: "free_sandbox_mcp_only", message: "The free sandbox is created through the redu MCP only.",
        hint: "Ask your agent to create it with the redu MCP (create_sandbox), or connect a payment method on the console billing page (/category/user/payment) to create paid sandboxes.",
    },
    FREE_OPTIONS_REFUSED: {
        status: 403, code: "free_sandbox_options",
        message: "The free sandbox is 1 vCPU and 1 GB of memory, made from a template with its template's disk: it takes no snapshot, other vcpus or memory_mb, disk_gb, public, network_id, volumes or max_spend, and no end (timeout_s 0).",
        hint: "Leave those out (or ask vcpus 1 and memory_mb 1024); or connect a payment method on the console billing page (/category/user/payment) to create paid sandboxes, of any size.",
    },
    FREE_NO_END: { // an extend of the free sandbox with timeout_s 0
        status: 403, code: "free_sandbox_options",
        message: "The free sandbox takes no end (timeout_s 0): it lives at most 30 days after its create, and its hours are limited each month. Nothing was changed.",
        hint: "Give timeout_s in seconds, 60 to 2592000; a paid sandbox can have no end where the platform offers it.",
    },
    FREE_NO_MAX_SPEND: { // a lifecycle change of the free sandbox with max_spend
        status: 403, code: "free_sandbox_options", message: "The free sandbox costs nothing, so it takes no max_spend.",
        hint: "Leave max_spend out; its hours are limited instead (GET /v1/sandboxes/limits free_sandbox).",
    },
    FREE_NOT_RESIZABLE: { // a resize of the free sandbox
        status: 403, code: "free_sandbox_size", message: "The free sandbox stays at 1 vCPU and 1 GB of memory.",
        hint: "Create a paid sandbox of the size you need (it needs a payment method on the account), or fork this one into a paid copy.",
    },
    FREE_UNAVAILABLE: { // the free sandbox of an account with no billing row
        status: 403, code: "free_sandbox_unavailable", message: "This account has no free sandbox: its setup is not complete.",
        hint: "Complete the account's setup, then try again.",
    },
    FREE_HOURS_USED: { // free_sandbox_hours_used (its message says the hours counted, its hint the next month's start)
        status: 402, code: "free_sandbox_hours_used", message: "This account's free sandbox has used its 50 hours for this month (50.02 hours counted).",
        hint: "A new one can be made from 2027-01-01T00:00:00.000Z (the 1st, UTC); or connect a payment method on the console billing page (/category/user/payment) to create paid sandboxes.",
    },
    // -- snapshots and fork --
    SNAPSHOT_NOT_FOUND: {
        status: 404, code: "snapshot_not_found", message: "No such snapshot in your account.",
        hint: "GET /v1/sandboxes/snapshots lists your snapshots.",
    },
    SNAPSHOT_LIMIT: {
        status: 409, code: "snapshot_limit_reached", message: "Your account holds the most snapshots it can.",
        hint: "Delete a snapshot you no longer need (DELETE /v1/sandboxes/snapshots/:snapshot_id), then take this one again.",
    },
    SNAPSHOT_SANDBOX_BUSY: {
        status: 409, code: "sandbox_busy_for_snapshot", message: "A snapshot cannot be taken while a command runs in the sandbox.",
        hint: "Take it when its commands and file transfers have ended (GET /v1/sandboxes/:id/commands lists the ones in the background). Nothing was taken.",
    },
    SNAPSHOT_NOT_POSSIBLE: {
        status: 409, code: "snapshot_not_possible", message: "This sandbox cannot be snapshotted now: it is not running, or its template does not support snapshots.",
        hint: "A snapshot is taken of a running or paused sandbox: resume a suspended one first (POST /v1/sandboxes/:id/resume). GET /v1/sandboxes/:id shows its status.",
    },
    SNAPSHOT_NOT_TAKEN: {
        status: 503, code: "snapshot_not_taken", message: "The snapshot was not taken. Nothing was kept.",
        hint: "It is safe to try again.",
    },
    SNAPSHOT_OUTCOME_UNKNOWN: {
        status: 503, code: "snapshot_outcome_unknown", message: "The snapshot may have been taken, but its answer was lost and it could not be confirmed.",
        hint: "Wait a few minutes before you take another. If it was taken, it counts against your account's snapshot limit without being listed: if snapshot_limit_reached answers while fewer snapshots are listed, write to support@redu.cloud.",
    },
    SNAPSHOT_UNAVAILABLE: {
        status: 409, code: "snapshot_unavailable", message: "That snapshot cannot be used now: it is being taken, deleted, or failed.",
        hint: "GET /v1/sandboxes/snapshots shows its status: a sandbox is created from an available one.",
    },
    SNAPSHOT_SERVER_UNAVAILABLE: {
        status: 503, code: "snapshot_server_unavailable", message: "The server that keeps this snapshot cannot start a sandbox from it right now.",
        hint: "Nothing was made. Try again in a few minutes, or create the sandbox from a template.",
    },
    SNAPSHOT_DELETING: {
        status: 409, code: "snapshot_deleting", message: "The snapshot is being taken or deleted right now.",
        hint: "Try again in a minute. GET /v1/sandboxes/snapshots shows its status.",
    },
    FORK_NOT_NOW: {
        status: 409, code: "fork_not_now", message: "The sandbox cannot be copied right now: a command or a file transfer is running in it.",
        hint: "Fork it again once that has ended: a sandbox is copied between commands.",
    },
    FORK_UNSUPPORTED: {
        status: 409, code: "fork_unsupported", message: "This sandbox cannot be copied.",
        hint: "Its template does not take copies, or no longer takes new sandboxes. Create a new sandbox from GET /v1/sandboxes/templates.",
    },
    FORK_NO_ROOM: {
        status: 503, code: "fork_no_room", message: "There is no room for a copy of this sandbox right now.",
        hint: "A copy starts on the same machine as its sandbox, which is full at the moment. Try again in a few minutes, or create a new sandbox.",
    },
    // -- a create's size and network, resize, the logs --
    RESIZE_NOT_AVAILABLE: {
        status: 409, code: "resize_not_available", message: "This sandbox cannot be resized: its template does not allow resizing. Nothing changed.",
        hint: "Its size was set when it was created: its template's, or the size its create asked for. Create a new sandbox at the size you need (POST /v1/sandboxes takes vcpus and memory_mb; GET /v1/sandboxes/templates lists each template's own vcpus and memory_mb).",
    },
    RESIZE_OUT_OF_RANGE: {
        status: 400, code: "resize_out_of_range", message: "That size is outside what this sandbox can be resized to. Nothing changed.",
        hint: "Its template sets the range: vCPUs from 1 up to a maximum, memory from a floor up to a maximum in 2 MB steps.",
    },
    RESIZE_REFUSED: {
        status: 409, code: "resize_refused", message: "The sandbox could not be resized right now, and nothing changed.",
        hint: "The machine it runs on may have no room, or it was created a moment ago. Try again in a minute; if it keeps answering this, create a new sandbox at the size you need.",
    },
    RESIZE_FAILED: {
        status: 502, code: "resize_failed", message: "The sandbox did not take the new size, and nothing changed.",
        hint: "Try again in a moment. Resizing again to the same size is safe.",
    },
    RESIZE_INCOMPLETE: {
        status: 502, code: "resize_incomplete", message: "The sandbox was resized only in part.",
        hint: "GET /v1/sandboxes/:id shows the size it has now, which is what it is billed at. Memory is given back only as far as the sandbox can free it: free some, then resize again.",
    },
    RESIZE_OUTCOME_UNKNOWN: {
        status: 502, code: "resize_outcome_unknown", message: "The resize may not have finished: its answer was lost.",
        hint: "GET /v1/sandboxes/:id shows the size it has now, which is what it is billed at. Resizing again to the same size is safe.",
    },
    RESIZE_LIMIT: { // (100 size changes per sandbox)
        status: 429, code: "resize_limit_reached", message: "This sandbox has changed size 100 times, the most one sandbox can.",
        hint: "Create a new sandbox at the size you need; it can be resized again.",
    },
    SIZE_UNSUPPORTED: {
        status: 400, code: "size_unsupported", message: "This template cannot be made at that size.",
        hint: "Leave out vcpus, memory_mb and disk_gb for the template's own size (GET /v1/sandboxes/templates), or ask for another size. Nothing was made.",
    },
    NETWORK_NOT_FOUND: {
        status: 404, code: "network_not_found", message: "No such private network in your account.",
        hint: "GET /v1/private_networks lists your private networks: give the id of one of them as network_id. Nothing was made.",
    },
    NETWORK_UNUSABLE: {
        status: 409, code: "network_unusable", message: "That private network has no IPv4 subnet, so a sandbox on it would have no connection.",
        hint: "Add an IPv4 subnet to it, or pick another of your private networks (GET /v1/private_networks). Nothing was made.",
    },
    // -- a change of egress rules, volumes at create --
    EGRESS_CHANGE_UNAVAILABLE: {
        status: 409, code: "egress_change_unavailable", message: "A sandbox's egress rules cannot be changed while it runs on this platform yet: that needs a platform update. Nothing changed.",
        hint: "The sandbox keeps the rules it was created with. To use other rules now, create a sandbox with them (POST /v1/sandboxes with \"egress\").",
    },
    EGRESS_CHANGE_UNSUPPORTED: {
        status: 409, code: "egress_change_unsupported", message: "This sandbox started before its egress rules could be changed while it runs, so it keeps them until it ends. Nothing changed.",
        hint: "A sandbox created from now on can have its rules changed: create one with the rules you need (POST /v1/sandboxes with \"egress\").",
    },
    EGRESS_NOT_FILTERED: {
        status: 409, code: "egress_not_filtered", message: "This sandbox's outbound connections are not filtered, so egress rules would never apply to it. Nothing changed.",
        hint: "Write to support@redu.cloud with the sandbox id if it needs egress rules.",
    },
    EGRESS_SUSPENDED: {
        status: 409, code: "sandbox_suspended", message: "The sandbox is suspended to disk, so its egress rules cannot be changed now. Nothing changed.",
        hint: "Resume it (POST /v1/sandboxes/:id/resume), then change them: a running or paused sandbox's egress rules can be changed.",
    },
    SANDBOX_CHANGING: {
        status: 409, code: "sandbox_changing", message: "Another change of this sandbox is under way (a resize, a suspend, a resume or a change of its egress rules), so its egress rules were not changed.",
        hint: "Try again in a moment.",
    },
    EGRESS_REFUSED: {
        status: 400, code: "egress_rules_refused", message: "These egress rules were refused as written. Nothing changed.",
        hint: "Keep within the limits: 32 rules, 256 host names and 128 address ranges in all, 32 ports or port ranges per rule. If they are within them, write to support@redu.cloud with the sandbox id.",
    },
    EGRESS_OUTCOME_UNKNOWN: {
        status: 502, code: "egress_change_outcome_unknown", message: "The egress rules may have been changed, but the answer was lost.",
        hint: "Send the same rules again: the same rules twice are one change. Until then, GET /v1/sandboxes/:id shows the rules last confirmed.",
    },
    VOLUME_NOT_FOUND: {
        status: 404, code: "volume_not_found", message: "No such volume in your account.",
        hint: "GET /v1/volumes/list lists your volumes: give the id of one of them in volumes. Nothing was made.",
    },
    VOLUME_IN_USE: {
        status: 409, code: "volume_in_use", message: "That volume is attached to something else: a machine or another sandbox.",
        hint: "Detach it there first (a sandbox lets go of its volumes when it is deleted), or give another volume. Nothing was made.",
    },
    VOLUME_NOT_AVAILABLE: {
        status: 409, code: "volume_not_available", message: "That volume cannot be attached right now: it is being made, changed or deleted, or it failed.",
        hint: "GET /v1/volumes/:id shows its status: only an available volume can be attached. Nothing was made.",
    },
    VOLUME_UNSUPPORTED: {
        status: 400, code: "volume_unsupported", message: "That volume cannot be attached to a sandbox: it is encrypted, or it can be attached to several machines at once.",
        hint: "Give a plain volume (POST /v1/volumes/create makes one). Nothing was made.",
    },
    TOO_MANY_VOLUMES: {
        status: 400, code: "too_many_volumes", message: "This sandbox's template cannot take that many volumes.",
        hint: "Give fewer volumes, or create the sandbox without them. Nothing was made.",
    },
    VOLUMES_UNAVAILABLE: {
        status: 409, code: "volumes_unavailable", message: "Volumes cannot be attached to sandboxes yet.",
        hint: "Create the sandbox without volumes, and copy files in with PUT /v1/sandboxes/:id/files. Nothing was made.",
    },
    VOLUME_ATTACH_FAILED: {
        status: 502, code: "volume_attach_failed", message: "The volumes could not be attached to the new sandbox, so no sandbox was made.",
        hint: "Your volumes are not changed (except that one with no filesystem or other signature may have been formatted, as format: true does) and stay available for a new sandbox or a machine: GET /v1/volumes/:id shows each one's status. Try again in a few minutes, or create the sandbox without volumes and copy files in with PUT /v1/sandboxes/:id/files.",
    },
    SANDBOX_HAS_VOLUMES: {
        status: 409, code: "sandbox_has_volumes", message: "This sandbox has volumes attached, so it cannot be snapshotted, forked or suspended: a snapshot, a copy or a suspended sandbox would not keep them.",
        hint: "Pause it instead of suspending it (POST /v1/sandboxes/:id/pause). Its volumes keep their data when it is deleted, and a new sandbox can attach them.",
    },
    EVENT_LOG_UNREADABLE: {
        status: 502, code: "event_log_unreadable", message: "The sandbox's log cannot be read past this point.",
        hint: "Asking again with the same since gets the same answer. Write to support@redu.cloud with the sandbox id and the since you asked with.",
    },
    AUDIT_LOG_READS: { // answered with Retry-After: 5
        status: 429, code: "too_many_log_reads",
        message: "Too many logs of your sandboxes are being read at once: at most 2 reads at a time, connection logs and audit logs together.",
        hint: "Wait for one of them to finish, then try again. Asking again with the same since, limit and kind waits on that read and does not count again.",
    },
} as const satisfies Record<string, Answer>;

/** A change of this sandbox's egress rules is already under way (one at a time). */
const egressChangeBusy = (wf: string): Answer => ({
    status: 409, code: "egress_change_busy", message: "A change of this sandbox's egress rules is already under way.",
    hint: `Wait for it (GET /v1/sandboxes/requests/${wf}), then send yours again.`,
});

/** The sandbox's delete has begun or its end has passed. */
const EGRESS_ENDING: Answer = {
    status: 409, code: "sandbox_ending", message: "The sandbox is being deleted or has ended, so its egress rules cannot be changed.",
    hint: "Create a new sandbox with the egress rules you need (POST /v1/sandboxes with \"egress\").",
};

/** A take of this sandbox's snapshot is already under way (one at a time). */
const snapshotInProgress = (wf: string): Answer => ({
    status: 409, code: "snapshot_in_progress", message: "A snapshot of this sandbox is already being taken.",
    hint: `Wait for it (GET /v1/sandboxes/requests/${wf}), then try again.`,
});

/** The hint of a keyed run's failure that ran nothing */
const EXEC_KEYED_RAN_NOTHING_HINT = "Nothing ran, so it is safe to run it again with a new Idempotency-Key: this key keeps this answer for about a day.";
/** For the codes the fake can end a run with. */
const RAN_NOTHING = new Set(["sandbox_not_found", "sandbox_not_running", "sandbox_busy", "sandboxes_unavailable", "exec_not_started", "sandbox_request_failed"]);

const REQUEST_NOT_FOUND: Answer = {
    status: 404, code: "sandbox_request_not_found", message: "No such sandbox request in your account.",
    hint: "Use the workflow_id that a create or a delete answered with 202.",
};
const KEY_REUSED: Answer = {
    status: 409, code: "idempotency_key_reused", message: "This Idempotency-Key was already used for a different command.",
    hint: "Send a new Idempotency-Key with each new command. A retry repeats its first request exactly: the same sandbox, command and options.",
};
const PORT_NAMED: Answer = {
    status: 409, code: "port_already_named", message: "That port of the sandbox already has a public name, or one is being added.",
    hint: "GET /v1/sandboxes/:id lists its names (dns). Remove one with DELETE /v1/sandboxes/:id/dns/:dns_id.",
};
const NAME_NOT_FOUND: Answer = {
    status: 404, code: "sandbox_dns_not_found", message: "No such public name on this sandbox.",
    hint: "GET /v1/sandboxes/:id lists its names (dns), each with its id.",
};

/** pending(): the 202 of a request still running. */
const pending = (workflowId: string, shows: string) => ({ status: "pending", workflow_id: workflowId, message: `Still running. ${shows}` });
/** execPending(): the 202 of a command with no result within the wait. */
const execPending = (workflowId: string) => ({
    status: "pending", workflow_id: workflowId,
    message: `No result yet. ${EXEC_RERUN} Its output cannot be fetched later in this version, so run long work in the background inside the sandbox.`,
});
const requestPath = (wf: string) => `/v1/sandboxes/requests/${wf}`;

/** A terminal already under way */
const terminalBusy = (wf: string): Answer => ({
    status: 409, code: "terminal_busy", message: "The terminal of this sandbox is being opened or closed already.",
    hint: `Wait for that request to finish (GET ${requestPath(wf)}), then try again.`,
});
/** pause-suspend.md a state change already under way */
const stateBusy = (wf: string): Answer => ({
    status: 409, code: "sandbox_state_busy", message: "A pause, suspend or resume of this sandbox is already under way.",
    hint: `Wait for it (GET ${requestPath(wf)}), then try again.`,
});
/** The terminal's note. */
const TERMINAL_NOTE = "Open the url in a browser and sign in with username and password: a root shell in the sandbox. "
    + "The password is shown only now and is not kept anywhere: to get a new one, open the terminal again (the old one stops working, the url stays). "
    + "Anyone with the url and the password has the shell. DELETE /v1/sandboxes/:id/terminal closes it.";
/** CLOSE_HINT */
const CLOSE_NOTE: Record<string, string> = {
    stopped: "The terminal was running and is stopped. Its public name is removed, so its url no longer answers.",
    none: "No terminal was running in the sandbox, so none was stopped. Its public name for port 7681, if it had one, is removed.",
    not_stopped: "The terminal could NOT be stopped: the sandbox is paused or not running, or the stop failed. Its public name is removed, so its url no longer answers, but the terminal may run again with its old password when the sandbox runs.",
};
const CLOSE_HINT = "Close it again once the sandbox runs (GET /v1/sandboxes/:id shows its status), or delete the sandbox: that ends the terminal for certain.";

const FILE_NOT_FOUND: Answer = { status: 404, code: "file_not_found", message: "No such file in the sandbox." };
const COMMAND_NOT_FOUND: Answer = {
    status: 404, code: "command_not_found", message: "No such command in this sandbox.",
    hint: "GET /v1/sandboxes/:id/commands lists the running commands and the last 32 that ended.",
};
const COMMANDS_BUSY: Answer = {
    status: 429, code: "sandbox_busy", message: "16 commands are running in this sandbox already.",
    hint: "Wait for one to end, or stop one (DELETE /v1/sandboxes/:id/commands/:command_id).",
};
/** The signal numbers a stop sends (Linux). */
const SIGNAL_NUMBERS: Record<string, number> = { TERM: 15, KILL: 9, INT: 2, HUP: 1, QUIT: 3, USR1: 10, USR2: 12 };
/** An account with no card, whatever the platform's setting (30 days). */
const NO_CARD_LIFETIME_S = 30 * 86400;
/** No finite timeout_s asks for more at once (365 days). */
const LIFETIME_CEILING_S = 365 * 86400;
/** Why no end is refused for a sandbox with volumes. */
const NO_END_WITH_VOLUMES_TEXT = "timeout_s 0 (a sandbox with no end) cannot be given to a sandbox with volumes attached: give timeout_s in seconds instead.";

/** How long a caller's sandboxes may live ("not_for_free": the free sandbox). */
interface LifetimePolicy { maxLifetimeS: number | null; maxTimeoutS: number; noEnd: true | "not_offered" | "needs_card" | "not_for_free" }

/** "2592000 (30 days)", as the API writes it. */
const secondsText = (s: number): string => `${s} (${Math.round(s / 86400)} days)`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const U = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/**
 * A request's id: a create's, a delete's and a name's request ids are read, and from the API of 20 Nov 2026 a
 * snapshot's take (sandbox-snapshot-<sandbox id>) and delete, and a fork.
 */
const REQUEST_ID = new RegExp(`^sandbox-(create-${U}|delete-${U}-${U}|dns-add-${U}-\\d{1,5}|dns-remove-${U}-\\d{1,10}-${U}|terminal-${U}|extend-${U}-${U}|state-${U}|snapshot-${U}|snapshot-delete-${U}-${U}|fork-${U}|resize-${U}|egress-rules-${U}|lifecycle-${U}|template-build-${U}|template-delete-${U}-${U}|secrets-${U}|ssh-keys-${U}|ssh-revoke-${U})$`, "i");

/** Allow-all with no time, for a sandbox made without rules. */
export interface FakeEgress { default_action: "allow" | "deny"; rules: Record<string, unknown>[]; updated_at: string | null }
const allowAll = (): FakeEgress => ({ default_action: "allow", rules: [], updated_at: null });

export interface FakeSandbox {
    /** Expires_at null: no end, and then max_expires_at null too. */
    id: string; name: string | null; template: string; status: string; created_at: string; expires_at: string | null;
    max_expires_at?: string | null;
    /** The account's free sandbox reads "free": true. */
    free?: true;
    public?: true; public_address?: string; dns?: { id: string; domain: string; port: number; url: string }[];
    spend?: number; max_spend?: number | null; spend_updated_at?: string | null;
    from_snapshot?: string; forked_from?: string; egress?: FakeEgress;
    vcpus?: number; memory_mb?: number; disk_gb?: number; network_id?: string;
    volumes?: { volume_id: string; mount_path: string | null; status: string }[];
    /** null: the platform reports that the sandbox cannot be resized; absent: it reports nothing. */
    resize_range?: FakeResizeRange | null;
    /** Its idle pause, and its secrets' names and hosts (never a value). */
    idle_pause_s?: number;
    secrets?: { name: string; hosts: string[] }[];
}

/** A sandbox's own range, as the platform reports it. */
export interface FakeResizeRange { min_vcpus: number; max_vcpus: number; min_memory_mb: number; max_memory_mb: number; memory_step_mb: number }

/** A volume of a project's (GET /v1/volumes/list), as a create's volumes are checked against it. */
export interface FakeVolume { id: string; project: string; status: string; encrypted?: boolean; multiattach?: boolean }

/** A private network of a project's (GET /v1/private_networks), with or without an IPv4 subnet. */
export interface FakeNetwork { id: string; project: string; ipv4: boolean }

/** A snapshot's view. */
export interface FakeSnapshot {
    id: string; name: string | null; sandbox_id: string; template: string; status: string;
    vcpus: number | null; memory_mb: number | null; disk_gb: number | null; size_bytes: number | null; created_at: string | null;
}
interface SnapRow { snapshot: FakeSnapshot; project: string; deleted: boolean }

/** One record of a sandbox's event log: a connection event (shown by the log), or anything else (never shown). */
export interface EgressRecord { seq: number; event?: Record<string, unknown> }
interface Row { sandbox: FakeSandbox; project: string; deleted: boolean; deleting: boolean; terminal?: boolean; ssh?: FakeSsh }

/** A sandbox's SSH server and its authorized keys. */
export interface FakeSsh { server: "running" | "stopped"; keys: { type: string; fingerprint: string; comment: string }[] }

/** As the platform keeps a build. */
export interface FakeBuild {
    id: string; name: string; image: string; status: string; template_id: string | null; digest: string | null; error: string | null;
    size_bytes: number | null; vcpus: number | null; memory_mb: number | null; disk_gb: number | null; cancel_requested: boolean;
    created_at: string | null; started_at: string | null; finished_at: string | null;
}

/** A request the fake keeps: running for `reads` more reads, then its value or its failure. */
interface Workflow {
    project: string; reads: number; value?: unknown; failure?: Answer; onDone?: () => void;
    type?: "open" | "close" | "extend" | "state" | "resize" | "egress" | "lifecycle" | "secrets" | "ssh";
    /**
     * Fields of the failure's error beyond code, message and hint (a template delete's snapshots, a lifecycle's
     * applied).
     */
    extra?: Record<string, unknown>;
}

/** A file in a sandbox. */
interface FakeFile { data: Buffer; mode?: string }

/** One step of a background command's life, applied at each read of it: output, then perhaps its end. */
export interface CommandStep { stdout?: string; stderr?: string; exit?: number; lost?: string }
/** What each request that reaches a command's start is answered with, in order; the last one repeats. */
export type StartStep = "pending" | "start" | { answer: Answer };

export interface FakeCommand {
    id: string; status: "running" | "exited" | "lost"; cmdline: string; pid: number | null; exit_code: number | null;
    signal: number | null; error: string | null; started_at: string; ended_at: string | null; duration_ms: number | null;
    out: { stdout: Buffer; stderr: Buffer }; base: { stdout: number; stderr: number }; script: CommandStep[]; sandbox: string;
}
interface StartRun { project: string; digest: string; steps: StartStep[]; served: number; command?: FakeCommand }

/** What each request that reaches a command's run is answered with, in order; the last one repeats (the run's end is kept). */
export type ExecStep = "pending" | { result: Partial<ExecResultShape> } | { answer: Answer };
interface ExecResultShape { exit_code: number | null; signal: number | null; stdout: string; stderr: string; stdout_truncated: boolean; stderr_truncated: boolean; duration_ms: number | null }
interface ExecRun { project: string; digest: string; steps: ExecStep[]; served: number; keyed: boolean }

export interface Account { project: string; sub: string; allowed: boolean; scopes?: string[] }

/** One-off answers placed in front of the routes: a dropped connection, a proxy's page, a rate limit, a billing gate. */
export interface Injection {
    method?: string;
    path?: RegExp;
    times?: number;
    /** Answer this instead of the route. */
    respond?: { status: number; json?: unknown; text?: string; contentType?: string; headers?: Record<string, string> };
    /** Close the connection with no answer, before the route runs. */
    drop?: boolean;
    /** Let the route run (its effects happen), then close the connection instead of answering. */
    dropAfter?: boolean;
    /** Let the route run (its effects happen), then answer this text instead of its answer (a proxy that garbles it). */
    replaceAfter?: { status: number; text: string; contentType?: string };
}

/** A request as the fake received it; `at` is when it arrived (Date.now()). */
export interface SeenRequest { method: string; path: string; headers: IncomingMessage["headers"]; body: unknown; raw: Buffer; query: URLSearchParams; at: number }

export class FakeRedu {
    readonly accounts = new Map<string, Account>(); // by API key
    readonly tokens = new Map<string, Account>(); // by bearer token
    readonly templates = [{ id: "11111111-1111-4111-8111-111111111111", name: "ubuntu-node", vcpus: 1, memory_mb: 1024, disk_gb: 4 }];
    readonly rows = new Map<string, Row>();
    readonly workflows = new Map<string, Workflow>();
    readonly runs = new Map<string, ExecRun>();
    readonly seen: SeenRequest[] = [];
    readonly injections: Injection[] = [];
    /** Whether the API has the spend caps (max_spend on create, spend on a sandbox). */
    spendCaps = false;
    /** How many reads the next create, delete or name request stays running for (0: it answers at once). */
    pendingReads = { create: 0, delete: 0, dnsAdd: 0, dnsRemove: 0, templates: 0, list: 0, get: 0 };
    /** How the next create ends when it does not answer at once (one of the sandbox answers), else it succeeds. */
    nextCreateFailure: Answer | null = null;
    /** The steps of the next command runs, one list per run started; a run with no list answers one result. */
    readonly execPlans: ExecStep[][] = [];
    /**
     * What the next create's first command answers (create's exec): a result (merged over a default one), one of the
     * exec route's answers as its error, or "missing" (a 201 without exec). null: the default result.
     */
    nextCreateExec: { result: Partial<ExecResultShape> } | { answer: Answer } | "missing" | null = null;
    /** How many creates carried a first command that was run. */
    createExecsRun = 0;
    runsStarted = 0;
    /** How many reads the next extend, or pause, suspend or resume, stays running for. */
    pendingState = { extend: 0, state: 0, termOpen: 0, termClose: 0 };
    /** How the next terminal open ends when it does not answer at once. */
    nextTerminalFailure: Answer | null = null;
    readonly passwords: string[] = [];
    /** The next suspend is refused (a command runs in it, say), and the next resume finds no room. */
    cannotSuspend = false;
    resumeUnavailable = false;
    /** The files of each sandbox, by path. */
    readonly files = new Map<string, Map<string, FakeFile>>();
    /** The most one file read answers with (8 MiB in the API; a test makes it small). */
    fileReadMax = 8 * 1024 * 1024;
    /** Answer a ranged read with Content-Range size "*", as the service does while it does not know the size. */
    unknownSize = false;
    /** Background commands, by id; the start runs, by workflow id; the steps of the next starts; the scripts of the next commands. */
    readonly commands = new Map<string, FakeCommand>();
    readonly startRuns = new Map<string, StartRun>();
    readonly startPlans: StartStep[][] = [];
    readonly commandScripts: CommandStep[][] = [];
    commandsStarted = 0;
    /** The most one command read answers with per stream, and the most of each stream a command keeps (1 MiB in the service). */
    maxOutputBytes = 1024 * 1024;
    keepBytes = 1024 * 1024;
    /** Snapshots, by id; how many the service keeps per project (its max_snapshots_per_project). */
    readonly snapshots = new Map<string, SnapRow>();
    snapshotLimit = 10;
    /** How the next take, and the next fork, end (at once, or at the request's end after a 202), else they succeed. */
    nextSnapshotFailure: Answer | null = null;
    nextForkFailure: Answer | null = null;
    /**
     * The next take that ends 503 snapshot_outcome_unknown did take its snapshot ("the snapshot
     * may have been taken, and is then on the server, counted against the limit, with no row of redu's").
     */
    outcomeUnknownTook = false;
    /**
     * The projects of the snapshots the service holds with no row of redu's (one entry per snapshot): such a take records
     * no row (a snapshot's take throws SNAPSHOT_OUTCOME_UNKNOWN before
     * the snapshot's record), and only rows are listed or read ("A
     * snapshot is listed and read only when it has a live row here"). Each still counts against the project's limit.
     */
    readonly unlistedSnapshots: string[] = [];
    /** How many reads the next take, snapshot delete or fork stays running for; and the reads of the new GET routes. */
    pendingWave = { take: 0, snapshotDelete: 0, fork: 0, snapshots: 0, snapshot: 0, egressLog: 0 };
    /** Each sandbox's event log (connection events and the records the log never shows), in seq order. */
    readonly egressLogs = new Map<string, EgressRecord[]>();
    /** How many records one read of the log scans at most: 3 pages of 1000 records. */
    egressScanMax = 3000;
    /** The private networks of each project, by id (a create's network_id is checked against them). */
    readonly networks = new Map<string, FakeNetwork>();
    /** The next create from a template is refused 400 size_unsupported (the template cannot be made at that size). */
    sizeUnsupported = false;
    /** Whether resizing is offered (on for every template by default); off answers 409 resize_not_available. */
    resizeOffered = true;
    /** How many reads the next resize stays running for, and how it ends (at once, or at its request's end), else it succeeds. */
    pendingResize = 0;
    nextResizeFailure: Answer | null = null;
    /** How many times each sandbox changed size (429 at 100). */
    readonly sizeChanges = new Map<string, number>();
    /** Each sandbox's own event log, each record as the sandbox service wrote its text, in seq order. */
    readonly auditLogs = new Map<string, string[]>();
    /** How many records one read of the audit log scans at most (the same pager as the connection log's). */
    auditScanMax = 3000;
    /** How many reads of the audit log answer 202 first. */
    pendingAudit = 0;
    /** Whether a running sandbox's egress rules can be changed on this platform (off: 409 egress_change_unavailable). */
    egressChangeOffered = true;
    /** How many reads the next change of egress rules stays running for, and how it ends, else it succeeds. */
    pendingEgress = 0;
    nextEgressFailure: Answer | null = null;
    /** How many open connections a change of egress rules reports it closed (null: the platform did not say). */
    connectionsClosed: number | null = 0;
    /** Each project's volumes, by id (lowercase). */
    readonly volumes = new Map<string, FakeVolume>();
    /** Whether volumes at create are on (off: 409 volumes_unavailable). */
    volumesOffered = true;
    /** How many volumes the template takes (fewer than asked: 400 too_many_volumes). */
    templateVolumesMax = 2;
    /** The next create with volumes fails to attach them (502 volume_attach_failed): no sandbox is made. */
    volumeAttachFails = false;
    /** The resize range the platform reports for a sandbox it makes (null: none, so the general bounds apply). */
    resizeRange: FakeResizeRange | null = null;
    /** How long a read of a request still running is held before its 202 (the API's wait: up to 10 s). */
    requestHoldMs = 0;
    /**
     * Direct commands: the endpoint a create's 201 answers for the sandbox it made (redu answers `direct` only from a
     * direct create, to a caller that may run commands); null: none, as the API answers without SANDBOX_DIRECT_PORT.
     */
    directFor: ((sandboxId: string) => { address: string; token: string; ops?: string[] } | null) | null = null;
    /** How many GET /health the fake answered (the client's warm-up); they are not in `seen`. */
    health = 0;
    /** How many held reads the client cut before their answer (its request timeout ran out while redu still held them). */
    cutReads = 0;
    // -- lifecycle, limits, ended sandboxes, template builds, secrets, SSH, sessions through the platform --
    /** How many reads the next change of each kind stays running for (0: it answers at once). */
    pendingChange = { lifecycle: 0, secrets: 0, ssh: 0, build: 0, templateDelete: 0, lifecycleRead: 0, limits: 0, sshRead: 0 };
    /** How the next change of each kind ends (at once, or at its request's end), else it succeeds; `extra` goes into its error. */
    nextChangeFailure: Record<"lifecycle" | "secrets" | "ssh" | "build", (Answer & { extra?: Record<string, unknown> }) | null> = { lifecycle: null, secrets: null, ssh: null, build: null };
    /** Whether the idle pause can change. */
    idlePauseChangeable = true;
    /** The account's limits as the identity service has them. */
    limitsOf = { sandboxes: 10, vcpus: 16, memory_mb: 32768, disk_gb: 100 };
    /** Sandboxes that ended, by id, as redu's record keeps them. */
    readonly ended = new Map<string, { sandbox: Record<string, unknown>; project: string }>();
    /** Template builds, by id; and the templates they made, by id, with the snapshots that need each one. */
    readonly builds = new Map<string, { build: FakeBuild; project: string; log: string }>();
    readonly privateTemplates = new Map<string, { project: string; name: string; snapshots: { id: string; name: string | null }[] }>();
    /** Whether the platform offers sessions through its websocket: terminals for any sandbox, SSH. */
    streams = false;
    /** How many 202s the next session opens answer before one is ready. */
    pendingSessions = 0;
    // -- sandboxes with no end, and the free sandbox --
    /**
     * The platform's longest life in seconds (SANDBOX_MAX_LIFETIME_DAYS days), or
     * null for no cap (the setting 0: sandboxes with no end are offered, to accounts with a card).
     */
    platformMaxLifetimeS: number | null = 30 * 86400;
    /**
     * Whether the callers' account has a card (billing_customers.tier 'carded'). With none: 30 days at most and never no
     * end, and a create that does not say "free": false asks for the free
     * sandbox (freeGate). The fake's billing gates are not modelled otherwise.
     */
    card = true;
    /** The next create or extend that asks for no end answers 503 no_end_unavailable. */
    noEndUnavailable = false;
    /** Whether limits() carries no_end and max_lifetime_s (false: an API from before them). */
    limitsLifetime = true;
    /** What limits() says of the free sandbox; null: left out, as a failed read leaves it. */
    freeSandboxView: Record<string, unknown> | null = {
        available: true, reason: null, size: { vcpus: 1, memory_mb: 1024 }, hours_per_month: 50, hours_used: 12.5, hours_left: 37.5,
        month: "2026-12", resets_at: "2027-01-01T00:00:00.000Z", sandbox_id: null,
        counted: "Running and paused time counts (asleep is paused); suspended time does not. 50 hours a calendar month (UTC), across the account's free sandboxes of that month.",
        at_limit: "When the month's 50 hours are used, the free sandbox is deleted (within a few minutes) and no new one can be made until the 1st of the next month (UTC).",
        // its own longest life (the account's lifetime policy's `free`: 30 days)
        max_lifetime_s: NO_CARD_LIFETIME_S,
    };
    /**
     * Why the account cannot have its free sandbox now (FREE_UNAVAILABLE for an
     * account whose setup is not complete), answered first by a create that asks for it; null: it can.
     */
    freeAccountRefusal: Answer | null = null;
    /** The one-time tokens handed out, in order, and the sessions still open (a close of the terminal ends them). */
    readonly sessionTokens: string[] = [];
    openSessions: { sandbox: string; token: string; kind: "terminal" | "ssh" }[] = [];
    private nextNameId = 5243;
    private server: Server | null = null;
    url = "";

    constructor() {
        this.accounts.set("key-ok", { project: "proj-a", sub: "aaaaaaaa-0000-4000-8000-000000000001", allowed: true, scopes: ["sandbox:*"] });
        this.accounts.set("key-other", { project: "proj-b", sub: "aaaaaaaa-0000-4000-8000-000000000002", allowed: true, scopes: ["sandbox:*"] });
        this.accounts.set("key-star", { project: "proj-a", sub: "aaaaaaaa-0000-4000-8000-000000000001", allowed: true, scopes: ["*"] });
        this.accounts.set("key-closed", { project: "proj-c", sub: "aaaaaaaa-0000-4000-8000-000000000003", allowed: false, scopes: ["sandbox:*"] });
        // keys granted one route's scope each: a create alone, and a create with its commands
        this.accounts.set("key-create", { project: "proj-a", sub: "aaaaaaaa-0000-4000-8000-000000000001", allowed: true, scopes: ["sandbox:create"] });
        this.accounts.set("key-create-exec", { project: "proj-a", sub: "aaaaaaaa-0000-4000-8000-000000000001", allowed: true, scopes: ["sandbox:create", "sandbox:exec", "sandbox:request"] });
        this.tokens.set("session-token", { project: "proj-a", sub: "aaaaaaaa-0000-4000-8000-000000000001", allowed: true });
    }

    async start(): Promise<string> {
        this.server = createServer((req, res) => { void this.handle(req, res); });
        await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
        this.url = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
        return this.url;
    }

    async stop(): Promise<void> {
        if (!this.server) return;
        this.server.closeAllConnections();
        await new Promise<void>((resolve) => this.server!.close(() => resolve()));
        this.server = null;
    }

    inject(i: Injection): void {
        this.injections.push({ times: 1, ...i });
    }

    /** A running sandbox of the project, as the create workflow records it (every read shows its egress). */
    addSandbox(project: string, extra: Partial<FakeSandbox> = {}): FakeSandbox {
        const now = Date.now();
        const sandbox: FakeSandbox = {
            id: randomUUID(), name: null, template: "ubuntu-node", status: "running",
            created_at: new Date(now).toISOString(), expires_at: new Date(now + 3600_000).toISOString(), egress: allowAll(), ...extra,
        };
        this.rows.set(sandbox.id, { sandbox, project, deleted: false, deleting: false });
        return sandbox;
    }

    /** A volume of the project's, available unless the test says otherwise. */
    addVolume(project: string, extra: Partial<FakeVolume> = {}): FakeVolume {
        const v: FakeVolume = { id: randomUUID(), project, status: "available", ...extra };
        this.volumes.set(v.id.toLowerCase(), v);
        return v;
    }

    /** A snapshot of the project's, as the take's record keeps it (available, unless the test says otherwise). */
    addSnapshot(project: string, extra: Partial<FakeSnapshot> = {}): FakeSnapshot {
        const snapshot: FakeSnapshot = {
            id: randomUUID(), name: null, sandbox_id: randomUUID(), template: "ubuntu-node", status: "available",
            vcpus: 1, memory_mb: 1024, disk_gb: 4, size_bytes: 268435456, created_at: new Date().toISOString(), ...extra,
        };
        this.snapshots.set(snapshot.id, { snapshot, project, deleted: false });
        return snapshot;
    }

    /**
     * Records appended to a sandbox's event log, each with the next seq: a connection event (its seq and `at` filled in),
     * or "other" (a command line, say), which the log scans past and never shows.
     */
    logEgress(sandboxId: string, entries: Array<Record<string, unknown> | "other">): EgressRecord[] {
        const log = this.egressLogs.get(sandboxId) ?? [];
        let seq = log.length ? log[log.length - 1]!.seq : 0;
        const added = entries.map((e): EgressRecord => {
            seq++;
            return e === "other" ? { seq } : { seq, event: { at: new Date(1_763_600_000_000 + seq).toISOString(), ...e, seq } };
        });
        log.push(...added);
        this.egressLogs.set(sandboxId, log);
        return added;
    }

    /** A private network of the project's. */
    addNetwork(project: string, ipv4 = true): FakeNetwork {
        const n: FakeNetwork = { id: randomUUID(), project, ipv4 };
        this.networks.set(n.id, n);
        return n;
    }

    /** Records appended to a sandbox's audit log, each its own text as the sandbox service wrote it (or a withheld entry's). */
    logAudit(sandboxId: string, texts: string[]): void {
        this.auditLogs.set(sandboxId, [...(this.auditLogs.get(sandboxId) ?? []), ...texts]);
    }

    requestsTo(method: string, path: RegExp): SeenRequest[] {
        return this.seen.filter((r) => r.method === method && path.test(r.path));
    }

    // -- plumbing ----------------------------------------------------------------------------------------------------

    private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
        // the connection closed before this answer was sent: the client cut the request (its timeout ran out)
        let cut = false;
        res.on("close", () => { if (!res.writableFinished) cut = true; });
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const rawBuf = Buffer.concat(chunks);
        const raw = rawBuf.toString("utf8");
        const url = new URL(req.url ?? "/", "http://fake");
        const method = req.method ?? "GET";
        const path = url.pathname;
        let body: unknown;
        let badJson = false;
        // express.json() reads a JSON body; the files route reads a raw one (application/octet-stream)
        const octet = /^application\/octet-stream/i.test(String(req.headers["content-type"] ?? ""));
        if (raw.length > 0 && !octet) {
            try { body = JSON.parse(raw); } catch { badJson = true; }
        }
        // GET /health: the API's own, with no credential (the client's warm-up opens its connection with it). Not a
        // sandbox route, so not in `seen`.
        if (method === "GET" && path === "/health") {
            this.health += 1;
            res.setHeader("content-type", "application/json; charset=utf-8");
            res.end(JSON.stringify({ status: "ok" }));
            return;
        }
        this.seen.push({ method, path, headers: req.headers, body, raw: rawBuf, query: url.searchParams, at: Date.now() });

        const inj = this.injections.find((i) => (i.method === undefined || i.method === method) && (i.path === undefined || i.path.test(path)) && (i.times ?? 1) > 0);
        if (inj) {
            inj.times = (inj.times ?? 1) - 1;
            if (inj.drop) { req.socket.destroy(); return; }
            if (inj.respond) {
                const r = inj.respond;
                res.statusCode = r.status;
                for (const [k, v] of Object.entries(r.headers ?? {})) res.setHeader(k, v);
                if (r.json !== undefined) { res.setHeader("content-type", "application/json; charset=utf-8"); res.end(JSON.stringify(r.json)); return; }
                res.setHeader("content-type", r.contentType ?? "text/html");
                res.end(r.text ?? "");
                return;
            }
        }
        const dropAfter = !!inj?.dropAfter;
        const replaceAfter = inj?.replaceAfter;
        const sendBytes = (status: number, data: Buffer, headers: Record<string, string>) => {
            if (dropAfter) { req.socket.destroy(); return; }
            res.statusCode = status;
            for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
            res.setHeader("content-type", "application/octet-stream");
            res.end(data);
        };
        const send = (status: number, json?: unknown, headers: Record<string, string> = {}) => {
            if (dropAfter) { req.socket.destroy(); return; }
            if (replaceAfter) {
                res.statusCode = replaceAfter.status;
                res.setHeader("content-type", replaceAfter.contentType ?? "text/html");
                res.end(replaceAfter.text);
                return;
            }
            res.statusCode = status;
            for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
            if (json === undefined) { res.end(); return; }
            res.setHeader("content-type", "application/json; charset=utf-8");
            res.end(JSON.stringify(json));
        };
        const answer = (a: Answer) => send(a.status, { error: { code: a.code, message: a.message, ...(a.hint ? { hint: a.hint } : {}) } }); // an answer's body
        const sendText = (status: number, text: string) => {
            if (dropAfter) { req.socket.destroy(); return; }
            if (replaceAfter) return send(status);
            res.statusCode = status;
            res.setHeader("content-type", "application/json; charset=utf-8");
            res.end(text);
        };

        if (badJson) return send(400, { error: { code: "bad_json", message: "The request body is not valid JSON." } }); // the API body error handler

        if (path === "/v1/capabilities" && method === "GET") return this.capabilities(req, send);

        // -- auth, as the API checks it: the API key or token, the key's scopes, then each route's own check --
        const key = req.headers["x-api-key"];
        let who: Account | undefined;
        if (typeof key === "string") {
            who = this.accounts.get(key);
            // 401 "Invalid API Key", with the 401's code from the error envelope
            if (!who) return send(401, { error: { code: "unauthorized", message: "Invalid API Key" } });
            const scopes = who.scopes ?? ["*"];
            // the sandbox rows are explicitScope: sandbox:* or the route's own sandbox:<action> (modelled for the create,
            // a command and a request's read; every other route here asks sandbox:*)
            const own = ownScopeOf(method, path);
            if (!scopes.includes("sandbox:*") && !(own && scopes.includes(own))) {
                const named = own ?? "sandbox:list";
                return send(403, { error: {
                    code: "insufficient_scope", message: `This API key lacks the '${named}' scope required for this request.`,
                    required_scope: named, granted_scopes: scopes,
                    hint: `Sandboxes are a preview open to some accounts only, and need a key granted '${named}' or 'sandbox:*': a full-access '*' key does not include them.`,
                } });
            }
        } else {
            const auth = req.headers.authorization;
            const token = typeof auth === "string" && auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
            who = this.tokens.get(token);
            if (!who) {
                // a refused session token: a plain-text 403 from the auth layer
                res.statusCode = 403;
                res.setHeader("content-type", "text/plain");
                res.end("Access denied");
                return;
            }
        }
        if (!path.startsWith("/v1/sandboxes")) return send(404, { error: { code: "not_found", message: "Not found" } });
        // every sandbox route, after the token check
        if (!who.allowed) return send(403, { error: { code: "sandboxes_not_available", message: "Sandboxes are not available for this account yet." } });

        const rest = path.slice("/v1/sandboxes".length).replace(/\/$/, "");
        const parts = rest.split("/").filter(Boolean).map(decodeURIComponent);
        const hdrKey = req.headers["idempotency-key"];
        const range = req.headers.range;
        const ctx: Ctx = {
            who, body, send, sendText, answer, sendBytes, raw: rawBuf, query: url.searchParams, range: typeof range === "string" ? range : null,
            scopes: typeof key === "string" ? (who.scopes ?? ["*"]) : null,
            idempotencyKey: typeof hdrKey === "string" && hdrKey.length > 0 ? hdrKey : null,
            gone: () => cut || req.socket.destroyed,
        };

        // in its order (/snapshots before /:id, so it is never read as an id)
        if (method === "GET" && parts.length === 1 && parts[0] === "templates") return this.getTemplates(ctx);
        if (method === "GET" && parts.length === 1 && parts[0] === "snapshots") return this.getSnapshots(ctx);
        if (method === "GET" && parts.length === 2 && parts[0] === "snapshots") return this.getSnapshot(ctx, parts[1]!);
        if (method === "DELETE" && parts.length === 2 && parts[0] === "snapshots") return this.deleteSnapshot(ctx, parts[1]!);
        if (method === "GET" && parts.length === 2 && parts[0] === "requests") return void this.getRequest(ctx, parts[1]!);
        // /templates/builds, /templates/:template_id and /limits before /:id
        if (method === "GET" && parts.length === 1 && parts[0] === "limits") return this.getLimits(ctx);
        if (parts[0] === "templates" && parts[1] === "builds") {
            if (method === "POST" && parts.length === 2) return this.postBuild(ctx);
            if (method === "GET" && parts.length === 2) return this.getBuilds(ctx);
            if (method === "GET" && parts.length === 3) return this.getBuild(ctx, parts[2]!);
            if (method === "DELETE" && parts.length === 3) return this.deleteBuild(ctx, parts[2]!);
        }
        if (method === "DELETE" && parts.length === 2 && parts[0] === "templates") return this.deletePrivateTemplate(ctx, parts[1]!);
        if (method === "GET" && parts.length === 2 && parts[1] === "lifecycle") return this.getLifecycle(ctx, parts[0]!);
        if (method === "PUT" && parts.length === 2 && parts[1] === "lifecycle") return this.putLifecycle(ctx, parts[0]!);
        if ((method === "PUT" || method === "DELETE") && parts.length === 2 && parts[1] === "secrets") return this.changeSecrets(ctx, parts[0]!, method);
        if (method === "GET" && parts.length === 2 && parts[1] === "ssh") return this.getSsh(ctx, parts[0]!);
        if (method === "POST" && parts.length === 2 && parts[1] === "ssh") return this.postSsh(ctx, parts[0]!);
        if ((method === "POST" || method === "DELETE") && parts.length === 3 && parts[1] === "ssh" && parts[2] === "keys") return this.changeSshKeys(ctx, parts[0]!, method);
        if (method === "POST" && parts.length === 2 && parts[1] === "fork") return this.postFork(ctx, parts[0]!);
        if (method === "POST" && parts.length === 2 && parts[1] === "snapshots") return this.postSnapshot(ctx, parts[0]!);
        if (method === "GET" && parts.length === 3 && parts[1] === "egress" && parts[2] === "log") return this.getEgressLog(ctx, parts[0]!);
        if (method === "GET" && parts.length === 2 && parts[1] === "audit") return this.getAuditLog(ctx, parts[0]!);
        if (method === "POST" && parts.length === 2 && parts[1] === "resize") return this.postResize(ctx, parts[0]!);
        if (method === "PUT" && parts.length === 2 && parts[1] === "egress") return this.putEgress(ctx, parts[0]!);
        if (method === "GET" && parts.length === 0) return this.getList(ctx);
        if (method === "POST" && parts.length === 0) return this.postCreate(ctx);
        if (method === "GET" && parts.length === 1) return this.getOne(ctx, parts[0]!);
        if (method === "POST" && parts.length === 2 && parts[1] === "exec") return this.postExec(ctx, parts[0]!);
        if (method === "POST" && parts.length === 2 && parts[1] === "dns") return this.postDns(ctx, parts[0]!);
        if (method === "DELETE" && parts.length === 3 && parts[1] === "dns") return this.deleteDns(ctx, parts[0]!, parts[2]!);
        if (method === "POST" && parts.length === 2 && parts[1] === "terminal") return this.postTerminal(ctx, parts[0]!);
        if (method === "DELETE" && parts.length === 2 && parts[1] === "terminal") return this.deleteTerminal(ctx, parts[0]!);
        if (method === "POST" && parts.length === 2 && parts[1] === "extend") return this.postExtend(ctx, parts[0]!);
        if (method === "POST" && parts.length === 2 && (parts[1] === "pause" || parts[1] === "resume" || parts[1] === "suspend")) {
            return this.postState(ctx, parts[0]!, parts[1]);
        }
        if (method === "GET" && parts.length === 2 && parts[1] === "files") return this.getFile(ctx, parts[0]!);
        if (method === "PUT" && parts.length === 2 && parts[1] === "files") return this.putFile(ctx, parts[0]!);
        if (method === "POST" && parts.length === 2 && parts[1] === "commands") return this.postCommand(ctx, parts[0]!);
        if (method === "GET" && parts.length === 2 && parts[1] === "commands") return this.listCommands(ctx, parts[0]!);
        if (method === "GET" && parts.length === 3 && parts[1] === "commands") return this.getCommand(ctx, parts[0]!, parts[2]!);
        if (method === "DELETE" && parts.length === 3 && parts[1] === "commands") return this.deleteCommand(ctx, parts[0]!, parts[2]!);
        if (method === "DELETE" && parts.length === 1) return this.deleteOne(ctx, parts[0]!);
        return send(404, { error: { code: "not_found", message: "Not found" } });
    }

    private capabilities(req: IncomingMessage, send: (s: number, j?: unknown) => void): void {
        const key = req.headers["x-api-key"];
        const who = typeof key === "string" ? this.accounts.get(key) : undefined;
        send(200, { service: "redu.cloud", base_url: "/v1", sandboxes: who?.allowed ? { enabled: true, routes: ["GET /v1/sandboxes"] } : { enabled: false } });
    }

    private workflow(id: string, w: Workflow): void {
        this.workflows.set(id, w);
    }

    private releaseVolumes(s: FakeSandbox): void {
        for (const v of s.volumes ?? []) {
            const vol = this.volumes.get(v.volume_id);
            if (vol) vol.status = "available";
        }
    }

    private validationError(send: (s: number, j?: unknown) => void, message: string, path: (string | number)[] = []): void {
        // validate(): a zod issue without a named code is validation_error, with every issue in details
        send(400, { error: { code: "validation_error", message, details: [{ code: "custom", message, path }] } });
    }

    /**
     * With a card, the platform's setting (no cap: no end on offer, and a
     * finite timeout_s at most 365 days at once); with no card, 30 days whatever the setting, and never no end. The free
     * sandbox (`free`: the free sandbox's lifetime policy), whatever the account: 30 days, and never no end.
     */
    lifetimePolicy(free = false): LifetimePolicy {
        const platform = this.platformMaxLifetimeS;
        if (free || !this.card) {
            const max = platform === null ? NO_CARD_LIFETIME_S : Math.min(platform, NO_CARD_LIFETIME_S);
            return { maxLifetimeS: max, maxTimeoutS: max, noEnd: free ? "not_for_free" : platform === null ? "needs_card" : "not_offered" };
        }
        return { maxLifetimeS: platform, maxTimeoutS: platform ?? LIFETIME_CEILING_S, noEnd: platform === null ? true : "not_offered" };
    }

    /**
     * Why a timeout_s fails its schema, or null: a create's and an extend's take 0 (no end) where the platform
     * offers it, a fork's and a lifecycle change's are finite; a
     * finite one is 60 to the platform's largest (its longest life, or the 365-day ceiling with no cap).
     */
    private timeoutSchemaIssue(t: unknown, noEndAllowed: boolean): string | null {
        const offered = this.platformMaxLifetimeS === null;
        const max = this.platformMaxLifetimeS ?? LIFETIME_CEILING_S;
        if (typeof t !== "number" || !Number.isInteger(t)) return "Expected an integer, received " + typeof t;
        if (t === 0 && noEndAllowed) {
            return offered ? null : `timeout_s 0 asks for a sandbox with no end, which is not offered yet: give timeout_s in seconds, 60 to ${secondsText(max)}.`;
        }
        if (t < 60) return noEndAllowed && offered ? "timeout_s is at least 60, or 0 for a sandbox with no end." : "Number must be greater than or equal to 60";
        if (t > max) return `timeout_s is at most ${secondsText(max)}`;
        return null;
    }

    /**
     * What the route refuses after its schema, by the caller's own policy: no end for the
     * free sandbox (403 free_sandbox_options, FREE_NO_END), for an account with no card (403 no_end_needs_card), where it
     * is not offered, or with volumes (a 400 issue on timeout_s); a finite timeout_s above the policy's own longest life
     * (no card, or the free sandbox: 30 days), with the free sandbox's lifetime text or the no-card lifetime text.
     */
    private lifetimeRefusal(c: Ctx, t: number, volumes: boolean, free = false): boolean {
        const p = this.lifetimePolicy(free);
        if (t === 0) {
            if (p.noEnd === "not_for_free") { c.answer(ANSWERS.FREE_NO_END); return true; }
            if (p.noEnd === "needs_card") { c.answer(ANSWERS.NO_END_NEEDS_CARD); return true; }
            if (p.noEnd !== true) { this.validationError(c.send, "timeout_s 0 asks for a sandbox with no end, which is not offered yet.", ["timeout_s"]); return true; }
            if (volumes) { this.validationError(c.send, NO_END_WITH_VOLUMES_TEXT, ["timeout_s"]); return true; }
            return false;
        }
        if (t > p.maxTimeoutS) {
            this.validationError(c.send, p.noEnd === "not_for_free"
                ? `timeout_s is at most ${secondsText(p.maxTimeoutS)} for the free sandbox: give a shorter timeout_s, or create a paid sandbox for a longer life.`
                : `timeout_s is at most ${secondsText(p.maxTimeoutS)} for an account with no card: add a payment method for longer lives, or give a shorter timeout_s.`, ["timeout_s"]);
            return true;
        }
        return false;
    }

    private liveRow(id: string, project: string): Row | null {
        // the project's row, not deleted
        const r = this.rows.get(id);
        return r && r.project === project && !r.deleted ? r : null;
    }

    /** With billing on, its price. */
    private snapView(s: FakeSnapshot): FakeSnapshot & { price?: ReturnType<typeof fakeSnapshotPrice> } {
        return this.spendCaps ? { ...s, price: fakeSnapshotPrice(s.size_bytes) } : s;
    }

    private shown(r: Row): FakeSandbox {
        if (!this.spendCaps) {
            const { spend: _s, max_spend: _m, spend_updated_at: _u, ...old } = r.sandbox;
            return old;
        }
        // with billing on: spend 0 and spend_updated_at null at create
        return { spend: 0, max_spend: null, spend_updated_at: null, ...r.sandbox };
    }

    // -- routes ------------------------------------------------------------------------------------------------------

    private getTemplates(c: Ctx): void {
        // 200 { templates }, or 202 pending("Ask again in a moment.") under a sandbox-templates-... id
        if (this.pendingReads.templates > 0) {
            this.pendingReads.templates--;
            return c.send(202, pending(`sandbox-templates-${c.who.project}-${randomUUID()}`, "Ask again in a moment."));
        }
        if (!this.spendCaps) return c.send(200, { templates: this.templates });
        // with billing on, each template has its price (vcpus, memory_mb)
        c.send(200, { templates: this.templates.map((t) => ({ ...t, price: fakeTemplatePrice(t.vcpus, t.memory_mb) })) });
    }

    private getList(c: Ctx): void {
        // state live (the default) or ended; limit and cursor with state=ended only
        const state = c.query.get("state") ?? "live";
        if (state !== "live" && state !== "ended") return this.validationError(c.send, "state is live (the default) or ended", ["state"]);
        if (state !== "ended" && (c.query.has("limit") || c.query.has("cursor"))) {
            return this.validationError(c.send, "limit and cursor page through ended sandboxes: send them with state=ended", ["state"]);
        }
        if (state === "ended") return this.listEnded(c);
        // 200 { sandboxes }, the caller's live sandboxes
        if (this.pendingReads.list > 0) {
            this.pendingReads.list--;
            return c.send(202, pending(`sandbox-list-${c.who.project}-${randomUUID()}`, "Ask again in a moment."));
        }
        c.send(200, { sandboxes: [...this.rows.values()].filter((r) => r.project === c.who.project && !r.deleted).map((r) => this.shown(r)) });
    }

    private getOne(c: Ctx, id: string): void {
        // the sandbox id in the path
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        const state = c.query.get("state") ?? "live";
        if (state !== "live" && state !== "ended") return this.validationError(c.send, "state is live (the default) or ended", ["state"]);
        if (state === "ended") return this.getEndedOne(c, id);
        const r = this.liveRow(id, c.who.project);
        if (!r) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        if (this.pendingReads.get > 0) {
            this.pendingReads.get--;
            return c.send(202, pending(`sandbox-get-${id}-${randomUUID()}`, "Ask again in a moment."));
        }
        c.send(200, this.shown(r));
    }

    private postCreate(c: Ctx): void {
        // createSandboxSchema (strict), plus max_spend once the API has spend caps; adds
        // snapshot (exactly one of template and snapshot) and egress
        const b = c.body;
        if (!b || typeof b !== "object" || Array.isArray(b)) return this.validationError(c.send, "Expected object, received undefined");
        // free (a boolean) asks for the account's free sandbox, or for a paid one
        // exec: the create's first command (the API of 3 Dec 2026), the exec route's own body
        const known = new Set(["template", "snapshot", "name", "timeout_s", "env", "public", "egress", "vcpus", "memory_mb", "disk_gb", "network_id", "volumes", "idle_pause_s", "secrets", "free", "exec", ...(this.spendCaps ? ["max_spend"] : [])]);
        const unknown = Object.keys(b).filter((k) => !known.has(k));
        if (unknown.length) return this.validationError(c.send, `Unrecognized key(s) in object: ${unknown.map((k) => `'${k}'`).join(", ")}`);
        const body = b as Record<string, unknown>;
        if ((body.template === undefined) === (body.snapshot === undefined)) {
            return this.validationError(c.send, "Give exactly one of template (see GET /v1/sandboxes/templates) or snapshot (see GET /v1/sandboxes/snapshots)");
        }
        if (body.template !== undefined && (typeof body.template !== "string" || body.template.trim().length === 0)) {
            return this.validationError(c.send, "String must contain at least 1 character(s)", ["template"]);
        }
        // exec: the exec route's own body (execSandboxSchema: strict, one form, timeout_ms 1000 to 30000)
        if (body.exec !== undefined) {
            const issue = commandIssue(body.exec);
            if (issue) return this.validationError(c.send, issue, ["exec"]);
        }
        if (body.snapshot !== undefined && (typeof body.snapshot !== "string" || !UUID.test(body.snapshot))) {
            return this.validationError(c.send, "snapshot is a snapshot id (see GET /v1/sandboxes/snapshots)", ["snapshot"]);
        }
        // the size fields, network_id (a UUID, lowercased), their combinations
        const whole = (v: unknown) => typeof v === "number" && Number.isInteger(v);
        if (body.vcpus !== undefined && (!whole(body.vcpus) || (body.vcpus as number) < 1 || (body.vcpus as number) > 4)) {
            return this.validationError(c.send, "vcpus is 1 to 4", ["vcpus"]);
        }
        if (body.memory_mb !== undefined && (!whole(body.memory_mb) || ![1024, 2048, 4096, 8192].includes(body.memory_mb as number))) {
            return this.validationError(c.send, "memory_mb is one of 1024, 2048, 4096, 8192", ["memory_mb"]);
        }
        // idle_pause_s and the secrets list (1 to 16 at create, each name once, not in env)
        if (body.idle_pause_s !== undefined && !idlePauseOk(body.idle_pause_s)) return this.validationError(c.send, IDLE_PAUSE_TEXT, ["idle_pause_s"]);
        let secrets: FakeSecret[] | undefined;
        if (body.secrets !== undefined) {
            const v = checkSecrets(body.secrets, false);
            if (!v.ok) return this.validationError(c.send, v.message, ["secrets", ...v.path]);
            const env = (body.env ?? {}) as Record<string, unknown>;
            const clash = v.secrets.findIndex((x) => Object.prototype.hasOwnProperty.call(env, x.name));
            if (clash >= 0) return this.validationError(c.send, "A secret's name is its own env variable: leave it out of env", ["secrets", clash, "name"]);
            secrets = v.secrets;
        }
        if (body.disk_gb !== undefined && (!whole(body.disk_gb) || (body.disk_gb as number) < 1 || (body.disk_gb as number) > 10)) {
            return this.validationError(c.send, "disk_gb is 1 to 10", ["disk_gb"]);
        }
        if (body.network_id !== undefined && (typeof body.network_id !== "string" || !UUID.test(body.network_id))) {
            return this.validationError(c.send, "network_id is the id of one of your private networks (see GET /v1/private_networks)", ["network_id"]);
        }
        if (body.snapshot !== undefined && (body.vcpus !== undefined || body.memory_mb !== undefined || body.disk_gb !== undefined)) {
            return this.validationError(c.send, "A sandbox made from a snapshot has the snapshot's size: leave out vcpus, memory_mb and disk_gb", ["snapshot"]);
        }
        if (body.public === true && body.network_id !== undefined) {
            return this.validationError(c.send, "Give public or network_id, not both: public puts the sandbox on your default network, where your machines are", ["network_id"]);
        }
        // 1 to 2 volumes, from a template only
        let volumes: FakeVolumeAsk[] | undefined;
        if (body.volumes !== undefined) {
            const v = normalizeVolumes(body.volumes);
            if (!v.ok) return this.validationError(c.send, v.message, ["volumes", ...v.path]);
            volumes = v.volumes;
        }
        if (body.snapshot !== undefined && body.volumes !== undefined) {
            return this.validationError(c.send, "A sandbox made from a snapshot cannot be given volumes at its create: create it from a template", ["volumes"]);
        }
        // volumes only while they are on, before anything is started
        if (volumes && !this.volumesOffered) return c.answer(ANSWERS.VOLUMES_UNAVAILABLE);
        // a first command: an API key needs what POST /v1/sandboxes/:id/exec needs (sandbox:exec or sandbox:*); a session
        // passes; nothing is started on a refusal
        if (body.exec !== undefined && c.scopes && !c.scopes.includes("sandbox:*") && !c.scopes.includes("sandbox:exec")) {
            return c.send(403, { error: {
                code: "insufficient_scope", message: "This API key lacks the 'sandbox:exec' scope required for this request.",
                required_scope: "sandbox:exec", granted_scopes: c.scopes, hint: EXEC_SCOPE_HINT,
            } });
        }
        const networkId = typeof body.network_id === "string" ? body.network_id.toLowerCase() : undefined;
        let egress: FakeEgress | undefined;
        if (body.egress !== undefined) {
            const e = normalizeEgress(body.egress);
            if (!e.ok) return this.validationError(c.send, e.message, ["egress", ...e.path]);
            egress = e.policy;
        }
        // 60 to the platform's largest, or 0 (no end) where the platform offers it; and
        // a create's refine: no end is never given to a sandbox with volumes
        const timeout = body.timeout_s ?? 3600;
        const timeoutIssue = this.timeoutSchemaIssue(timeout, true);
        if (timeoutIssue) return this.validationError(c.send, timeoutIssue, ["timeout_s"]);
        if (timeout === 0 && volumes?.length) return this.validationError(c.send, NO_END_WITH_VOLUMES_TEXT, ["timeout_s"]);
        if (body.free !== undefined && typeof body.free !== "boolean") return this.validationError(c.send, "Expected boolean, received " + typeof body.free, ["free"]);
        // max_spend: at least GBP 0.10, at most 1000, with the schema's own messages
        if (this.spendCaps && body.max_spend !== undefined) {
            if (typeof body.max_spend !== "number" || !Number.isFinite(body.max_spend)) return this.validationError(c.send, "Expected number, received " + typeof body.max_spend, ["max_spend"]);
            if (body.max_spend < 0.1) return this.validationError(c.send, "A spend cap is at least GBP 0.10", ["max_spend"]);
            if (body.max_spend > 1000) return this.validationError(c.send, "A spend cap is at most GBP 1000", ["max_spend"]);
        }
        // "free": true, or a create of an account with no card that does not say "free": false, is the free sandbox:
        // the account's free tier (why the account cannot have it), its options (403 free_sandbox_options: the free
        // sandbox's create check, timeout_s 0 included), then the redu MCP's signature, which no request of this
        // client's carries (403 free_sandbox_mcp_only)
        if (body.free === true || (body.free === undefined && !this.card)) {
            if (this.freeAccountRefusal) return c.answer(this.freeAccountRefusal);
            const other = body.snapshot !== undefined || (body.vcpus !== undefined && body.vcpus !== 1) || (body.memory_mb !== undefined && body.memory_mb !== 1024)
                || body.disk_gb !== undefined || body.public === true || body.network_id !== undefined || (volumes?.length ?? 0) > 0 || body.max_spend !== undefined
                || timeout === 0;
            return c.answer(other ? ANSWERS.FREE_OPTIONS_REFUSED : ANSWERS.FREE_MCP_ONLY);
        }
        // then the sandbox service's own refusal of no end (503 no_end_unavailable)
        if (this.lifetimeRefusal(c, timeout as number, false)) return;
        if (timeout === 0 && this.noEndUnavailable) {
            this.noEndUnavailable = false;
            return c.answer(ANSWERS.NO_END_UNAVAILABLE);
        }
        const noEnd = timeout === 0;
        // from a snapshot, the caller's live snapshot row first (404), available only (409), and the
        // sandbox is recorded with the snapshot's template
        let snap: FakeSnapshot | undefined;
        if (typeof body.snapshot === "string") {
            const row = this.snapshots.get(body.snapshot);
            if (!row || row.project !== c.who.project || row.deleted) return c.answer(ANSWERS.SNAPSHOT_NOT_FOUND);
            if (row.snapshot.status !== "available") return c.answer(ANSWERS.SNAPSHOT_UNAVAILABLE);
            snap = row.snapshot;
        }
        const template = snap ? { name: snap.template } : this.templates.find((t) => t.name === body.template || t.id === body.template);
        // the create's workflow refuses a size its template cannot be made at, or a network
        // that is not the caller's or has no IPv4 subnet, before anything is made
        if (networkId !== undefined) {
            const net = this.networks.get(networkId);
            if (!net || net.project !== c.who.project) return c.answer(ANSWERS.NETWORK_NOT_FOUND);
            if (!net.ipv4) return c.answer(ANSWERS.NETWORK_UNUSABLE);
        }
        if (this.sizeUnsupported && template && !snap) {
            this.sizeUnsupported = false;
            return c.answer(ANSWERS.SIZE_UNSUPPORTED);
        }
        const tpl = template && !snap ? this.templates.find((t) => t.name === template.name) : undefined;
        // the create's workflow checks each volume with the caller's token; nothing is made
        const volumeFailure = volumes ? this.volumeRefusal(c.who.project, volumes) : null;
        const op = randomUUID();
        const wf = `sandbox-create-${op}`;
        const make = (): FakeSandbox => {
            const s = this.addSandbox(c.who.project, {
                name: typeof body.name === "string" ? body.name : null,
                template: template?.name ?? String(body.template),
                // its end timeout_s from now; with no end expires_at and max_expires_at null
                ...(noEnd ? { expires_at: null, max_expires_at: null } : { expires_at: new Date(Date.now() + (timeout as number) * 1000).toISOString() }),
                ...(body.public === true ? { public: true as const, dns: [] } : {}),
                ...(this.spendCaps && typeof body.max_spend === "number" ? { max_spend: body.max_spend, spend: 0 } : {}),
                ...(snap ? { from_snapshot: snap.id } : {}),
                // its size (the template's, or what the create asked for: disk_gb at least),
                // and the private network it was created on
                ...(tpl ? {
                    vcpus: typeof body.vcpus === "number" ? body.vcpus : tpl.vcpus,
                    memory_mb: typeof body.memory_mb === "number" ? body.memory_mb : tpl.memory_mb,
                    disk_gb: Math.max(tpl.disk_gb, typeof body.disk_gb === "number" ? body.disk_gb : 0),
                } : {}),
                ...(networkId !== undefined ? { network_id: networkId } : {}),
                // its volumes as the platform reports them, and its own resize range
                ...(volumes ? { volumes: volumes.map((v) => ({ volume_id: v.id, mount_path: v.mount_path ?? `/mnt/volumes/${v.id}`, status: "attached" })) } : {}),
                ...(this.resizeRange && tpl ? { resize_range: { ...this.resizeRange } } : {}),
                // its idle pause, and its secrets' names and hosts (the values go to the sandbox, never into a read)
                ...(typeof body.idle_pause_s === "number" ? { idle_pause_s: body.idle_pause_s } : {}),
                ...(secrets ? { secrets: secrets.map((x) => ({ name: x.name, hosts: x.hosts })) } : {}),
            });
            for (const v of volumes ?? []) this.volumes.get(v.id)!.status = "in-use";
            // its rules hold from its created_at, and every read shows them (allow-all without any)
            if (egress) s.egress = { ...egress, updated_at: s.created_at };
            return s;
        };
        if (this.pendingReads.create === 0 && this.nextCreateFailure) {
            // a failure answered at once (the create's wait saw its workflow fail): as the route answers it
            const failure = this.nextCreateFailure;
            this.nextCreateFailure = null;
            return c.answer(failure);
        }
        if (this.pendingReads.create > 0) {
            // 202 with where its outcome shows; the workflow runs on and ends with the sandbox or a failure
            const reads = this.pendingReads.create;
            this.pendingReads.create = 0;
            const failure = this.nextCreateFailure ?? volumeFailure ?? (template ? undefined : ANSWERS.SANDBOX_TEMPLATE_NOT_FOUND);
            this.nextCreateFailure = null;
            const w: Workflow = { project: c.who.project, reads, ...(failure ? { failure } : {}) };
            if (!failure) w.onDone = () => { const made = make(); w.value = { ...this.shown(this.rows.get(made.id)!), ...this.createExec(body.exec, made.id) }; };
            this.workflow(wf, w);
            return c.send(202, pending(wf, `GET ${requestPath(wf)} answers 201 with the sandbox once it is running, or why the create failed. The sandbox also shows up in GET /v1/sandboxes when it is ready.`));
        }
        if (!template) return c.answer(ANSWERS.SANDBOX_TEMPLATE_NOT_FOUND);
        if (volumeFailure) return c.answer(volumeFailure);
        const s = make();
        const direct = this.directFor?.(s.id) ?? null;
        c.send(201, { ...this.shown(this.rows.get(s.id)!), ...(direct ? { direct } : {}), ...this.createExec(body.exec, s.id) });
    }

    /**
     * What a create's 201 says of its first command (the API of 3 Dec 2026): { exec: result } as POST .../exec answers
     * 200, or { exec: { error: { code, message, hint } } } in the exec route's words with the create's hint
     * (nextCreateExec), nothing for a create without one, or nothing at all when nextCreateExec is "missing".
     */
    private createExec(asked: unknown, sandboxId: string): { exec?: unknown } {
        if (asked === undefined) return {};
        const step = this.nextCreateExec;
        this.nextCreateExec = null;
        this.createExecsRun++;
        if (step === "missing") return {};
        if (step && "answer" in step) {
            const a = step.answer;
            return { exec: { error: { code: a.code, message: a.message, hint: `The sandbox was made. POST /v1/sandboxes/${sandboxId}/exec runs a command in it.` } } };
        }
        const b = asked as Record<string, unknown>;
        const command = Array.isArray(b.argv) ? (b.argv as string[]).join(" ") : String(b.command);
        return { exec: { exit_code: 0, signal: null, stdout: `ran: ${command}\n`, stderr: "", stdout_truncated: false, stderr_truncated: false, duration_ms: 12.5, ...(step?.result ?? {}) } };
    }

    private postExec(c: Ctx, id: string): void {
        // a command run
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        const b = (c.body ?? {}) as Record<string, unknown>;
        const extra = Object.keys(b).filter((k) => !["argv", "command", "env", "cwd", "stdin", "timeout_ms"].includes(k));
        if (extra.length) return this.validationError(c.send, `Unrecognized key(s) in object: ${extra.map((k) => `'${k}'`).join(", ")}`);
        if ((b.argv === undefined) === (b.command === undefined)) {
            return this.validationError(c.send, "Send either argv (a program and its arguments) or command (run by /bin/sh -c), not both");
        }
        const row = this.liveRow(id, c.who.project);
        if (!row) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        // a paused sandbox refuses a command; a suspended one is resumed by it (resumed: true)
        if (row.sandbox.status === "paused") return c.answer(ANSWERS.SANDBOX_NOT_RUNNING);
        const resumed = row.sandbox.status === "suspended";
        if (resumed) row.sandbox.status = "running";
        const timeout_ms = typeof b.timeout_ms === "number" ? b.timeout_ms : 30000; // default
        const digest = createHash("sha256").update(JSON.stringify([id, b.argv ?? null, b.command ?? null, b.env ?? null, b.cwd ?? null, b.stdin ?? null, timeout_ms])).digest("hex");
        const keyed = c.idempotencyKey !== null;
        // a keyed run's id, or a random id per request
        const wf = keyed ? `sandbox-exec-key-${createHash("sha256").update(JSON.stringify([c.who.project, c.idempotencyKey])).digest("hex")}` : `sandbox-exec-${id}-${randomUUID()}`;
        let run = this.runs.get(wf);
        if (run) {
            // a run's attach: another project's run, or another command's, is never answered from
            if (run.project !== c.who.project || run.digest !== digest) return c.answer(keyed ? KEY_REUSED : ANSWERS.SANDBOX_EXEC_OUTCOME_UNKNOWN);
        } else {
            // one run per id: the command runs once per id
            this.runsStarted++;
            const command = Array.isArray(b.argv) ? (b.argv as string[]).join(" ") : String(b.command);
            const steps = this.execPlans.shift() ?? [{ result: {} }];
            run = { project: c.who.project, digest, steps: steps.map((s) => typeof s === "object" && "result" in s ? { result: { stdout: `ran: ${command}\n`, ...s.result } } : s), served: 0, keyed };
            this.runs.set(wf, run);
        }
        const step = run.steps[Math.min(run.served, run.steps.length - 1)]!;
        run.served++;
        if (step === "pending") return c.send(202, execPending(wf));
        if ("answer" in step) {
            // the run's own failure; a keyed failure that ran nothing
            // carries EXEC_KEYED_RAN_NOTHING_HINT
            const a = step.answer;
            return c.answer(keyed && RAN_NOTHING.has(a.code) ? { ...a, hint: EXEC_KEYED_RAN_NOTHING_HINT } : a);
        }
        // 200 with the run's result
        // duration_ms carries a fraction, as production's does (the API passes the service's figure through)
        c.send(200, { exit_code: 0, signal: null, stdout: "", stderr: "", stdout_truncated: false, stderr_truncated: false, duration_ms: 12.5, ...(resumed ? { resumed: true } : {}), ...step.result });
    }

    private deleteOne(c: Ctx, id: string): void {
        // a sandbox's delete; deleteSandboxBodySchema: no field allowed
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        if (c.body !== undefined && (typeof c.body !== "object" || c.body === null || Object.keys(c.body).length > 0)) {
            return this.validationError(c.send, "Unrecognized key(s) in object");
        }
        const r = this.liveRow(id, c.who.project);
        if (!r) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        const wf = `sandbox-delete-${id}-${randomUUID()}`;
        // a deleted sandbox's volumes are unmounted and detached, and keep their data
        const gone = () => { r.deleted = true; r.deleting = false; this.releaseVolumes(r.sandbox); };
        if (this.pendingReads.delete > 0) {
            r.deleting = true;
            this.workflow(wf, { project: c.who.project, reads: this.pendingReads.delete, value: { id, deleted: true }, onDone: gone });
            this.pendingReads.delete = 0;
            return c.send(202, pending(wf, `GET ${requestPath(wf)} answers 204 once the sandbox is gone, or why the delete failed. The sandbox disappears from GET /v1/sandboxes when it is gone.`));
        }
        gone();
        c.send(204);
    }

    private async getRequest(c: Ctx, wf: string): Promise<void> {
        // getSandboxRequest
        if (!REQUEST_ID.test(wf)) {
            return this.validationError(c.send, "A request id is the workflow_id that a create, a delete or a name's request answered with 202", ["workflow_id"]);
        }
        const w = this.workflows.get(wf);
        if (!w || w.project !== c.who.project) return c.answer(REQUEST_NOT_FOUND);
        // still RUNNING (the first `reads` reads of it, in the fake)
        if (w.reads > 0) {
            w.reads--;
            // a request still running is waited for up to 10 s before its 202
            if (this.requestHoldMs > 0) {
                await new Promise((resolve) => setTimeout(resolve, this.requestHoldMs));
                if (c.gone()) { this.cutReads++; return; }
            }
            return c.send(202, pending(wf, `Ask again in a moment: GET ${requestPath(wf)}.`));
        }
        if (w.onDone && !w.failure) { w.onDone(); w.onDone = undefined; }
        if (w.failure && w.extra) return c.send(w.failure.status, { error: { code: w.failure.code, message: w.failure.message, ...(w.failure.hint ? { hint: w.failure.hint } : {}), ...w.extra } });
        if (w.failure) return c.answer(w.failure); // the failure as the request itself would have been answered
        if (w.type === "close") return c.send(200, closeAnswer(w.value as Record<string, unknown>));
        if (w.type === "extend" || w.type === "state" || w.type === "resize" || w.type === "egress") return c.send(200, w.value);
        // a lifecycle change, a change of secrets and a change of SSH keys answer 200 as the change does
        if (w.type === "lifecycle" || w.type === "secrets" || w.type === "ssh") return c.send(200, w.value);
        const id = wf.toLowerCase();
        // a fork answers 201 with the copy, a snapshot's take 201 with the snapshot (told apart from its
        // delete, which shares the prefix and answers 204, by the whole shape of the id)
        const isSnapshotTake = /^sandbox-snapshot-[0-9a-f-]{36}$/i.test(id);
        const isCreate = w.type === "open" || id.startsWith("sandbox-create-") || id.startsWith("sandbox-dns-add-") || id.startsWith("sandbox-fork-") || isSnapshotTake
            || id.startsWith("sandbox-template-build-"); // a template build's start answers 201 with the build
        return isCreate ? c.send(201, w.value) : c.send(204);
    }

    /** Why the create's workflow refuses these volumes, or null. */
    private volumeRefusal(project: string, asks: FakeVolumeAsk[]): Answer | null {
        if (asks.length > this.templateVolumesMax) return ANSWERS.TOO_MANY_VOLUMES;
        for (const a of asks) {
            const v = this.volumes.get(a.id);
            if (!v || v.project !== project) return ANSWERS.VOLUME_NOT_FOUND;
            if (v.encrypted || v.multiattach) return ANSWERS.VOLUME_UNSUPPORTED;
            if (v.status === "in-use") return ANSWERS.VOLUME_IN_USE;
            if (v.status !== "available") return ANSWERS.VOLUME_NOT_AVAILABLE;
        }
        if (this.volumeAttachFails) {
            this.volumeAttachFails = false;
            return ANSWERS.VOLUME_ATTACH_FAILED;
        }
        return null;
    }

    private postDns(c: Ctx, id: string): void {
        // a public name's add; a public name's body
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        const b = (c.body ?? {}) as Record<string, unknown>;
        const extra = Object.keys(b).filter((k) => !["port", "domain"].includes(k));
        if (extra.length) return this.validationError(c.send, `Unrecognized key(s) in object: ${extra.map((k) => `'${k}'`).join(", ")}`);
        if (typeof b.port !== "number" || !Number.isInteger(b.port) || b.port < 1 || b.port > 65535) {
            return this.validationError(c.send, "Number must be less than or equal to 65535", ["port"]);
        }
        const port = b.port;
        const r = this.liveRow(id, c.who.project);
        if (!r) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        if (!r.sandbox.public) return c.answer(ANSWERS.SANDBOX_NOT_PUBLIC);
        if (r.deleting) return c.answer(ANSWERS.SANDBOX_ENDING);
        const wf = `sandbox-dns-add-${id}-${port}`;
        const live = this.workflows.get(wf);
        if ((r.sandbox.dns ?? []).some((n) => n.port === port) || (live && live.reads > 0)) return c.answer(PORT_NAMED);
        const domain = typeof b.domain === "string" ? b.domain : `${r.sandbox.name ?? "sandbox"}-${port}-x1.redu.cloud`;
        const add = () => {
            const name = { id: String(this.nextNameId++), domain, port, url: `https://${domain}` };
            r.sandbox.dns = [...(r.sandbox.dns ?? []), name];
            r.sandbox.public_address = r.sandbox.public_address ?? "203.0.113.20";
            return name;
        };
        if (this.pendingReads.dnsAdd > 0) {
            const w: Workflow = { project: c.who.project, reads: this.pendingReads.dnsAdd };
            w.onDone = () => { w.value = add(); };
            this.workflow(wf, w);
            this.pendingReads.dnsAdd = 0;
            return c.send(202, pending(wf, `GET ${requestPath(wf)} answers 201 with the name once it serves, or why it failed. It also shows in GET /v1/sandboxes/${id} (dns).`));
        }
        c.send(201, add());
    }

    private deleteDns(c: Ctx, id: string, dnsId: string): void {
        // deleteSandboxDns; a public name's path
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        if (!/^\d{1,10}$/.test(dnsId)) return this.validationError(c.send, "A name's id is the `id` GET /v1/sandboxes/:id lists in `dns`", ["dns_id"]);
        const r = this.rows.get(id);
        if (!r || r.project !== c.who.project) return c.answer(ANSWERS.SANDBOX_NOT_FOUND); // a deleted sandbox's names too
        const nid = String(Number(dnsId));
        if (!(r.sandbox.dns ?? []).some((n) => n.id === nid)) return c.answer(NAME_NOT_FOUND);
        const remove = () => { r.sandbox.dns = (r.sandbox.dns ?? []).filter((n) => n.id !== nid); };
        const wf = `sandbox-dns-remove-${id}-${nid}-${randomUUID()}`;
        if (this.pendingReads.dnsRemove > 0) {
            this.workflow(wf, { project: c.who.project, reads: this.pendingReads.dnsRemove, value: { id: nid, removed: true }, onDone: remove });
            this.pendingReads.dnsRemove = 0;
            return c.send(202, pending(wf, `GET ${requestPath(wf)} answers 204 once the name is gone, or why the removal failed.`));
        }
        remove();
        c.send(204);
    }

    // -- the web terminal (ported from redu-sandbox-sdk-go fake_test.go) -------------------------------------------------

    private postTerminal(c: Ctx, id: string): void {
        // the checks of a public name's, then a terminal's request
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        // cols and rows 1 to 1000, idle_timeout_s 60 to 3600 (strict; no body is fine)
        const tb = checkStreamBody(c.body, ["cols", "rows", "idle_timeout_s"]);
        if (tb) return this.validationError(c.send, tb.message, tb.path);
        const r = this.liveRow(id, c.who.project);
        if (!r) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        // through the platform's websocket first, any live sandbox, private ones included
        if (this.streams) {
            if (r.deleting) return c.answer(ANSWERS.SANDBOX_NOT_RUNNING);
            return this.openStream(c, id, "terminal", (b) => b);
        }
        if (!r.sandbox.public) return c.answer(ANSWERS.SANDBOX_NOT_PUBLIC);
        if (r.deleting) return c.answer(ANSWERS.SANDBOX_ENDING);
        const wf = `sandbox-terminal-${id}`;
        const live = this.workflows.get(wf);
        if (live && live.reads > 0) return c.answer(terminalBusy(wf));
        const password = randomUUID().replace(/-/g, "");
        this.passwords.push(password);
        const open = () => {
            // the name for port 7681 (kept when the terminal is opened again)
            let name = (r.sandbox.dns ?? []).find((n) => n.port === 7681);
            if (!name) {
                const domain = `${r.sandbox.name ? `${r.sandbox.name}-terminal` : "terminal"}-x2.redu.cloud`;
                name = { id: String(this.nextNameId++), domain, port: 7681, url: `https://${domain}` };
                r.sandbox.dns = [...(r.sandbox.dns ?? []), name];
            }
            r.terminal = true;
            return { dns_id: name.id, domain: name.domain, port: 7681, url: name.url, username: "redu" };
        };
        if (this.pendingState.termOpen > 0) {
            const w: Workflow = { project: c.who.project, reads: this.pendingState.termOpen, type: "open", ...(this.nextTerminalFailure ? { failure: this.nextTerminalFailure } : {}) };
            this.nextTerminalFailure = null;
            this.pendingState.termOpen = 0;
            if (!w.failure) w.onDone = () => { w.value = open(); };
            this.workflow(wf, w);
            return c.send(202, {
                ...pending(wf, `GET ${requestPath(wf)} answers 201 with the terminal's url once it serves, or why it failed. The username and password are here, and only here.`),
                kind: "web", username: "redu", password, note: TERMINAL_NOTE,
            }, { "cache-control": "no-store" });
        }
        c.send(201, { kind: "web", ...open(), password, note: TERMINAL_NOTE }, { "cache-control": "no-store" });
    }

    private deleteTerminal(c: Ctx, id: string): void {
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        if (!noFields(c.body)) return this.validationError(c.send, "Unrecognized key(s) in object");
        const r = this.liveRow(id, c.who.project);
        if (!r) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        const wf = `sandbox-terminal-${id}`;
        const live = this.workflows.get(wf);
        if (live && live.reads > 0) return c.answer(terminalBusy(wf));
        const closeIt = () => {
            const term = r.sandbox.status !== "running" ? "not_stopped" : r.terminal ? "stopped" : "none";
            r.terminal = false;
            const name = (r.sandbox.dns ?? []).find((n) => n.port === 7681);
            r.sandbox.dns = (r.sandbox.dns ?? []).filter((n) => n.port !== 7681);
            // a terminal's close answer.engine: the sessions through the platform it ended (end_sessions)
            const ended = this.openSessions.filter((x) => x.sandbox === id && x.kind === "terminal").length;
            this.openSessions = this.openSessions.filter((x) => !(x.sandbox === id && x.kind === "terminal"));
            return { id, terminal: term, dns_id: name ? name.id : null, ...(this.streams ? { engine: { ended } } : {}) };
        };
        if (this.pendingState.termClose > 0) {
            const w: Workflow = { project: c.who.project, reads: this.pendingState.termClose, type: "close" };
            this.pendingState.termClose = 0;
            w.onDone = () => { w.value = closeIt(); };
            this.workflow(wf, w);
            return c.send(202, pending(wf, `GET ${requestPath(wf)} answers 200 once the terminal is closed, saying whether a terminal was stopped, or why the close failed.`));
        }
        c.send(200, closeAnswer(closeIt()));
    }

    // -- extend -------------------------------------------------------------------------------------------

    private postExtend(c: Ctx, id: string): void {
        // the sandbox id, then the body (strict, timeout_s required)
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        const b = c.body;
        if (!b || typeof b !== "object" || Array.isArray(b)) return this.validationError(c.send, "Required", ["timeout_s"]);
        const extra = Object.keys(b).filter((k) => k !== "timeout_s");
        if (extra.length) return this.validationError(c.send, `Unrecognized key(s) in object: ${extra.map((k) => `'${k}'`).join(", ")}`);
        // 60 to the platform's largest, or 0 (no end) where it is offered
        const t = (b as Record<string, unknown>).timeout_s;
        const issue = this.timeoutSchemaIssue(t, true);
        if (issue) return this.validationError(c.send, issue, ["timeout_s"]);
        const ask = t as number;
        const r = this.liveRow(id, c.who.project);
        if (!r) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        if (r.deleting) return c.answer(ANSWERS.SANDBOX_DELETING);
        // lifetimeRefusal with the sandbox's own volumes, by the free sandbox's own policy for the account's
        // free sandbox; then the service's refusal of no end
        const free = r.sandbox.free === true;
        if (this.lifetimeRefusal(c, ask, (r.sandbox.volumes?.length ?? 0) > 0, free)) return;
        // at once, or at the end of an extend that answered 202 (its workflow's refusal, read at its request)
        const unavailable = ask === 0 && this.noEndUnavailable;
        if (unavailable) this.noEndUnavailable = false;
        if (unavailable && this.pendingState.extend === 0) return c.answer(ANSWERS.NO_END_UNAVAILABLE);
        const policy = this.lifetimePolicy(free);
        const wf = `sandbox-extend-${id}-${randomUUID()}`;
        const apply = () => {
            const before = r.sandbox.expires_at;
            if (ask === 0 || before === null) {
                // no end asked, or kept: it never gets an end back (never capped)
                r.sandbox.expires_at = null;
                r.sandbox.max_expires_at = null;
                return { ...this.shown(r), max_expires_at: null, previous_expires_at: before, capped: false, extended: before !== null };
            }
            // as the API extends it: the later of the current end and min(now + timeout_s, began + its longest
            // life), with no latest end where the account has no longest life
            const began = Date.parse(r.sandbox.created_at);
            const max = policy.maxLifetimeS === null ? Infinity : began + policy.maxLifetimeS * 1000;
            const asked = Date.now() + ask * 1000;
            const end = Math.max(Date.parse(before), Math.min(asked, max));
            r.sandbox.expires_at = new Date(end).toISOString();
            return {
                ...this.shown(r), max_expires_at: Number.isFinite(max) ? new Date(max).toISOString() : null, previous_expires_at: before,
                capped: asked > max, extended: end > Date.parse(before),
            };
        };
        if (this.pendingState.extend > 0) {
            const w: Workflow = { project: c.who.project, reads: this.pendingState.extend, type: "extend", ...(unavailable ? { failure: ANSWERS.NO_END_UNAVAILABLE } : {}) };
            this.pendingState.extend = 0;
            if (!unavailable) w.onDone = () => { w.value = apply(); };
            this.workflow(wf, w);
            return c.send(202, pending(wf, `GET ${requestPath(wf)} answers 200 with the sandbox and its new expires_at once the extend is applied, or why it failed. Sending the same extend again is safe: it never shortens the sandbox's life.`));
        }
        c.send(200, apply());
    }

    // -- pause, resume, suspend ---------------------------------------------------------------------

    private postState(c: Ctx, id: string, action: "pause" | "resume" | "suspend"): void {
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        if (!noFields(c.body)) return this.validationError(c.send, "Unrecognized key(s) in object");
        const r = this.liveRow(id, c.who.project);
        if (!r) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        if (r.deleting) return c.answer(ANSWERS.SANDBOX_NOT_RUNNING);
        const wf = `sandbox-state-${id}`; // one id per sandbox
        const live = this.workflows.get(wf);
        if (live && live.reads > 0) return c.answer(stateBusy(wf));
        const before = r.sandbox.status;
        let failure: Answer | null = null;
        if (action === "pause" && before === "suspended") failure = ANSWERS.SANDBOX_SUSPENDED;
        if (action === "suspend" && this.cannotSuspend) { failure = ANSWERS.SANDBOX_CANNOT_SUSPEND; this.cannotSuspend = false; }
        if (action === "suspend" && !failure && r.sandbox.volumes?.length) failure = ANSWERS.SANDBOX_HAS_VOLUMES;
        if (action === "resume" && before === "suspended" && this.resumeUnavailable) { failure = ANSWERS.SANDBOX_RESUME_UNAVAILABLE; this.resumeUnavailable = false; }
        const target = action === "pause" ? "paused" : action === "suspend" ? "suspended" : "running";
        const apply = () => {
            r.sandbox.status = target;
            return {
                id, action, status: target, ...(before === target ? { already: true } : {}),
                ...(action === "resume" && before === "suspended" ? { from: "disk" } : {}), expires_at: r.sandbox.expires_at,
            };
        };
        if (this.pendingState.state > 0) {
            const w: Workflow = { project: c.who.project, reads: this.pendingState.state, type: "state", ...(failure ? { failure } : {}) };
            this.pendingState.state = 0;
            if (!failure) w.onDone = () => { w.value = apply(); };
            this.workflow(wf, w);
            return c.send(202, pending(wf, `GET ${requestPath(wf)} answers 200 with the sandbox's state once it is done, or why it failed. GET /v1/sandboxes/${id} shows its status meanwhile.`));
        }
        if (failure) return c.answer(failure);
        c.send(200, apply());
    }

    // -- snapshots ------------------------------------------------------------------------------------

    private liveSnapshot(id: string, project: string): SnapRow | null {
        // the project's row, not deleted
        const r = this.snapshots.get(id);
        return r && r.project === project && !r.deleted ? r : null;
    }

    private postSnapshot(c: Ctx, id: string): void {
        // a snapshot's take; a take's body (strict, optional)
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        const b = c.body;
        if (b !== undefined && (!b || typeof b !== "object" || Array.isArray(b))) return this.validationError(c.send, "Expected object, received " + typeof b);
        const body = (b ?? {}) as Record<string, unknown>;
        const extra = Object.keys(body).filter((k) => k !== "name");
        if (extra.length) return this.validationError(c.send, `Unrecognized key(s) in object: ${extra.map((k) => `'${k}'`).join(", ")}`);
        if (body.name !== undefined && (typeof body.name !== "string" || body.name.trim().length === 0 || body.name.length > 255)) {
            return this.validationError(c.send, "String must contain at least 1 character(s)", ["name"]);
        }
        const r = this.liveRow(id, c.who.project);
        if (!r) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        if (r.deleting) return c.answer(ANSWERS.SNAPSHOT_NOT_POSSIBLE);
        const wf = `sandbox-snapshot-${id}`; // a take's id: one take per sandbox at a time
        const live = this.workflows.get(wf);
        if (live && live.reads > 0) return c.answer(snapshotInProgress(wf));
        // The take's own refusals: injected, a suspended sandbox, or the project's limit
        let failure = this.nextSnapshotFailure;
        this.nextSnapshotFailure = null;
        if (!failure && r.sandbox.status === "suspended") failure = ANSWERS.SNAPSHOT_NOT_POSSIBLE;
        if (!failure && r.sandbox.volumes?.length) failure = ANSWERS.SANDBOX_HAS_VOLUMES;
        const held = [...this.snapshots.values()].filter((s) => s.project === c.who.project && !s.deleted).length
            + this.unlistedSnapshots.filter((p) => p === c.who.project).length;
        if (!failure && held >= this.snapshotLimit) failure = ANSWERS.SNAPSHOT_LIMIT;
        if (failure === ANSWERS.SNAPSHOT_OUTCOME_UNKNOWN && this.outcomeUnknownTook) {
            // taken on the server, with its answer and every lookup by its tag lost: no row, so never listed
            this.outcomeUnknownTook = false;
            this.unlistedSnapshots.push(c.who.project);
        }
        const take = (): FakeSnapshot => this.addSnapshot(c.who.project, {
            name: typeof body.name === "string" ? body.name.trim() : null, sandbox_id: id, template: r.sandbox.template,
        });
        if (this.pendingWave.take > 0) {
            const w: Workflow = { project: c.who.project, reads: this.pendingWave.take, ...(failure ? { failure } : {}) };
            this.pendingWave.take = 0;
            if (!failure) w.onDone = () => { w.value = this.snapView(take()); };
            this.workflow(wf, w);
            return c.send(202, pending(wf, `GET ${requestPath(wf)} answers 201 with the snapshot once it is taken, or why it was not. It also shows in GET /v1/sandboxes/snapshots once it is taken.`));
        }
        if (failure) return c.answer(failure);
        c.send(201, this.snapView(take()));
    }

    private getSnapshots(c: Ctx): void {
        // 200 { snapshots }, the caller's, oldest first; 202 "Ask again in a moment."
        if (this.pendingWave.snapshots > 0) {
            this.pendingWave.snapshots--;
            return c.send(202, pending(`sandbox-snapshots-${c.who.project}-${randomUUID()}`, "Ask again in a moment."));
        }
        const mine = [...this.snapshots.values()].filter((s) => s.project === c.who.project && !s.deleted).map((s) => this.snapView(s.snapshot));
        c.send(200, { snapshots: mine });
    }

    private getSnapshot(c: Ctx, sid: string): void {
        // a snapshot's id in the path
        if (!UUID.test(sid)) return this.validationError(c.send, "A snapshot id is a UUID (see GET /v1/sandboxes/snapshots)", ["snapshot_id"]);
        const s = this.liveSnapshot(sid, c.who.project);
        if (!s) return c.answer(ANSWERS.SNAPSHOT_NOT_FOUND);
        if (this.pendingWave.snapshot > 0) {
            this.pendingWave.snapshot--;
            return c.send(202, pending(`sandbox-snapshot-get-${sid}-${randomUUID()}`, "Ask again in a moment."));
        }
        c.send(200, this.snapView(s.snapshot));
    }

    private deleteSnapshot(c: Ctx, sid: string): void {
        // a snapshot's delete; deleteSandboxBodySchema: no field
        if (!UUID.test(sid)) return this.validationError(c.send, "A snapshot id is a UUID (see GET /v1/sandboxes/snapshots)", ["snapshot_id"]);
        if (!noFields(c.body)) return this.validationError(c.send, "Unrecognized key(s) in object");
        const s = this.liveSnapshot(sid, c.who.project);
        if (!s) return c.answer(ANSWERS.SNAPSHOT_NOT_FOUND);
        // the service's 409 for a snapshot still being taken or held by another delete
        const failure = s.snapshot.status === "creating" || s.snapshot.status === "deleting" ? ANSWERS.SNAPSHOT_DELETING : undefined;
        const wf = `sandbox-snapshot-delete-${sid}-${randomUUID()}`;
        const gone = () => { s.deleted = true; };
        if (this.pendingWave.snapshotDelete > 0) {
            const w: Workflow = { project: c.who.project, reads: this.pendingWave.snapshotDelete, ...(failure ? { failure } : { onDone: gone }) };
            this.pendingWave.snapshotDelete = 0;
            if (!failure) s.snapshot.status = "deleting";
            this.workflow(wf, w);
            return c.send(202, pending(wf, `GET ${requestPath(wf)} answers 204 once the snapshot is gone, or why the delete failed. It disappears from GET /v1/sandboxes/snapshots when it is gone.`));
        }
        if (failure) return c.answer(failure);
        gone();
        c.send(204);
    }

    // -- fork -------------------------------------------------------------------------------------------

    private postFork(c: Ctx, id: string): void {
        // a fork; a fork's body (strict); no body is every default
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        const b = c.body;
        if (b !== undefined && (!b || typeof b !== "object" || Array.isArray(b))) return this.validationError(c.send, "Expected object, received " + typeof b);
        const body = (b ?? {}) as Record<string, unknown>;
        const extra = Object.keys(body).filter((k) => !["name", "timeout_s", "env", "max_spend", "idle_pause_s"].includes(k));
        if (body.idle_pause_s !== undefined && !idlePauseOk(body.idle_pause_s)) return this.validationError(c.send, IDLE_PAUSE_TEXT, ["idle_pause_s"]);
        if (extra.length) return this.validationError(c.send, `Unrecognized key(s) in object: ${extra.map((k) => `'${k}'`).join(", ")}`);
        // a copy is never given no end at its fork; then the account's own longest life
        const timeout = body.timeout_s ?? 3600;
        const timeoutIssue = this.timeoutSchemaIssue(timeout, false);
        if (timeoutIssue) return this.validationError(c.send, timeoutIssue, ["timeout_s"]);
        if (body.max_spend !== undefined) {
            if (typeof body.max_spend !== "number" || !Number.isFinite(body.max_spend)) return this.validationError(c.send, "Expected number, received " + typeof body.max_spend, ["max_spend"]);
            if (body.max_spend < 0.1) return this.validationError(c.send, "A spend cap is at least GBP 0.10", ["max_spend"]);
            if (body.max_spend > 1000) return this.validationError(c.send, "A spend cap is at most GBP 1000", ["max_spend"]);
        }
        if (this.lifetimeRefusal(c, timeout as number, false)) return;
        const r = this.liveRow(id, c.who.project);
        if (!r) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        if (r.deleting) return c.answer(ANSWERS.SANDBOX_NOT_RUNNING);
        let failure = this.nextForkFailure;
        this.nextForkFailure = null;
        if (!failure && r.sandbox.volumes?.length) failure = ANSWERS.SANDBOX_HAS_VOLUMES;
        const wf = `sandbox-fork-${randomUUID()}`;
        const copy = (): FakeSandbox => {
            const parent = r.sandbox;
            const s = this.addSandbox(c.who.project, {
                name: typeof body.name === "string" ? body.name : null, template: parent.template, forked_from: parent.id,
                ...(parent.public ? { public: true as const, dns: [] } : {}),
                ...(typeof body.max_spend === "number" ? { max_spend: body.max_spend, spend: 0 } : {}),
                // the copy's own idle pause, else the original's
                ...(typeof body.idle_pause_s === "number" ? { idle_pause_s: body.idle_pause_s } : parent.idle_pause_s !== undefined ? { idle_pause_s: parent.idle_pause_s } : {}),
            });
            // the copy keeps the original's egress rules, holding from its own start
            const pe = parent.egress;
            if (pe && pe.updated_at !== null) s.egress = { default_action: pe.default_action, rules: pe.rules, updated_at: s.created_at };
            return s;
        };
        if (this.pendingWave.fork > 0) {
            const w: Workflow = { project: c.who.project, reads: this.pendingWave.fork, ...(failure ? { failure } : {}) };
            this.pendingWave.fork = 0;
            if (!failure) w.onDone = () => { w.value = this.shown(this.rows.get(copy().id)!); };
            this.workflow(wf, w);
            return c.send(202, pending(wf, `GET ${requestPath(wf)} answers 201 with the new sandbox once it is running, or why the fork failed. It also shows up in GET /v1/sandboxes when it is ready.`));
        }
        if (failure) return c.answer(failure);
        c.send(201, this.shown(this.rows.get(copy().id)!));
    }

    // -- the connection log --------------------------------------------------------------

    private getEgressLog(c: Ctx, id: string): void {
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        // the connection log's query (strict): since digits (0), limit 1 to 500 (200)
        const extra = [...c.query.keys()].filter((k) => k !== "since" && k !== "limit");
        if (extra.length) return this.validationError(c.send, `Unrecognized key(s) in object: ${extra.map((k) => `'${k}'`).join(", ")}`);
        const sinceText = c.query.get("since") ?? "0";
        const limitText = c.query.get("limit") ?? "200";
        if (!/^\d{1,16}$/.test(sinceText) || !Number.isSafeInteger(Number(sinceText))) {
            return this.validationError(c.send, "since is a whole number: 0, or the next_since of the last answer", ["since"]);
        }
        if (!/^\d{1,3}$/.test(limitText) || Number(limitText) < 1 || Number(limitText) > 500) {
            return this.validationError(c.send, "limit is a whole number from 1 to 500", ["limit"]);
        }
        const since = Number(sinceText);
        const limit = Number(limitText);
        if (!this.liveRow(id, c.who.project)) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        if (this.pendingWave.egressLog > 0) {
            this.pendingWave.egressLog--;
            return c.send(202, pending(`sandbox-egress-log-${id}-${since}-${limit}`, "Ask again in a moment."));
        }
        // the connection log's read: records after `since`, the cursor at the last record scanned, connection
        // events only, at most `limit` of them, at most egressScanMax records scanned in one read
        const log = this.egressLogs.get(id) ?? [];
        let cursor = since;
        let scanned = 0;
        let more = false;
        const events: Record<string, unknown>[] = [];
        const after = log.filter((rec) => rec.seq > since);
        for (let i = 0; i < after.length; i++) {
            if (scanned >= this.egressScanMax) { more = true; break; }
            const rec = after[i]!;
            scanned++;
            cursor = rec.seq;
            if (!rec.event) continue;
            events.push(rec.event);
            if (events.length >= limit) { more = i < after.length - 1; break; }
        }
        c.send(200, { events, next_since: cursor, more });
    }

    // -- resize ---------------------------------------------------------------------------

    private postResize(c: Ctx, id: string): void {
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        // a resize's body (strict): vcpus 1 to 4, memory_mb 128 to 8192, at least one
        const b = c.body;
        if (!b || typeof b !== "object" || Array.isArray(b)) return this.validationError(c.send, "Expected object, received " + typeof b);
        const body = b as Record<string, unknown>;
        const extra = Object.keys(body).filter((k) => k !== "vcpus" && k !== "memory_mb");
        if (extra.length) return this.validationError(c.send, `Unrecognized key(s) in object: ${extra.map((k) => `'${k}'`).join(", ")}`);
        const whole = (v: unknown) => typeof v === "number" && Number.isInteger(v);
        if (body.vcpus !== undefined && (!whole(body.vcpus) || (body.vcpus as number) < 1 || (body.vcpus as number) > 4)) {
            return this.validationError(c.send, "vcpus is 1 to 4", ["vcpus"]);
        }
        if (body.memory_mb !== undefined && (!whole(body.memory_mb) || (body.memory_mb as number) < 1024 || (body.memory_mb as number) > 8192)) {
            return this.validationError(c.send, "memory_mb is 1024 to 8192", ["memory_mb"]);
        }
        if (body.vcpus === undefined && body.memory_mb === undefined) return this.validationError(c.send, "Send vcpus, memory_mb or both");
        const r = this.liveRow(id, c.who.project);
        if (!r) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        // the free sandbox keeps its size (403 free_sandbox_size), before anything else
        if (r.sandbox.free === true) return c.answer(ANSWERS.FREE_NOT_RESIZABLE);
        if (r.deleting) { // a sandbox ending
            return c.answer({ status: 409, code: "sandbox_ending", message: "The sandbox is being deleted or has ended, so it cannot be resized.", hint: "Create a new sandbox." });
        }
        if (!this.resizeOffered) return c.answer(ANSWERS.RESIZE_NOT_AVAILABLE);
        if ((this.sizeChanges.get(id) ?? 0) >= 100) return c.answer(ANSWERS.RESIZE_LIMIT);
        const wf = `sandbox-resize-${id}`;
        const running = this.workflows.get(wf);
        if (running && running.reads > 0) { // a resize already under way
            return c.answer({ status: 409, code: "resize_busy", message: "This sandbox is being resized already.", hint: `Wait for it (GET ${requestPath(wf)}), then try again.` });
        }
        let failure = this.nextResizeFailure;
        this.nextResizeFailure = null;
        const s = r.sandbox;
        // a sandbox with its own range refuses a size outside it (400 resize_out_of_range), nothing changed
        const rr = s.resize_range;
        if (!failure && rr) {
            const v = typeof body.vcpus === "number" ? body.vcpus : undefined;
            const m = typeof body.memory_mb === "number" ? body.memory_mb : undefined;
            if ((v !== undefined && (v < rr.min_vcpus || v > rr.max_vcpus))
                || (m !== undefined && (m < rr.min_memory_mb || m > rr.max_memory_mb || (m - rr.min_memory_mb) % rr.memory_step_mb !== 0))) {
                failure = ANSWERS.RESIZE_OUT_OF_RANGE;
            }
        }
        const apply = () => {
            const from = { vcpus: s.vcpus ?? 1, memory_mb: s.memory_mb ?? 1024 };
            const to = { vcpus: typeof body.vcpus === "number" ? body.vcpus : from.vcpus, memory_mb: typeof body.memory_mb === "number" ? body.memory_mb : from.memory_mb };
            s.vcpus = to.vcpus;
            s.memory_mb = to.memory_mb;
            this.sizeChanges.set(id, (this.sizeChanges.get(id) ?? 0) + 1);
            // the sandbox as GET answers it, resize { from, to }, and price at the new size
            return { ...this.shown(r), resize: { from, to }, price: fakeTemplatePrice(to.vcpus, to.memory_mb) };
        };
        if (this.pendingResize > 0) {
            const w: Workflow = { project: c.who.project, reads: this.pendingResize, type: "resize", ...(failure ? { failure } : {}) };
            this.pendingResize = 0;
            if (!failure) w.onDone = () => { w.value = apply(); };
            this.workflow(wf, w);
            return c.send(202, pending(wf, `GET ${requestPath(wf)} answers 200 with the sandbox at its new size once it is resized, or why it failed. Do not send another resize of it meanwhile (409 resize_busy).`));
        }
        if (failure) return c.answer(failure);
        c.send(200, apply());
    }

    // -- a change of egress rules -------------------------------------------

    private putEgress(c: Ctx, id: string): void {
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        // the create's own egress rule (strict, rules default to none)
        const e = normalizeEgress(c.body);
        if (!e.ok) return this.validationError(c.send, e.message, e.path);
        const r = this.liveRow(id, c.who.project);
        if (!r) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        if (r.deleting) return c.answer(EGRESS_ENDING);
        const wf = `sandbox-egress-rules-${id}`; // one change per sandbox at a time
        const running = this.workflows.get(wf);
        if (running && running.reads > 0) return c.answer(egressChangeBusy(wf));
        // the change's own refusals: injected, not on this platform, or a suspended sandbox
        let failure = this.nextEgressFailure;
        this.nextEgressFailure = null;
        if (!failure && !this.egressChangeOffered) failure = ANSWERS.EGRESS_CHANGE_UNAVAILABLE;
        if (!failure && r.sandbox.status === "suspended") failure = ANSWERS.EGRESS_SUSPENDED;
        const apply = () => {
            // the rules every read shows from now on, and the connections closed
            r.sandbox.egress = { ...e.policy, updated_at: new Date().toISOString() };
            return { id, egress: r.sandbox.egress, connections_closed: this.connectionsClosed };
        };
        if (this.pendingEgress > 0) {
            const w: Workflow = { project: c.who.project, reads: this.pendingEgress, type: "egress", ...(failure ? { failure } : {}) };
            this.pendingEgress = 0;
            if (!failure) w.onDone = () => { w.value = apply(); };
            this.workflow(wf, w);
            return c.send(202, pending(wf, `GET ${requestPath(wf)} answers 200 with the sandbox's egress rules once they are changed, or why the change failed. Do not send another change of them meanwhile (409 egress_change_busy).`));
        }
        if (failure) return c.answer(failure);
        c.send(200, apply());
    }

    // -- a sandbox's lifecycle -----------

    /** An answer with fields beyond code, message and hint in its error (a template delete's snapshots, a lifecycle's applied). */
    private answerWith(c: Ctx, a: Answer & { extra?: Record<string, unknown> }): void {
        if (!a.extra) return c.answer(a);
        c.send(a.status, { error: { code: a.code, message: a.message, ...(a.hint ? { hint: a.hint } : {}), ...a.extra } });
    }

    /** A change that ran past redu's wait: kept as a request, read at GET /v1/sandboxes/requests/{wf}. */
    private pendingChangeOf(c: Ctx, wf: string, reads: number, type: Workflow["type"], failure: (Answer & { extra?: Record<string, unknown> }) | null, apply: () => unknown, shows: string): void {
        const w: Workflow = { project: c.who.project, reads, type, ...(failure ? { failure, ...(failure.extra ? { extra: failure.extra } : {}) } : {}) };
        if (!failure) w.onDone = () => { w.value = apply(); };
        this.workflow(wf, w);
        c.send(202, pending(wf, shows));
    }

    private lifecycleView(r: Row): Record<string, unknown> {
        const s = r.sandbox;
        // null for a sandbox with no end, or with no longest life for the account
        const life = this.lifetimePolicy().maxLifetimeS;
        return {
            id: s.id, status: s.status, idle_pause_s: typeof s.idle_pause_s === "number" ? s.idle_pause_s : null,
            idle_pause_changeable: this.idlePauseChangeable, created_at: s.created_at, expires_at: s.expires_at,
            max_expires_at: s.expires_at === null || life === null ? null : new Date(Date.parse(s.created_at) + life * 1000).toISOString(),
            spend: s.spend ?? 0, max_spend: s.max_spend ?? null, spend_updated_at: s.spend_updated_at ?? null, key_spend_cap: null,
        };
    }

    private getLifecycle(c: Ctx, id: string): void {
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        const r = this.liveRow(id, c.who.project);
        if (!r) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        if (this.pendingChange.lifecycleRead > 0) {
            this.pendingChange.lifecycleRead--;
            return c.send(202, pending(`sandbox-get-${id}-${randomUUID()}`, "Ask again in a moment."));
        }
        c.send(200, this.lifecycleView(r));
    }

    private putLifecycle(c: Ctx, id: string): void {
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        // a lifecycle change's body (strict): timeout_s the extend's, max_spend the create's or null, idle_pause_s
        const b = c.body;
        if (!b || typeof b !== "object" || Array.isArray(b)) return this.validationError(c.send, "Expected object, received " + typeof b);
        const body = b as Record<string, unknown>;
        const extra = Object.keys(body).filter((k) => !["timeout_s", "max_spend", "idle_pause_s"].includes(k));
        if (extra.length) return this.validationError(c.send, `Unrecognized key(s) in object: ${extra.map((k) => `'${k}'`).join(", ")}`);
        // never 0 here (no end is asked of the extend)
        const t = body.timeout_s;
        const timeoutIssue = t === undefined ? null : this.timeoutSchemaIssue(t, false);
        if (timeoutIssue) return this.validationError(c.send, timeoutIssue, ["timeout_s"]);
        const m = body.max_spend;
        if (m !== undefined && m !== null) {
            if (typeof m !== "number" || !Number.isFinite(m)) return this.validationError(c.send, "Expected number, received " + typeof m, ["max_spend"]);
            if (m < 0.1) return this.validationError(c.send, "A spend cap is at least GBP 0.10", ["max_spend"]);
            if (m > 1000) return this.validationError(c.send, "A spend cap is at most GBP 1000", ["max_spend"]);
        }
        if (body.idle_pause_s !== undefined && !idlePauseOk(body.idle_pause_s)) return this.validationError(c.send, IDLE_PAUSE_TEXT, ["idle_pause_s"]);
        if (t === undefined && m === undefined && body.idle_pause_s === undefined) {
            return this.validationError(c.send, "Send timeout_s, max_spend or both (a field left out stays as it is)");
        }
        if (body.idle_pause_s !== undefined && !this.idlePauseChangeable) return c.answer(ANSWERS.IDLE_PAUSE_NOT_CHANGEABLE);
        const r = this.liveRow(id, c.who.project);
        if (!r) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        if (r.deleting) return c.answer(ANSWERS.SANDBOX_DELETING);
        // the free sandbox costs nothing, so no max_spend (a cap or null) for it
        const free = r.sandbox.free === true;
        if (m !== undefined && free) return c.answer(ANSWERS.FREE_NO_MAX_SPEND);
        if (typeof m === "number" && m <= (r.sandbox.spend ?? 0)) {
            return c.answer({ ...ANSWERS.MAX_SPEND_BELOW_SPEND, message: `That max_spend (GBP ${m}) is not above what the sandbox has cost so far (GBP ${r.sandbox.spend ?? 0}), so it would be deleted at once. Nothing changed.` });
        }
        // a finite timeout_s within the account's own longest life, or the free sandbox's
        if (typeof t === "number" && this.lifetimeRefusal(c, t, false, free)) return;
        const life = this.lifetimePolicy(free).maxLifetimeS;
        const wf = `sandbox-lifecycle-${id}`; // one change per sandbox at a time
        const running = this.workflows.get(wf);
        if (running && running.reads > 0) return c.answer(busyAnswer("lifecycle_busy", "A change of this sandbox's lifecycle is already under way.", wf));
        const failure = this.nextChangeFailure.lifecycle;
        this.nextChangeFailure.lifecycle = null;
        const apply = () => {
            const s = r.sandbox;
            const changed: Record<string, unknown> = {};
            if (typeof body.idle_pause_s === "number") {
                changed.idle_pause_s = { from: s.idle_pause_s ?? null, to: body.idle_pause_s };
                s.idle_pause_s = body.idle_pause_s;
            }
            if (m !== undefined) {
                changed.max_spend = { from: s.max_spend ?? null, to: m };
                s.max_spend = m as number | null;
            }
            if (typeof t === "number") {
                // the extend's own rule: never shorter, never past the account's longest life from its start; a sandbox
                // with no end keeps it
                const from = s.expires_at;
                if (from === null) {
                    changed.expires_at = { from: null, to: null, capped: false, extended: false };
                } else {
                    const max = life === null ? Infinity : Date.parse(s.created_at) + life * 1000;
                    const want = Date.now() + t * 1000;
                    const to = Math.min(Math.max(want, Date.parse(from)), max);
                    s.expires_at = new Date(to).toISOString();
                    changed.expires_at = { from, to: s.expires_at, capped: want > max, extended: to > Date.parse(from) };
                }
            }
            return { ...this.lifecycleView(r), changed };
        };
        if (this.pendingChange.lifecycle > 0) {
            const reads = this.pendingChange.lifecycle;
            this.pendingChange.lifecycle = 0;
            return this.pendingChangeOf(c, wf, reads, "lifecycle", failure, apply, `GET ${requestPath(wf)} answers 200 with the sandbox's lifecycle once the change is made, or why it failed. Do not send another change of it meanwhile (409 lifecycle_busy).`);
        }
        if (failure) return this.answerWith(c, failure);
        c.send(200, apply());
    }

    // -- the account's limits -----------------------------------

    private getLimits(c: Ctx): void {
        if (this.pendingChange.limits > 0) {
            this.pendingChange.limits--;
            return c.send(202, pending(`sandbox-limits-${c.who.project}-${randomUUID()}`, "Ask again in a moment."));
        }
        const live = [...this.rows.values()].filter((r) => r.project === c.who.project && !r.deleted);
        const used = {
            sandboxes: live.length,
            vcpus: live.reduce((n, r) => n + (r.sandbox.vcpus ?? 1), 0),
            memory_mb: live.reduce((n, r) => n + (r.sandbox.memory_mb ?? 1024), 0),
            disk_gb: live.reduce((n, r) => n + (r.sandbox.disk_gb ?? 4), 0),
        };
        const L = this.limitsOf;
        const left = (k: keyof typeof used) => Math.max(0, L[k] - used[k]);
        const count = (st: string) => live.filter((r) => r.sandbox.status === st).length;
        c.send(200, {
            limits: { ...L }, used, available: { sandboxes: left("sandboxes"), vcpus: left("vcpus"), memory_mb: left("memory_mb"), disk_gb: left("disk_gb") },
            by_status: { starting: count("starting"), running: count("running"), paused: count("paused"), suspended: count("suspended") },
            snapshots: { limit: this.snapshotLimit, used: [...this.snapshots.values()].filter((x) => x.project === c.who.project && !x.deleted).length },
            counted: "Every sandbox of your account that is starting, running, paused or suspended counts against these limits, with its vCPUs, memory and disk; a sandbox that has ended or been deleted does not. A sandbox asleep (idle_pause_s) still counts.",
            raise: "To raise a limit, write to support@redu.cloud with your account's email and the limits you need.",
            // max_lifetime_s (the largest timeout_s above 0) and no_end, by the account's
            // policy; the free sandbox's view, left out when its read fails
            ...(this.limitsLifetime ? { max_lifetime_s: this.lifetimePolicy().maxTimeoutS, no_end: this.lifetimePolicy().noEnd === true } : {}),
            ...(this.freeSandboxView ? { free_sandbox: this.freeSandboxView } : {}),
        });
    }

    // -- ended sandboxes (a sandbox's read with state=ended) ---------------

    /** A sandbox of the project that ended `agoMs` ago, as redu's record keeps it. */
    addEnded(project: string, extra: Record<string, unknown> = {}, agoMs = 60_000): Record<string, unknown> & { id: string } {
        const ended = Date.now() - agoMs;
        const sb = {
            id: randomUUID(), name: null, template: "ubuntu-node", status: "ended", vcpus: 1, memory_mb: 1024, disk_gb: 4,
            created_at: new Date(ended - 3600_000).toISOString(), ended_at: new Date(ended).toISOString(), end_reason: "deleted",
            spend: 0.01, max_spend: null, readable_until: new Date(ended + 7 * 86_400_000).toISOString(), ...extra,
        };
        this.ended.set(sb.id, { sandbox: sb, project });
        return sb;
    }

    private listEnded(c: Ctx): void {
        const limitText = c.query.get("limit");
        if (limitText !== null && (!/^\d{1,3}$/.test(limitText) || Number(limitText) < 1 || Number(limitText) > 100)) {
            return this.validationError(c.send, "limit is a whole number from 1 to 100", ["limit"]);
        }
        const limit = limitText === null ? 50 : Number(limitText);
        // newest end first; a cursor names the last sandbox of the page before
        const all = [...this.ended.values()].filter((e) => e.project === c.who.project).map((e) => e.sandbox)
            .sort((a, b) => String(b.ended_at).localeCompare(String(a.ended_at)) || String(b.id).localeCompare(String(a.id)));
        let start = 0;
        const cursor = c.query.get("cursor");
        if (cursor !== null) {
            const i = all.findIndex((x) => endedCursor(x) === cursor);
            if (i < 0) return this.validationError(c.send, "cursor is the next_cursor of the last page of GET /v1/sandboxes?state=ended", ["cursor"]);
            start = i + 1;
        }
        const page = all.slice(start, start + limit);
        const more = all.length > start + limit;
        c.send(200, { sandboxes: page, next_cursor: more && page.length ? endedCursor(page[page.length - 1]!) : null });
    }

    private getEndedOne(c: Ctx, id: string): void {
        const e = this.ended.get(id);
        if (!e || e.project !== c.who.project) return c.answer(ANSWERS.ENDED_NOT_FOUND);
        c.send(200, e.sandbox);
    }

    // -- templates built from container images (a template build and the routes after it) --

    private buildView(b: FakeBuild, log?: string): Record<string, unknown> {
        return { ...b, price: fakeSnapshotPrice(b.size_bytes), ...(log !== undefined ? { log } : {}) };
    }

    private postBuild(c: Ctx): void {
        // a template build's body (strict)
        const b = c.body;
        if (!b || typeof b !== "object" || Array.isArray(b)) return this.validationError(c.send, "Expected object, received " + typeof b);
        const body = b as Record<string, unknown>;
        const extra = Object.keys(body).filter((k) => !["name", "image", "vcpus", "memory_mb", "disk_gb", "registry_auth"].includes(k));
        if (extra.length) return this.validationError(c.send, `Unrecognized key(s) in object: ${extra.map((k) => `'${k}'`).join(", ")}`);
        if (typeof body.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(body.name)) {
            return this.validationError(c.send, "name is 1 to 100 letters, digits, '.', '_' and '-', starting with a letter or a digit", ["name"]);
        }
        if (typeof body.image !== "string" || body.image.length > 512 || !/^[A-Za-z0-9][A-Za-z0-9._\-/:]*(@sha256:[0-9a-f]{64})?$/.test(body.image) || body.image.includes("..")) {
            return this.validationError(c.send, "image is a container image reference, such as python:3.12, ghcr.io/owner/app:1.0 or one with @sha256:<digest>; registry credentials go in registry_auth, never in image", ["image"]);
        }
        const whole = (v: unknown) => typeof v === "number" && Number.isInteger(v);
        if (body.vcpus !== undefined && (!whole(body.vcpus) || (body.vcpus as number) < 1 || (body.vcpus as number) > 4)) return this.validationError(c.send, "vcpus is 1 to 4", ["vcpus"]);
        if (body.memory_mb !== undefined && (!whole(body.memory_mb) || ![1024, 2048, 4096, 8192].includes(body.memory_mb as number))) {
            return this.validationError(c.send, "memory_mb is one of 1024, 2048, 4096, 8192", ["memory_mb"]);
        }
        if (body.disk_gb !== undefined && (!whole(body.disk_gb) || (body.disk_gb as number) < 1 || (body.disk_gb as number) > 10)) return this.validationError(c.send, "disk_gb is 1 to 10", ["disk_gb"]);
        if (body.registry_auth !== undefined) {
            const ra = body.registry_auth as Record<string, unknown>;
            const okText = (v: unknown) => typeof v === "string" && v.length >= 1 && v.length <= 4096;
            if (!ra || typeof ra !== "object" || Array.isArray(ra) || Object.keys(ra).some((k) => k !== "username" && k !== "password") || !okText(ra.username) || !okText(ra.password)) {
                return this.validationError(c.send, "registry_auth.username is 1 to 4096 characters", ["registry_auth"]);
            }
        }
        // one build at a time per account, and a name the account has once
        const mine = [...this.builds.values()].filter((x) => x.project === c.who.project);
        if (mine.some((x) => BUILD_ACTIVE.has(x.build.status))) return c.answer(ANSWERS.TEMPLATE_BUILD_IN_PROGRESS);
        if ([...this.privateTemplates.values()].some((t) => t.project === c.who.project && t.name === body.name)) return c.answer(ANSWERS.TEMPLATE_NAME_TAKEN);
        const failure = this.nextChangeFailure.build;
        this.nextChangeFailure.build = null;
        const wf = `sandbox-template-build-${randomUUID()}`;
        const accept = () => {
            const build: FakeBuild = {
                id: randomUUID(), name: body.name as string, image: body.image as string, status: "queued", template_id: null, digest: null,
                error: null, size_bytes: null, vcpus: typeof body.vcpus === "number" ? body.vcpus : null,
                memory_mb: typeof body.memory_mb === "number" ? body.memory_mb : 1024, disk_gb: typeof body.disk_gb === "number" ? body.disk_gb : null,
                cancel_requested: false, created_at: new Date().toISOString(), started_at: null, finished_at: null,
            };
            this.builds.set(build.id, { build, project: c.who.project, log: "" });
            return this.buildView(build);
        };
        if (this.pendingChange.build > 0) {
            const reads = this.pendingChange.build;
            this.pendingChange.build = 0;
            return this.pendingChangeOf(c, wf, reads, undefined, failure, accept, `GET ${requestPath(wf)} answers 201 with the build once the platform has accepted it, or why it did not. GET /v1/sandboxes/templates/builds lists it then.`);
        }
        if (failure) return c.answer(failure);
        c.send(201, accept());
    }

    /** A build ends: done, with a template of its account's (a create can name it by its id or name), or failed. */
    finishBuild(buildId: string, status: "done" | "failed" | "registering" = "done"): FakeBuild {
        const e = this.builds.get(buildId)!;
        const b = e.build;
        const now = new Date().toISOString();
        b.status = status;
        b.started_at = b.started_at ?? now;
        if (status === "registering") {
            e.log += "pulling\nunpacking\nbuilding\nuploading\nregistering\n";
            return b;
        }
        b.finished_at = now;
        if (status === "done") {
            b.template_id = randomUUID();
            b.digest = `sha256:${"a".repeat(64)}`;
            b.size_bytes = 536870912;
            this.privateTemplates.set(b.template_id, { project: e.project, name: b.name, snapshots: [] });
            this.templates.push({ id: b.template_id, name: b.name, vcpus: b.vcpus ?? 1, memory_mb: b.memory_mb ?? 1024, disk_gb: b.disk_gb ?? 4 });
            e.log += "pulling\nunpacking\nbuilding\nuploading\nregistering\ndone\n";
        } else {
            b.error = "The image could not be pulled: no such image.";
            e.log += "pulling\nfailed\n";
        }
        return b;
    }

    private getBuilds(c: Ctx): void {
        const mine = [...this.builds.values()].filter((x) => x.project === c.who.project).reverse();
        c.send(200, { builds: mine.map((x) => this.buildView(x.build)) });
    }

    private getBuild(c: Ctx, buildId: string): void {
        if (!UUID.test(buildId)) return this.validationError(c.send, "A build id is a UUID (see GET /v1/sandboxes/templates/builds)", ["build_id"]);
        const e = this.builds.get(buildId);
        if (!e || e.project !== c.who.project) return c.answer(ANSWERS.TEMPLATE_BUILD_NOT_FOUND);
        c.send(200, this.buildView(e.build, e.log));
    }

    private deleteBuild(c: Ctx, buildId: string): void {
        if (!UUID.test(buildId)) return this.validationError(c.send, "A build id is a UUID (see GET /v1/sandboxes/templates/builds)", ["build_id"]);
        if (!noFields(c.body)) return this.validationError(c.send, "Unrecognized key(s) in object");
        const e = this.builds.get(buildId);
        if (!e || e.project !== c.who.project) return c.answer(ANSWERS.TEMPLATE_BUILD_NOT_FOUND);
        const b = e.build;
        if (b.status === "registering") {
            return c.send(202, {
                id: buildId, status: "finishing",
                message: "The build was registering its template, which a cancel no longer stops: it will be done in a moment, and its template is billed as stored data until you delete it.",
                hint: "Read it at GET /v1/sandboxes/templates/builds/:build_id, then delete its template with DELETE /v1/sandboxes/templates/:template_id.",
            });
        }
        if (BUILD_ACTIVE.has(b.status)) {
            b.cancel_requested = true;
            return c.send(202, { id: buildId, status: "cancelling", message: "The build stops at its next step and cleans up after itself; it then reads failed. Delete it again to forget it." });
        }
        this.builds.delete(buildId);
        c.send(204);
    }

    private deletePrivateTemplate(c: Ctx, templateId: string): void {
        if (!UUID.test(templateId)) return this.validationError(c.send, "A template id is a UUID: the template_id of one of your builds (see GET /v1/sandboxes/templates/builds)", ["template_id"]);
        if (!noFields(c.body)) return this.validationError(c.send, "Unrecognized key(s) in object");
        const t = this.privateTemplates.get(templateId);
        if (!t || t.project !== c.who.project) return c.answer(ANSWERS.PRIVATE_TEMPLATE_NOT_FOUND);
        const failure = t.snapshots.length ? { ...ANSWERS.TEMPLATE_IN_USE, extra: { snapshots: t.snapshots } } : null;
        const del = () => {
            this.privateTemplates.delete(templateId);
            const i = this.templates.findIndex((x) => x.id === templateId);
            if (i >= 0) this.templates.splice(i, 1);
        };
        const wf = `sandbox-template-delete-${templateId}-${randomUUID()}`;
        if (this.pendingChange.templateDelete > 0) {
            const reads = this.pendingChange.templateDelete;
            this.pendingChange.templateDelete = 0;
            return this.pendingChangeOf(c, wf, reads, undefined, failure, del, `GET ${requestPath(wf)} answers 204 once the template is gone, or why the delete failed.`);
        }
        if (failure) return this.answerWith(c, failure);
        del();
        c.send(204);
    }

    // -- secrets bound to hosts ----------------------------------------------------------

    private changeSecrets(c: Ctx, id: string, method: string): void {
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        let list: FakeSecret[] = [];
        if (method === "PUT") {
            const b = c.body;
            if (!b || typeof b !== "object" || Array.isArray(b)) return this.validationError(c.send, "Required", ["secrets"]);
            const extra = Object.keys(b).filter((k) => k !== "secrets");
            if (extra.length) return this.validationError(c.send, `Unrecognized key(s) in object: ${extra.map((k) => `'${k}'`).join(", ")}`);
            const v = checkSecrets((b as Record<string, unknown>).secrets, true);
            if (!v.ok) return this.validationError(c.send, v.message, ["secrets", ...v.path]);
            list = v.secrets;
        } else if (!noFields(c.body)) {
            return this.validationError(c.send, "Unrecognized key(s) in object");
        }
        const r = this.liveRow(id, c.who.project);
        if (!r) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        if (r.deleting) return c.answer(ANSWERS.SANDBOX_NOT_RUNNING);
        const wf = `sandbox-secrets-${id}`;
        const running = this.workflows.get(wf);
        if (running && running.reads > 0) return c.answer(busyAnswer("secrets_change_busy", "A change of this sandbox's secrets is already under way.", wf));
        const failure = this.nextChangeFailure.secrets;
        this.nextChangeFailure.secrets = null;
        // the sandbox's view lists names and hosts only: a value is never answered
        const apply = () => {
            r.sandbox.secrets = list.map((x) => ({ name: x.name, hosts: x.hosts }));
            return { id, secrets: r.sandbox.secrets };
        };
        if (this.pendingChange.secrets > 0) {
            const reads = this.pendingChange.secrets;
            this.pendingChange.secrets = 0;
            return this.pendingChangeOf(c, wf, reads, "secrets", failure, apply, `GET ${requestPath(wf)} answers 200 with the sandbox's secrets (names and hosts) once they are changed, or why the change failed. Do not send another change of them meanwhile (409 secrets_change_busy).`);
        }
        if (failure) return c.answer(failure);
        c.send(200, apply());
    }

    // -- SSH ---------------------------------

    private sshView(r: Row): Record<string, unknown> {
        const id = r.sandbox.id;
        const ssh = r.ssh ?? { server: "stopped", keys: [] };
        const hostKey = { type: "ssh-ed25519", fingerprint: `SHA256:${"H".repeat(43)}`, key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeHostKeyOfTheSandbox" };
        return {
            id, server: ssh.server, keys: ssh.keys.map((k) => ({ ...k })), host_keys: [hostKey], known_hosts: [`${id} ${hostKey.key}`],
            connect: { user: "root", host_key_alias: id, ssh: `ssh -a -x ${id}`, ssh_config: `Host ${id}\n  User root\n  HostKeyAlias ${id}\n`, note: SSH_CONNECT_NOTE },
        };
    }

    private getSsh(c: Ctx, id: string): void {
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        const r = this.liveRow(id, c.who.project);
        if (!r) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        if (!this.streams) return c.answer(ANSWERS.SSH_UNAVAILABLE);
        if (this.pendingChange.sshRead > 0) {
            this.pendingChange.sshRead--;
            return c.send(202, pending(`sandbox-ssh-get-${id}-${randomUUID()}`, "Ask again in a moment."));
        }
        c.send(200, this.sshView(r));
    }

    private changeSshKeys(c: Ctx, id: string, method: string): void {
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        let add: { type: string; fingerprint: string; comment: string } | null = null;
        let remove: string | null = null;
        let all = false;
        if (method === "POST") {
            // one line of a .pub file; a refusal never echoes the line
            const b = c.body;
            if (!b || typeof b !== "object" || Array.isArray(b)) return this.validationError(c.send, "key is one public key: the one line of a .pub file", ["key"]);
            const extra = Object.keys(b).filter((k) => k !== "key");
            if (extra.length) return this.validationError(c.send, `Unrecognized key(s) in object: ${extra.map((k) => `'${k}'`).join(", ")}`);
            add = parsePublicKey((b as Record<string, unknown>).key);
            if (!add) return this.validationError(c.send, "key is one public key: the one line of a .pub file, such as ssh-ed25519 AAAA... me@laptop", ["key"]);
        } else {
            // fingerprint=SHA256:... or all=true, exactly one
            if (!noFields(c.body)) return this.validationError(c.send, "Unrecognized key(s) in object");
            const extra = [...c.query.keys()].filter((k) => k !== "fingerprint" && k !== "all");
            if (extra.length) return this.validationError(c.send, `Unrecognized key(s) in object: ${extra.map((k) => `'${k}'`).join(", ")}`);
            const fp = c.query.get("fingerprint");
            const a = c.query.get("all");
            if ((fp === null) === (a === null)) return this.validationError(c.send, "Send fingerprint=SHA256:... to remove one key, or all=true to remove every key");
            if (a !== null && a !== "true") return this.validationError(c.send, "all=true removes every key", ["all"]);
            if (fp !== null) {
                const f = fp.replace(/ /g, "+");
                if (!/^SHA256:[A-Za-z0-9+/]{43}$/.test(f)) return this.validationError(c.send, "fingerprint is a key's SHA256 fingerprint (SHA256: and 43 characters), as GET /v1/sandboxes/:id/ssh lists it", ["fingerprint"]);
                remove = f;
            }
            all = a === "true";
        }
        const r = this.liveRow(id, c.who.project);
        if (!r) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        if (r.deleting) return c.answer(ANSWERS.SANDBOX_NOT_RUNNING);
        if (add && !this.streams) return c.answer(ANSWERS.SSH_UNAVAILABLE);
        const wf = all ? `sandbox-ssh-revoke-${id}` : `sandbox-ssh-keys-${id}`;
        const running = this.workflows.get(wf);
        if (!all && running && running.reads > 0) return c.answer(busyAnswer("ssh_keys_busy", "A change of this sandbox's SSH keys is already under way.", wf));
        const failure = this.nextChangeFailure.ssh;
        this.nextChangeFailure.ssh = null;
        const apply = () => {
            const ssh = r.ssh ?? (r.ssh = { server: "stopped", keys: [] });
            if (add) {
                if (!ssh.keys.some((k) => k.fingerprint === add!.fingerprint)) ssh.keys.push(add);
                ssh.server = "running";
            } else if (remove) {
                ssh.keys = ssh.keys.filter((k) => k.fingerprint !== remove);
                if (ssh.keys.length === 0) ssh.server = "stopped";
            } else {
                ssh.keys = [];
                ssh.server = "stopped";
                this.openSessions = this.openSessions.filter((x) => !(x.sandbox === id && x.kind === "ssh"));
            }
            return this.sshView(r);
        };
        if (this.pendingChange.ssh > 0) {
            const reads = this.pendingChange.ssh;
            this.pendingChange.ssh = 0;
            return this.pendingChangeOf(c, wf, reads, "ssh", failure, apply, `GET ${requestPath(wf)} answers 200 with the sandbox's SSH once its keys are changed, or why the change failed. Do not send another change of them meanwhile (409 ssh_keys_busy).`);
        }
        if (failure) return c.answer(failure);
        c.send(200, apply());
    }

    private postSsh(c: Ctx, id: string): void {
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        // idle_timeout_s 60 to 3600 (strict; no body is fine)
        const sb = checkStreamBody(c.body, ["idle_timeout_s"]);
        if (sb) return this.validationError(c.send, sb.message, sb.path);
        const r = this.liveRow(id, c.who.project);
        if (!r) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        if (r.deleting) return c.answer(ANSWERS.SANDBOX_NOT_RUNNING);
        if (!this.streams) return c.answer(ANSWERS.SSH_UNAVAILABLE);
        this.openStream(c, id, "ssh", (base, token) => ({
            ...base, user: "root", host_key_alias: id, known_hosts: [`${id} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeHostKeyOfTheSandbox`],
            ssh: `ssh -a -x -o HostKeyAlias=${id} -o ProxyCommand="websocat --binary --protocol ${base.protocol} -H='Authorization: Bearer ${token}' ${base.url}" root@${id}`,
            note: ENGINE_SSH_NOTE,
        }));
    }

    /**
     * A session through the platform's websocket, its one-time token answered once (no-store),
     * or a 202 that says to open it again (the token is not kept for later).
     */
    private openStream(c: Ctx, id: string, kind: "terminal" | "ssh", build: (base: Record<string, unknown>, token: string) => Record<string, unknown>): void {
        const wf = `sandbox-stream-${kind}-${id}-${randomUUID()}`;
        if (this.pendingSessions > 0) {
            this.pendingSessions--;
            return c.send(202, pending(wf, `Its token is good for a minute and opens one session, so it is not kept for you: open it again in a moment (POST /v1/sandboxes/${id}/${kind} again). A suspended sandbox is woken first, which can take a minute or two.`), { "cache-control": "no-store" });
        }
        const token = `${randomUUID()}${randomUUID()}`.replace(/-/g, "");
        this.sessionTokens.push(token);
        this.openSessions.push({ sandbox: id, token, kind });
        const b = (c.body ?? {}) as Record<string, unknown>;
        // the platform's own protocol names, placeholders here
        const protocol = `fake.${kind}.v1`;
        const sessionId = randomUUID();
        const base = {
            id, kind: "websocket", session_id: sessionId, url: `wss://streams.example.test/v1/sessions/${sessionId}`, token, protocol,
            subprotocols: [protocol, `fake.token.${token}`], expires_at: new Date(Date.now() + 60_000).toISOString(),
            idle_timeout_s: typeof b.idle_timeout_s === "number" ? b.idle_timeout_s : 900,
        };
        c.send(201, kind === "terminal" ? { ...base, note: ENGINE_TERMINAL_NOTE } : build(base, token), { "cache-control": "no-store" });
    }

    // -- the audit log -------------------------------------------------

    private getAuditLog(c: Ctx, id: string): void {
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        // the audit log's query (strict): since, limit as the connection log's; kind one value,
        // comma-separated kinds or families, at most 10, each once and sorted
        const extra = [...c.query.keys()].filter((k) => k !== "since" && k !== "limit" && k !== "kind");
        if (extra.length) return this.validationError(c.send, `Unrecognized key(s) in object: ${extra.map((k) => `'${k}'`).join(", ")}`);
        const sinceText = c.query.get("since") ?? "0";
        const limitText = c.query.get("limit") ?? "200";
        if (!/^\d{1,16}$/.test(sinceText) || !Number.isSafeInteger(Number(sinceText))) {
            return this.validationError(c.send, "since is a whole number: 0, or the next_since of the last answer", ["since"]);
        }
        if (!/^\d{1,3}$/.test(limitText) || Number(limitText) < 1 || Number(limitText) > 500) {
            return this.validationError(c.send, "limit is a whole number from 1 to 500", ["limit"]);
        }
        const KIND_TEXT = "kind is an event kind or a family of kinds (exec, exec.request, file.write, egress, proc, vm.paused), or up to 10 of them comma-separated";
        let kinds: string[] = [];
        const kindValues = c.query.getAll("kind");
        if (kindValues.length > 1) return this.validationError(c.send, KIND_TEXT, ["kind"]);
        if (kindValues.length === 1) {
            const ks = kindValues[0]!.split(",").map((k) => k.trim()).filter((k) => k.length > 0);
            if (ks.length < 1 || ks.length > 10 || ks.some((k) => k.length > 64 || !/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/.test(k))) {
                return this.validationError(c.send, KIND_TEXT, ["kind"]);
            }
            kinds = [...new Set(ks)].sort();
        }
        const since = Number(sinceText);
        const limit = Number(limitText);
        if (!this.liveRow(id, c.who.project)) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        if (this.pendingAudit > 0) {
            this.pendingAudit--;
            const wf = `sandbox-audit-log-${id}-${since}-${limit}-${kinds.length > 0 ? `kind-${kinds.join("+")}` : "all"}`;
            return c.send(202, pending(wf, "Ask again in a moment."));
        }
        // the event log's pager (as the connection log's): records after `since`, the cursor at the last record scanned,
        // the kinds asked for only, at most `limit` of them, at most auditScanMax records scanned
        const log = this.auditLogs.get(id) ?? [];
        const after = log.map((raw) => ({ raw, rec: JSON.parse(raw) as { seq: number; kind?: unknown } })).filter((x) => x.rec.seq > since);
        const matches = (kind: unknown) => kinds.length === 0 || (typeof kind === "string" && kinds.some((k) => kind === k || kind.startsWith(`${k}.`)));
        let cursor = since;
        let scanned = 0;
        let more = false;
        const events: string[] = [];
        for (let i = 0; i < after.length; i++) {
            if (scanned >= this.auditScanMax) { more = true; break; }
            const x = after[i]!;
            scanned++;
            cursor = x.rec.seq;
            if (!matches(x.rec.kind)) continue;
            events.push(x.raw);
            if (events.length >= limit) { more = i < after.length - 1; break; }
        }
        // each record's own text written in as it is, never parsed and written again
        c.sendText(200, `{"events":[${events.join(",")}],"next_since":${cursor},"more":${more}}`);
    }

    // -- files ----------------------------------------------------------------------------------------------------------

    private fileTarget(c: Ctx, id: string): { r: Row; path: string } | null {
        if (!UUID.test(id)) { this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]); return null; }
        const path = c.query.get("path");
        if (path === null || !path.startsWith("/") || path.length > 4096 || path.includes("\0")) {
            this.validationError(c.send, "path is an absolute path of at most 4096 characters", ["path"]);
            return null;
        }
        const r = this.liveRow(id, c.who.project);
        if (!r) { c.answer(ANSWERS.SANDBOX_NOT_FOUND); return null; }
        if (r.sandbox.status === "paused") { c.answer(ANSWERS.SANDBOX_NOT_RUNNING); return null; }
        if (r.sandbox.status === "suspended") r.sandbox.status = "running"; // a file call wakes it, as a command does
        return { r, path };
    }

    /** A file the test puts in a sandbox. */
    putFileOf(sandboxId: string, path: string, data: Buffer | string): void {
        const files = this.files.get(sandboxId) ?? new Map<string, FakeFile>();
        files.set(path, { data: typeof data === "string" ? Buffer.from(data) : data });
        this.files.set(sandboxId, files);
    }

    fileOf(sandboxId: string, path: string): FakeFile | undefined {
        return this.files.get(sandboxId)?.get(path);
    }

    private getFile(c: Ctx, id: string): void {
        const t = this.fileTarget(c, id);
        if (!t) return;
        const f = this.fileOf(id, t.path);
        if (!f) return c.answer(FILE_NOT_FOUND);
        const size = f.data.length;
        const accept = { "accept-ranges": "bytes" };
        if (c.range === null) {
            if (size > this.fileReadMax) {
                return c.send(413, { error: { code: "file_too_large", message: `The file is ${size} bytes, more than one read answers (${this.fileReadMax}).`, hint: "Read it in ranges: send a Range header (bytes=0-8388607, then on)." } });
            }
            return c.sendBytes(200, f.data, accept);
        }
        const m = /^bytes=(\d+)-(\d*)$/.exec(c.range);
        if (!m) return this.validationError(c.send, "Range is one range: bytes=start-end or bytes=start-", ["range"]);
        const first = Number(m[1]);
        const askedLast = m[2] ? Number(m[2]) : size - 1;
        if (first >= size || (m[2] && askedLast < first)) {
            return c.send(416, { error: { code: "range_not_satisfiable", message: `The range starts at or after the end of the file (${size} bytes).` } }, { "content-range": `bytes */${size}` });
        }
        const last = Math.min(askedLast, size - 1, first + this.fileReadMax - 1);
        const data = f.data.subarray(first, last + 1);
        c.sendBytes(206, data, { ...accept, "content-range": `bytes ${first}-${last}/${this.unknownSize ? "*" : size}` });
    }

    private putFile(c: Ctx, id: string): void {
        const t = this.fileTarget(c, id);
        if (!t) return;
        const mode = c.query.get("mode");
        if (mode !== null && !/^[0-7]{3,4}$/.test(mode)) return this.validationError(c.send, "mode is 3 or 4 octal digits", ["mode"]);
        if (c.raw.length > 12517376) return c.send(413, { error: { code: "file_too_large", message: "A file is at most 12517376 bytes." } });
        const files = this.files.get(id) ?? new Map<string, FakeFile>();
        files.set(t.path, { data: Buffer.from(c.raw), ...(mode !== null ? { mode } : {}) });
        this.files.set(id, files);
        c.send(200, { path: t.path, bytes: c.raw.length });
    }

    // -- background commands --------------------------------------------------------------------------------------------

    private commandView(x: FakeCommand): Record<string, unknown> {
        const { out, base, script: _s, sandbox: _b, ...rest } = x;
        return { ...rest, stdout_bytes: base.stdout + out.stdout.length, stderr_bytes: base.stderr + out.stderr.length };
    }

    private postCommand(c: Ctx, id: string): void {
        if (!UUID.test(id)) return this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]);
        const b = (c.body ?? {}) as Record<string, unknown>;
        const extra = Object.keys(b).filter((k) => !["argv", "command", "env", "cwd", "stdin", "timeout_ms"].includes(k));
        if (extra.length) return this.validationError(c.send, `Unrecognized key(s) in object: ${extra.map((k) => `'${k}'`).join(", ")}`);
        if ((b.argv === undefined) === (b.command === undefined)) {
            return this.validationError(c.send, "Send either argv (a program and its arguments) or command (run by /bin/sh -c), not both");
        }
        if (b.timeout_ms !== undefined && (typeof b.timeout_ms !== "number" || !Number.isInteger(b.timeout_ms) || b.timeout_ms < 1000 || b.timeout_ms > 3600000)) {
            return this.validationError(c.send, "Number must be less than or equal to 3600000", ["timeout_ms"]);
        }
        const row = this.liveRow(id, c.who.project);
        if (!row) return c.answer(ANSWERS.SANDBOX_NOT_FOUND);
        if (row.sandbox.status === "paused") return c.answer(ANSWERS.SANDBOX_NOT_RUNNING);
        const timeout_ms = typeof b.timeout_ms === "number" ? b.timeout_ms : 3600000;
        const digest = createHash("sha256").update(JSON.stringify([id, b.argv ?? null, b.command ?? null, b.env ?? null, b.cwd ?? null, b.stdin ?? null, timeout_ms])).digest("hex");
        const keyed = c.idempotencyKey !== null;
        const wf = keyed ? `sandbox-command-key-${createHash("sha256").update(JSON.stringify([c.who.project, c.idempotencyKey])).digest("hex")}` : `sandbox-command-${id}-${randomUUID()}`;
        let run = this.startRuns.get(wf);
        if (run) {
            if (run.project !== c.who.project || run.digest !== digest) return c.answer(keyed ? KEY_REUSED : ANSWERS.SANDBOX_EXEC_OUTCOME_UNKNOWN);
        } else {
            run = { project: c.who.project, digest, steps: this.startPlans.shift() ?? ["start"], served: 0 };
            this.startRuns.set(wf, run);
        }
        const step = run.steps[Math.min(run.served, run.steps.length - 1)]!;
        run.served++;
        if (step === "pending") return c.send(202, execPending(wf));
        if (typeof step === "object") {
            const a = step.answer;
            return c.answer(keyed && RAN_NOTHING.has(a.code) ? { ...a, hint: EXEC_KEYED_RAN_NOTHING_HINT } : a);
        }
        if (!run.command) {
            // the command starts once per id; 16 running per sandbox at most
            const running = [...this.commands.values()].filter((x) => x.sandbox === id && x.status === "running").length;
            if (running >= 16) return c.answer(COMMANDS_BUSY);
            if (row.sandbox.status === "suspended") row.sandbox.status = "running";
            this.commandsStarted++;
            const cmdline = Array.isArray(b.argv) ? (b.argv as string[]).join(" ") : String(b.command);
            run.command = {
                id: randomUUID(), status: "running", cmdline, pid: null, exit_code: null, signal: null, error: null,
                started_at: new Date().toISOString(), ended_at: null, duration_ms: null,
                out: { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }, base: { stdout: 0, stderr: 0 },
                script: this.commandScripts.shift() ?? [{ stdout: `ran: ${cmdline}\n`, exit: 0 }], sandbox: id,
            };
            this.commands.set(run.command.id, run.command);
        }
        c.send(202, { command: this.commandView(run.command) });
    }

    private commandRow(c: Ctx, id: string): Row | null {
        if (!UUID.test(id)) { this.validationError(c.send, "A sandbox id is a UUID (see GET /v1/sandboxes)", ["id"]); return null; }
        const r = this.liveRow(id, c.who.project);
        if (!r) { c.answer(ANSWERS.SANDBOX_NOT_FOUND); return null; }
        return r;
    }

    private listCommands(c: Ctx, id: string): void {
        if (!this.commandRow(c, id)) return;
        const mine = [...this.commands.values()].filter((x) => x.sandbox === id);
        const ended = mine.filter((x) => x.status !== "running").slice(-32);
        c.send(200, { commands: mine.filter((x) => x.status === "running" || ended.includes(x)).map((x) => this.commandView(x)) });
    }

    /** One step of the command's script: its output so far, and perhaps its end (the time between two reads). */
    private advance(x: FakeCommand): void {
        if (x.status !== "running") return;
        if (x.pid === null) x.pid = 4242;
        const step = x.script.shift();
        if (!step) return;
        for (const k of ["stdout", "stderr"] as const) {
            const add = step[k];
            if (add === undefined) continue;
            let buf = Buffer.concat([x.out[k], Buffer.from(add)]);
            if (buf.length > this.keepBytes) {
                // only the last keepBytes are kept: what goes before is lost
                const drop = buf.length - this.keepBytes;
                x.base[k] += drop;
                buf = buf.subarray(drop);
            }
            x.out[k] = buf;
        }
        if (step.lost !== undefined) { x.status = "lost"; x.error = step.lost; }
        if (step.exit !== undefined) { x.status = "exited"; x.exit_code = step.exit; }
        if (x.status !== "running") { x.ended_at = new Date().toISOString(); x.duration_ms = 1234.5; }
    }

    private getCommand(c: Ctx, id: string, cid: string): void {
        if (!this.commandRow(c, id)) return;
        const x = this.commands.get(cid);
        if (!x || x.sandbox !== id) return c.answer(COMMAND_NOT_FOUND);
        const num = (k: string, max: number): number | null => {
            const v = c.query.get(k);
            if (v === null) return 0;
            if (!/^\d+$/.test(v) || Number(v) > max) return null;
            return Number(v);
        };
        const so = num("stdout_offset", Number.MAX_SAFE_INTEGER);
        const se = num("stderr_offset", Number.MAX_SAFE_INTEGER);
        const wait = num("wait_ms", 20000);
        if (so === null || se === null || wait === null) return this.validationError(c.send, "An offset is a whole number, wait_ms 0 to 20000", ["query"]);
        this.advance(x);
        const part = (k: "stdout" | "stderr", asked: number) => {
            const base = x.base[k];
            const end = base + x.out[k].length;
            const from = Math.min(Math.max(asked, base), end);
            const lost = asked < base ? base - asked : 0;
            const upto = Math.min(end, from + this.maxOutputBytes);
            const text = x.out[k].subarray(from - base, upto - base).toString("utf8");
            return { [k]: text, [`${k}_offset`]: from, [`${k}_next`]: upto, [`${k}_lost`]: lost, [`${k}_more`]: upto < end };
        };
        c.send(200, { command: this.commandView(x), ...part("stdout", so), ...part("stderr", se) });
    }

    private deleteCommand(c: Ctx, id: string, cid: string): void {
        if (!this.commandRow(c, id)) return;
        const signal = (c.query.get("signal") ?? "TERM").toUpperCase().replace(/^SIG/, "");
        if (!(signal in SIGNAL_NUMBERS)) return this.validationError(c.send, "signal is one of TERM, KILL, INT, HUP, QUIT, USR1, USR2", ["signal"]);
        const x = this.commands.get(cid);
        if (!x || x.sandbox !== id) return c.answer(COMMAND_NOT_FOUND);
        if (x.status === "running") {
            x.status = "exited";
            x.signal = SIGNAL_NUMBERS[signal]!;
            x.ended_at = new Date().toISOString();
            x.duration_ms = 25.4;
            x.script = [];
        }
        c.send(202, { command: this.commandView(x) });
    }
}

interface Ctx {
    who: Account;
    /** The API key's scopes, or null for a signed-in session (never scope-gated). */
    scopes: string[] | null;
    body: unknown;
    send: (status: number, json?: unknown, headers?: Record<string, string>) => void;
    /** A JSON answer written as the text given (the audit log's records go in as their own text). */
    sendText: (status: number, text: string) => void;
    sendBytes: (status: number, data: Buffer, headers: Record<string, string>) => void;
    answer: (a: Answer) => void;
    idempotencyKey: string | null;
    raw: Buffer;
    query: URLSearchParams;
    range: string | null;
    /** The client went away (it cut the request) before its answer. */
    gone: () => boolean;
}

/** The create's hint for a key without the exec scope (sandboxController.ts EXEC_SCOPE_HINT). */
const EXEC_SCOPE_HINT = "A create's command (exec) runs as POST /v1/sandboxes/{id}/exec runs one, so an API key needs that route's scope for it: "
    + "use a key granted 'sandbox:exec' (or 'sandbox:*') beside its create scope, or create the sandbox without exec and run the command "
    + "later with a key that may. Nothing was created.";

/** Why a command's body is refused as execSandboxSchema refuses it (strict, one form, timeout_ms 1000 to 30000), or null. */
function commandIssue(v: unknown): string | null {
    if (!v || typeof v !== "object" || Array.isArray(v)) return "Expected object, received " + (Array.isArray(v) ? "array" : typeof v);
    const b = v as Record<string, unknown>;
    const extra = Object.keys(b).filter((k) => !["argv", "command", "env", "cwd", "stdin", "timeout_ms"].includes(k));
    if (extra.length) return `Unrecognized key(s) in object: ${extra.map((k) => `'${k}'`).join(", ")}`;
    if ((b.argv === undefined) === (b.command === undefined)) {
        return "Send either argv (a program and its arguments) or command (run by /bin/sh -c), not both";
    }
    if (b.timeout_ms !== undefined && (typeof b.timeout_ms !== "number" || !Number.isInteger(b.timeout_ms) || b.timeout_ms < 1000 || b.timeout_ms > 30000)) {
        return "timeout_ms is a whole number from 1000 to 30000";
    }
    return null;
}

/** The sandbox scope a route asks besides sandbox:*, for the routes the fake models it on (null: sandbox:* only). */
function ownScopeOf(method: string, path: string): string | null {
    const p = path.replace(/\/$/, "");
    if (method === "POST" && p === "/v1/sandboxes") return "sandbox:create";
    if (method === "POST" && /^\/v1\/sandboxes\/[^/]+\/exec$/.test(p)) return "sandbox:exec";
    if (method === "GET" && /^\/v1\/sandboxes\/requests\/[^/]+$/.test(p)) return "sandbox:request";
    return null;
}

/** What the stop found, with its note. */
function closeAnswer(v: Record<string, unknown>): Record<string, unknown> {
    const term = v.terminal === "stopped" || v.terminal === "none" ? v.terminal : "not_stopped";
    return {
        id: v.id, terminal: term, stopped: term === "stopped", dns_id: v.dns_id ?? null, note: CLOSE_NOTE[term],
        ...platformTerminals(v.engine),
        ...(term === "not_stopped" ? { hint: CLOSE_HINT } : {}),
    };
}

/** What a close says of the terminals through the platform. */
function platformTerminals(engine: unknown): Record<string, unknown> {
    const ended = engine && typeof engine === "object" ? (engine as { ended?: unknown }).ended : undefined;
    if (typeof ended === "number") {
        return {
            platform_terminals: "ended", platform_terminals_ended: ended,
            platform_terminals_note: ended === 0
                ? "No terminal through the platform was open: none was ended. A token handed out before this no longer opens one."
                : `${ended} terminal(s) through the platform ended now; a token handed out before this no longer opens one.`,
        };
    }
    return { platform_terminals: "not_closed", platform_terminals_note: ENGINE_TERMINALS_NOT_CLOSED };
}

const noFields = (b: unknown): boolean => b === undefined || (typeof b === "object" && b !== null && !Array.isArray(b) && Object.keys(b).length === 0);

/**
 * The egress policy, the part the tests need: default_action, rules (strict, an action, hosts or cidrs
 * not both, or ports alone), and the normalization every read shows (names lowercased with no trailing dot, a bare
 * address as /32, "443" and "443-443" as 443, a range as "a-b"). Its messages are the schema's own.
 */
function normalizeEgress(raw: unknown): { ok: true; policy: FakeEgress } | { ok: false; message: string; path: (string | number)[] } {
    const no = (message: string, path: (string | number)[] = []) => ({ ok: false as const, message, path });
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return no(`Expected object, received ${Array.isArray(raw) ? "array" : typeof raw}`);
    const p = raw as Record<string, unknown>;
    const extra = Object.keys(p).filter((k) => k !== "default_action" && k !== "rules");
    if (extra.length) return no(`Unrecognized key(s) in object: ${extra.map((k) => `'${k}'`).join(", ")}`);
    if (p.default_action !== "allow" && p.default_action !== "deny") {
        return no('default_action is "allow" or "deny": what happens to a connection no rule matches', ["default_action"]);
    }
    const rules = p.rules ?? [];
    if (!Array.isArray(rules)) return no("Expected array, received " + typeof rules, ["rules"]);
    if (rules.length > 32) return no("At most 32 rules", ["rules"]);
    const out: Record<string, unknown>[] = [];
    for (let i = 0; i < rules.length; i++) {
        const r = rules[i] as Record<string, unknown>;
        const at = ["rules", i];
        if (!r || typeof r !== "object" || Array.isArray(r)) return no("Expected object", at);
        const bad = Object.keys(r).filter((k) => !["action", "hosts", "cidrs", "ports"].includes(k));
        if (bad.length) return no(`Unrecognized key(s) in object: ${bad.map((k) => `'${k}'`).join(", ")}`, at);
        if (r.action !== "allow" && r.action !== "deny") return no('A rule\'s action is "allow" or "deny"', [...at, "action"]);
        if (r.hosts === undefined && r.cidrs === undefined && r.ports === undefined) return no("A rule matches something: give hosts, cidrs or ports", at);
        if (r.hosts !== undefined && r.cidrs !== undefined) return no("A rule gives hosts or cidrs, not both: write two rules", at);
        const rule: Record<string, unknown> = { action: r.action };
        if (r.hosts !== undefined) {
            if (!Array.isArray(r.hosts) || r.hosts.length === 0) return no("hosts, when given, lists at least one name", [...at, "hosts"]);
            const hosts: string[] = [];
            for (const h of r.hosts) {
                const v = typeof h === "string" ? h.trim().toLowerCase().replace(/\.$/, "") : "";
                if (/^[a-z][a-z0-9+.-]*:\/\//.test(v) || v.includes("/")) return no(`${String(h)} is a URL: give only its host name, for example pypi.org`, [...at, "hosts"]);
                if (!/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v)) return no(`${String(h)} is not a host name`, [...at, "hosts"]);
                if (!hosts.includes(v)) hosts.push(v);
            }
            rule.hosts = hosts;
        }
        if (r.cidrs !== undefined) {
            if (!Array.isArray(r.cidrs) || r.cidrs.length === 0) return no("cidrs, when given, lists at least one range", [...at, "cidrs"]);
            const cidrs: string[] = [];
            for (const c of r.cidrs) {
                const m = typeof c === "string" ? /^(\d{1,3}(?:\.\d{1,3}){3})(?:\/(\d{1,2}))?$/.exec(c.trim()) : null;
                if (!m) return no(`${String(c)} is not an IPv4 address or network: for example 203.0.113.7 or 198.51.100.0/24`, [...at, "cidrs"]);
                const v = `${m[1]}/${m[2] ?? "32"}`;
                if (!cidrs.includes(v)) cidrs.push(v);
            }
            rule.cidrs = cidrs;
        }
        if (r.ports !== undefined) {
            if (!Array.isArray(r.ports) || r.ports.length === 0) return no("ports, when given, lists at least one port", [...at, "ports"]);
            const ports: Array<number | string> = [];
            for (const x of r.ports) {
                const m = typeof x === "number" ? [String(x), String(x), String(x)] : typeof x === "string" ? /^\s*(\d{1,5})\s*(?:-\s*(\d{1,5})\s*)?$/.exec(x) : null;
                const lo = m ? Number(m[1]) : NaN;
                const hi = m ? Number(m[2] ?? m[1]) : NaN;
                if (!m || !Number.isInteger(lo) || lo < 1 || hi > 65535 || hi < lo) {
                    return no(`${String(x)} is not a port: a number 1 to 65535, or a range such as "8000-8999"`, [...at, "ports"]);
                }
                const v = lo === hi ? lo : `${lo}-${hi}`;
                if (!ports.includes(v)) ports.push(v);
            }
            rule.ports = ports;
        }
        out.push(rule);
    }
    return { ok: true, policy: { default_action: p.default_action, rules: out, updated_at: null } };
}

/**
 * A template's price with billing on: GBP 0.038 per busy vCPU-hour, GBP 0.012 per GB-hour of memory, 10 GB of disk
 * included; idle = memory only, busy = every vCPU busy plus memory (whole micro-pounds, rounded down).
 */
export function fakeTemplatePrice(vcpus: number | null, memoryMb: number | null) {
    const v = typeof vcpus === "number" && vcpus > 0 ? vcpus : 0;
    const m = typeof memoryMb === "number" && memoryMb > 0 ? memoryMb : 0;
    const memMicros = Math.floor((12_000 * m) / 1024);
    const gbp = (micros: number) => micros / 1_000_000;
    // paused or suspended, its memory at the storage rate (GBP 0.07 per GB-month, a month 730 hours)
    const stoppedHour = Math.floor((70_000 * m) / (1024 * 730));
    const stoppedMonth = Math.floor((70_000 * m) / 1024);
    return {
        currency: "GBP" as const, cpu_per_vcpu_hour_busy: 0.038, memory_per_gb_hour: 0.012, included_disk_gb: 10,
        idle_per_hour: gbp(memMicros), busy_per_hour: gbp(38_000 * v + memMicros),
        storage_per_gb_month: 0.07, paused_or_suspended_per_hour: gbp(stoppedHour), paused_or_suspended_per_month: gbp(stoppedMonth),
    };
}

/** The storage rate, and a month of it at its size (null while the size is not known). */
export function fakeSnapshotPrice(sizeBytes: number | null) {
    const known = typeof sizeBytes === "number" && sizeBytes > 0;
    return {
        currency: "GBP" as const, per_gb_month: 0.07,
        per_month: known ? Math.floor((Number(sizeBytes) * 70_000) / 2 ** 30) / 1_000_000 : null,
    };
}

/** One volume of a create, as the API leaves it: the id lowercased, the mount path normalized. */
export interface FakeVolumeAsk { id: string; mount_path?: string; format?: boolean }

const MOUNT_SYSTEM_DIRS = ["/proc", "/sys", "/dev", "/run", "/etc", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/boot", "/var", "/tmp"];
const normalMountPath = (path: string): string => "/" + path.split("/").filter((s) => s !== "" && s !== ".").join("/");
const mountPathsMeet = (a: string, b: string): boolean => a === b || b.startsWith(`${a}/`) || a.startsWith(`${b}/`);

/** Why a mount path is refused, in the schema's words, or null. */
function mountPathProblem(path: string): string | null {
    if (path.length > 255) return "mount_path is at most 255 characters";
    if (/[\x00-\x1f\x7f\\]/.test(path)) return "mount_path cannot contain control characters or backslashes";
    if (!path.startsWith("/")) return "mount_path is an absolute path (it starts with /)";
    if (path.split("/").includes("..")) return "mount_path cannot contain ..";
    const norm = normalMountPath(path);
    if (norm === "/" || MOUNT_SYSTEM_DIRS.some((d) => norm === d || norm.startsWith(`${d}/`))) {
        return `mount_path must be outside the system's own directories (${MOUNT_SYSTEM_DIRS.join(", ")}) and not /`;
    }
    return null;
}

/** A create's volumes: 1 to 2 strict items, each id once, no two mount paths that meet. */
function normalizeVolumes(raw: unknown): { ok: true; volumes: FakeVolumeAsk[] } | { ok: false; message: string; path: (string | number)[] } {
    const no = (message: string, path: (string | number)[] = []) => ({ ok: false as const, message, path });
    if (!Array.isArray(raw)) return no(`Expected array, received ${typeof raw}`);
    if (raw.length < 1) return no("volumes lists at least one volume, or is left out");
    if (raw.length > 2) return no("At most 2 volumes");
    const out: FakeVolumeAsk[] = [];
    for (let i = 0; i < raw.length; i++) {
        const v = raw[i] as Record<string, unknown>;
        if (!v || typeof v !== "object" || Array.isArray(v)) return no("Expected object", [i]);
        const bad = Object.keys(v).filter((k) => !["id", "mount_path", "format"].includes(k));
        if (bad.length) return no(`Unrecognized key(s) in object: ${bad.map((k) => `'${k}'`).join(", ")}`, [i]);
        if (typeof v.id !== "string" || !UUID.test(v.id)) return no("Volume ID must be a valid UUID", [i, "id"]);
        const ask: FakeVolumeAsk = { id: v.id.toLowerCase() };
        if (v.mount_path !== undefined) {
            if (typeof v.mount_path !== "string") return no("Expected string", [i, "mount_path"]);
            const why = mountPathProblem(v.mount_path);
            if (why) return no(why, [i, "mount_path"]);
            ask.mount_path = normalMountPath(v.mount_path);
        }
        if (v.format !== undefined) {
            if (typeof v.format !== "boolean") return no("Expected boolean", [i, "format"]);
            ask.format = v.format;
        }
        for (let j = 0; j < out.length; j++) {
            if (out[j]!.id === ask.id) return no("Each volume may be given once", [i, "id"]);
            if (mountPathsMeet(out[j]!.mount_path ?? `/mnt/volumes/${out[j]!.id}`, ask.mount_path ?? `/mnt/volumes/${ask.id}`)) {
                return no("Two volumes cannot be mounted at the same place, or one inside the other", [i, "mount_path"]);
            }
        }
        out.push(ask);
    }
    return { ok: true, volumes: out };
}

// -- helpers: lifecycle, secrets, SSH, sessions through the platform -------------------------------------------------

/** One change of each per sandbox at a time. */
function busyAnswer(code: string, message: string, wf: string): Answer {
    return { status: 409, code, message, hint: `Wait for it (GET /v1/sandboxes/requests/${wf}), then send yours again.` };
}

/** 0 (never) to 86400 seconds. */
const IDLE_PAUSE_TEXT = "idle_pause_s is a whole number of seconds from 0 (never) to 86400";
const idlePauseOk = (v: unknown): boolean => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 86400;

/** One secret as the platform takes it: never echoed in a refusal (a secret's fixed words). */
export interface FakeSecret { name: string; value: string; hosts: string[] }

/** At most 16, each name once; `allowEmpty` for PUT (where [] removes them). */
function checkSecrets(raw: unknown, allowEmpty: boolean): { ok: true; secrets: FakeSecret[] } | { ok: false; message: string; path: (string | number)[] } {
    if (!Array.isArray(raw)) return { ok: false, message: "Expected array", path: [] };
    if (!allowEmpty && raw.length === 0) return { ok: false, message: "secrets lists at least one secret, or is left out", path: [] };
    if (raw.length > 16) return { ok: false, message: "At most 16 secrets", path: [] };
    const out: FakeSecret[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < raw.length; i++) {
        const x = raw[i] as Record<string, unknown>;
        if (!x || typeof x !== "object" || Array.isArray(x) || Object.keys(x).some((k) => !["name", "value", "hosts"].includes(k))) {
            return { ok: false, message: "A secret is { name, value, hosts }", path: [i] };
        }
        if (typeof x.name !== "string" || !/^[A-Z_][A-Z0-9_]{0,63}$/.test(x.name)) {
            return { ok: false, message: "A secret's name is an env variable name: capitals, digits and _, not starting with a digit, at most 64", path: [i, "name"] };
        }
        if (typeof x.value !== "string" || !/^[\x20-\x7e]{1,8192}$/.test(x.value)) {
            return { ok: false, message: "A secret's value is 1 to 8192 printable ASCII characters (it goes into a request header)", path: [i, "value"] };
        }
        const hosts = Array.isArray(x.hosts) ? x.hosts.map((h) => (typeof h === "string" ? h.trim().toLowerCase().replace(/\.$/, "") : "")) : [];
        if (hosts.length < 1 || hosts.length > 16) return { ok: false, message: "A secret lists 1 to 16 hosts", path: [i, "hosts"] };
        if (hosts.some((h) => !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(h) || /^[\d.]+$/.test(h))) {
            return { ok: false, message: "A secret's host is a host name such as api.anthropic.com: no wildcards", path: [i, "hosts"] };
        }
        if (seen.has(x.name)) return { ok: false, message: "Each secret's name may be given once", path: [i, "name"] };
        seen.add(x.name);
        out.push({ name: x.name, value: x.value, hosts: [...new Set(hosts)] });
    }
    return { ok: true, secrets: out };
}

/** Strict, no body is fine. Null when it passes. */
function checkStreamBody(body: unknown, allowed: readonly string[]): { message: string; path: (string | number)[] } | null {
    if (body === undefined) return null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return { message: "Expected object", path: [] };
    const b = body as Record<string, unknown>;
    const extra = Object.keys(b).filter((k) => !allowed.includes(k));
    if (extra.length) return { message: `Unrecognized key(s) in object: ${extra.map((k) => `'${k}'`).join(", ")}`, path: [] };
    for (const k of ["cols", "rows"]) {
        const v = b[k];
        if (v !== undefined && (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 1000)) return { message: `${k} is 1 to 1000`, path: [k] };
    }
    const t = b.idle_timeout_s;
    if (t !== undefined && (typeof t !== "number" || !Number.isInteger(t) || t < 60 || t > 3600)) return { message: "idle_timeout_s is 60 to 3600 seconds", path: ["idle_timeout_s"] };
    return null;
}

/** One line of a .pub file: its type, SHA256 fingerprint (as ssh-keygen -lf) and comment; null when it is not one. */
function parsePublicKey(line: unknown): { type: string; fingerprint: string; comment: string } | null {
    if (typeof line !== "string") return null;
    const m = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) +([A-Za-z0-9+/]+={0,3})(?: +(.*))?$/.exec(line.trim());
    if (!m) return null;
    const fingerprint = `SHA256:${createHash("sha256").update(Buffer.from(m[2]!, "base64")).digest("base64").replace(/=+$/, "")}`;
    return { type: m[1]!, fingerprint, comment: m[3] ?? "" };
}

/** A next_cursor: the last ended sandbox of a page. */
const endedCursor = (s: Record<string, unknown>): string => Buffer.from(`${String(s.ended_at)}|${String(s.id)}`).toString("base64url");

/** The active build states. */
const BUILD_ACTIVE: ReadonlySet<string> = new Set(["queued", "pulling", "unpacking", "building", "uploading", "registering"]);

/** ENGINE_TERMINAL_NOTE (shortened). */
const SSH_CONNECT_NOTE = "To connect: add your public key (POST /v1/sandboxes/:id/ssh/keys), add the lines of known_hosts to ~/.ssh/known_hosts, add ssh_config to ~/.ssh/config, and run ssh.";
const ENGINE_SSH_NOTE = "One SSH connection to the sandbox's SSH server, over a websocket: open url within 60 seconds, once.";
const ENGINE_TERMINAL_NOTE = "A root shell in the sandbox, over a websocket: open url within 60 seconds, once.";
/** What a close says of terminals it could not close. */
const ENGINE_TERMINALS_NOT_CLOSED = "This closes the web terminal only. A terminal opened through the platform (kind websocket) is not ended by it: it ends when its connection closes, after its idle_timeout_s with no byte either way (at most 3600 seconds), or when the sandbox is deleted. To end every session for certain, delete the sandbox.";
