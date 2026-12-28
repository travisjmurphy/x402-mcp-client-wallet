import { type ClientPolicyInput, type NormalizedClientPolicy, type PaymentCandidate, type ParsedChallenge } from "./policy.js";
export type FetchLike = (input: Request | string, init?: RequestInit) => Promise<Response>;
export interface SignerInput {
    challenge: PaymentCandidate;
    /** Full parsed challenge the candidate came from. */
    parsed: ParsedChallenge;
    toolName: string;
    args: Record<string, unknown>;
    requestId: string | number;
}
export type Signer = (input: SignerInput) => string | Promise<string>;
export interface PaidMcpClientOptions {
    endpoint: string;
    fetch?: FetchLike;
    signer: Signer;
    policy: ClientPolicyInput;
    clientInfo?: {
        name: string;
        version: string;
    };
    /** Header used to send the signed payment on retry. Default "PAYMENT-SIGNATURE". */
    headerName?: "PAYMENT-SIGNATURE" | "X-PAYMENT";
    /** Also embed the signed payment in params._meta.x402.payment on retry. Default false. */
    embedPaymentInMeta?: boolean;
    /** Injectable clock (ms). Default Date.now. */
    now?: () => number;
}
export type RejectionCode = "INVALID_CHALLENGE" | "NETWORK_DISALLOWED" | "PAYEE_DISALLOWED" | "PER_CALL_CAP_EXCEEDED" | "BUDGET_EXCEEDED";
export interface PaymentReceipt {
    source: "PAYMENT-RESPONSE" | "X-PAYMENT-RESPONSE" | "X-X402-Receipt" | "result._meta.x402";
    success: boolean | null;
    txHash: string | null;
    network: string | null;
    payer: string | null;
    raw: unknown;
}
export interface CallToolOptions {
    /** Extra params._meta fields for this call. */
    meta?: Record<string, unknown>;
}
export interface CallSuccess {
    ok: true;
    toolName: string;
    result: unknown;
    paid: boolean;
    receipt: PaymentReceipt | null;
    spentAtomic: string;
    remainingAtomic: string;
}
export interface CallFailure {
    ok: false;
    toolName: string;
    code: RejectionCode | "DOUBLE_402" | "RPC_ERROR" | "SIGNER_ERROR" | "TRANSPORT_ERROR" | "INVALID_TOOL_NAME";
    reason?: string;
    message: string;
    rpcError?: unknown;
    httpStatus?: number;
    rejections?: {
        index: number;
        code: RejectionCode;
    }[];
    receipt?: PaymentReceipt | null;
    spentAtomic: string;
    remainingAtomic: string;
}
export type CallToolResult = CallSuccess | CallFailure;
export interface BudgetStatus {
    maxPerCallAtomic: string;
    maxSessionAtomic: string;
    spentAtomic: string;
    reservedAtomic: string;
    remainingAtomic: string;
}
export interface HistoryEntry {
    seq: number;
    atMs: number;
    kind: "initialize" | "tools/list" | "tools/call";
    toolName: string | null;
    outcome: string;
    paid: boolean;
    amountAtomic: string;
    network: string | null;
    payTo: string | null;
    httpStatus: number | null;
    receipt: PaymentReceipt | null;
    message: string | null;
}
export interface ToolPricing {
    amountAtomic: string | null;
    network: string | null;
    payTo: string | null;
    asset: string | null;
    scheme: string | null;
}
export interface ToolInfo {
    name: string;
    description: string | null;
    inputSchema: unknown;
    paid: boolean;
    pricing: ToolPricing | null;
    raw: Record<string, unknown>;
}
export interface PaidMcpClient {
    initialize(): Promise<{
        ok: true;
        protocolVersion: string | null;
        serverInfo: unknown;
        capabilities: unknown;
        result: unknown;
    } | {
        ok: false;
        code: string;
        message: string;
        rpcError?: unknown;
    }>;
    listTools(): Promise<{
        ok: true;
        tools: ToolInfo[];
        nextCursor: string | null;
    } | {
        ok: false;
        code: string;
        message: string;
        rpcError?: unknown;
    }>;
    callTool(name: string, args?: Record<string, unknown>, options?: CallToolOptions): Promise<CallToolResult>;
    getBudgetStatus(): BudgetStatus;
    getHistory(): readonly HistoryEntry[];
    readonly policy: NormalizedClientPolicy;
}
/** Parse a normalized tool list (array, {tools}, or JSON-RPC {result:{tools}}). */
export declare function normalizeToolsList(input: unknown): {
    tools: ToolInfo[];
    nextCursor: string | null;
};
/** Create an autonomous paid MCP client with x402 payment negotiation and session budget enforcement. */
export declare function createPaidMcpClient(clientOptions: PaidMcpClientOptions): PaidMcpClient;
export interface SimulationScenario {
    policy: ClientPolicyInput;
    tool?: string;
    args?: Record<string, unknown>;
    /** Challenge style: HTTP 402 + PAYMENT-REQUIRED header, or JSON-RPC error with error.data.accepts. */
    challengeStyle?: "header" | "rpc";
    x402Version?: 1 | 2;
    accepts?: Record<string, unknown>[];
    priceAtomic?: string;
    network?: string;
    payTo?: string;
    /** If true, the mock server rejects the signed payment with a second 402. */
    rejectPayment?: boolean;
    /** If true, the tool is free (no challenge). */
    free?: boolean;
    headerName?: "PAYMENT-SIGNATURE" | "X-PAYMENT";
    calls?: number;
}
export interface SimulationResult {
    ok: boolean;
    trace: {
        step: string;
        detail: Record<string, unknown>;
    }[];
    calls: CallToolResult[];
    budget: BudgetStatus;
    history: readonly HistoryEntry[];
}
/** Run an offline unpaid -> 402 -> signed -> 200 + receipt trace against an in-memory mock MCP server. */
export declare function simulatePaidCall(scenario: SimulationScenario): Promise<SimulationResult>;
