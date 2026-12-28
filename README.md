# x402-mcp-client-wallet

Zero-dependency, runtime-portable **autonomous paid MCP client wallet**. It speaks MCP JSON-RPC 2.0 (`initialize`, `tools/list`, `tools/call`) over HTTP and handles x402 v1/v2 payment negotiation for you: unpaid call -> payment challenge -> policy check -> budget reservation -> your signer -> one paid retry -> receipt.

It uses only standard Fetch `Request`/`Response` and Web APIs. There are **no `node:*` imports in `src/` or `built/`**, so it runs the same on Cloudflare Workers, Node 20+/24, Bun and Deno. MIT licensed.

## Why an agent buyer would use it

An agent that pays per MCP tool call needs to never overspend. This client:

- enforces `maxPerCallAtomic` and `maxSessionAtomic` with exact `BigInt` math (safe past `Number.MAX_SAFE_INTEGER`),
- reserves budget under an async mutex, so parallel calls cannot race past the session cap,
- refunds the reservation when the signer fails, the server rejects the payment (`DOUBLE_402`), or the paid retry errors without settlement,
- fails closed with exact codes: `INVALID_CHALLENGE`, `NETWORK_DISALLOWED`, `PAYEE_DISALLOWED`, `PER_CALL_CAP_EXCEEDED`, `BUDGET_EXCEEDED`, `DOUBLE_402` (`reason: "PAYMENT_REJECTED"`), `SIGNER_ERROR`, `RPC_ERROR`, `TRANSPORT_ERROR`,
- keeps an immutable history of calls, payment attempts, rejections and receipts.

The library never holds private keys and never hardcodes a wallet. Signing is done by your injectable `signer`.

## Build and test

```bash
npm run build      # compiles src/ -> built/ (ESM + .d.ts)
npm test           # build + node --test
npm run scan:secrets
```

## Usage

```js
import { createPaidMcpClient } from './built/index.js';

const client = createPaidMcpClient({
  endpoint: 'https://seller.example/mcp',
  // fetch defaults to globalThis.fetch; inject your own for tests or custom transports.
  signer: async ({ challenge, toolName, args, requestId }) => {
    // Return the PAYMENT-SIGNATURE header value (e.g. a Base64 x402 payment payload)
    // produced by your own wallet/signer. challenge.amountAtomic, .network, .payTo are normalized.
    return signPayment(challenge);
  },
  policy: {
    maxPerCallAtomic: '20000',          // 0.02 USDC
    maxSessionAtomic: '100000',         // 0.10 USDC per client session
    allowedNetworks: ['base'],          // normalized to eip155:8453
    allowedPayees: ['0x1111111111111111111111111111111111111111'], // optional
  },
  headerName: 'PAYMENT-SIGNATURE',      // or 'X-PAYMENT'
  // embedPaymentInMeta: true,          // also send params._meta.x402.payment on retry
});

await client.initialize();
const { tools } = await client.listTools();   // tools[i].pricing: { amountAtomic, network, payTo, ... }

const r = await client.callTool('paid_tool', { q: 'hello' });
if (r.ok) {
  console.log(r.result, r.receipt, r.spentAtomic, r.remainingAtomic);
} else {
  console.log(r.code, r.reason ?? r.message);
}
client.getBudgetStatus(); // { maxPerCallAtomic, maxSessionAtomic, spentAtomic, reservedAtomic, remainingAtomic }
client.getHistory();      // frozen array
```

## Payment challenge sources

`parsePaymentChallenge(response, body?)` reads, in order:

1. a Base64 or Base64URL `PAYMENT-REQUIRED` (or `X-PAYMENT-REQUIRED`) response header,
2. a JSON-RPC error with `error.data.x402`, `error.data.accepts` or `error.data.paymentRequired` (e.g. `error.code === -32002`),
3. an HTTP 402 JSON body with `accepts[]`.

x402 v1 (`maxAmountRequired`) and v2 (`amount`) amounts are both supported. Networks are normalized to CAIP-2 (`base` <-> `eip155:8453`, `base-sepolia` <-> `eip155:84532`). A candidate is invalid (`INVALID_CHALLENGE`) if its amount is missing/invalid, its network is missing/invalid, its `payTo` is not a valid non-zero EVM address, or its scheme is not `exact`. With several `accepts[]` entries, the first candidate that passes policy and budget is used.

## Call flow

1. Send `tools/call`.
2. `200` + JSON-RPC `result`: free call, `spentAtomic: "0"`.
3. `200` + non-payment JSON-RPC error, or other non-2xx: `RPC_ERROR`.
4. HTTP `402`, `PAYMENT-REQUIRED` header, or JSON-RPC payment-required error: parse and select a candidate under the mutex, reserving its amount.
5. Call `signer`. On failure, refund and return `SIGNER_ERROR`.
6. Retry once with the payment header.
7. Second payment-required response: refund, `DOUBLE_402` / `PAYMENT_REJECTED`.
8. Retry error or non-2xx: refund unless a settlement receipt is present, `RPC_ERROR`.
9. `200` + result: move reserved to spent, decode the receipt from `PAYMENT-RESPONSE`, `X-PAYMENT-RESPONSE`, `X-X402-Receipt` or `result._meta.x402`, return `{ ok: true, result, receipt, spentAtomic, remainingAtomic }`.

Budget invariant: `remainingAtomic = maxSessionAtomic - spentAtomic - reservedAtomic`.

## Offline CLI

```bash
node bin/x402-mcp-client.js inspect-tools --input tools-list.json [--json]
node bin/x402-mcp-client.js check-policy  --input policy.json [--json]
node bin/x402-mcp-client.js simulate-call --input scenario.json [--json]
node bin/x402-mcp-client.js --help
node bin/x402-mcp-client.js --version
```

- `inspect-tools`: prints tool schemas plus x402 pricing/network metadata from `tool.x402`, `tool._meta.x402` or `tool.annotations.x402`. Exit 0, or 2 on usage/file/format error.
- `check-policy`: exit 0 valid, 1 invalid, 2 usage/file error.
- `simulate-call`: runs an in-memory mock MCP server through unpaid -> 402 -> signed -> 200 + receipt. Scenario: `{ policy, tool?, args?, challengeStyle?: "header"|"rpc", x402Version?: 1|2, priceAtomic?, network?, payTo?, accepts?, rejectPayment?, free?, calls? }`. Exit 0 when every call succeeds, 1 when a call is rejected by policy or payment, 2 on usage/file/scenario error.

The CLI makes zero network calls.

## License

MIT, Copyright (c) 2026 LOUDTZU.
