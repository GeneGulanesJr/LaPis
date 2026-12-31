// Regression tests for issue #281: Dream Cycle phases that deleted live
// Memories. Runs against an isolated temp DB (LAPIS_HOME is set before any
// Project module loads) so real dream() runs never touch the user's DB.
const os = require('node:os'),
  path = require('node:path'),
  fs = require('node:fs');

process.env.LAPIS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-dream-guards-'));

const dbModule = require('../db'),
  { dream } = require('../src/memory-domain/compaction');

const PROJECT = 'dream-phase-guards';

function deps() {
  return {
    sqlJson: dbModule.sqlJson,
    sqlRun: dbModule.sqlRun,
    sqlRaw: dbModule.sqlRaw,
    jsonErrNoExit: dbModule.jsonErrNoExit,
    softDeleteObservation: (id) => {
      dbModule.sqlRun("UPDATE observations SET deleted_at = datetime('now') WHERE id = ?", [Number(id)]);
    },
  };
}

function seed({ title, type = 'decision', content = 'body', ageDays = 0 }) {
  const created = ageDays > 0 ? `datetime('now', '-${ageDays} days')` : "datetime('now')";
  return dbModule.sqlJson(
    `INSERT INTO observations (session_id, type, title, content, project, created_at)
     VALUES ('dream-test', ?, ?, ?, ?, ${created}) RETURNING id`,
    [type, title, content, PROJECT],
  )[0].id;
}

function relate(sourceId, targetId, relation, confidence) {
  dbModule.sqlRun(
    'INSERT INTO observation_relations (source_id, target_id, relation, confidence) VALUES (?, ?, ?, ?)',
    [sourceId, targetId, relation, confidence],
  );
}

function softDelete(id) {
  dbModule.sqlRun("UPDATE observations SET deleted_at = datetime('now') WHERE id = ?", [id]);
}

function isDeleted(id) {
  return dbModule.sqlJson('SELECT deleted_at FROM observations WHERE id = ?', [id])[0].deleted_at !== null;
}

beforeAll(() => {
  dbModule.ensureDb();
});

describe('dream phase guards (#281)', () => {
  it('Phase 1: does not delete a superseded memory whose replacement is already gone', () => {
    const orphanedTarget = seed({ title: 'old decision, replacement purged' }),
      deadReplacement = seed({ title: 'newer decision, later deleted' });
    relate(deadReplacement, orphanedTarget, 'supersedes', 0.9);
    softDelete(deadReplacement);

    const liveTarget = seed({ title: 'old decision, replacement live' }),
      liveReplacement = seed({ title: 'newer decision, still live' });
    relate(liveReplacement, liveTarget, 'supersedes', 0.9);

    const report = dream(deps());

    expect(report.ok).toBe(true);
    expect(isDeleted(liveTarget)).toBe(true);
    expect(isDeleted(orphanedTarget)).toBe(false);
  });

  it('Phase 1: ignores duplicate/supersedes relations below the confidence threshold', () => {
    const target = seed({ title: 'decision with only an uncertain duplicate' }),
      source = seed({ title: 'uncertain duplicate source' });
    relate(source, target, 'duplicate', 0.3);

    dream(deps());

    expect(isDeleted(target)).toBe(false);
  });

  it('Phase 2: spares never-recalled progress memories younger than the age gate', () => {
    const young = seed({ title: 'progress written minutes ago', type: 'progress', ageDays: 0 }),
      old = seed({ title: 'progress written weeks ago', type: 'progress', ageDays: 30 });

    const report = dream(deps());

    expect(report.ok).toBe(true);
    expect(isDeleted(young)).toBe(false);
    expect(isDeleted(old)).toBe(true);
  });

  it('Phase 2: bypassAgeGates still deletes young progress', () => {
    const young = seed({ title: 'progress, gates bypassed', type: 'progress', ageDays: 0 });

    dream(deps(), { bypassAgeGates: true });

    expect(isDeleted(young)).toBe(true);
  });

  it('Phase 4: only deletes corrections past the age gate, not fresh ones', () => {
    const fresh = seed({ title: 'CORRECTION: written minutes ago', ageDays: 0 }),
      stale = seed({ title: 'CORRECTION: written weeks ago', ageDays: 30 });

    dream(deps());

    expect(isDeleted(fresh)).toBe(false);
    expect(isDeleted(stale)).toBe(true);
  });

  it('Phase 5: spares setup/decision memories targeted only by low-confidence relations', () => {
    const uncertain = seed({ title: 'setup decision, uncertain dupe', content: 'initial setup was replaced here' }),
      uncertainSource = seed({ title: 'uncertain source' });
    relate(uncertainSource, uncertain, 'duplicate', 0.2);

    const confident = seed({ title: 'setup decision, confident dupe', content: 'initial setup was replaced here' }),
      confidentSource = seed({ title: 'confident source' });
    relate(confidentSource, confident, 'supersedes', 0.9);

    dream(deps());

    expect(isDeleted(uncertain)).toBe(false);
    expect(isDeleted(confident)).toBe(true);
  });

  it('Phase 7: consolidation preserves the kept memory type instead of forcing decision', () => {
    const keep = seed({ title: 'bugfix one', type: 'bugfix', content: 't1' }),
      second = seed({ title: 'bugfix two', type: 'bugfix', content: 't2' }),
      third = seed({ title: 'bugfix three', type: 'bugfix', content: 't3' });
    for (const id of [keep, second, third]) {
      dbModule.sqlRun('UPDATE observations SET topic_key = ? WHERE id = ?', ['guard-topic-a', id]);
    }

    const report = dream(deps());

    expect(report.ok).toBe(true);
    const kept = dbModule.sqlJson('SELECT type, title, deleted_at FROM observations WHERE id = ?', [keep])[0];
    expect(kept.deleted_at).toBeNull();
    expect(kept.title).toContain('consolidated');
    expect(kept.type).toBe('bugfix');
    expect(isDeleted(second)).toBe(true);
    expect(isDeleted(third)).toBe(true);
  });

  it('Phase 7: never folds permanent memories into one that expires', () => {
    // The merge target is MIN(id); if it expired, the merged content went with
    // It while the permanent originals were already soft-deleted.
    const expiring = seed({ title: 'short-lived note', content: 'n1' }),
      permanentA = seed({ title: 'permanent decision a', content: 'p1' }),
      permanentB = seed({ title: 'permanent decision b', content: 'p2' });
    for (const id of [expiring, permanentA, permanentB]) {
      dbModule.sqlRun('UPDATE observations SET topic_key = ? WHERE id = ?', ['guard-topic-expiry', id]);
    }
    dbModule.sqlRun("UPDATE observations SET expires_at = datetime('now', '+1 day') WHERE id = ?", [expiring]);

    dream(deps());

    for (const id of [expiring, permanentA, permanentB]) {
      expect(isDeleted(id)).toBe(false);
    }
  });
});

describe('dream leaves saved memories alone', () => {
  it('Phase 7: does not merge a personal memory into project memories on the same topic', async () => {
    const { dispatch } = require('../src/cli/gateway'),
      save = async (title, scope) =>
        (
          await dispatch('save', {
            title,
            content: `${title}: quillfeather rule`,
            type: 'preference',
            project: PROJECT,
            scope,
            'topic-key': 'guard-topic-scope',
            force: true,
          })
        ).id,
      first = await save('Build flags of this repo', 'project'),
      personal = await save('How I like commits', 'personal'),
      second = await save('Release steps of this repo', 'project');

    dream(deps());

    for (const id of [first, personal, second]) {
      expect(isDeleted(id)).toBe(false);
    }
    const elsewhere = await dispatch('context', { project: 'some-other-project', query: 'quillfeather' });
    expect(JSON.stringify(elsewhere.personal)).toContain('How I like commits');
  });

  it('Phase 6: hides status titles only when LaPis detected the memory by itself', () => {
    const detected = '**What**: Auto-detected architecture choice (confidence: high)',
      saved = seed({ title: 'Architecture choice: Approved vendors only' }),
      savedToo = seed({ title: 'Constraint identified: Two issues block the release' }),
      noise = seed({ title: 'Architecture choice: Done! All tests pass', content: detected });

    dream(deps());

    expect(isDeleted(saved)).toBe(false);
    expect(isDeleted(savedToo)).toBe(false);
    expect(isDeleted(noise)).toBe(true);
  });
});

describe('compact removes deleted text from the database files', () => {
  const { dispatch } = require('../src/cli/gateway'),
    // A search index stores a word without the letters it shares with the word before it, so look for the rest.
    filesWith = (word) => {
      const dbPath = dbModule.getDbPath(),
        dir = path.dirname(dbPath);
      return fs
        .readdirSync(dir)
        .filter((f) => f.startsWith(path.basename(dbPath)))
        .filter((f) =>
          fs.readFileSync(path.join(dir, f)).toString('latin1').toLowerCase().includes(word.slice(2).toLowerCase()),
        );
    };

  it('after delete --hard, in one run', async () => {
    const words = ['Quokkasecret', 'Jackalopenote', 'Wyvernedited'],
      { id } = await dispatch('save', {
        title: `The ${words[0]}`,
        content: words[1],
        type: 'config',
        project: PROJECT,
      });
    await dispatch('update', { id, content: words[2] });
    await dispatch('delete', { id, hard: true });
    expect(words.map((w) => filesWith(w).length > 0)).toEqual([true, true, true]);

    expect((await dispatch('compact')).ok).toBe(true);

    expect(words.map(filesWith)).toEqual([[], [], []]);
  });

  it('after removing a code repo and a doc repo, in one run', async () => {
    const words = ['Vexillologyfn', 'Yttriumcomment', 'Kookaburraheading', 'Umbrellabirdtext'],
      repo = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-compact-repo-'));
    fs.writeFileSync(path.join(repo, 'a.js'), `/** ${words[1]} */\nfunction ${words[0]}() { return 1; }\n`);
    fs.writeFileSync(path.join(repo, 'guide.md'), `# ${words[2]}\n\n**${words[3]}**: a term.\n`);
    try {
      expect((await dispatch('index-repo', { path: repo, name: 'compact-repo' })).error).toBeUndefined();
      expect((await dispatch('index-docs', { path: repo, name: 'compact-repo' })).error).toBeUndefined();
      expect((await dispatch('remove-code-repo', { repo: 'compact-repo' })).removed).toBe(true);
      expect(JSON.stringify(await dispatch('remove-doc-repo', { repo: 'compact-repo' }))).toContain('"removed":true');
      expect(words.map((w) => filesWith(w).length > 0)).toEqual([true, true, true, true]);

      expect((await dispatch('compact')).ok).toBe(true);

      expect(words.map(filesWith)).toEqual([[], [], [], []]);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('session pruning keeps open sessions', () => {
  it('runCompactCheap never deletes a session that has not ended', () => {
    const { runCompactCheap } = require('../src/memory-domain/compaction'),
      project = 'prune-open-session',
      openId = dbModule.sqlJson(
        "INSERT INTO session_log (project, started_at) VALUES (?, datetime('now', '-2 hours')) RETURNING id",
        [project],
      )[0].id;
    // Enough newer, finished sessions to push the open one past the retention
    // window (config.retention.sessions, 25 by default — was 10).
    for (let i = 0; i < 30; i++) {
      dbModule.sqlRun(
        "INSERT INTO session_log (project, started_at, ended_at) VALUES (?, datetime('now', ?), datetime('now'))",
        [project, `-${i} minutes`],
      );
    }

    runCompactCheap(deps());

    expect(dbModule.sqlJson('SELECT id FROM session_log WHERE id = ?', [openId])).toHaveLength(1);
    // 25 kept finished sessions + the still-open one.
    expect(dbModule.sqlJson('SELECT COUNT(*) AS n FROM session_log WHERE project = ?', [project])[0].n).toBe(26);
  });
});

describe('dream command reviews before it deletes', () => {
  it('runs the advisory decision review before dream soft-deletes candidates', async () => {
    const dreamDecision = require('../src/memory-domain/dream-decision'),
      dreamService = require('../services/dream'),
      order = [],
      reviewSpy = vi.spyOn(dreamDecision, 'maybeDreamDecisionReview').mockImplementation(async () => {
        order.push('review');
        return null;
      }),
      dreamSpy = vi.spyOn(dreamService, 'dream').mockImplementation(() => {
        order.push('dream');
        return { ok: true };
      });
    try {
      await require('../commands/session').dream(deps(), {});
      expect(order).toEqual(['review', 'dream']);
    } finally {
      reviewSpy.mockRestore();
      dreamSpy.mockRestore();
    }
  });
});
