/**
 * The audit log's hash chain, checked as redu's capability text for GET /v1/sandboxes/:id/audit describes it
 * (21 Nov 2026):
 *
 *   - seq counts 1, 2, 3 without gaps;
 *   - h is the SHA-256, in lowercase hex, of the record without its h, serialized as Python's
 *     json.dumps(record, sort_keys=True, separators=(",", ":")) writes it (keys sorted at every level, no whitespace,
 *     ASCII only: \" and \\, \b \f \n \r \t, and every other character outside space to ~ as \uXXXX in lowercase hex;
 *     floats as Python writes them), as UTF-8;
 *   - prev is the h of the record before it, and 64 zeros for seq 1.
 *
 * A record is checked from its own text as redu answered it, never from JSON.parse's object: t_ns and mono_ns are past
 * 2^53, which JSON.parse rounds, and 12.0 would come back as 12. So this file has its own small JSON reader that keeps
 * each number as it was spelled and each string as its UTF-16 code units (a lone surrogate included), and writes the
 * text Python would. It needs nothing from the runtime: its SHA-256 is its own, so it runs wherever the client does.
 */

/** A JSON value as its text gave it: a number as its own spelling, an object's members in their order. */
type Node =
    | { t: "obj"; m: Array<[string, Node]> }
    | { t: "arr"; a: Node[] }
    | { t: "str"; v: string }
    | { t: "num"; v: string }
    | { t: "lit"; v: "true" | "false" | "null" };

class BadJson extends Error {}

/** A strict JSON reader (RFC 8259, as Python's json.loads reads it, but for NaN and Infinity, which it refuses). */
class Reader {
    i = 0;
    constructor(readonly s: string) {}

    ws(): void {
        const s = this.s;
        while (this.i < s.length) {
            const c = s.charCodeAt(this.i);
            if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) break;
            this.i++;
        }
    }

    value(depth = 0): Node {
        if (depth > 512) throw new BadJson("nested too deeply");
        this.ws();
        const c = this.s[this.i];
        if (c === "{") return this.object(depth);
        if (c === "[") return this.array(depth);
        if (c === '"') return { t: "str", v: this.string() };
        for (const lit of ["true", "false", "null"] as const) {
            if (this.s.startsWith(lit, this.i)) {
                this.i += lit.length;
                return { t: "lit", v: lit };
            }
        }
        const m = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
        m.lastIndex = this.i;
        const n = m.exec(this.s);
        if (!n) throw new BadJson(`no JSON value at ${this.i}`);
        this.i += n[0].length;
        return { t: "num", v: n[0] };
    }

    object(depth: number): Node {
        this.i++;
        const m: Array<[string, Node]> = [];
        this.ws();
        if (this.s[this.i] === "}") { this.i++; return { t: "obj", m }; }
        for (;;) {
            this.ws();
            if (this.s[this.i] !== '"') throw new BadJson(`no key at ${this.i}`);
            const k = this.string();
            this.ws();
            if (this.s[this.i] !== ":") throw new BadJson(`no : at ${this.i}`);
            this.i++;
            m.push([k, this.value(depth + 1)]);
            this.ws();
            const c = this.s[this.i++];
            if (c === "}") return { t: "obj", m };
            if (c !== ",") throw new BadJson(`no , or } at ${this.i - 1}`);
        }
    }

    array(depth: number): Node {
        this.i++;
        const a: Node[] = [];
        this.ws();
        if (this.s[this.i] === "]") { this.i++; return { t: "arr", a }; }
        for (;;) {
            a.push(this.value(depth + 1));
            this.ws();
            const c = this.s[this.i++];
            if (c === "]") return { t: "arr", a };
            if (c !== ",") throw new BadJson(`no , or ] at ${this.i - 1}`);
        }
    }

    /** A string's code units; \uXXXX escapes as written, so a lone surrogate stays one. */
    string(): string {
        const s = this.s;
        this.i++;
        let out = "";
        for (;;) {
            if (this.i >= s.length) throw new BadJson("an unterminated string");
            const c = s.charCodeAt(this.i);
            if (c === 0x22) { this.i++; return out; }
            if (c < 0x20) throw new BadJson(`a control character in a string at ${this.i}`);
            if (c !== 0x5c) { out += s[this.i++]; continue; }
            const e = s[this.i + 1];
            this.i += 2;
            switch (e) {
                case '"': out += '"'; break;
                case "\\": out += "\\"; break;
                case "/": out += "/"; break;
                case "b": out += "\b"; break;
                case "f": out += "\f"; break;
                case "n": out += "\n"; break;
                case "r": out += "\r"; break;
                case "t": out += "\t"; break;
                case "u": {
                    const hex = s.slice(this.i, this.i + 4);
                    if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new BadJson(`a bad \\u escape at ${this.i}`);
                    out += String.fromCharCode(parseInt(hex, 16));
                    this.i += 4;
                    break;
                }
                default: throw new BadJson(`a bad escape at ${this.i - 1}`);
            }
        }
    }
}

/** Python's json.dumps of a string with ensure_ascii: each UTF-16 code unit outside space to ~ as \uXXXX. */
function pyString(s: string): string {
    let out = '"';
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c === 0x22) out += '\\"';
        else if (c === 0x5c) out += "\\\\";
        else if (c >= 0x20 && c <= 0x7e) out += s[i];
        else if (c === 0x0a) out += "\\n";
        else if (c === 0x0d) out += "\\r";
        else if (c === 0x09) out += "\\t";
        else if (c === 0x08) out += "\\b";
        else if (c === 0x0c) out += "\\f";
        else out += "\\u" + c.toString(16).padStart(4, "0");
    }
    return out + '"';
}

/**
 * Python's repr of a float (float_repr_style "short"): the shortest digits that give the double back, written plainly
 * when its decimal point is -4 < decpt <= 16 (with ".0" when it has no fraction), else as d.ddde+XX (at least two
 * exponent digits). json.dumps writes inf as Infinity.
 */
export function pyFloat(x: number): string {
    if (Number.isNaN(x)) return "NaN";
    if (x === Infinity) return "Infinity";
    if (x === -Infinity) return "-Infinity";
    if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
    const sign = x < 0 ? "-" : "";
    // Number's own text has the shortest digits that give it back, the closest of them (ECMAScript Number::toString)
    const m = /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(Math.abs(x)))!;
    let digits: string;
    let decpt: number;
    if (m[3] !== undefined) {
        digits = m[1]! + (m[2] ?? "");
        decpt = Number(m[3]) + m[1]!.length;
    } else if (m[1] !== "0") {
        digits = m[1]! + (m[2] ?? "");
        decpt = m[1]!.length;
    } else {
        const frac = m[2] ?? "";
        const lead = /^0*/.exec(frac)![0].length;
        digits = frac.slice(lead);
        decpt = -lead;
    }
    digits = digits.replace(/0+$/, "");
    if (decpt > -4 && decpt <= 16) {
        if (decpt <= 0) return `${sign}0.${"0".repeat(-decpt)}${digits}`;
        if (decpt >= digits.length) return `${sign}${digits}${"0".repeat(decpt - digits.length)}.0`;
        return `${sign}${digits.slice(0, decpt)}.${digits.slice(decpt)}`;
    }
    const e = decpt - 1;
    const mant = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    return `${sign}${mant}e${e < 0 ? "-" : "+"}${String(Math.abs(e)).padStart(2, "0")}`;
}

/** A number as Python's json reads and writes it: an int keeps its digits (-0 is 0), a float is written by pyFloat. */
function pyNumber(v: string): string {
    if (!/[.eE]/.test(v)) return v === "-0" ? "0" : v;
    return pyFloat(Number(v));
}

/** Python's str order: by code point, so an astral character (a surrogate pair) sorts after U+FFFF. */
function byCodePoint(a: string, b: string): number {
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
        const x = a.codePointAt(i)!;
        const y = b.codePointAt(j)!;
        if (x !== y) return x - y;
        i += x > 0xffff ? 2 : 1;
        j += y > 0xffff ? 2 : 1;
    }
    return (a.length - i) - (b.length - j);
}

function dumps(n: Node, out: string[], skipTopKey?: string): void {
    switch (n.t) {
        case "obj": {
            // a dict: a key given twice keeps its last value, as Python's json.loads keeps it
            const byKey = new Map<string, Node>();
            for (const [k, v] of n.m) if (k !== skipTopKey) byKey.set(k, v);
            const keys = [...byKey.keys()].sort(byCodePoint);
            out.push("{");
            keys.forEach((k, i) => {
                if (i > 0) out.push(",");
                out.push(pyString(k), ":");
                dumps(byKey.get(k)!, out);
            });
            out.push("}");
            return;
        }
        case "arr":
            out.push("[");
            n.a.forEach((v, i) => {
                if (i > 0) out.push(",");
                dumps(v, out);
            });
            out.push("]");
            return;
        case "str": out.push(pyString(n.v)); return;
        case "num": out.push(pyNumber(n.v)); return;
        case "lit": out.push(n.v); return;
    }
}

function parseWhole(text: string): Node {
    const r = new Reader(text);
    const v = r.value();
    r.ws();
    if (r.i !== text.length) throw new BadJson(`text after the value at ${r.i}`);
    return v;
}

/**
 * The text a record's h covers: the record without its h, as Python's json.dumps(record, sort_keys=True,
 * separators=(",", ":")) writes it. Throws a TypeError when `raw` is not a JSON object's text.
 */
export function auditCanonicalText(raw: string): string {
    let n: Node;
    try {
        n = parseWhole(raw);
    } catch (e) {
        throw new TypeError(`Not a record's JSON text: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (n.t !== "obj") throw new TypeError("Not a record's JSON text: a record is a JSON object.");
    const out: string[] = [];
    dumps(n, out, "h");
    return out.join("");
}

/** What a record's h should be, computed from its own text (auditCanonicalText, then SHA-256 in lowercase hex). */
export function auditRecordHash(raw: string): string {
    return sha256Hex(auditCanonicalText(raw));
}

/**
 * Each event's own text in a 200 of the audit log (`{"events":[...],"next_since":N,"more":B}`), in order, or null
 * when the body is not such an object. redu writes each record into that array as the sandbox service wrote it.
 */
export function auditEventTexts(body: string): string[] | null {
    try {
        const r = new Reader(body);
        r.ws();
        if (body[r.i] !== "{") return null;
        r.i++;
        let texts: string[] | null = null;
        r.ws();
        if (body[r.i] === "}") return null;
        for (;;) {
            r.ws();
            if (body[r.i] !== '"') return null;
            const k = r.string();
            r.ws();
            if (body[r.i] !== ":") return null;
            r.i++;
            r.ws();
            if (k === "events" && body[r.i] === "[") {
                // the last "events" wins, as JSON.parse keeps it
                texts = [];
                r.i++;
                r.ws();
                if (body[r.i] === "]") {
                    r.i++;
                } else {
                    for (;;) {
                        r.ws();
                        const start = r.i;
                        r.value();
                        texts.push(body.slice(start, r.i));
                        r.ws();
                        const c = body[r.i++];
                        if (c === "]") break;
                        if (c !== ",") return null;
                    }
                }
            } else {
                if (k === "events") texts = null;
                r.value();
            }
            r.ws();
            const c = body[r.i++];
            if (c === "}") break;
            if (c !== ",") return null;
        }
        r.ws();
        return r.i === body.length ? texts : null;
    } catch {
        return null;
    }
}

// -- the check -----------------------------------------------------------------------------------------------------

/** 64 zeros: the prev of seq 1. */
export const AUDIT_CHAIN_START = "0".repeat(64);

/** What can break the chain. */
export type AuditChainProblemReason =
    /** The text is not a record: not a JSON object, or without a whole seq and a 64-hex h. */
    | "not_a_record"
    /** Its seq is not the one after the record before it (1 at the start): a record is missing, or they are out of order. */
    | "seq_gap"
    /** Its prev is not the h of the record before it (64 zeros for seq 1). */
    | "prev_mismatch"
    /** Its h is not the SHA-256 of its own text as the chain defines it: the record was changed. */
    | "hash_mismatch";

export interface AuditChainProblem {
    /** Where in what was checked (0 for the first). */
    index: number;
    /** Its seq, when it has one. */
    seq: number | null;
    reason: AuditChainProblemReason;
    message: string;
}

export interface AuditChainOptions {
    /**
     * The record before the first one given: the seq and h of the last record of the page before (a check's `last`).
     * Left out, the first record must be seq 1, whose prev is 64 zeros: read from since=0 to check from the start.
     */
    after?: { seq: number; h: string };
    /**
     * false for records read with `kind`: the records of other kinds are not answered, so only each record's own h can
     * be checked, never seq or prev. Default true.
     */
    chain?: boolean;
}

export interface AuditChainResult {
    /** No problem found. */
    ok: boolean;
    /** Whole records whose own h was computed again and matched. */
    checked: number;
    /** Withheld records: their own h cannot be checked; with `chain`, their seq and prev were, and the next record's prev against their h. */
    withheld: number;
    /** The seq and h of the last record looked at: pass it as `after` to check the next page from there. */
    last: { seq: number; h: string } | null;
    /** The first problem found, where the check stopped; null when ok. */
    problem: AuditChainProblem | null;
}

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Checks the hash chain of audit log records, each given as its own text as redu answered it (an AuditLogPage's
 * `raw`, or the entries of auditEvents, which carry `raw`). Stops at the first problem. The chain has no key or
 * signature: it shows a record changed or removed in the middle, not a log cut at its end or replaced as a whole.
 */
export function verifyAuditChain(records: Iterable<string | { raw: string }>, opts: AuditChainOptions = {}): AuditChainResult {
    const chain = opts.chain !== false;
    let expectSeq = opts.after ? opts.after.seq + 1 : 1;
    let prevH = opts.after ? opts.after.h : AUDIT_CHAIN_START;
    let checked = 0;
    let withheld = 0;
    let last: { seq: number; h: string } | null = null;
    let index = -1;
    const fail = (seq: number | null, reason: AuditChainProblemReason, message: string): AuditChainResult =>
        ({ ok: false, checked, withheld, last, problem: { index, seq, reason, message } });
    for (const item of records) {
        index++;
        const raw = typeof item === "string" ? item : item?.raw;
        if (typeof raw !== "string") return fail(null, "not_a_record", "Not a record's text: give each record's raw text.");
        let n: Node;
        try {
            n = parseWhole(raw);
        } catch (e) {
            return fail(null, "not_a_record", `Not a record's JSON text: ${e instanceof Error ? e.message : String(e)}`);
        }
        if (n.t !== "obj") return fail(null, "not_a_record", "Not a record: a record is a JSON object.");
        const field = (k: string): Node | undefined => {
            let found: Node | undefined;
            for (const [key, v] of n.m) if (key === k) found = v;
            return found;
        };
        const seqNode = field("seq");
        const seq = seqNode?.t === "num" && /^\d+$/.test(seqNode.v) ? Number(seqNode.v) : null;
        const hNode = field("h");
        const h = hNode?.t === "str" && HEX64.test(hNode.v) ? hNode.v : null;
        const isWithheld = field("withheld")?.t === "str";
        if (seq === null || !Number.isSafeInteger(seq) || h === null) {
            return fail(seq, "not_a_record", isWithheld
                ? "A withheld record without its seq or h: the order cannot be checked across it."
                : "Not a record: it has no whole seq or no 64-hex h.");
        }
        if (chain) {
            if (seq !== expectSeq) {
                return fail(seq, "seq_gap", opts.after === undefined && index === 0 && seq !== 1
                    ? `The first record is seq ${seq}, not 1: read from since=0, or give after (the seq and h of the record before it).`
                    : `Expected seq ${expectSeq}, found ${seq}: a record is missing or out of order.`);
            }
            const prevNode = field("prev");
            const prev = prevNode?.t === "str" ? prevNode.v : null;
            if (prev !== prevH) {
                return fail(seq, "prev_mismatch", `Its prev is not the h of the record before it (${prevH}).`);
            }
        }
        if (isWithheld) {
            withheld++;
        } else {
            const out: string[] = [];
            dumps(n, out, "h");
            const want = sha256Hex(out.join(""));
            if (want !== h) return fail(seq, "hash_mismatch", `Its h is ${h}, but its text hashes to ${want}: the record was changed.`);
            checked++;
        }
        last = { seq, h };
        prevH = h;
        expectSeq = seq + 1;
    }
    return { ok: true, checked, withheld, last, problem: null };
}

// -- SHA-256 (FIPS 180-4), for text that is ASCII ------------------------------------------------------------------

const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
    0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
    0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
    0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
    0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** SHA-256 of a text's UTF-8 bytes, in lowercase hex. */
export function sha256Hex(text: string): string {
    const bytes = new TextEncoder().encode(text);
    const bitLen = bytes.length * 8;
    const padded = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6);
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    const dv = new DataView(padded.buffer);
    dv.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000));
    dv.setUint32(padded.length - 4, bitLen >>> 0);
    const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    const W = new Uint32Array(64);
    const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
    for (let off = 0; off < padded.length; off += 64) {
        for (let t = 0; t < 16; t++) W[t] = dv.getUint32(off + t * 4);
        for (let t = 16; t < 64; t++) {
            const s0 = rotr(W[t - 15]!, 7) ^ rotr(W[t - 15]!, 18) ^ (W[t - 15]! >>> 3);
            const s1 = rotr(W[t - 2]!, 17) ^ rotr(W[t - 2]!, 19) ^ (W[t - 2]! >>> 10);
            W[t] = (W[t - 16]! + s0 + W[t - 7]! + s1) >>> 0;
        }
        let a = H[0]!, b = H[1]!, c = H[2]!, d = H[3]!, e = H[4]!, f = H[5]!, g = H[6]!, h = H[7]!;
        for (let t = 0; t < 64; t++) {
            const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const ch = (e & f) ^ (~e & g);
            const t1 = (h + S1 + ch + K[t]! + W[t]!) >>> 0;
            const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const t2 = (S0 + maj) >>> 0;
            h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        H[0] = (H[0]! + a) >>> 0; H[1] = (H[1]! + b) >>> 0; H[2] = (H[2]! + c) >>> 0; H[3] = (H[3]! + d) >>> 0;
        H[4] = (H[4]! + e) >>> 0; H[5] = (H[5]! + f) >>> 0; H[6] = (H[6]! + g) >>> 0; H[7] = (H[7]! + h) >>> 0;
    }
    return Array.from(H, (x) => x.toString(16).padStart(8, "0")).join("");
}
