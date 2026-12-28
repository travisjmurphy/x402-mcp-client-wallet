// Secret, PII and policy scanner. Scans every file in the package, including built/.
// The forbidden wallet fragments are assembled at runtime so this file does not contain them.
import { readdirSync, readFileSync, statSync, lstatSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const SKIP = new Set(['node_modules', '.git']);

const frag1 = ['a', '8', 'a', 'd'].join('');
const frag2 = ['0x', '2f', '01'].join('');

const PATTERNS = [
  { name: 'retired_wallet_fragment', re: new RegExp(frag1, 'i') },
  { name: 'unconfirmed_wallet_fragment', re: new RegExp(frag2, 'i') },
  { name: 'private_key_pem', re: /BEGIN (EC |RSA |OPENSSH )?PRIVATE KEY/ },
  { name: 'aws_key', re: /AKIA[0-9A-Z]{16}/ },
  { name: 'github_pat', re: /gh[pousr]_[A-Za-z0-9_]{30,}/ },
  { name: 'npm_token', re: /npm_[A-Za-z0-9]{30,}/ },
  { name: 'openai_key', re: /sk-[A-Za-z0-9]{20,}/ },
  { name: 'email_address', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
  { name: 'outside_relative_import', re: /from\s+['"]\.\.\/\.\.\// },
];

const findings = [];
let filesScanned = 0;

function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = join(dir, name);
    if (lstatSync(full).isSymbolicLink()) continue;
    if (statSync(full).isDirectory()) { walk(full); continue; }
    filesScanned++;
    const rel = relative(ROOT, full);
    const txt = readFileSync(full, 'utf8');
    for (const p of PATTERNS) {
      if (p.re.test(txt)) findings.push({ file: rel, rule: p.name });
    }
    if (rel.startsWith('src/') || rel.startsWith('built/')) {
      if (/['"]node:/.test(txt)) findings.push({ file: rel, rule: 'node_import_in_core' });
    }
    if (rel.startsWith('test/')) {
      for (const m of txt.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
        if (m[1].startsWith('../') && !m[1].startsWith('../built/')) findings.push({ file: rel, rule: 'test_sibling_import' });
      }
    }
    if ((rel.startsWith('src/') || rel.startsWith('bin/')) ) {
      for (const m of txt.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
        if (m[1].startsWith('../') && !(rel.startsWith('bin/') && m[1].startsWith('../built/'))) findings.push({ file: rel, rule: 'sibling_import' });
      }
    }
  }
}

walk(ROOT);

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
if (pkg.dependencies && Object.keys(pkg.dependencies).length) findings.push({ file: 'package.json', rule: 'runtime_dependencies_present' });

console.log('Scanned ' + filesScanned + ' files. Findings: ' + findings.length);
for (const f of findings) console.error('FINDING:', f.rule, 'in', f.file);
if (findings.length) process.exit(1);
