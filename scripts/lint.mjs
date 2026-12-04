#!/usr/bin/env node
/**
 * Dependency-free convention linter.
 *
 * ESLint would need a lockfile regeneration (network access), so this script
 * enforces the handful of rules that actually break this project: NodeNext ESM
 * imports, console usage, tabs and debug leftovers. `npm run lint` also runs
 * `tsc --noEmit` for real type checking.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SOURCE_ROOT = path.join(ROOT, 'src');

const CONSOLE_ALLOWED = new Set(['src/cli.ts']);

const problems = [];

function report(file, line, message) {
  problems.push(`${file}${line ? `:${line}` : ''} ${message}`);
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

const files = walk(SOURCE_ROOT);

for (const file of files) {
  const rel = path.relative(ROOT, file).split(path.sep).join('/');
  const raw = fs.readFileSync(file, 'utf8');

  if (raw.includes('\t')) report(rel, 0, 'tabs are not allowed');
  if (/\bdebugger\b/.test(raw)) report(rel, 0, 'debugger statement found');
  if (!raw.endsWith('\n')) report(rel, 0, 'file must end with a newline');
  if (raw.endsWith('\n\n')) report(rel, 0, 'file must not end with a blank line');

  raw.split('\n').forEach((line, index) => {
    const lineNumber = index + 1;

    const importMatch = line.match(/(?:from|import)\s+['"](\.[^'"]*)['"]/);
    if (importMatch && !importMatch[1].endsWith('.js')) {
      report(rel, lineNumber, `relative import "${importMatch[1]}" must end with .js (NodeNext ESM)`);
    }

    if (/\bconsole\.log\b/.test(line) && !CONSOLE_ALLOWED.has(rel)) {
      report(rel, lineNumber, 'console.log is only allowed in src/cli.ts');
    }

    if (/\bas any\b/.test(line)) {
      report(rel, lineNumber, 'avoid `as any`; narrow the type instead');
    }
  });
}

if (problems.length > 0) {
  console.error(`lint: ${problems.length} problem(s) found`);
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}

console.log(`lint: ${files.length} source file(s) passed convention checks`);
