// P3: index quality — the body_preview a symbol gets (symbol_body_lines, 50
// lines / 8 KB), the fuller duplicate fingerprints, and stale-flags reading the
// indexed content instead of the file on disk.
import { describe, expect, it, beforeAll } from 'vitest';

const { DEFAULTS, resetConfigCache } = require('../config');

let parseCode;

async function getParser() {
  if (!parseCode) {
    parseCode = require('../parse-code');
    if (!parseCode.isReady()) {
      await parseCode.init();
    }
  }
  return parseCode;
}

function bigFunction(lines) {
  return `function bigThing(a, b) {\n${Array.from({ length: lines }, (_, i) => `  const line${i} = ${i};`).join('\n')}\n}\n`;
}

describe('symbol_body_lines', () => {
  beforeAll(() => {
    resetConfigCache();
  });

  it('defaults to 50 lines / 8 KB (was 5 lines)', () => {
    expect(DEFAULTS.symbol_body_lines).toBe(50);
    expect(DEFAULTS.symbol_body_bytes).toBe(8192);
  });

  it('keeps far more than 5 body lines in body_preview', async () => {
    const parser = await getParser(),
      symbols = parser.parseContent('big.js', bigFunction(80)),
      fn = symbols.find((s) => s.name === 'bigThing');
    expect(fn).toBeTruthy();
    const lines = fn.body_preview.split('\n');
    expect(lines.length).toBeGreaterThan(5);
    expect(lines.length).toBeLessThanOrEqual(DEFAULTS.symbol_body_lines);
    expect(fn.body_preview).toContain('line0');
    expect(fn.body_preview).toContain('line30');
  });

  it('honors a smaller configured budget (the 5-line small-window profile)', async () => {
    process.env.LAPIS_SYMBOL_BODY_LINES = '5';
    resetConfigCache();
    try {
      const parser = await getParser(),
        symbols = parser.parseContent('big.js', bigFunction(80)),
        fn = symbols.find((s) => s.name === 'bigThing');
      expect(fn.body_preview.split('\n').length).toBe(5);
    } finally {
      delete process.env.LAPIS_SYMBOL_BODY_LINES;
      resetConfigCache();
    }
  });

  it('caps body_preview by symbol_body_bytes as well', async () => {
    process.env.LAPIS_SYMBOL_BODY_BYTES = '60';
    resetConfigCache();
    try {
      const parser = await getParser(),
        symbols = parser.parseContent('big.js', bigFunction(80)),
        fn = symbols.find((s) => s.name === 'bigThing');
      expect(fn.body_preview.length).toBeLessThanOrEqual(200);
      expect(fn.body_preview.split('\n').length).toBeLessThan(10);
    } finally {
      delete process.env.LAPIS_SYMBOL_BODY_BYTES;
      resetConfigCache();
    }
  });
});

describe('duplicate fingerprints use the fuller body', () => {
  it('fingerprints the indexed file body and labels the detection type', () => {
    const db = require('../db'),
      { findDupes } = require('../src/agent-intel/dupes');
    db.ensureDb();
    const native = db.getDb(),
      name = 'p3dupes' + Math.random().toString(36).slice(2);
    db.sqlRun('INSERT INTO code_repos (name, path) VALUES (?, ?)', [name, '/repo/' + name]);
    const repoId = db.sqlJson('SELECT id FROM code_repos WHERE name = ?', [name])[0].id,
      // Two symbols with the SAME 5-line preview but different bodies: the full
      // body fingerprint must tell them apart.
      bodyA = Array.from({ length: 60 }, (_, i) => `  const alpha${i} = ${i};`).join('\n'),
      bodyB = Array.from({ length: 60 }, (_, i) => `  const beta${i} = ${i};`).join('\n'),
      push = (file, start, body) => {
        db.sqlRun(
          `INSERT INTO code_files (repo_id, path, language, content, content_hash, mtime, size_bytes, line_count, mtime_ns)
           VALUES (?, ?, 'javascript', ?, ?, 1, ?, ?, 1)`,
          [repoId, `/repo/${file}`, `function f() {\n${body}\n}`, 'h' + file, body.length, 62],
        );
        const fileId = db.sqlJson('SELECT MAX(id) AS id FROM code_files')[0].id,
          content = db.sqlJson('SELECT content FROM code_files WHERE id = ?', [fileId])[0].content;
        db.sqlRun(
          `INSERT INTO code_symbols (repo_id, file_id, name, kind, signature, file_path, start_line, end_line, start_byte, end_byte, body_preview, language, qualified_name)
           VALUES (?, ?, ?, 'function', 'function f()', ?, 1, 62, ?, ?, ?, 'javascript', ?)`,
          [
            repoId,
            fileId,
            'f' + start,
            `/repo/${file}`,
            content.indexOf(body),
            content.indexOf(body) + body.length,
            '  const shared = 1;\n  const shared2 = 2;\n  const shared3 = 3;\n  const shared4 = 4;\n  const shared5 = 5;',
            'f' + start,
          ],
        );
      };
    push('a.js', 1, bodyA);
    push('b.js', 2, bodyB);

    const res = findDupes(native, repoId);
    // Different full bodies → not duplicates even though the previews match.
    expect(res.duplicate_groups).toHaveLength(0);
    expect(res.total_symbols_scanned).toBe(2);
  });
});

describe('stale-flags reads the indexed content', () => {
  it('scans content from the index without touching the filesystem', () => {
    const db = require('../db'),
      { detectStaleFlagsInRepo, scanFileForStaleFlags } = require('../src/agent-intel/stale-flags');
    db.ensureDb();
    // No file on disk: the scan works off the indexed content alone.
    expect(scanFileForStaleFlags('/no/such/file.js', 'if (true) { go(); }')).toHaveLength(1);

    const name = 'p3stale' + Math.random().toString(36).slice(2);
    db.sqlRun('INSERT INTO code_repos (name, path) VALUES (?, ?)', [name, '/repo/' + name]);
    const repoId = db.sqlJson('SELECT id FROM code_repos WHERE name = ?', [name])[0].id;
    db.sqlRun(
      `INSERT INTO code_files (repo_id, path, language, content, content_hash, mtime, size_bytes, line_count, mtime_ns)
       VALUES (?, ?, 'javascript', ?, 'h', 1, 10, 1, 1)`,
      [repoId, '/repo/' + name + '/a.js', 'if (false) { dead(); }\n'],
    );
    const findings = detectStaleFlagsInRepo(db.getDb(), repoId, '/repo/' + name);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings[0].file_path).toContain('a.js');
    expect(findings[0].branch_type).toBe('always-false');
  });
});
