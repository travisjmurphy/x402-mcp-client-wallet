// Standalone CLI tests for x402-mcp-client-wallet. Offline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/x402-mcp-client.js', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'pp62-cli-'));
const PAYEE = '0x1111111111111111111111111111111111111111';
const BIG = '9007199254740993123456';

function write(name, data) { const p = join(dir, name); writeFileSync(p, typeof data === 'string' ? data : JSON.stringify(data)); return p; }
function run(args) {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const pol = (over = {}) => ({ maxPerCallAtomic: '20000', maxSessionAtomic: '100000', allowedNetworks: ['base'], ...over });

test('CLI --help, --version, bad args exit 2', () => {
  const h = run(['--help']);
  assert.equal(h.code, 0);
  for (const c of ['inspect-tools', 'check-policy', 'simulate-call']) assert.match(h.out, new RegExp(c));
  assert.equal(run(['-h']).code, 0);
  const v = run(['--version']);
  assert.equal(v.code, 0);
  assert.equal(v.out.trim(), '1.0.0');
  assert.equal(run(['-V']).out.trim(), '1.0.0');
  assert.equal(run(['bogus']).code, 2);
  assert.equal(run([]).code, 2);
  assert.equal(run(['check-policy']).code, 2);
  assert.equal(run(['check-policy', '--input', join(dir, 'missing.json')]).code, 2);
  assert.equal(run(['check-policy', '--input', write('bad.json', '{nope')]).code, 2);
});

test('CLI inspect-tools exit 0 and format error exit 2', () => {
  const f = write('tools.json', { jsonrpc: '2.0', id: 1, result: { tools: [
    { name: 'free', inputSchema: { type: 'object' } },
    { name: 'paid', description: 'p', inputSchema: { type: 'object' }, _meta: { x402: { amount: BIG, network: 'base', payTo: PAYEE } } },
  ] } });
  const r = run(['inspect-tools', '--input', f, '--json']);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.out);
  assert.equal(j.count, 2);
  assert.equal(j.tools[1].pricing.network, 'eip155:8453');
  assert.equal(j.tools[1].pricing.amountAtomic, BIG);
  assert.equal(j.tools[1].paid, true);
  assert.equal(run(['inspect-tools', '--input', f]).code, 0);
  assert.equal(run(['inspect-tools', '--input', write('nottools.json', { a: 1 })]).code, 2);
});

test('CLI check-policy valid exit 0, invalid exit 1', () => {
  const good = write('pol.json', pol());
  const g = run(['check-policy', '--input', good, '--json']);
  assert.equal(g.code, 0);
  assert.deepEqual(JSON.parse(g.out).normalized.allowedNetworks, ['eip155:8453']);
  assert.equal(run(['check-policy', '--input', good]).code, 0);
  assert.equal(run(['check-policy', '--input', write('polbad.json', pol({ allowedNetworks: [] }))]).code, 1);
});

test('CLI simulate-call paid 200 exit 0, policy rejected exit 1, bad scenario exit 2', () => {
  const ok = run(['simulate-call', '--input', write('sc.json', { policy: pol(), priceAtomic: '10000', network: 'base', payTo: PAYEE }), '--json']);
  assert.equal(ok.code, 0, ok.out + ok.err);
  const j = JSON.parse(ok.out);
  assert.equal(j.ok, true);
  assert.equal(j.calls[0].spentAtomic, '10000');
  assert.equal(j.calls[0].receipt.success, true);
  assert.equal(j.budget.spentAtomic, '10000');
  assert.ok(j.trace.some((t) => /payment required/.test(t.step)));
  assert.ok(j.trace.some((t) => /signer invoked/.test(t.step)));

  const rpc = run(['simulate-call', '--input', write('scrpc.json', { policy: pol(), challengeStyle: 'rpc', x402Version: 1 })]);
  assert.equal(rpc.code, 0, rpc.out + rpc.err);

  const rej = run(['simulate-call', '--input', write('screj.json', { policy: pol({ allowedNetworks: ['base-sepolia'] }) }), '--json']);
  assert.equal(rej.code, 1);
  assert.equal(JSON.parse(rej.out).calls[0].code, 'NETWORK_DISALLOWED');

  const dbl = run(['simulate-call', '--input', write('scdbl.json', { policy: pol(), rejectPayment: true }), '--json']);
  assert.equal(dbl.code, 1);
  const d = JSON.parse(dbl.out);
  assert.equal(d.calls[0].code, 'DOUBLE_402');
  assert.equal(d.budget.remainingAtomic, '100000');

  assert.equal(run(['simulate-call', '--input', write('scbad.json', { policy: {} })]).code, 2);
  assert.equal(run(['simulate-call']).code, 2);
});
