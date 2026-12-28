export declare const VERSION = "1.0.0";
export declare class ClientWalletError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
export declare function isPlainObject(v: unknown): v is Record<string, unknown>;
/** Normalize a network name to CAIP-2. "base" -> "eip155:8453", "base-sepolia" -> "eip155:84532". */
export declare function normalizeNetwork(network: unknown): string;
/** Short alias for a normalized network, when one exists. */
export declare function networkAlias(caip2: string): string;
/** Strict EVM address check. The zero address is rejected. */
export declare function isValidEvmAddress(v: unknown): v is string;
/**
 * Parse an exact non-negative atomic amount (bigint, safe-integer number, or decimal string).
 * Large values must be decimal strings; unsafe numbers are rejected.
 */
export declare function parseAtomicBigInt(v: unknown, field?: string, opts?: {
    positive?: boolean;
}): bigint;
/** Format atomic USDC (6 decimals) exactly, without floats. */
export declare function formatUsdcAtomic(atomic: bigint | string): string;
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
export declare function validateClientPolicy(policy: unknown): PolicyValidation;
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
export declare function decodeBase64Text(input: string): string | null;
/** Encode a UTF-8 string as standard Base64. */
export declare function encodeBase64Text(input: string): string;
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
export declare function parsePaymentChallenge(response: ResponseLike | null | undefined, body?: unknown): ParsedChallenge;
/** True when a JSON-RPC error object signals that payment is required. */
export declare function isPaymentRequiredRpcError(err: unknown): boolean;
