// audit-diff reported every requested file as "checked" even though the loop
// caps at AUDIT_DIFF.MAX_FILES (50). It now reports files_checked (audited) and
// files_skipped (over the cap), and the checkpoint hooks batch up to the cap
// instead of skipping the audit entirely past 20 edited files.
const path = require('path'),
  { AUDIT_DIFF } = require('../constants'),
  { auditDiff } = require('../src/agent-intel/audit-diff'),
  db = require('../db'),
  native = () => (db.ensureDb(), db.getDb());

function seedRepo() {
  db.ensureDb();
  const repoPath = '/repo/' + Math.random().toString(36).slice(2),
    name = 'r' + Math.random().toString(36).slice(2);
  db.sqlRun('INSERT INTO code_repos (name, path) VALUES (?, ?)', [name, repoPath]);
  const repoId = db.sqlJson('SELECT id FROM code_repos WHERE path = ?', [repoPath])[0].id;
  return { repoId, repoPath };
}

describe('audit-diff counts', () => {
  test('reports files_checked = min(requested, cap) and files_skipped', () => {
    const { repoId, repoPath } = seedRepo(),
      files = Array.from({ length: AUDIT_DIFF.MAX_FILES + 7 }, (_, i) => `f${i}.js`),
      res = auditDiff(native(), repoId, { files, task: '' });

    expect(res.files_checked).toBe(AUDIT_DIFF.MAX_FILES);
    expect(res.files_skipped).toBe(7);
    expect(path.resolve(repoPath, files[0])).toContain('/repo/');
  });

  test('reports zero skip when everything fits', () => {
    const { repoId } = seedRepo(),
      res = auditDiff(native(), repoId, { files: ['a.js', 'b.js'], task: '' });
    expect(res.files_checked).toBe(2);
    expect(res.files_skipped).toBe(0);
  });

  test('empty file list reports both counters', () => {
    const { repoId } = seedRepo(),
      res = auditDiff(native(), repoId, { files: [], task: '' });
    expect(res).toMatchObject({ files_checked: 0, files_skipped: 0 });
  });
});
