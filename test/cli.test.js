import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'logtrack.js');

// async spawn (spawnSync would block any in-process servers)
function run(args, cwd) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, LOGTRACK_SKIP_DOTENV: '1', NO_COLOR: '1', AI_DISABLED: '1' } });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

test('demo --once groups errors, sends alerts, writes a digest; issues/explain/resolve/digest work on its DB', { timeout: 120_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logtrack-cli-'));
  const db = path.join(dir, 'demo.db');
  const demo = await run(['demo', '--once', '--port', '0', '--db', db, '--requests', '60', '--out', path.join(dir, 'reports')], dir);
  assert.equal(demo.code, 0, demo.err);
  assert.match(demo.out, /Issues grouped: [3-5] /);
  assert.match(demo.out, /ECONNREFUSED/);
  assert.match(demo.out, /New error in shop-api/);
  assert.match(demo.out, /"failed":0/);
  assert.ok(fs.existsSync(path.join(dir, 'reports', 'digest.md')));
  assert.match(fs.readFileSync(path.join(dir, 'reports', 'digest.html'), 'utf8'), /Error digest/);

  const issues = await run(['issues', '--db', db, '--json', '--status', 'all'], dir);
  const list = JSON.parse(issues.out);
  assert.ok(list.length >= 3);
  const dbIssue = list.find((i) => /ECONNREFUSED/.test(i.title));
  assert.ok(dbIssue.count >= 5);

  const ex = await run(['explain', String(dbIssue.id), '--db', db, '--no-ai'], dir);
  assert.match(ex.out, /Severity\s+critical/);

  const res = await run(['resolve', String(dbIssue.id), '--db', db], dir);
  assert.match(res.out, /-> resolved/);
  const open = JSON.parse((await run(['issues', '--db', db, '--json'], dir)).out);
  assert.ok(!open.some((i) => i.id === dbIssue.id));

  const dg = await run(['digest', '--db', db, '--no-ai', '--format', 'md'], dir);
  assert.match(dg.out, /# Error digest - last 24 h/);
});

test('doctor reports missing config without failing; tail --file pretty-prints JSON logs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logtrack-cli-'));
  const doc = await run(['doctor'], dir);
  assert.equal(doc.code, 0, doc.err);
  assert.match(doc.out, /Logtail off/);
  assert.match(doc.out, /All checks passed/);
  const file = path.join(dir, 'app.log');
  fs.writeFileSync(file, `${JSON.stringify({ level: 'info', message: 'hello', service: 's', timestamp: new Date().toISOString() })}\n${JSON.stringify({ level: 'error', message: 'bad', service: 's', timestamp: new Date().toISOString(), error: { stack: 'Error: bad\n    at x (a.js:1:1)' } })}\n`);
  const tail = await run(['tail', '--file', file, '--no-follow', '--level', 'info'], dir);
  assert.match(tail.out, /INFO\s+\[s\] hello/);
  assert.match(tail.out, /ERROR \[s\] bad/);
  assert.match(tail.out, /at x \(a\.js:1:1\)/);
});
