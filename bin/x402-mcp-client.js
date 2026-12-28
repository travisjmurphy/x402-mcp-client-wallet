#!/usr/bin/env node
// Offline CLI for x402-mcp-client-wallet. Zero network calls. Node-only file IO lives here, not in src/.
import { readFileSync } from 'node:fs';
import {
  VERSION,
  validateClientPolicy,
  normalizeToolsList,
  simulatePaidCall,
} from '../built/index.js';

const HELP = `x402-mcp-client ${VERSION} - offline paid MCP client wallet inspector, policy check and payment simulation

Usage:
  x402-mcp-client inspect-tools --input <tools-list-response.json> [--json]
  x402-mcp-client check-policy  --input <policy.json> [--json]
  x402-mcp-client simulate-call --input <scenario.json> [--json]
  x402-mcp-client --help | --version

Commands:
  inspect-tools  Parse an MCP tools/list response (or { tools: [...] }) and print tool schemas plus any
                 x402 pricing/network metadata (tool.x402, tool._meta.x402, tool.annotations.x402),
                 with networks normalized to CAIP-2 and prices as exact atomic decimal strings.
  check-policy   Validate a client wallet policy
                 ({ maxPerCallAtomic, maxSessionAtomic, allowedNetworks, allowedPayees? }).
  simulate-call  Run a local unpaid -> 402 -> signed -> 200 + receipt trace against an in-memory mock
                 MCP server (zero network calls). Scenario:
                 { policy, tool?, args?, challengeStyle?: "header"|"rpc", x402Version?: 1|2,
                   priceAtomic?, network?, payTo?, accepts?, rejectPayment?, free?, calls? }

Exit codes:
  inspect-tools:  0 parsed, 2 usage, file or format error
  check-policy:   0 valid, 1 invalid, 2 usage or file error
  simulate-call:  0 every call succeeded (paid 200 or free), 1 a call was rejected by policy or payment,
                  2 usage, file or scenario error
`;

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { _: [] };
  const flags = new Set(['--json', '--help', '-h', '--version', '-V']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (flags.has(a)) { opts[a.replace(/^-+/, '')] = true; continue; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      let key, val;
      if (eq > 0) { key = a.slice(2, eq); val = a.slice(eq + 1); }
      else { key = a.slice(2); val = argv[++i]; }
      if (val === undefined || (val.startsWith('--') && eq < 0)) throw new UsageError('missing value for --' + key);
      opts[key] = val;
      continue;
    }
    opts._.push(a);
  }
  return opts;
}

function readJson(path) {
  if (!path) throw new UsageError('--input <file.json> is required');
  let txt;
  try { txt = readFileSync(path, 'utf8'); }
  catch { throw new UsageError('cannot read input file: ' + path); }
  try { return JSON.parse(txt); }
  catch { throw new UsageError('input file is not valid JSON: ' + path); }
}

function cmdInspect(opts) {
  const data = readJson(opts.input);
  let norm;
  try { norm = normalizeToolsList(data); }
  catch (e) { console.error('format error: ' + e.message); return 2; }
  if (opts.json) console.log(JSON.stringify({ ok: true, count: norm.tools.length, nextCursor: norm.nextCursor, tools: norm.tools.map(({ raw, ...t }) => t) }, null, 2));
  else {
    console.log('tools: ' + norm.tools.length);
    for (const t of norm.tools) {
      const p = t.pricing;
      const price = p ? (p.amountAtomic ?? '?') + ' atomic' + (p.network ? ' on ' + p.network : '') + (p.payTo ? ' to ' + p.payTo : '') : 'free / no x402 metadata';
      console.log('- ' + t.name + ': ' + price + (t.description ? '  (' + t.description + ')' : ''));
    }
  }
  return 0;
}

function cmdCheckPolicy(opts) {
  const data = readJson(opts.input);
  const v = validateClientPolicy(data);
  if (opts.json) console.log(JSON.stringify(v, null, 2));
  else if (v.valid) {
    console.log('policy valid');
    console.log('  maxPerCallAtomic: ' + v.normalized.maxPerCallAtomic);
    console.log('  maxSessionAtomic: ' + v.normalized.maxSessionAtomic);
    console.log('  allowedNetworks:  ' + v.normalized.allowedNetworks.join(', '));
    if (v.normalized.allowedPayees) console.log('  allowedPayees:    ' + v.normalized.allowedPayees.join(', '));
  } else {
    console.log('policy invalid');
    for (const e of v.errors) console.log('  - ' + e);
  }
  return v.valid ? 0 : 1;
}

async function cmdSimulate(opts) {
  const data = readJson(opts.input);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new UsageError('scenario must be a JSON object');
  const pv = validateClientPolicy(data.policy);
  if (!pv.valid) {
    if (opts.json) console.log(JSON.stringify({ ok: false, code: 'INVALID_POLICY', errors: pv.errors }, null, 2));
    else { console.error('scenario policy invalid:'); for (const e of pv.errors) console.error('  - ' + e); }
    return 2;
  }
  let res;
  try { res = await simulatePaidCall(data); }
  catch (e) { throw new UsageError('scenario error: ' + (e && e.message ? e.message : 'error')); }
  if (opts.json) console.log(JSON.stringify(res, null, 2));
  else {
    for (const t of res.trace) console.log(t.step + '  ' + JSON.stringify(t.detail));
    for (const c of res.calls) {
      if (c.ok) console.log('RESULT ok paid=' + c.paid + ' spentAtomic=' + c.spentAtomic + ' remainingAtomic=' + c.remainingAtomic);
      else console.log('RESULT rejected code=' + c.code + (c.reason ? ' reason=' + c.reason : '') + ' remainingAtomic=' + c.remainingAtomic);
    }
    const b = res.budget;
    console.log('BUDGET spent=' + b.spentAtomic + ' reserved=' + b.reservedAtomic + ' remaining=' + b.remainingAtomic + ' of ' + b.maxSessionAtomic);
  }
  return res.ok ? 0 : 1;
}

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); }
  catch (e) { console.error('usage error: ' + e.message); console.error('run with --help for usage'); return 2; }
  if (opts.help || opts.h) { process.stdout.write(HELP); return 0; }
  if (opts.version || opts.V) { console.log(VERSION); return 0; }
  const cmd = opts._[0];
  if (!cmd) { process.stdout.write(HELP); return 2; }
  try {
    if (opts._.length > 1) throw new UsageError('unexpected argument: ' + opts._[1]);
    switch (cmd) {
      case 'inspect-tools': return cmdInspect(opts);
      case 'check-policy': return cmdCheckPolicy(opts);
      case 'simulate-call': return await cmdSimulate(opts);
      default: throw new UsageError('unknown command: ' + cmd);
    }
  } catch (e) {
    if (e instanceof UsageError) { console.error('usage error: ' + e.message); return 2; }
    console.error('error: ' + (e && e.message ? e.message : String(e)));
    return 2;
  }
}

main().then((code) => { process.exitCode = code; }, (e) => { console.error('error: ' + (e && e.message ? e.message : String(e))); process.exitCode = 2; });
