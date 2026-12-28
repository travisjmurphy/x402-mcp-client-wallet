// Policy, network, amount and x402 challenge parsing. Runtime-portable: Web APIs only, no Node builtins.

export const VERSION = "1.0.0";

export class ClientWalletError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ClientWalletError";
    this.code = code;
  }
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Normalize a network name to CAIP-2. "base" -> "eip155:8453", "base-sepolia" -> "eip155:84532". */
export function normalizeNetwork(network: unknown): string {
  if (typeof network !== "string" || network.trim() === "") {
    throw new ClientWalletError("INVALID_NETWORK", "network must be a non-empty string");
  }
  const n = network.trim();
  const lower = n.toLowerCase();
  if (lower === "base" || lower === "base-mainnet") return "eip155:8453";
  if (lower === "base-sepolia") return "eip155:84532";
  if (lower === "optimism" || lower === "op") return "eip155:10";
  if (lower === "arbitrum" || lower === "arb") return "eip155:42161";
  if (/^[a-z0-9-]{3,8}:[A-Za-z0-9._-]{1,64}$/.test(n)) return n;
  throw new ClientWalletError("INVALID_NETWORK", "network must be base, base-sepolia, or a CAIP-2 id");
}

/** Short alias for a normalized network, when one exists. */
export function networkAlias(caip2: string): string {
  if (caip2 === "eip155:8453") return "base";
  if (caip2 === "eip155:84532") return "base-sepolia";
  return caip2;
}

/** Strict EVM address check. The zero address is rejected. */
export function isValidEvmAddress(v: unknown): v is string {
  return typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) && !/^0x0{40}$/.test(v);
}

/**
 * Parse an exact non-negative atomic amount (bigint, safe-integer number, or decimal string).
 * Large values must be decimal strings; unsafe numbers are rejected.
 */
export function parseAtomicBigInt(v: unknown, field = "amountAtomic", opts: { positive?: boolean } = {}): bigint {
  let out: bigint;
  if (typeof v === "bigint") out = v;
  else if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) {
      throw new ClientWalletError("INVALID_AMOUNT", field + " must be an exact integer (use a decimal string for large values)");
    }
    out = BigInt(v);
  } else if (typeof v === "string" && /^[0-9]+$/.test(v.trim())) out = BigInt(v.trim());
  else throw new ClientWalletError("INVALID_AMOUNT", field + " must be a non-negative integer");
  if (out < 0n) throw new ClientWalletError("INVALID_AMOUNT", field + " must be non-negative");
  if (opts.positive && out === 0n) throw new ClientWalletError("INVALID_AMOUNT", field + " must be positive");
  return out;
}

/** Format atomic USDC (6 decimals) exactly, without floats. */
export function formatUsdcAtomic(atomic: bigint | string): string {
  const v = typeof atomic === "string" ? BigInt(atomic) : atomic;
  const neg = v < 0n;
  const a = neg ? -v : v;
  const whole = a / 1000000n;
  const frac = (a % 1000000n).toString().padStart(6, "0");
  return (neg ? "-" : "") + whole.toString() + "." + frac;
}

export type AtomicInput = string | number | bigint;

export interface ClientPolicyInput {
  maxPerCallAtomic?: AtomicInput;
  maxSessionAtomic?: AtomicInput;
  allowedNetworks?: string[];
  allowedPayees?: string[];
}

export interface NormalizedClientPolicy {
  maxPerCallAtomic: string;
  maxSessionAtomic: string;
  allowedNetworks: string[];
  allowedPayees?: string[];
}

export interface PolicyValidation {
  valid: boolean;
  errors: string[];
  normalized: NormalizedClientPolicy | null;
}

/** Validate and normalize a client wallet spending policy. */
export function validateClientPolicy(policy: unknown): PolicyValidation {
  const errors: string[] = [];
  if (!isPlainObject(policy)) return { valid: false, errors: ["policy must be an object"], normalized: null };
  const p = policy as Record<string, unknown>;

  let perCall: bigint | null = null;
  let session: bigint | null = null;
  if (p.maxPerCallAtomic === undefined) errors.push("maxPerCallAtomic is required");
  else {
    try { perCall = parseAtomicBigInt(p.maxPerCallAtomic, "maxPerCallAtomic", { positive: true }); }
    catch (e) { errors.push((e as Error).message); }
  }
  if (p.maxSessionAtomic === undefined) errors.push("maxSessionAtomic is required");
  else {
    try { session = parseAtomicBigInt(p.maxSessionAtomic, "maxSessionAtomic", { positive: true }); }
    catch (e) { errors.push((e as Error).message); }
  }
  if (perCall !== null && session !== null && perCall > session) {
    errors.push("maxPerCallAtomic must not exceed maxSessionAtomic");
  }

  const allowedNetworks: string[] = [];
  if (!Array.isArray(p.allowedNetworks) || p.allowedNetworks.length === 0) {
    errors.push("allowedNetworks must be a non-empty array");
  } else {
    for (const n of p.allowedNetworks) {
      try {
        const norm = normalizeNetwork(n);
        if (!allowedNetworks.includes(norm)) allowedNetworks.push(norm);
      } catch {
        errors.push("allowedNetworks contains an invalid network: " + String(n));
      }
    }
  }

  let allowedPayees: string[] | undefined;
  if (p.allowedPayees !== undefined) {
    if (!Array.isArray(p.allowedPayees) || p.allowedPayees.length === 0) {
      errors.push("allowedPayees, when set, must be a non-empty array");
    } else {
      allowedPayees = [];
      for (const a of p.allowedPayees) {
        if (!isValidEvmAddress(a)) { errors.push("allowedPayees contains an invalid address"); continue; }
        const lower = a.toLowerCase();
        if (!allowedPayees.includes(lower)) allowedPayees.push(lower);
      }
    }
  }

  if (errors.length) return { valid: false, errors, normalized: null };
  const normalized: NormalizedClientPolicy = {
    maxPerCallAtomic: (perCall as bigint).toString(),
    maxSessionAtomic: (session as bigint).toString(),
    allowedNetworks,
  };
  if (allowedPayees) normalized.allowedPayees = allowedPayees;
  return { valid: true, errors: [], normalized };
}

// ---------------------------------------------------------------------------
// Challenge parsing
// ---------------------------------------------------------------------------

export interface PaymentCandidate {
  index: number;
  scheme: string | null;
  /** Normalized CAIP-2 network, or null when missing/invalid. */
  network: string | null;
  networkRaw: string | null;
  /** Exact atomic amount as a decimal string, or null when missing/invalid. */
  amountAtomic: string | null;
  payTo: string | null;
  asset: string | null;
  resource: string | null;
  maxTimeoutSeconds: number | null;
  x402Version: number | null;
  extra: Record<string, unknown> | null;
  raw: Record<string, unknown>;
}

export type ChallengeSource = "header" | "body" | "rpc" | "none";

export interface ParsedChallenge {
  found: boolean;
  source: ChallengeSource;
  x402Version: number | null;
  candidates: PaymentCandidate[];
  errors: string[];
}

/** Decode Base64 or Base64URL text to a UTF-8 string. Returns null on failure. */
export function decodeBase64Text(input: string): string | null {
  let s = input.trim().replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return null;
  while (s.length % 4 !== 0) s += "=";
  try {
    const bin = atob(s);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Encode a UTF-8 string as standard Base64. */
export function encodeBase64Text(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function parseJsonMaybeBase64(text: string): unknown {
  const t = text.trim();
  if (t.startsWith("{") || t.startsWith("[")) {
    try { return JSON.parse(t); } catch { return undefined; }
  }
  const dec = decodeBase64Text(t);
  if (dec === null) return undefined;
  try { return JSON.parse(dec); } catch { return undefined; }
}

function headerGet(headers: unknown, name: string): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name);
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

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function toCandidate(raw: unknown, index: number, version: number | null): PaymentCandidate {
  const r = isPlainObject(raw) ? raw : {};
  const networkRaw = str(r.network);
  let network: string | null = null;
  if (networkRaw) { try { network = normalizeNetwork(networkRaw); } catch { network = null; } }
  const amountRaw = r.amount !== undefined ? r.amount : r.maxAmountRequired !== undefined ? r.maxAmountRequired : r.amountAtomic;
  let amountAtomic: string | null = null;
  if (amountRaw !== undefined) {
    try { amountAtomic = parseAtomicBigInt(amountRaw, "amount", { positive: true }).toString(); } catch { amountAtomic = null; }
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
function acceptsFrom(value: unknown): { accepts: unknown[]; version: number | null } | null {
  if (typeof value === "string") value = parseJsonMaybeBase64(value);
  if (Array.isArray(value)) return { accepts: value, version: null };
  if (!isPlainObject(value)) return null;
  const version = typeof value.x402Version === "number" ? value.x402Version : null;
  if (Array.isArray(value.accepts)) return { accepts: value.accepts, version };
  if (isPlainObject(value.x402)) return acceptsFrom(value.x402);
  if (value.payTo !== undefined && (value.amount !== undefined || value.maxAmountRequired !== undefined || value.amountAtomic !== undefined)) {
    return { accepts: [value], version };
  }
  return null;
}

export interface ResponseLike {
  status?: number;
  headers?: Headers | Record<string, string>;
}

/**
 * Parse an x402 payment challenge from (in priority order):
 *  1. a Base64/Base64URL PAYMENT-REQUIRED (or X-PAYMENT-REQUIRED) response header,
 *  2. a JSON-RPC error carrying error.data.x402 / error.data.accepts / error.data.paymentRequired,
 *  3. an HTTP 402 JSON body with accepts[] (or a bare accepts[]).
 * Never throws; malformed input yields found=false or candidates with null fields.
 */
export function parsePaymentChallenge(response: ResponseLike | null | undefined, body?: unknown): ParsedChallenge {
  const errors: string[] = [];
  let parsedBody: unknown = body;
  if (typeof body === "string") {
    const t = body.trim();
    if (t === "") parsedBody = undefined;
    else { try { parsedBody = JSON.parse(t); } catch { parsedBody = undefined; errors.push("body is not valid JSON"); } }
  }

  const headerVal = response ? (headerGet(response.headers, "payment-required") ?? headerGet(response.headers, "x-payment-required")) : null;
  if (headerVal) {
    const decoded = parseJsonMaybeBase64(headerVal);
    const got = decoded === undefined ? null : acceptsFrom(decoded);
    if (got) return build("header", got, errors);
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
              if (got.version === null && typeof data.x402Version === "number") got.version = data.x402Version;
              return build("rpc", got, errors);
            }
          }
        }
        const got = acceptsFrom(data);
        if (got) return build("rpc", got, errors);
      }
      if (Array.isArray(err.accepts)) {
        const got = acceptsFrom(err.accepts);
        if (got) return build("rpc", got, errors);
      }
    }
    if (Array.isArray(parsedBody.accepts) || Array.isArray(parsedBody)) {
      const got = acceptsFrom(parsedBody);
      if (got) return build("body", got, errors);
    }
    if (isPlainObject(parsedBody.x402)) {
      const got = acceptsFrom(parsedBody.x402);
      if (got) return build("body", got, errors);
    }
  } else if (Array.isArray(parsedBody)) {
    const got = acceptsFrom(parsedBody);
    if (got) return build("body", got, errors);
  }

  return { found: false, source: "none", x402Version: null, candidates: [], errors };
}

function build(source: ChallengeSource, got: { accepts: unknown[]; version: number | null }, errors: string[]): ParsedChallenge {
  const candidates = got.accepts.map((a, i) => toCandidate(a, i, got.version));
  if (candidates.length === 0) errors.push("challenge has an empty accepts[]");
  return { found: candidates.length > 0, source, x402Version: got.version, candidates, errors };
}

/** True when a JSON-RPC error object signals that payment is required. */
export function isPaymentRequiredRpcError(err: unknown): boolean {
  if (!isPlainObject(err)) return false;
  if (err.code === -32002 || err.code === 402) return true;
  const data = err.data;
  if (isPlainObject(data)) {
    if (data.x402 !== undefined || data.accepts !== undefined || data.paymentRequired !== undefined) return true;
    if (data.code === "PAYMENT_REQUIRED" || data.error === "PAYMENT-REQUIRED") return true;
  }
  return false;
}
