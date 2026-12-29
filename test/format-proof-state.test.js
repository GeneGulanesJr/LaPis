import { formatCodeResult } from '../extensions/memory-layer/tools/format-code-result.ts';
import { formatDocResult as formatDoc } from '../extensions/memory-layer/tools/format-doc-result.ts';

const proofState = {
  repo_root: '/repo',
  runs: [
    {
      verifier: 'tsc',
      verifier_version: '5.6.0',
      commit: 'abcdef1234567890',
      dirty: true,
      origin: 'imported',
      ran_at: '2026-12-29T00:00:00Z',
      stale_reason: null,
      totals: { units: 3, proved: 2, unproved: 1, justified: 0, flow_errors: 0 },
      summary: { proved: 2, unproved: 1 },
      units: [
        { file: 'src/a.ts', unit: 'src/a.ts', line: 10, status: 'proved', open_checks: [] },
        {
          file: 'src/b.ts',
          unit: 'src/b.ts',
          line: 22,
          status: 'unproved',
          open_checks: [{ line: 33, rule: 'TS2322', message: 'Type string is not assignable to number' }],
        },
      ],
    },
    {
      verifier: 'gnatprove',
      commit: 'abcdef1234567890',
      stale_reason: 'project file changed since the run',
      totals: { proved: 0, unproved: 0 },
      summary: {},
      partial: { checked: 2, of: 9, unit: 'test files' },
      units: [],
    },
  ],
};

describe('proof-state formatter', () => {
  test('renders text, never the raw JSON fallback', () => {
    const out = formatCodeResult('proof-state', proofState);
    expect(out).toContain('**Proof state** — /repo');
    expect(out).toContain('**tsc** (5.6.0) — 2 proved, 1 unproved');
    expect(out).toContain('commit abcdef123456 (dirty worktree)');
    expect(out).toContain('totals: proved=2 unproved=1');
    expect(out).toContain('✗ src/b.ts:22 src/b.ts — unproved');
    expect(out).toContain('Type string is not assignable to number');
    expect(out).toContain('⚠️ stale: project file changed since the run');
    expect(out).toContain('⚠️ partial run: checked 2 of 9 test files');
    // Must not be a mid-token JSON cut of the payload.
    expect(out).not.toContain('{\n  "repo_root"');
  });

  test('says so when no verifier run was captured', () => {
    const out = formatCodeResult('proof-state', { repo_root: '/repo', runs: [] });
    expect(out).toContain('No verifier runs captured');
  });

  test('surfaces an error payload', () => {
    expect(formatCodeResult('proof-state', { error: 'Not a git repository' })).toBe('Error: Not a git repository');
  });

  test('caps long open-unit lists with a (+N more) marker', () => {
    const units = Array.from({ length: 30 }, (_, i) => ({
        file: `src/f${i}.ts`,
        unit: `src/f${i}.ts`,
        status: 'unproved',
        open_checks: [],
      })),
      out = formatCodeResult('proof-state', {
        repo_root: '/repo',
        runs: [{ verifier: 'vitest', commit: 'abc', summary: { unproved: 30 }, units }],
      });
    expect(out).toContain('… (+15 more open units)');
  });
});

describe('unknown-mode formatter', () => {
  test('emits a marked, line-aligned excerpt instead of a mid-token JSON cut', () => {
    const big = { mode: 'something-new', rows: Array.from({ length: 500 }, (_, i) => ({ i, name: `row-${i}` })) },
      out = formatCodeResult('something-new', big);
    expect(out).toContain('[no formatter for "something-new" — raw result excerpt');
    expect(out).toContain('truncated: true]');
    expect(out).toMatch(/… \(\+\d+ more chars\)/);
    // Every shown line is a complete line of the pretty-printed JSON.
    const json = JSON.stringify(big, null, 2),
      excerpt = out.split('\n').slice(1).join('\n').split('\n\n… (+')[0];
    expect(json.startsWith(excerpt)).toBe(true);
    expect(excerpt.length).toBeLessThan(json.length);
    expect(excerpt.split('\n').pop().trim().length).toBeGreaterThan(0);
    // ...and it does NOT pretend to be a complete JSON payload.
    expect(() => JSON.parse(excerpt)).toThrow();
  });

  test('small payloads render as plain JSON', () => {
    const out = formatCodeResult('whatever', { ok: true });
    expect(JSON.parse(out)).toEqual({ ok: true });
  });

  test('doc formatter shares the same fallback', () => {
    const out = formatDoc('something-new', { rows: Array.from({ length: 500 }, (_, i) => i) });
    expect(out).toContain('[no formatter for "something-new"');
  });
});
