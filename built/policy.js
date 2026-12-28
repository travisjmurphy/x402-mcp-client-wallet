// Policy, network, amount and x402 challenge parsing. Runtime-portable: Web APIs only, no Node builtins.
export const VERSION = "1.0.0";
export class ClientWalletError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = "ClientWalletError";
        this.code = code;
    }
}
export function isPlainObject(v) {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}
/** Normalize a network name to CAIP-2. "base" -> "eip155:8453", "base-sepolia" -> "eip155:84532". */
export function normalizeNetwork(network) {
    if (typeof network !== "string" || network.trim() === "") {
        throw new ClientWalletError("INVALID_NETWORK", "network must be a non-empty string");
    }
    const n = network.trim();
    const lower = n.toLowerCase();
    if (lower === "base" || lower === "base-mainnet")
        return "eip155:8453";
    if (lower === "base-sepolia")
        return "eip155:84532";
    if (lower === "optimism" || lower === "op")
        return "eip155:10";
    if (lower === "arbitrum" || lower === "arb")
        return "eip155:42161";
    if (/^[a-z0-9-]{3,8}:[A-Za-z0-9._-]{1,64}$/.test(n))
        return n;
    throw new ClientWalletError("INVALID_NETWORK", "network must be base, base-sepolia, or a CAIP-2 id");
}
/** Short alias for a normalized network, when one exists. */
export function networkAlias(caip2) {
    if (caip2 === "eip155:8453")
        return "base";
    if (caip2 === "eip155:84532")
        return "base-sepolia";
    return caip2;
}
/** Strict EVM address check. The zero address is rejected. */
export function isValidEvmAddress(v) {
    return typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) && !/^0x0{40}$/.test(v);
}
/**
 * Parse an exact non-negative atomic amount (bigint, safe-integer number, or decimal string).
 * Large values must be decimal strings; unsafe numbers are rejected.
 */
export function parseAtomicBigInt(v, field = "amountAtomic", opts = {}) {
    let out;
    if (typeof v === "bigint")
        out = v;
    else if (typeof v === "number") {
        if (!Number.isSafeInteger(v)) {
            throw new ClientWalletError("INVALID_AMOUNT", field + " must be an exact integer (use a decimal string for large values)");
        }
        out = BigInt(v);
    }
    else if (typeof v === "string" && /^[0-9]+$/.test(v.trim()))
        out = BigInt(v.trim());
    else
        throw new ClientWalletError("INVALID_AMOUNT", field + " must be a non-negative integer");
    if (out < 0n)
        throw new ClientWalletError("INVALID_AMOUNT", field + " must be non-negative");
    if (opts.positive && out === 0n)
        throw new ClientWalletError("INVALID_AMOUNT", field + " must be positive");
    return out;
}
/** Format atomic USDC (6 decimals) exactly, without floats. */
export function formatUsdcAtomic(atomic) {
    const v = typeof atomic === "string" ? BigInt(atomic) : atomic;
    const neg = v < 0n;
    const a = neg ? -v : v;
    const whole = a / 1000000n;
    const frac = (a % 1000000n).toString().padStart(6, "0");
    return (neg ? "-" : "") + whole.toString() + "." + frac;
}
/** Validate and normalize a client wallet spending policy. */
export function validateClientPolicy(policy) {
    const errors = [];
    if (!isPlainObject(policy))
        return { valid: false, errors: ["policy must be an object"], normalized: null };
    const p = policy;
    let perCall = null;
    let session = null;
    if (p.maxPerCallAtomic === undefined)
        errors.push("maxPerCallAtomic is required");
    else {
        try {
            perCall = parseAtomicBigInt(p.maxPerCallAtomic, "maxPerCallAtomic", { positive: true });
        }
        catch (e) {
            errors.push(e.message);
        }
    }
    if (p.maxSessionAtomic === undefined)
        errors.push("maxSessionAtomic is required");
    else {
        try {
            session = parseAtomicBigInt(p.maxSessionAtomic, "maxSessionAtomic", { positive: true });
        }
        catch (e) {
            errors.push(e.message);
        }
    }
    if (perCall !== null && session !== null && perCall > session) {
        errors.push("maxPerCallAtomic must not exceed maxSessionAtomic");
    }
    const allowedNetworks = [];
    if (!Array.isArray(p.allowedNetworks) || p.allowedNetworks.length === 0) {
        errors.push("allowedNetworks must be a non-empty array");
    }
    else {
        for (const n of p.allowedNetworks) {
            try {
                const norm = normalizeNetwork(n);
                if (!allowedNetworks.includes(norm))
                    allowedNetworks.push(norm);
            }
            catch {
                errors.push("allowedNetworks contains an invalid network: " + String(n));
            }
        }
    }
    let allowedPayees;
    if (p.allowedPayees !== undefined) {
        if (!Array.isArray(p.allowedPayees) || p.allowedPayees.length === 0) {
            errors.push("allowedPayees, when set, must be a non-empty array");
        }
        else {
            allowedPayees = [];
            for (const a of p.allowedPayees) {
                if (!isValidEvmAddress(a)) {
                    errors.push("allowedPayees contains an invalid address");
                    continue;
                }
                const lower = a.toLowerCase();
                if (!allowedPayees.includes(lower))
                    allowedPayees.push(lower);
            }
        }
    }
    if (errors.length)
        return { valid: false, errors, normalized: null };
    const normalized = {
        maxPerCallAtomic: perCall.toString(),
        maxSessionAtomic: session.toString(),
        allowedNetworks,
    };
    if (allowedPayees)
        normalized.allowedPayees = allowedPayees;
    return { valid: true, errors: [], normalized };
}
/** Decode Base64 or Base64URL text to a UTF-8 string. Returns null on failure. */
export function decodeBase64Text(input) {
    let s = input.trim().replace(/-/g, "+").replace(/_/g, "/");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s))
        return null;
    while (s.length % 4 !== 0)
        s += "=";
    try {
        const bin = atob(s);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++)
            bytes[i] = bin.charCodeAt(i);
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    }
    catch {
        return null;
    }
}
/** Encode a UTF-8 string as standard Base64. */
export function encodeBase64Text(input) {
    const bytes = new TextEncoder().encode(input);
    let bin = "";
    for (const b of bytes)
        bin += String.fromCharCode(b);
    return btoa(bin);
}
function parseJsonMaybeBase64(text) {
    const t = text.trim();
    if (t.startsWith("{") || t.startsWith("[")) {
        try {
            return JSON.parse(t);
        }
        catch {
            return undefined;
        }
    }
    const dec = decodeBase64Text(t);
    if (dec === null)
        return undefined;
    try {
        return JSON.parse(dec);
    }
    catch {
        return undefined;
    }
}
function headerGet(headers, name) {
    if (!headers)
        return null;
    if (typeof headers.get === "function")
        return headers.get(name);
    if (isPlainObject(headers)) {
        for (const k of Object.keys(headers)) {
            if (k.toLowerCase() === name.toLowerCase()) {
                const v = headers[k];
                return typeof v === "string" ? v : null;
            }
        }
    }
    return null;
}
function str(v) {
    return typeof v === "string" && v !== "" ? v : null;
}
function toCandidate(raw, index, version) {
    const r = isPlainObject(raw) ? raw : {};
    const networkRaw = str(r.network);
    let network = null;
    if (networkRaw) {
        try {
            network = normalizeNetwork(networkRaw);
        }
        catch {
            network = null;
        }
    }
    const amountRaw = r.amount !== undefined ? r.amount : r.maxAmountRequired !== undefined ? r.maxAmountRequired : r.amountAtomic;
    let amountAtomic = null;
    if (amountRaw !== undefined) {
        try {
            amountAtomic = parseAtomicBigInt(amountRaw, "amount", { positive: true }).toString();
        }
        catch {
            amountAtomic = null;
        }
    }
    const payTo = str(r.payTo) ?? str(r.recipient);
    const v = typeof r.x402Version === "number" ? r.x402Version : version;
    return {
        index,
        scheme: str(r.scheme),
        network,
        networkRaw,
        amountAtomic,
        payTo,
        asset: str(r.asset),
        resource: str(r.resource),
        maxTimeoutSeconds: typeof r.maxTimeoutSeconds === "number" ? r.maxTimeoutSeconds : null,
        x402Version: v,
        extra: isPlainObject(r.extra) ? r.extra : null,
        raw: r,
    };
}
/** Extract accepts[] (or a single requirement object) from a challenge-like value. */
function acceptsFrom(value) {
    if (typeof value === "string")
        value = parseJsonMaybeBase64(value);
    if (Array.isArray(value))
        return { accepts: value, version: null };
    if (!isPlainObject(value))
        return null;
    const version = typeof value.x402Version === "number" ? value.x402Version : null;
    if (Array.isArray(value.accepts))
        return { accepts: value.accepts, version };
    if (isPlainObject(value.x402))
        return acceptsFrom(value.x402);
    if (value.payTo !== undefined && (value.amount !== undefined || value.maxAmountRequired !== undefined || value.amountAtomic !== undefined)) {
        return { accepts: [value], version };
    }
    return null;
}
/**
 * Parse an x402 payment challenge from (in priority order):
 *  1. a Base64/Base64URL PAYMENT-REQUIRED (or X-PAYMENT-REQUIRED) response header,
 *  2. a JSON-RPC error carrying error.data.x402 / error.data.accepts / error.data.paymentRequired,
 *  3. an HTTP 402 JSON body with accepts[] (or a bare accepts[]).
 * Never throws; malformed input yields found=false or candidates with null fields.
 */
export function parsePaymentChallenge(response, body) {
    const errors = [];
    let parsedBody = body;
    if (typeof body === "string") {
        const t = body.trim();
        if (t === "")
            parsedBody = undefined;
        else {
            try {
                parsedBody = JSON.parse(t);
            }
            catch {
                parsedBody = undefined;
                errors.push("body is not valid JSON");
            }
        }
    }
    const headerVal = response ? (headerGet(response.headers, "payment-required") ?? headerGet(response.headers, "x-payment-required")) : null;
    if (headerVal) {
        const decoded = parseJsonMaybeBase64(headerVal);
        const got = decoded === undefined ? null : acceptsFrom(decoded);
        if (got)
            return build("header", got, errors);
        errors.push("PAYMENT-REQUIRED header could not be decoded");
    }
    if (isPlainObject(parsedBody)) {
        const err = parsedBody.error;
        if (isPlainObject(err)) {
            const data = err.data;
            if (isPlainObject(data)) {
                for (const key of ["x402", "accepts", "paymentRequired", "payment_required"]) {
                    if (data[key] !== undefined) {
                        const got = acceptsFrom(key === "accepts" ? data.accepts : data[key]);
                        if (got) {
                            if (got.version === null && typeof data.x402Version === "number")
                                got.version = data.x402Version;
                            return build("rpc", got, errors);
                        }
                    }
                }
                const got = acceptsFrom(data);
                if (got)
                    return build("rpc", got, errors);
            }
            if (Array.isArray(err.accepts)) {
                const got = acceptsFrom(err.accepts);
                if (got)
                    return build("rpc", got, errors);
            }
        }
        if (Array.isArray(parsedBody.accepts) || Array.isArray(parsedBody)) {
            const got = acceptsFrom(parsedBody);
            if (got)
                return build("body", got, errors);
        }
        if (isPlainObject(parsedBody.x402)) {
            const got = acceptsFrom(parsedBody.x402);
            if (got)
                return build("body", got, errors);
        }
    }
    else if (Array.isArray(parsedBody)) {
        const got = acceptsFrom(parsedBody);
        if (got)
            return build("body", got, errors);
    }
    return { found: false, source: "none", x402Version: null, candidates: [], errors };
}
function build(source, got, errors) {
    const candidates = got.accepts.map((a, i) => toCandidate(a, i, got.version));
    if (candidates.length === 0)
        errors.push("challenge has an empty accepts[]");
    return { found: candidates.length > 0, source, x402Version: got.version, candidates, errors };
}
/** True when a JSON-RPC error object signals that payment is required. */
export function isPaymentRequiredRpcError(err) {
    if (!isPlainObject(err))
        return false;
    if (err.code === -32002 || err.code === 402)
        return true;
    const data = err.data;
    if (isPlainObject(data)) {
        if (data.x402 !== undefined || data.accepts !== undefined || data.paymentRequired !== undefined)
            return true;
        if (data.code === "PAYMENT_REQUIRED" || data.error === "PAYMENT-REQUIRED")
            return true;
    }
    return false;
}
