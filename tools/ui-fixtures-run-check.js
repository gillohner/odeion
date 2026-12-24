// Small self-check for tools/ui-fixtures-run.js's per-page timeout rule (no browser needed).
//   node tools/ui-fixtures-run-check.js [path to ui-fixtures-run.js]
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const RUNNER = path.resolve(process.argv[2] || path.join(__dirname, 'ui-fixtures-run.js'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-fixtures-run-check-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const toolsDir = path.join(tmp, 'tools');
fs.mkdirSync(toolsDir, { recursive: true });
const runnerCopy = path.join(toolsDir, 'ui-fixtures-run.js');
fs.copyFileSync(RUNNER, runnerCopy);

fs.writeFileSync(path.join(toolsDir, 'ui-ok.js'), 'console.log("ok-line");\n');
fs.writeFileSync(path.join(toolsDir, 'ui-hang-default.js'), 'console.log("before-hang-default");\nsetInterval(() => {}, 1000);\n');
fs.writeFileSync(path.join(toolsDir, 'ui-hang-trap.js'), 'console.log("before-hang-trap");\nprocess.on("SIGTERM", () => { console.log("caught-sigterm"); process.exit(0); });\nsetInterval(() => {}, 1000);\n');
fs.writeFileSync(path.join(toolsDir, 'ui-fixtures.list'), [
  'ui-ok.js ok-shots',
  'ui-hang-default.js hang-default-shots',
  'ui-hang-trap.js hang-trap-shots',
].join('\n') + '\n');

// 1. Invalid --page-timeout fails at once
for (const bad of ['0', 'abc']) {
  const r = spawnSync(process.execPath, [runnerCopy, '--page-timeout', bad], { encoding: 'utf8', timeout: 10000 });
  assert.equal(r.status, 1, `bad --page-timeout ${bad} exits 1`);
  assert.match(r.stderr, /::error::--page-timeout .*: give a positive/, `bad --page-timeout ${bad} explains error`);
}

// 2. Real timeout with --page-timeout 2000: SIGTERM stops hung pages, preserves output so far, and counts them as failed
const run = spawnSync(process.execPath, [runnerCopy, '--page-timeout', '2000', '--jobs', '2', '--shots', path.join(tmp, 'shots')], {
  encoding: 'utf8',
  timeout: 15000,
});
assert.equal(run.status, 1, `hung pages fail runner (got ${run.status}):\n${run.stdout}\n${run.stderr}`);
assert.match(run.stdout, /1 of 3 pages passed/, `summary counts 1 of 3 passed:\n${run.stdout}`);
assert.match(run.stdout, /ok-line/, 'passing page output is kept');
assert.match(run.stdout, /before-hang-default/, 'default-SIGTERM hung page output so far is kept');
assert.match(run.stdout, /before-hang-trap/, 'trapped-SIGTERM hung page output so far is kept');
assert.match(run.stdout, /caught-sigterm/, 'SIGTERM is delivered to hung page');
assert.match(run.stdout, /::error::ui-hang-default\.js failed \(ran over 2000 ms\)/, 'default-SIGTERM page failure names script and timeout');
assert.match(run.stdout, /::error::ui-hang-trap\.js failed \(ran over 2000 ms\)/, 'trapped-SIGTERM page still counts as failed even if it exits 0');

// 3. Default 10-minute path (no --page-timeout flag): verify 600000 ms timer arms, sends SIGTERM, and reports 'ran over 10 minutes'
const shim = path.join(tmp, 'timer-shim.js');
fs.writeFileSync(shim, `
const origSetTimeout = global.setTimeout;
global.setTimeout = function (fn, ms, ...rest) {
  if (ms === ${10 * 60 * 1000}) {
    console.log('armed-timeout-ms=' + ms);
    return origSetTimeout.call(this, fn, 50, ...rest);
  }
  return origSetTimeout.call(this, fn, ms, ...rest);
};
`);
const defRun = spawnSync(process.execPath, ['--require', shim, runnerCopy, '--shots', path.join(tmp, 'shots-def'), 'ui-hang-default.js'], {
  encoding: 'utf8',
  timeout: 15000,
});
assert.equal(defRun.status, 1, `default timeout run exits 1:\n${defRun.stdout}\n${defRun.stderr}`);
assert.match(defRun.stdout, /armed-timeout-ms=600000/, 'default run arms a 600000 ms (10 minute) timer');
assert.match(defRun.stdout, /before-hang-default/, 'default run keeps output so far');
assert.match(defRun.stdout, /::error::ui-hang-default\.js failed \(ran over 10 minutes\)/, 'default run fails with ran over 10 minutes');

console.log('ok   ui-fixtures-run per-page timeout sends SIGTERM, keeps output so far, and fails with ran over 10 minutes');
