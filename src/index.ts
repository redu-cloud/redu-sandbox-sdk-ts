import { Transport, resolveOptions, type ClientOptions } from "./http.js";
import { Sandboxes } from "./sandboxes.js";
import type { SandboxesCapability } from "./types.js";

/**
 * A client for the redu.cloud API.
 *
 *     const redu = new Redu({ apiKey: process.env.REDU_API_KEY });
 *     const sandbox = await redu.sandboxes.create({ template: "ubuntu-node" });
 *     const { stdout } = await redu.sandboxes.exec(sandbox.id, { command: "node -v" });
 *     await redu.sandboxes.delete(sandbox.id);
 */
export class Redu {
    readonly sandboxes: Sandboxes;
    private readonly t: Transport;

    constructor(options: ClientOptions = {}) {
        this.t = new Transport(resolveOptions(options));
        this.sandboxes = new Sandboxes(this.t);
    }

    /** The base URL this client calls. */
    get baseUrl(): string {
        return this.t.o.baseUrl;
    }

    /** GET /v1/capabilities: what the API offers this caller (its scopes, and which features are on for it). */
    async capabilities(): Promise<Record<string, unknown>> {
        const a = await this.t.request("GET", "/v1/capabilities");
        return (a.body && typeof a.body === "object" ? a.body : {}) as Record<string, unknown>;
    }

    /**
     * Whether sandboxes are on for this caller, read from GET /v1/capabilities (its `sandboxes` block, which follows the
     * same gate as the routes). For an API key it
     * says whether the key's ACCOUNT has sandboxes; the key still needs a sandbox scope.
     */
    async sandboxesEnabled(): Promise<boolean> {
        const c = await this.capabilities();
        const s = c.sandboxes as SandboxesCapability | undefined;
        return !!s && s.enabled === true;
    }
}

export {
    Sandboxes, SANDBOX_ANSWER_CODES, REQUEST_LIMIT_MS, FILE_READ_MAX_BYTES, FILE_WRITE_MAX_BYTES, COMMAND_WAIT_MAX_MS, isPending,
    requestKindOf, REQUEST_READ_MIN_TIMEOUT_MS, EGRESS_LOG_MAX_LIMIT, AUDIT_LOG_MAX_LIMIT, SANDBOX_VOLUMES_MAX,
    SANDBOX_MEMORY_MB, ENDED_PAGE_MAX_LIMIT, SESSION_OPEN_ATTEMPTS,
} from "./sandboxes.js";
export type {
    RequestState, WaitOptions, CreateOptions, AddPublicNameOptions, ExecOptions, ExecOutcome, ExtendOptions, FileReadOptions,
    WriteFileOptions, GetCommandOptions, FollowCommandOptions, TakeSnapshotOptions, ForkOptions, EgressLogOptions,
    AuditLogOptions, EndedListOptions,
} from "./sandboxes.js";
export { verifyAuditChain, auditRecordHash, auditCanonicalText, AUDIT_CHAIN_START } from "./auditChain.js";
export type {
    AuditChainOptions, AuditChainResult, AuditChainProblem, AuditChainProblemReason,
} from "./auditChain.js";
export { RedusError, ReduError, isRedusError, STATUS_CODE_NAMES, codeForStatus } from "./errors.js";
export type { Ran, KnownErrorCode, ClientErrorCode, RedusErrorInit } from "./errors.js";
export { DEFAULT_BASE_URL, SDK_VERSION } from "./http.js";
export type { ClientOptions, FetchLike, TokenSource } from "./http.js";
export type * from "./types.js";
export default Redu;
