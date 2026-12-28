// Standalone library tests for x402-mcp-client-wallet. Offline, in-memory mock MCP servers only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPaidMcpClient,
  validateClientPolicy,
  parsePaymentChallenge,
  normalizeNetwork,
  parseAtomicBigInt,
  formatUsdcAtomic,
  isValidEvmAddress,
  normalizeToolsList,
  encodeBase64Text,
} from '../built/index.js';

const PAYEE = '0x1111111111111111111111111111111111111111';
const PAYEE2 = '0x2222222222222222222222222222222222222222';
const ZERO = '0x' + '0'.repeat(40);
const BIG = '9007199254740993123456';
const EP = 'https://mock.invalid/mcp';

const b64 = (o) => encodeBase64Text(JSON.stringify(o));
const b64url = (o) => b64(o).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const policy = (over = {}) => ({ maxPerCallAtomic: '20000', maxSessionAtomic: '100000', allowedNetworks: ['base'], ...over });

function challenge(over = {}, version = 2) {
  const req = { scheme: 'exact', network: 'base', payTo: PAYEE, asset: 'USDC', maxTimeoutSeconds: 60, ...over };
  if (version === 1) { req.maxAmountRequired = over.amount ?? '10000'; delete req.amount; }
  else req.amount = over.amount ?? '10000';
  return { x402Version: version, error: 'PAYMENT-REQUIRED', accepts: [req] };
}

/**
 * Mock MCP server.
 * mode: 'free' | 'header' | 'rpc' | 'body' | 'double' | 'rpc-error' | 'paid-rpc-error'
 */
function mockServer(opts = {}) {
  const mode = opts.mode ?? 'header';
  const ch = opts.challenge ?? challenge(opts.req ?? {}, opts.version ?? 2);
  const log = [];
  const fetch = async (_url, init) => {
    const req = JSON.parse(init.body);
    const h = init.headers;
    const sig = h['PAYMENT-SIGNATURE'] ?? h['X-PAYMENT'];
    log.push({ method: req.method, params: req.params, sig: sig ?? null, headers: { ...h } });
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    if (req.method === 'initialize') return json({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } } });
    if (req.method === 'tools/list') return json({ jsonrpc: '2.0', id: req.id, result: { tools: opts.tools ?? [] } });
    if (mode === 'free') return json({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'free' }] } });
    if (mode === 'rpc-error') return json({ jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'bad args' } });
    if (!sig) {
      if (mode === 'rpc') return json({ jsonrpc: '2.0', id: req.id, error: { code: -32002, message: 'Payment required', data: { accepts: ch.accepts } } });
      if (mode === 'body') return json(ch, 402);
      return json(ch, 402, { 'PAYMENT-REQUIRED': opts.url64 ? b64url(ch) : b64(ch) });
    }
    if (mode === 'double') return json(ch, 402, { 'PAYMENT-REQUIRED': b64(ch) });
    if (mode === 'double-rpc') return json({ jsonrpc: '2.0', id: req.id, error: { code: -32002, message: 'Payment required', data: { accepts: ch.accepts } } });
    if (mode === 'paid-rpc-error') return json({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: 'tool crashed' } });
    if (opts.paidCheck && !opts.paidCheck(sig)) return json(ch, 402, { 'PAYMENT-REQUIRED': b64(ch) });
    const receipt = { success: true, transaction: '0x' + 'cd'.repeat(32), network: 'base', payer: PAYEE2 };
    return json({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'paid' }] } }, 200, { 'PAYMENT-RESPONSE': b64(receipt) });
  };
  return { fetch, log };
}

function client(server, pol = policy(), extra = {}) {
  const calls = [];
  const c = createPaidMcpClient({
    endpoint: EP,
    fetch: server.fetch,
    signer: async (input) => { calls.push(input); if (extra.signerDelayMs) await new Promise((r) => setTimeout(r, extra.signerDelayMs)); if (extra.signerThrows) throw new Error('signer offline'); return b64({ signed: true, amount: input.challenge.amountAtomic }); },
    policy: pol,
    ...extra.options,
  });
  return { c, signerCalls: calls };
}

test('network normalization, BigInt parsing, address validation', () => {
  assert.equal(normalizeNetwork('base'), 'eip155:8453');
  assert.equal(normalizeNetwork('BASE'), 'eip155:8453');
  assert.equal(normalizeNetwork('base-sepolia'), 'eip155:84532');
  assert.equal(normalizeNetwork('eip155:8453'), 'eip155:8453');
  assert.equal(normalizeNetwork('solana:xyz'), 'solana:xyz');
  assert.throws(() => normalizeNetwork(''));
  assert.equal(parseAtomicBigInt(BIG), 9007199254740993123456n);
  assert.throws(() => parseAtomicBigInt(9007199254740992 + 2));
  assert.throws(() => parseAtomicBigInt('-1'));
  assert.throws(() => parseAtomicBigInt('1.5'));
  assert.equal(formatUsdcAtomic(BIG), '9007199254740993.123456');
  assert.equal(formatUsdcAtomic('10000'), '0.010000');
  assert.equal(isValidEvmAddress(PAYEE), true);
  assert.equal(isValidEvmAddress(ZERO), false);
  assert.equal(isValidEvmAddress('0x123'), false);
});

test('validateClientPolicy normalizes and rejects bad policies', () => {
  const ok = validateClientPolicy({ maxPerCallAtomic: 10000, maxSessionAtomic: BIG, allowedNetworks: ['base', 'eip155:8453', 'base-sepolia'], allowedPayees: [PAYEE.toUpperCase().replace('0X', '0x')] });
  assert.equal(ok.valid, true);
  assert.equal(ok.normalized.maxPerCallAtomic, '10000');
  assert.equal(ok.normalized.maxSessionAtomic, BIG);
  assert.deepEqual(ok.normalized.allowedNetworks, ['eip155:8453', 'eip155:84532']);
  assert.deepEqual(ok.normalized.allowedPayees, [PAYEE]);
  assert.equal(validateClientPolicy(null).valid, false);
  assert.equal(validateClientPolicy({ maxSessionAtomic: '1', allowedNetworks: ['base'] }).valid, false);
  assert.equal(validateClientPolicy({ maxPerCallAtomic: '5', maxSessionAtomic: '1', allowedNetworks: ['base'] }).valid, false);
  assert.equal(validateClientPolicy({ maxPerCallAtomic: '1', maxSessionAtomic: '1', allowedNetworks: [] }).valid, false);
  assert.equal(validateClientPolicy({ maxPerCallAtomic: '1', maxSessionAtomic: '1', allowedNetworks: ['nope!'] }).valid, false);
  assert.equal(validateClientPolicy({ maxPerCallAtomic: '1', maxSessionAtomic: '1', allowedNetworks: ['base'], allowedPayees: [ZERO] }).valid, false);
  assert.throws(() => createPaidMcpClient({ endpoint: EP, signer: () => 'x', policy: {} }), /invalid policy/);
});

test('parsePaymentChallenge: v2 header, v1 base64url header, 402 body, JSON-RPC data.accepts and data.x402', async () => {
  const ch2 = challenge({ amount: '12345' }, 2);
  const h = parsePaymentChallenge(new Response('', { status: 402, headers: { 'PAYMENT-REQUIRED': b64(ch2) } }));
  assert.equal(h.found, true); assert.equal(h.source, 'header'); assert.equal(h.x402Version, 2);
  assert.equal(h.candidates[0].amountAtomic, '12345'); assert.equal(h.candidates[0].network, 'eip155:8453');

  const ch1 = challenge({ amount: BIG }, 1);
  const h1 = parsePaymentChallenge({ status: 402, headers: { 'payment-required': b64url(ch1) } });
  assert.equal(h1.candidates[0].amountAtomic, BIG); assert.equal(h1.candidates[0].x402Version, 1);

  const body = parsePaymentChallenge({ status: 402, headers: {} }, JSON.stringify(ch2));
  assert.equal(body.source, 'body'); assert.equal(body.candidates[0].amountAtomic, '12345');

  const rpc = parsePaymentChallenge({ status: 200, headers: {} }, { jsonrpc: '2.0', id: 1, error: { code: -32002, message: 'Payment required', data: { accepts: ch1.accepts } } });
  assert.equal(rpc.source, 'rpc'); assert.equal(rpc.candidates[0].amountAtomic, BIG);

  const rpc2 = parsePaymentChallenge(null, { jsonrpc: '2.0', id: 1, error: { code: -32002, message: 'x', data: { x402: { ...ch2, accepts: [{ ...ch2.accepts[0], network: 'base-sepolia' }] } } } });
  assert.equal(rpc2.source, 'rpc'); assert.equal(rpc2.candidates[0].network, 'eip155:84532');

  const bad = parsePaymentChallenge({ status: 402, headers: { 'PAYMENT-REQUIRED': '!!!not base64' } }, 'not json');
  assert.equal(bad.found, false);
  const invalidPayTo = parsePaymentChallenge(null, challenge({ payTo: ZERO }));
  assert.equal(invalidPayTo.candidates[0].payTo, ZERO);
});

test('initialize and listTools parse schemas and x402 pricing with base -> eip155:8453', async () => {
  const tools = [
    { name: 'free_echo', description: 'echo', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
    { name: 'paid_a', description: 'A', inputSchema: { type: 'object' }, x402: { amount: '10000', network: 'base', payTo: PAYEE } },
    { name: 'paid_b', inputSchema: { type: 'object' }, _meta: { x402: { maxAmountRequired: BIG, network: 'base-sepolia' } } },
    { name: 'paid_c', inputSchema: { type: 'object' }, annotations: { x402: { accepts: [{ amount: '500', network: 'eip155:8453' }] } } },
  ];
  const s = mockServer({ tools });
  const { c } = client(s);
  const init = await c.initialize();
  assert.equal(init.ok, true);
  assert.equal(init.protocolVersion, '2024-11-05');
  assert.equal(init.serverInfo.name, 'mock');
  assert.equal(s.log[0].params.protocolVersion, '2024-11-05');
  const lt = await c.listTools();
  assert.equal(lt.ok, true);
  assert.equal(lt.tools.length, 4);
  assert.equal(lt.tools[0].paid, false);
  assert.equal(lt.tools[0].inputSchema.properties.q.type, 'string');
  assert.equal(lt.tools[1].paid, true);
  assert.equal(lt.tools[1].pricing.amountAtomic, '10000');
  assert.equal(lt.tools[1].pricing.network, 'eip155:8453');
  assert.equal(lt.tools[2].pricing.amountAtomic, BIG);
  assert.equal(lt.tools[2].pricing.network, 'eip155:84532');
  assert.equal(lt.tools[3].pricing.amountAtomic, '500');
  assert.equal(normalizeToolsList(tools).tools.length, 4);
});

test('free tool callTool -> 200 with spentAtomic "0"', async () => {
  const s = mockServer({ mode: 'free' });
  const { c, signerCalls } = client(s);
  const r = await c.callTool('free_echo', { q: 'hi' });
  assert.equal(r.ok, true);
  assert.equal(r.paid, false);
  assert.equal(r.receipt, null);
  assert.equal(r.spentAtomic, '0');
  assert.equal(r.remainingAtomic, '100000');
  assert.equal(r.result.content[0].text, 'free');
  assert.equal(signerCalls.length, 0);
  assert.equal(c.getHistory().at(-1).outcome, 'FREE');
});

test('paid tool: unpaid -> 402 PAYMENT-REQUIRED -> sign -> retry once -> 200 + receipt', async () => {
  const s = mockServer({ mode: 'header', req: { amount: '10000' } });
  const { c, signerCalls } = client(s);
  const r = await c.callTool('paid_a', { q: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.paid, true);
  assert.equal(r.spentAtomic, '10000');
  assert.equal(r.remainingAtomic, '90000');
  assert.equal(r.receipt.source, 'PAYMENT-RESPONSE');
  assert.equal(r.receipt.success, true);
  assert.equal(r.receipt.network, 'eip155:8453');
  assert.equal(r.receipt.payer, PAYEE2);
  assert.match(r.receipt.txHash, /^0x(cd)+$/);
  assert.equal(signerCalls.length, 1);
  assert.equal(signerCalls[0].toolName, 'paid_a');
  assert.deepEqual(signerCalls[0].args, { q: 1 });
  assert.equal(signerCalls[0].challenge.amountAtomic, '10000');
  assert.equal(s.log.length, 2);
  assert.equal(s.log[0].sig, null);
  assert.ok(s.log[1].sig);
  assert.equal(s.log[1].headers['PAYMENT-SIGNATURE'], s.log[1].sig);
  const b = c.getBudgetStatus();
  assert.deepEqual(b, { maxPerCallAtomic: '20000', maxSessionAtomic: '100000', spentAtomic: '10000', reservedAtomic: '0', remainingAtomic: '90000' });
});

test('paid tool via base64url v1 header and X-PAYMENT header name', async () => {
  const s = mockServer({ mode: 'header', version: 1, url64: true, req: { amount: '2500' } });
  const { c } = client(s, policy(), { options: { headerName: 'X-PAYMENT' } });
  const r = await c.callTool('paid_v1');
  assert.equal(r.ok, true);
  assert.equal(r.spentAtomic, '2500');
  assert.ok(s.log[1].headers['X-PAYMENT']);
  assert.equal(s.log[1].headers['PAYMENT-SIGNATURE'], undefined);
});

test('paid tool via JSON-RPC payment-required challenge (error.data.accepts) -> signed -> 200', async () => {
  const s = mockServer({ mode: 'rpc', req: { amount: '7000' } });
  const { c } = client(s, policy(), { options: { embedPaymentInMeta: true } });
  const r = await c.callTool('paid_rpc', { a: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.spentAtomic, '7000');
  assert.equal(r.receipt.source, 'PAYMENT-RESPONSE');
  assert.equal(s.log[1].params._meta.x402.payment, s.log[1].sig);
});

test('paid tool via 402 JSON body accepts[]', async () => {
  const s = mockServer({ mode: 'body', req: { amount: '3000' } });
  const { c } = client(s);
  const r = await c.callTool('paid_body');
  assert.equal(r.ok, true);
  assert.equal(r.spentAtomic, '3000');
});

test('10-way concurrent callTool budget race: exactly 3 succeed, 7 BUDGET_EXCEEDED', async () => {
  const s = mockServer({ mode: 'header', req: { amount: '10000' }, delayMs: 2 });
  const { c, signerCalls } = client(s, policy({ maxPerCallAtomic: '10000', maxSessionAtomic: '30000' }), { signerDelayMs: 3 });
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => c.callTool('paid_a', { i })));
  const ok = results.filter((r) => r.ok);
  const exceeded = results.filter((r) => !r.ok && r.code === 'BUDGET_EXCEEDED');
  assert.equal(ok.length, 3);
  assert.equal(exceeded.length, 7);
  assert.equal(signerCalls.length, 3);
  const b = c.getBudgetStatus();
  assert.equal(b.spentAtomic, '30000');
  assert.equal(b.remainingAtomic, '0');
  assert.equal(b.reservedAtomic, '0');
  const hist = c.getHistory().filter((h) => h.kind === 'tools/call');
  assert.equal(hist.filter((h) => h.outcome === 'PAID').length, 3);
  assert.equal(hist.filter((h) => h.outcome === 'BUDGET_EXCEEDED').length, 7);
});

test('DOUBLE_402 refunds 100% of reserved budget; later valid call succeeds with that budget', async () => {
  const s = mockServer({ mode: 'double', req: { amount: '10000' } });
  const { c } = client(s, policy({ maxPerCallAtomic: '10000', maxSessionAtomic: '10000' }));
  const r = await c.callTool('paid_a');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'DOUBLE_402');
  assert.equal(r.reason, 'PAYMENT_REJECTED');
  assert.equal(r.spentAtomic, '0');
  assert.equal(r.remainingAtomic, '10000');
  assert.equal(c.getBudgetStatus().reservedAtomic, '0');
  assert.equal(c.getHistory().at(-1).outcome, 'DOUBLE_402');

  const s2 = mockServer({ mode: 'double-rpc', req: { amount: '10000' } });
  const { c: c2 } = client(s2, policy({ maxPerCallAtomic: '10000', maxSessionAtomic: '10000' }));
  const r2 = await c2.callTool('paid_a');
  assert.equal(r2.code, 'DOUBLE_402');
  assert.equal(c2.getBudgetStatus().remainingAtomic, '10000');
});

test('DOUBLE_402 then a valid paid call on the same client reuses the refunded budget', async () => {
  let reject = true;
  const ch = challenge({ amount: '10000' });
  const fetch = async (_u, init) => {
    const req = JSON.parse(init.body);
    const sig = init.headers['PAYMENT-SIGNATURE'];
    if (!sig) return json(ch, 402, { 'PAYMENT-REQUIRED': b64(ch) });
    if (reject) { reject = false; return json(ch, 402, { 'PAYMENT-REQUIRED': b64(ch) }); }
    return json({ jsonrpc: '2.0', id: req.id, result: { content: [] } }, 200, { 'PAYMENT-RESPONSE': b64({ success: true, transaction: '0x01', network: 'base' }) });
  };
  const { c } = client({ fetch }, policy({ maxPerCallAtomic: '10000', maxSessionAtomic: '10000' }));
  const r1 = await c.callTool('paid_a');
  assert.equal(r1.code, 'DOUBLE_402');
  const r2 = await c.callTool('paid_a');
  assert.equal(r2.ok, true);
  assert.equal(r2.spentAtomic, '10000');
  assert.equal(r2.remainingAtomic, '0');
});

test('signer failure refunds reservation', async () => {
  const s = mockServer({ mode: 'header' });
  const { c } = client(s, policy({ maxSessionAtomic: '10000', maxPerCallAtomic: '10000' }), { signerThrows: true });
  const r = await c.callTool('paid_a');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'SIGNER_ERROR');
  assert.equal(c.getBudgetStatus().remainingAtomic, '10000');
  assert.equal(c.getBudgetStatus().reservedAtomic, '0');
});

test('fail-closed policy checks: PER_CALL_CAP_EXCEEDED, NETWORK_DISALLOWED, PAYEE_DISALLOWED, INVALID_CHALLENGE, BUDGET_EXCEEDED', async () => {
  const cases = [
    [{ req: { amount: '20001' } }, policy(), 'PER_CALL_CAP_EXCEEDED'],
    [{ req: { network: 'base-sepolia' } }, policy(), 'NETWORK_DISALLOWED'],
    [{ req: { payTo: PAYEE2 } }, policy({ allowedPayees: [PAYEE] }), 'PAYEE_DISALLOWED'],
    [{ req: { payTo: ZERO } }, policy(), 'INVALID_CHALLENGE'],
    [{ req: { amount: '1.5' } }, policy(), 'INVALID_CHALLENGE'],
    [{ req: { amount: '15000' } }, policy({ maxPerCallAtomic: '20000', maxSessionAtomic: '20000' }), null],
  ];
  for (const [srv, pol, code] of cases) {
    const s = mockServer({ mode: 'header', ...srv });
    const { c, signerCalls } = client(s, pol);
    const r = await c.callTool('paid_a');
    if (code === null) { assert.equal(r.ok, true); continue; }
    assert.equal(r.ok, false, code);
    assert.equal(r.code, code);
    assert.equal(signerCalls.length, 0);
    assert.equal(c.getBudgetStatus().spentAtomic, '0');
    assert.equal(c.getHistory().at(-1).outcome, code);
  }
  // allowed payee passes (case-insensitive)
  const s = mockServer({ mode: 'header', req: { payTo: PAYEE.toUpperCase().replace('0X', '0x') } });
  const { c } = client(s, policy({ allowedPayees: [PAYEE] }));
  assert.equal((await c.callTool('paid_a')).ok, true);

  // session budget: two calls of 15000 against 20000
  const s2 = mockServer({ mode: 'header', req: { amount: '15000' } });
  const { c: c2 } = client(s2, policy({ maxSessionAtomic: '20000' }));
  assert.equal((await c2.callTool('paid_a')).ok, true);
  const r = await c2.callTool('paid_a');
  assert.equal(r.code, 'BUDGET_EXCEEDED');
  assert.equal(r.remainingAtomic, '5000');

  // unparseable 402
  const bad = { fetch: async () => new Response('nope', { status: 402 }) };
  const { c: c3 } = client(bad);
  assert.equal((await c3.callTool('paid_a')).code, 'INVALID_CHALLENGE');
});

test('RPC_ERROR on unpaid JSON-RPC error and on paid retry error (refunded)', async () => {
  const s = mockServer({ mode: 'rpc-error' });
  const { c } = client(s);
  const r = await c.callTool('x');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'RPC_ERROR');
  assert.equal(r.rpcError.code, -32602);
  assert.equal(r.spentAtomic, '0');

  const s2 = mockServer({ mode: 'paid-rpc-error' });
  const { c: c2 } = client(s2);
  const r2 = await c2.callTool('x');
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'RPC_ERROR');
  assert.equal(r2.spentAtomic, '0');
  assert.equal(c2.getBudgetStatus().remainingAtomic, '100000');
  assert.equal(c2.getBudgetStatus().reservedAtomic, '0');

  const boom = { fetch: async () => { throw new Error('offline'); } };
  const { c: c3 } = client(boom);
  assert.equal((await c3.callTool('x')).code, 'TRANSPORT_ERROR');
});

test('getHistory returns immutable records of calls, rejections and receipts', async () => {
  const s = mockServer({ mode: 'header' });
  const { c } = client(s, policy({ allowedPayees: [PAYEE2] }));
  await c.initialize();
  await c.callTool('paid_a');
  const h = c.getHistory();
  assert.equal(h.length, 2);
  assert.equal(h[0].kind, 'initialize');
  assert.equal(h[1].outcome, 'PAYEE_DISALLOWED');
  assert.throws(() => { h.push({}); }, TypeError);
  assert.throws(() => { h[1].outcome = 'PAID'; }, TypeError);
  assert.equal(c.getHistory()[1].outcome, 'PAYEE_DISALLOWED');

  const s2 = mockServer({ mode: 'header' });
  const { c: c2 } = client(s2);
  await c2.callTool('paid_a');
  const p = c2.getHistory()[0];
  assert.equal(p.outcome, 'PAID');
  assert.equal(p.paid, true);
  assert.equal(p.receipt.success, true);
  assert.equal(p.network, 'eip155:8453');
});

test('BigInt > Number.MAX_SAFE_INTEGER across policy, challenge, spend and remaining', async () => {
  const session = (BigInt(BIG) * 2n).toString();
  const s = mockServer({ mode: 'header', version: 1, req: { amount: BIG } });
  const { c } = client(s, { maxPerCallAtomic: BIG, maxSessionAtomic: session, allowedNetworks: ['base'] });
  const r1 = await c.callTool('paid_big');
  assert.equal(r1.ok, true);
  assert.equal(r1.spentAtomic, BIG);
  assert.equal(r1.remainingAtomic, BIG);
  const r2 = await c.callTool('paid_big');
  assert.equal(r2.ok, true);
  assert.equal(r2.remainingAtomic, '0');
  const r3 = await c.callTool('paid_big');
  assert.equal(r3.code, 'BUDGET_EXCEEDED');
  assert.equal(c.getBudgetStatus().spentAtomic, session);

  const s2 = mockServer({ mode: 'rpc', req: { amount: (BigInt(BIG) + 1n).toString() } });
  const { c: c2 } = client(s2, { maxPerCallAtomic: BIG, maxSessionAtomic: session, allowedNetworks: ['base'] });
  assert.equal((await c2.callTool('paid_big')).code, 'PER_CALL_CAP_EXCEEDED');
});

test('selects first policy-matching candidate from multi-accept challenge', async () => {
  const ch = { x402Version: 2, accepts: [
    { scheme: 'exact', network: 'base-sepolia', amount: '100', payTo: PAYEE },
    { scheme: 'exact', network: 'base', amount: '9000', payTo: PAYEE },
  ] };
  const s = mockServer({ mode: 'header', challenge: ch });
  const { c, signerCalls } = client(s);
  const r = await c.callTool('multi');
  assert.equal(r.ok, true);
  assert.equal(r.spentAtomic, '9000');
  assert.equal(signerCalls[0].challenge.network, 'eip155:8453');
});
