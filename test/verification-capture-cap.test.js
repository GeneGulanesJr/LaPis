// Verification capture parses the WHOLE check output (up to a configurable
// safety cap) instead of only the last 256 KB tail, so a failure printed early
// in a long run still reaches the stored report and the gate baseline diff.
const fs = require('fs'),
  os = require('os'),
  path = require('path'),
  { execFileSync } = require('child_process'),
  { captureCheckOutput, MAX_OUTPUT, maxOutputChars, capOutput } = require('../src/verification/capture'),
  db = require('../db'),
  { resetConfigCache } = require('../config');

vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });

function tempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-capture-cap-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: dir });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });
  return dir;
}

describe('verification capture output cap', () => {
  test('the default cap is far above the old 256 KB tail', () => {
    expect(MAX_OUTPUT).toBeGreaterThan(256 * 1024);
    expect(MAX_OUTPUT).toBe(4 * 1024 * 1024);
  });

  test('a failure printed before the last 256 KB is still parsed and stored', () => {
    db.ensureDb();
    const dir = tempGitRepo(),
      // One error at the very top, then > 256 KB of filler, then the summary.
      filler = Array.from({ length: 12000 }, () => '    at noise line in some very long stack trace').join('\n'),
      output = [`src/a.ts(1,1): error TS1000: EARLY_FAILURE`, filler, 'Found 1 error.'].join('\n');

    expect(output.length).toBeGreaterThan(256 * 1024);
    const res = captureCheckOutput(db, { cwd: dir, command: 'npx tsc --noEmit', output });
    expect(res.captured.length).toBe(1);
    expect(res.captured[0].error).toBeUndefined();
    const rows = db.sqlJson('SELECT open_checks_json FROM verifier_results WHERE run_id = ?', [res.captured[0].run_id]);
    expect(rows.map((r) => r.open_checks_json).join('')).toContain('EARLY_FAILURE');
  });

  test('maxOutputChars honors verification.max_output_chars and capOutput only cuts when over', () => {
    expect(maxOutputChars({ verification: {} })).toBe(MAX_OUTPUT);
    expect(maxOutputChars({ verification: { max_output_chars: 1234 } })).toBe(1234);
    expect(maxOutputChars({ verification: { max_output_chars: 'nope' } })).toBe(MAX_OUTPUT);
    expect(capOutput('abcdef', { verification: { max_output_chars: 3 } })).toBe('def');
    expect(capOutput('abc', { verification: { max_output_chars: 3 } })).toBe('abc');
  });

  test('the cap comes from config (env override LAPIS_VERIFY_MAX_OUTPUT_CHARS)', () => {
    const prev = process.env.LAPIS_VERIFY_MAX_OUTPUT_CHARS;
    try {
      process.env.LAPIS_VERIFY_MAX_OUTPUT_CHARS = '2048';
      resetConfigCache();
      expect(maxOutputChars()).toBe(2048);
    } finally {
      if (prev === undefined) {
        delete process.env.LAPIS_VERIFY_MAX_OUTPUT_CHARS;
      } else {
        process.env.LAPIS_VERIFY_MAX_OUTPUT_CHARS = prev;
      }
      resetConfigCache();
    }
  });
});
