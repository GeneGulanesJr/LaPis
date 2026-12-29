const { compressOutput, LOSSY_TYPES, resolveCompressionType } = require('../src/token-saver/compress-output'),
  { LOSSY_TYPES: SHARED } = require('../src/token-saver/lossy-types');

describe('lossy command types are shared with the CLI path', () => {
  test('LOSSY_TYPES is re-exported and covers the payload-erasing types', () => {
    expect(SHARED).toBe(LOSSY_TYPES);
    for (const t of ['list', 'search', 'logs', 'git-diff']) {
      expect(LOSSY_TYPES.has(t)).toBe(true);
      expect(resolveCompressionType(t)).toBe('generic');
    }
    expect(resolveCompressionType('test')).toBe('test');
  });

  test('a git diff keeps its +/- payload through compressOutput (CLI `lapis run git diff`)', () => {
    const patch = [
        'diff --git a/src/a.js b/src/a.js',
        '--- a/src/a.js',
        '+++ b/src/a.js',
        '@@ -1,3 +1,4 @@',
        ' const a = 1;',
        '+const UNIQUE_ADDED_LINE = 42;',
        '-const REMOVED_LINE = 7;',
        ' export { a };',
        'diff --git a/package-lock.json b/package-lock.json',
        '+++ b/package-lock.json',
        '+ "integrity": "sha512-abc"',
      ].join('\n'),
      out = compressOutput({ commandType: 'git-diff', commandArgs: ['git', 'diff'], stdout: patch, stderr: '' });
    expect(out.importantOutput).toContain('UNIQUE_ADDED_LINE');
    expect(out.importantOutput).toContain('REMOVED_LINE');
  });

  test('allowLossy: true still gets the dedicated summary compressor', () => {
    const patch = ['diff --git a/src/a.js b/src/a.js', '@@ -1 +1 @@', '+const X = 1;'].join('\n'),
      out = compressOutput({
        commandType: 'git-diff',
        commandArgs: ['git', 'diff'],
        stdout: patch,
        stderr: '',
        allowLossy: true,
      });
    expect(out.summary).toContain('file(s) changed');
    expect(out.importantOutput).not.toContain('const X = 1;');
  });

  test('a grep search keeps the matching lines', () => {
    const hits = Array.from({ length: 200 }, (_, i) => `src/f${i}.js:12:TODO_FIX_ME_${i}`).join('\n'),
      out = compressOutput({ commandType: 'search', commandArgs: ['rg', 'TODO'], stdout: hits, stderr: '' });
    expect(out.importantOutput).toContain('TODO_FIX_ME_0');
  });
});
