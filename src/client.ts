// Autonomous paid MCP JSON-RPC 2.0 client wallet. Runtime-portable: Fetch + Web APIs only, no Node builtins.
import {
  ClientWalletError,
  isPlainObject,
  isPaymentRequiredRpcError,
  isValidEvmAddress,
  normalizeNetwork,
  parsePaymentChallenge,
  decodeBase64Text,
  validateClientPolicy,
  type ClientPolicyInput,
  type NormalizedClientPolicy,
  type PaymentCandidate,
  type ParsedChallenge,
} from "./policy.js";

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
  clientInfo?: { name: string; version: string };
  /** Header used to send the signed payment on retry. Default "PAYMENT-SIGNATURE". */
  headerName?: "PAYMENT-SIGNATURE" | "X-PAYMENT";
  /** Also embed the signed payment in params._meta.x402.payment on retry. Default false. */
  embedPaymentInMeta?: boolean;
  /** Injectable clock (ms). Default Date.now. */
  now?: () => number;
}

export type RejectionCode =
  | "INVALID_CHALLENGE"
  | "NETWORK_DISALLOWED"
  | "PAYEE_DISALLOWED"
  | "PER_CALL_CAP_EXCEEDED"
  | "BUDGET_EXCEEDED";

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
  rejections?: { index: number; code: RejectionCode }[];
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
  initialize(): Promise<{ ok: true; protocolVersion: string | null; serverInfo: unknown; capabilities: unknown; result: unknown } | { ok: false; code: string; message: string; rpcError?: unknown }>;
  listTools(): Promise<{ ok: true; tools: ToolInfo[]; nextCursor: string | null } | { ok: false; code: string; message: string; rpcError?: unknown }>;
  callTool(name: string, args?: Record<string, unknown>, options?: CallToolOptions): Promise<CallToolResult>;
  getBudgetStatus(): BudgetStatus;
  getHistory(): readonly HistoryEntry[];
  readonly policy: NormalizedClientPolicy;
}

/** FIFO async mutex. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();
  async run<T>(fn: () => T | Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((r) => { release = r; });
    const prev = this.tail;
    this.tail = next;
    await prev;
    try { return await fn(); } finally { release(); }
  }
}

interface RpcOutcome {
  status: number;
  body: unknown;
  headers: Headers;
  transportError?: string;
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object") {
    for (const k of Object.keys(v as object)) deepFreeze((v as Record<string, unknown>)[k]);
    Object.freeze(v);
  }
  return v;
}

function clone<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

/** Parse a normalized tool list (array, {tools}, or JSON-RPC {result:{tools}}). */
export function normalizeToolsList(input: unknown): { tools: ToolInfo[]; nextCursor: string | null } {
  let list: unknown = input;
  let nextCursor: string | null = null;
  if (isPlainObject(list) && isPlainObject(list.result)) list = list.result;
  if (isPlainObject(list)) {
    if (typeof list.nextCursor === "string") nextCursor = list.nextCursor;
    list = list.tools;
  }
  if (!Array.isArray(list)) throw new ClientWalletError("INVALID_TOOLS_LIST", "expected an array of tools or a tools/list response");
  const tools: ToolInfo[] = [];
  for (const t of list) {
    if (!isPlainObject(t) || typeof t.name !== "string") continue;
    const meta = isPlainObject(t._meta) ? t._meta : null;
    const ann = isPlainObject(t.annotations) ? t.annotations : null;
    let x: unknown = t.x402 ?? (meta ? meta.x402 : undefined) ?? (ann ? ann.x402 : undefined);
    if (isPlainObject(x) && Array.isArray(x.accepts) && x.accepts.length > 0) x = x.accepts[0];
    if (Array.isArray(x) && x.length > 0) x = x[0];
    let pricing: ToolPricing | null = null;
    if (isPlainObject(x)) {
      const amountRaw = x.amount ?? x.maxAmountRequired ?? x.amountAtomic ?? x.priceAtomic;
      let amountAtomic: string | null = null;
      if (typeof amountRaw === "string" && /^[0-9]+$/.test(amountRaw.trim())) amountAtomic = BigInt(amountRaw.trim()).toString();
      else if (typeof amountRaw === "number" && Number.isSafeInteger(amountRaw) && amountRaw >= 0) amountAtomic = String(amountRaw);
      else if (typeof amountRaw === "bigint" && amountRaw >= 0n) amountAtomic = amountRaw.toString();
      let network: string | null = null;
      if (typeof x.network === "string") { try { network = normalizeNetwork(x.network); } catch { network = null; } }
      pricing = {
        amountAtomic,
        network,
        payTo: typeof x.payTo === "string" ? x.payTo : null,
        asset: typeof x.asset === "string" ? x.asset : null,
        scheme: typeof x.scheme === "string" ? x.scheme : null,
      };
    }
    tools.push({
      name: t.name,
      description: typeof t.description === "string" ? t.description : null,
      inputSchema: t.inputSchema ?? null,
      paid: pricing !== null && pricing.amountAtomic !== null && pricing.amountAtomic !== "0",
      pricing,
      raw: t,
    });
  }
  return { tools, nextCursor };
}

function parseReceiptValue(source: PaymentReceipt["source"], value: unknown): PaymentReceipt | null {
  let raw: unknown = value;
  if (typeof value === "string") {
    const t = value.trim();
    if (t.startsWith("{")) { try { raw = JSON.parse(t); } catch { raw = t; } }
    else {
      const dec = decodeBase64Text(t);
      if (dec !== null) { try { raw = JSON.parse(dec); } catch { raw = dec; } }
      else raw = t;
    }
  }
  if (raw === undefined || raw === null) return null;
  const o = isPlainObject(raw) ? raw : {};
  const inner = isPlainObject(o.receipt) ? o.receipt : o;
  let network: string | null = null;
  if (typeof inner.network === "string") { try { network = normalizeNetwork(inner.network); } catch { network = inner.network; } }
  const tx = inner.transaction ?? inner.txHash ?? inner.tx_hash;
  return {
    source,
    success: typeof inner.success === "boolean" ? inner.success : null,
    txHash: typeof tx === "string" ? tx : null,
    network,
    payer: typeof inner.payer === "string" ? inner.payer : null,
    raw,
  };
}

function extractReceipt(headers: Headers, result: unknown): PaymentReceipt | null {
  const pr = headers.get("payment-response");
  if (pr) return parseReceiptValue("PAYMENT-RESPONSE", pr);
  const xpr = headers.get("x-payment-response");
  if (xpr) return parseReceiptValue("X-PAYMENT-RESPONSE", xpr);
  const xr = headers.get("x-x402-receipt");
  if (xr) return parseReceiptValue("X-X402-Receipt", xr);
  if (isPlainObject(result) && isPlainObject(result._meta) && result._meta.x402 !== undefined) {
    return parseReceiptValue("result._meta.x402", result._meta.x402);
  }
  return null;
}

type CandidateCheck = { ok: true } | { ok: false; code: RejectionCode };

/** Create an autonomous paid MCP client with x402 payment negotiation and session budget enforcement. */
export function createPaidMcpClient(clientOptions: PaidMcpClientOptions): PaidMcpClient {
  if (!isPlainObject(clientOptions)) throw new ClientWalletError("INVALID_OPTIONS", "options must be an object");
  if (typeof clientOptions.endpoint !== "string" || clientOptions.endpoint.trim() === "") {
    throw new ClientWalletError("INVALID_OPTIONS", "endpoint must be a non-empty string");
  }
  if (typeof clientOptions.signer !== "function") throw new ClientWalletError("INVALID_OPTIONS", "signer must be a function");
  const headerName = clientOptions.headerName ?? "PAYMENT-SIGNATURE";
  if (headerName !== "PAYMENT-SIGNATURE" && headerName !== "X-PAYMENT") {
    throw new ClientWalletError("INVALID_OPTIONS", "headerName must be PAYMENT-SIGNATURE or X-PAYMENT");
  }
  const pv = validateClientPolicy(clientOptions.policy);
  if (!pv.valid || !pv.normalized) throw new ClientWalletError("INVALID_POLICY", "invalid policy: " + pv.errors.join("; "));
  const policy = deepFreeze(pv.normalized);
  const maxPerCall = BigInt(policy.maxPerCallAtomic);
  const maxSession = BigInt(policy.maxSessionAtomic);
  const allowedNetworks = new Set(policy.allowedNetworks);
  const allowedPayees = policy.allowedPayees ? new Set(policy.allowedPayees) : null;
  const fetchImpl: FetchLike = clientOptions.fetch ?? ((input, init) => fetch(input as RequestInfo, init));
  const now = clientOptions.now ?? (() => Date.now());
  const clientInfo = clientOptions.clientInfo ?? { name: "x402-mcp-client-wallet", version: "1.0.0" };
  const endpoint = clientOptions.endpoint;

  const mutex = new Mutex();
  let spent = 0n;
  let reserved = 0n;
  let nextId = 1;
  let seq = 0;
  const history: HistoryEntry[] = [];

  const remaining = () => maxSession - spent - reserved;

  function record(e: Omit<HistoryEntry, "seq" | "atMs">): void {
    history.push({ seq: ++seq, atMs: now(), ...e });
  }

  async function rpc(method: string, params: Record<string, unknown>, id: number, payment?: string): Promise<RpcOutcome> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (payment !== undefined) headers[headerName] = payment;
    let res: Response;
    try {
      res = await fetchImpl(endpoint, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
    } catch (e) {
      return { status: 0, body: undefined, headers: new Headers(), transportError: (e as Error)?.message ?? "fetch failed" };
    }
    let text = "";
    try { text = await res.text(); } catch { text = ""; }
    let body: unknown = undefined;
    const t = text.trim();
    if (t !== "") {
      try { body = JSON.parse(t); } catch {
        // Streamable HTTP may answer with SSE: take the last data: line that parses as JSON.
        if (t.includes("data:")) {
          for (const line of t.split(/\r?\n/)) {
            if (line.startsWith("data:")) {
              try { body = JSON.parse(line.slice(5).trim()); } catch { /* ignore */ }
            }
          }
        }
      }
    }
    return { status: res.status, body, headers: res.headers };
  }

  function checkStatic(c: PaymentCandidate): CandidateCheck {
    if (c.amountAtomic === null || c.network === null || !isValidEvmAddress(c.payTo)) return { ok: false, code: "INVALID_CHALLENGE" };
    if (c.scheme !== null && c.scheme !== "exact") return { ok: false, code: "INVALID_CHALLENGE" };
    if (!allowedNetworks.has(c.network)) return { ok: false, code: "NETWORK_DISALLOWED" };
    if (allowedPayees && !allowedPayees.has((c.payTo as string).toLowerCase())) return { ok: false, code: "PAYEE_DISALLOWED" };
    if (BigInt(c.amountAtomic) > maxPerCall) return { ok: false, code: "PER_CALL_CAP_EXCEEDED" };
    return { ok: true };
  }

  function status(): BudgetStatus {
    return {
      maxPerCallAtomic: maxPerCall.toString(),
      maxSessionAtomic: maxSession.toString(),
      spentAtomic: spent.toString(),
      reservedAtomic: reserved.toString(),
      remainingAtomic: remaining().toString(),
    };
  }

  async function initialize() {
    const id = nextId++;
    const out = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo }, id);
    if (out.transportError) {
      record({ kind: "initialize", toolName: null, outcome: "TRANSPORT_ERROR", paid: false, amountAtomic: "0", network: null, payTo: null, httpStatus: null, receipt: null, message: out.transportError });
      return { ok: false as const, code: "TRANSPORT_ERROR", message: out.transportError };
    }
    const b = out.body;
    if (out.status < 200 || out.status >= 300 || !isPlainObject(b) || b.error !== undefined || !isPlainObject(b.result)) {
      record({ kind: "initialize", toolName: null, outcome: "RPC_ERROR", paid: false, amountAtomic: "0", network: null, payTo: null, httpStatus: out.status, receipt: null, message: null });
      return { ok: false as const, code: "RPC_ERROR", message: "initialize failed", rpcError: isPlainObject(b) ? b.error ?? b : b };
    }
    const r = b.result;
    record({ kind: "initialize", toolName: null, outcome: "OK", paid: false, amountAtomic: "0", network: null, payTo: null, httpStatus: out.status, receipt: null, message: null });
    return {
      ok: true as const,
      protocolVersion: typeof r.protocolVersion === "string" ? r.protocolVersion : null,
      serverInfo: r.serverInfo ?? null,
      capabilities: r.capabilities ?? null,
      result: r,
    };
  }

  async function listTools() {
    const id = nextId++;
    const out = await rpc("tools/list", {}, id);
    if (out.transportError) {
      record({ kind: "tools/list", toolName: null, outcome: "TRANSPORT_ERROR", paid: false, amountAtomic: "0", network: null, payTo: null, httpStatus: null, receipt: null, message: out.transportError });
      return { ok: false as const, code: "TRANSPORT_ERROR", message: out.transportError };
    }
    const b = out.body;
    if (out.status < 200 || out.status >= 300 || !isPlainObject(b) || b.error !== undefined || !isPlainObject(b.result)) {
      record({ kind: "tools/list", toolName: null, outcome: "RPC_ERROR", paid: false, amountAtomic: "0", network: null, payTo: null, httpStatus: out.status, receipt: null, message: null });
      return { ok: false as const, code: "RPC_ERROR", message: "tools/list failed", rpcError: isPlainObject(b) ? b.error ?? b : b };
    }
    let norm;
    try { norm = normalizeToolsList(b.result); } catch (e) {
      return { ok: false as const, code: "RPC_ERROR", message: (e as Error).message };
    }
    record({ kind: "tools/list", toolName: null, outcome: "OK", paid: false, amountAtomic: "0", network: null, payTo: null, httpStatus: out.status, receipt: null, message: null });
    return { ok: true as const, tools: norm.tools, nextCursor: norm.nextCursor };
  }

  function fail(toolName: string, code: CallFailure["code"], message: string, extra: Partial<CallFailure> = {}): CallFailure {
    return { ok: false, toolName, code, message, spentAtomic: "0", remainingAtomic: remaining().toString(), ...extra };
  }

  async function callTool(name: string, args: Record<string, unknown> = {}, options: CallToolOptions = {}): Promise<CallToolResult> {
    if (typeof name !== "string" || name === "") return fail(String(name), "INVALID_TOOL_NAME", "tool name must be a non-empty string");
    const callArgs = isPlainObject(args) ? args : {};
    const id = nextId++;
    const params: Record<string, unknown> = { name, arguments: callArgs };
    if (options.meta) params._meta = { ...options.meta };

    const first = await rpc("tools/call", params, id);
    if (first.transportError) {
      record({ kind: "tools/call", toolName: name, outcome: "TRANSPORT_ERROR", paid: false, amountAtomic: "0", network: null, payTo: null, httpStatus: null, receipt: null, message: first.transportError });
      return fail(name, "TRANSPORT_ERROR", first.transportError);
    }
    const b1 = first.body;
    const rpcErr1 = isPlainObject(b1) && b1.error !== undefined ? b1.error : undefined;
    const paymentRequired =
      first.status === 402 ||
      first.headers.has("payment-required") ||
      isPaymentRequiredRpcError(rpcErr1);

    if (!paymentRequired) {
      if (first.status >= 200 && first.status < 300 && isPlainObject(b1) && b1.result !== undefined && rpcErr1 === undefined) {
        record({ kind: "tools/call", toolName: name, outcome: "FREE", paid: false, amountAtomic: "0", network: null, payTo: null, httpStatus: first.status, receipt: null, message: null });
        return { ok: true, toolName: name, result: b1.result, paid: false, receipt: null, spentAtomic: "0", remainingAtomic: remaining().toString() };
      }
      const msg = rpcErr1 !== undefined ? "JSON-RPC error" : "unexpected response (HTTP " + first.status + ")";
      record({ kind: "tools/call", toolName: name, outcome: "RPC_ERROR", paid: false, amountAtomic: "0", network: null, payTo: null, httpStatus: first.status, receipt: null, message: msg });
      return fail(name, "RPC_ERROR", msg, { rpcError: rpcErr1 ?? b1 ?? null, httpStatus: first.status });
    }

    // ---- payment required ----
    const parsed = parsePaymentChallenge({ status: first.status, headers: first.headers }, b1);
    if (!parsed.found) {
      record({ kind: "tools/call", toolName: name, outcome: "INVALID_CHALLENGE", paid: false, amountAtomic: "0", network: null, payTo: null, httpStatus: first.status, receipt: null, message: "no parseable payment challenge" });
      return fail(name, "INVALID_CHALLENGE", "no parseable payment challenge", { httpStatus: first.status });
    }

    // Select candidate + reserve budget atomically under the mutex.
    type Sel = { ok: true; candidate: PaymentCandidate; amount: bigint } | { ok: false; code: RejectionCode; rejections: { index: number; code: RejectionCode }[] };
    const sel: Sel = await mutex.run(() => {
      const rejections: { index: number; code: RejectionCode }[] = [];
      const budgetBlocked: PaymentCandidate[] = [];
      for (const c of parsed.candidates) {
        const s = checkStatic(c);
        if (!s.ok) { rejections.push({ index: c.index, code: s.code }); continue; }
        const amount = BigInt(c.amountAtomic as string);
        if (spent + reserved + amount > maxSession) { rejections.push({ index: c.index, code: "BUDGET_EXCEEDED" }); budgetBlocked.push(c); continue; }
        reserved += amount;
        return { ok: true as const, candidate: c, amount };
      }
      // Priority: a candidate acceptable except for budget -> BUDGET_EXCEEDED; else first candidate's code.
      const code: RejectionCode = budgetBlocked.length > 0 ? "BUDGET_EXCEEDED" : (rejections[0]?.code ?? "INVALID_CHALLENGE");
      return { ok: false as const, code, rejections };
    });

    if (!sel.ok) {
      const c0 = parsed.candidates[0];
      record({ kind: "tools/call", toolName: name, outcome: sel.code, paid: false, amountAtomic: c0?.amountAtomic ?? "0", network: c0?.network ?? null, payTo: c0?.payTo ?? null, httpStatus: first.status, receipt: null, message: "payment challenge rejected by policy" });
      return fail(name, sel.code, "payment challenge rejected by policy: " + sel.code, { rejections: sel.rejections, httpStatus: first.status });
    }

    const cand = sel.candidate;
    const amount = sel.amount;
    const amountStr = amount.toString();

    const refund = () => mutex.run(() => { reserved -= amount; });
    const finalize = () => mutex.run(() => { reserved -= amount; spent += amount; });

    let signature: string;
    try {
      signature = await clientOptions.signer({ challenge: clone(cand), parsed: clone(parsed), toolName: name, args: clone(callArgs), requestId: id });
      if (typeof signature !== "string" || signature.trim() === "") throw new Error("signer returned an empty signature");
    } catch (e) {
      await refund();
      const msg = "signer failed: " + ((e as Error)?.message ?? "error");
      record({ kind: "tools/call", toolName: name, outcome: "SIGNER_ERROR", paid: false, amountAtomic: amountStr, network: cand.network, payTo: cand.payTo, httpStatus: first.status, receipt: null, message: msg });
      return fail(name, "SIGNER_ERROR", msg);
    }

    const retryParams: Record<string, unknown> = { name, arguments: callArgs };
    const meta: Record<string, unknown> = options.meta ? { ...options.meta } : {};
    if (clientOptions.embedPaymentInMeta) {
      meta.x402 = { ...(isPlainObject(meta.x402) ? meta.x402 : {}), payment: signature };
    }
    if (Object.keys(meta).length) retryParams._meta = meta;

    const second = await rpc("tools/call", retryParams, id, signature);
    if (second.transportError) {
      await refund();
      record({ kind: "tools/call", toolName: name, outcome: "TRANSPORT_ERROR", paid: false, amountAtomic: amountStr, network: cand.network, payTo: cand.payTo, httpStatus: null, receipt: null, message: second.transportError });
      return fail(name, "TRANSPORT_ERROR", second.transportError);
    }
    const b2 = second.body;
    const rpcErr2 = isPlainObject(b2) && b2.error !== undefined ? b2.error : undefined;
    const again =
      second.status === 402 ||
      second.headers.has("payment-required") ||
      isPaymentRequiredRpcError(rpcErr2);

    if (again) {
      await refund();
      record({ kind: "tools/call", toolName: name, outcome: "DOUBLE_402", paid: false, amountAtomic: amountStr, network: cand.network, payTo: cand.payTo, httpStatus: second.status, receipt: null, message: "PAYMENT_REJECTED" });
      return fail(name, "DOUBLE_402", "payment was rejected by the server", { reason: "PAYMENT_REJECTED", rpcError: rpcErr2, httpStatus: second.status });
    }

    const okResult = second.status >= 200 && second.status < 300 && isPlainObject(b2) && b2.result !== undefined && rpcErr2 === undefined;
    if (!okResult) {
      const receipt = extractReceipt(second.headers, isPlainObject(b2) ? b2.result : undefined);
      const settled = receipt !== null && receipt.success !== false;
      if (settled) await finalize(); else await refund();
      const msg = rpcErr2 !== undefined ? "JSON-RPC error after payment" : "unexpected response after payment (HTTP " + second.status + ")";
      record({ kind: "tools/call", toolName: name, outcome: "RPC_ERROR", paid: settled, amountAtomic: settled ? amountStr : "0", network: cand.network, payTo: cand.payTo, httpStatus: second.status, receipt, message: msg });
      return { ok: false, toolName: name, code: "RPC_ERROR", message: msg, rpcError: rpcErr2 ?? b2 ?? null, httpStatus: second.status, receipt, spentAtomic: settled ? amountStr : "0", remainingAtomic: remaining().toString() };
    }

    const result = (b2 as Record<string, unknown>).result;
    const receipt = extractReceipt(second.headers, result);
    if (receipt !== null && receipt.success === false) {
      // Server says settlement failed: do not count the spend.
      await refund();
      record({ kind: "tools/call", toolName: name, outcome: "DOUBLE_402", paid: false, amountAtomic: amountStr, network: cand.network, payTo: cand.payTo, httpStatus: second.status, receipt, message: "PAYMENT_REJECTED" });
      return fail(name, "DOUBLE_402", "payment settlement reported failure", { reason: "PAYMENT_REJECTED", receipt, httpStatus: second.status });
    }
    await finalize();
    record({ kind: "tools/call", toolName: name, outcome: "PAID", paid: true, amountAtomic: amountStr, network: cand.network, payTo: cand.payTo, httpStatus: second.status, receipt, message: null });
    return { ok: true, toolName: name, result, paid: true, receipt, spentAtomic: amountStr, remainingAtomic: remaining().toString() };
  }

  return {
    initialize,
    listTools,
    callTool,
    getBudgetStatus: status,
    getHistory: () => deepFreeze(clone(history)) as readonly HistoryEntry[],
    policy,
  };
}

// ---------------------------------------------------------------------------
// Offline simulation (used by the CLI). In-memory mock MCP server, zero network.
// ---------------------------------------------------------------------------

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
  trace: { step: string; detail: Record<string, unknown> }[];
  calls: CallToolResult[];
  budget: BudgetStatus;
  history: readonly HistoryEntry[];
}

/** Run an offline unpaid -> 402 -> signed -> 200 + receipt trace against an in-memory mock MCP server. */
export async function simulatePaidCall(scenario: SimulationScenario): Promise<SimulationResult> {
  if (!isPlainObject(scenario)) throw new ClientWalletError("INVALID_SCENARIO", "scenario must be an object");
  const tool = scenario.tool ?? "paid_tool";
  const args = scenario.args ?? {};
  const style = scenario.challengeStyle ?? "header";
  const version = scenario.x402Version ?? 2;
  const payTo = scenario.payTo ?? "0x1111111111111111111111111111111111111111";
  const price = scenario.priceAtomic ?? "10000";
  const accepts = scenario.accepts ?? [
    version === 1
      ? { scheme: "exact", network: scenario.network ?? "base", maxAmountRequired: price, payTo, asset: "USDC", maxTimeoutSeconds: 60 }
      : { scheme: "exact", network: scenario.network ?? "base", amount: price, payTo, asset: "USDC", maxTimeoutSeconds: 60 },
  ];
  const challenge = { x402Version: version, error: "PAYMENT-REQUIRED", accepts };
  const trace: SimulationResult["trace"] = [];
  let signerCalls = 0;

  const mockFetch: FetchLike = async (_input, init) => {
    const req = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const h = (init?.headers ?? {}) as Record<string, string>;
    const sig = h["PAYMENT-SIGNATURE"] ?? h["X-PAYMENT"];
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
    if (req.method === "initialize") {
      return json({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-mcp", version: "0.0.0" } } });
    }
    if (req.method === "tools/list") {
      return json({ jsonrpc: "2.0", id: req.id, result: { tools: [{ name: tool, description: "mock tool", inputSchema: { type: "object" }, ...(scenario.free ? {} : { _meta: { x402: accepts[0] } }) }] } });
    }
    if (scenario.free) {
      trace.push({ step: "server: free 200", detail: {} });
      return json({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: "free result" }] } });
    }
    if (!sig) {
      trace.push({ step: "server: unpaid request -> payment required", detail: { style, status: style === "header" ? 402 : 200 } });
      if (style === "rpc") {
        return json({ jsonrpc: "2.0", id: req.id, error: { code: -32002, message: "Payment required", data: { accepts } } });
      }
      return json(challenge, 402, { "PAYMENT-REQUIRED": encodeBase64Json(challenge) });
    }
    if (scenario.rejectPayment) {
      trace.push({ step: "server: signed retry -> payment rejected (402 again)", detail: {} });
      return json(challenge, 402, { "PAYMENT-REQUIRED": encodeBase64Json(challenge) });
    }
    const receipt = { success: true, transaction: "0x" + "ab".repeat(32), network: "base", payer: "0x2222222222222222222222222222222222222222" };
    trace.push({ step: "server: signed retry -> 200 + PAYMENT-RESPONSE", detail: { receipt } });
    return json({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: "paid result" }] } }, 200, { "PAYMENT-RESPONSE": encodeBase64Json(receipt) });
  };

  const client = createPaidMcpClient({
    endpoint: "https://mock.invalid/mcp",
    fetch: mockFetch,
    signer: ({ challenge: c, toolName }) => {
      signerCalls++;
      trace.push({ step: "client: signer invoked", detail: { toolName, amountAtomic: c.amountAtomic, network: c.network, payTo: c.payTo } });
      return encodeBase64Json({ mock: true, amount: c.amountAtomic, network: c.network });
    },
    policy: scenario.policy,
    headerName: scenario.headerName,
  });

  const init = await client.initialize();
  trace.push({ step: "client: initialize", detail: { ok: init.ok } });
  const listed = await client.listTools();
  trace.push({ step: "client: tools/list", detail: listed.ok ? { tools: listed.tools.map((t) => ({ name: t.name, paid: t.paid, pricing: t.pricing })) } : { ok: false } });

  const calls: CallToolResult[] = [];
  const n = scenario.calls ?? 1;
  for (let i = 0; i < n; i++) {
    const r = await client.callTool(tool, args);
    calls.push(r);
    trace.push({ step: "client: tools/call #" + (i + 1), detail: r.ok ? { ok: true, paid: r.paid, spentAtomic: r.spentAtomic, remainingAtomic: r.remainingAtomic, receipt: r.receipt } : { ok: false, code: r.code, reason: r.reason ?? null, remainingAtomic: r.remainingAtomic } });
  }
  trace.push({ step: "client: signer calls", detail: { signerCalls } });
  const ok = calls.length > 0 && calls.every((c) => c.ok);
  return { ok, trace, calls, budget: client.getBudgetStatus(), history: client.getHistory() };
}

function encodeBase64Json(v: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(v));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
