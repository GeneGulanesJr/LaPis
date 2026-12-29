// P4: lifecycle cadence for long sessions.
//  - Dream repeats on a long session (every_n_turns) instead of firing once at 50
//  - One shared, config-driven checkpoint interval + edit-count trigger
//  - Retention keeps more history and soft-deletes session summaries
//  - Gate message / check-state rendering sizes come from config
//  - The session summary hands off saved memories' What/Why/Where
const {
    shouldDream,
    shouldCheckpoint,
    checkpointInterval,
    checkpointEditTrigger,
    shouldDreamAtSessionEnd,
    DEFAULT_CHECKPOINT_INTERVAL,
    DEFAULT_DREAM_FIRST_TURN,
    DEFAULT_DREAM_EVERY,
  } = require('../src/hooks-engine/passive-capture'),
  { buildSessionSummary } = require('../src/hooks-engine/session-summary'),
  { DEFAULTS } = require('../config'),
  db = require('../db');

describe('dream cadence', () => {
  test('fires at the configured first turn and repeats every every_n_turns', () => {
    const fired = [];
    let last = 0;
    // Simulate a 400-turn session: turn_end calls shouldDream(turn, lastFireTurn).
    for (let turn = 1; turn <= 400; turn++) {
      if (shouldDream(turn, last)) {
        fired.push(turn);
        last = turn;
      }
    }
    expect(fired[0]).toBe(DEFAULT_DREAM_FIRST_TURN);
    expect(fired).toEqual([50, 100, 150, 200, 250, 300, 350, 400]);
    expect(fired.length).toBeGreaterThan(1);
  });

  test('off-cadence turns never fire; the same turn never fires twice', () => {
    expect(shouldDream(49, 0)).toBe(false);
    expect(shouldDream(60, 0)).toBe(false);
    expect(shouldDream(50, 50)).toBe(false);
    expect(shouldDream(100, 50)).toBe(true);
  });

  test('the legacy boolean latch still disables repeats', () => {
    expect(shouldDream(50, true)).toBe(false);
    expect(shouldDream(100, true)).toBe(false);
  });

  test('cadence is configurable (dream.first_turn / dream.every_n_turns)', () => {
    expect(DEFAULTS.dream).toMatchObject({ first_turn: 50, every_n_turns: 50 });
    expect(DEFAULT_DREAM_EVERY).toBe(50);
    expect(shouldDream(20, 0, { firstTurn: 10, every: 10 })).toBe(true);
    expect(shouldDream(25, 0, { firstTurn: 10, every: 10 })).toBe(false);
  });

  test('session-end fallback runs when the session never dreamed but ran long enough', () => {
    expect(shouldDreamAtSessionEnd(12, false, { dream: { session_end_min_turns: 10 } })).toBe(true);
    expect(shouldDreamAtSessionEnd(5, false, { dream: { session_end_min_turns: 10 } })).toBe(false);
    expect(shouldDreamAtSessionEnd(12, true, { dream: { session_end_min_turns: 10 } })).toBe(false);
  });
});

describe('checkpoint cadence', () => {
  test('one shared interval from config (25, was 10 in two places)', () => {
    expect(checkpointInterval()).toBe(DEFAULTS.checkpoint.interval);
    expect(DEFAULTS.checkpoint.interval).toBeGreaterThanOrEqual(25);
    expect(DEFAULT_CHECKPOINT_INTERVAL).toBe(25);
  });

  test('fires on the interval boundary or after edit_trigger new files', () => {
    const interval = checkpointInterval(),
      trigger = checkpointEditTrigger();
    expect(shouldCheckpoint(interval, interval, 0)).toBe(true);
    expect(shouldCheckpoint(interval - 1, interval, trigger - 1)).toBe(false);
    expect(shouldCheckpoint(interval - 1, interval, trigger)).toBe(true);
    expect(shouldCheckpoint(0, interval, 0)).toBe(false);
  });

  test('a 400-turn session writes far fewer progress checkpoints than every 10 turns', () => {
    let writes = 0;
    for (let turn = 1; turn <= 400; turn++) {
      if (shouldCheckpoint(turn, checkpointInterval(), 0)) {
        writes++;
      }
    }
    expect(writes).toBe(400 / checkpointInterval());
    expect(writes).toBeLessThan(40); // the old turn % 10 = 40 rows
  });
});

describe('retention keeps history', () => {
  beforeEach(() => db.ensureDb());

  test('runCompactCheap soft-deletes old session summaries and keeps more than one', () => {
    const { runCompactCheap } = require('../src/memory-domain/compaction'),
      project = 'retention-test-project',
      keep = DEFAULTS.retention.session_summaries;
    for (let i = 0; i < keep + 5; i++) {
      db.sqlRun(
        "INSERT INTO observations (session_id, title, content, type, project, scope, created_at) VALUES (1, ?, 'body', 'session_summary', ?, 'project', datetime('now', ?))",
        [`Summary ${i}`, project, `-${i} minutes`],
      );
    }

    runCompactCheap({
      sqlRun: db.sqlRun,
      sqlJson: db.sqlJson,
      withTransaction: db.withTransaction,
      softDeleteObservation: (id) => db.softDeleteObservation(id),
    });

    const live = db.sqlJson(
      "SELECT id FROM observations WHERE project = ? AND type = 'session_summary' AND deleted_at IS NULL",
      [project],
    );
    expect(live.length).toBe(keep);
    expect(keep).toBeGreaterThan(1);
    // The rest are soft-deleted, not destroyed: the rows still exist.
    const all = db.sqlJson("SELECT id FROM observations WHERE project = ? AND type = 'session_summary'", [project]);
    expect(all.length).toBe(keep + 5);
  });
});

describe('verification gate sizes come from config', () => {
  test('gate_max_listed / gate_max_checks_shown / gate_max_line defaults', () => {
    const { maxListed } = require('../src/verification/gate'),
      { renderSizes } = require('../src/verification/render');
    expect(DEFAULTS.verification).toMatchObject({
      gate_max_listed: 25,
      gate_max_checks_shown: 10,
      gate_max_line: 400,
    });
    expect(maxListed({ verification: {} })).toBe(25);
    expect(maxListed({ verification: { gate_max_listed: 3 } })).toBe(3);
    expect(renderSizes({ verification: {} })).toEqual({ maxChecksShown: 10, maxLine: 400 });
  });

  test('the gate message lists up to 25 unchecked files instead of 5', () => {
    const { evaluateGate } = require('../src/verification/gate'),
      files = Array.from({ length: 20 }, (_, i) => `src/f${i}.ts`),
      state = {
        repo_root: '/repo',
        runs: [{ verifier: 'tsc', totals: { unproved: 0 }, units: [], changed_since: files, summary: {} }],
      },
      verdict = evaluateGate(state, { keys: [], verifiers: ['tsc'] }, files);
    expect(verdict.block).toBe(true);
    expect(verdict.reason).toContain('src/f19.ts');
    expect(verdict.reason).not.toContain('…');
  });
});

describe('session-summary handoff', () => {
  test('includes saved memories What/Why/Where and is config-driven', () => {
    const summary = buildSessionSummary({
      userMessages: [{ message: { role: 'user', content: 'Fix the widget bug' } }],
      assistantCount: 4,
      turnCount: 6,
      memoriesSaved: 1,
      editedFiles: ['/repo/src/w.js'],
      savedMemories: [
        { title: 'Widget bug fix', content: '**What**: fixed overflow\n**Why**: layout broke\n**Where**: src/w.js' },
      ],
      cwd: '/repo',
    });
    expect(summary).toContain('## Memories Saved');
    expect(summary).toContain('What: fixed overflow');
    expect(summary).toContain('Why: layout broke');
    expect(summary).toContain('Where: src/w.js');
    expect(summary).toContain('## Goal');
  });

  test('a large budget keeps more files than the small-window profile', () => {
    const files = Array.from({ length: 40 }, (_, i) => `/repo/src/f${i}.js`),
      big = buildSessionSummary({ editedFiles: files, cwd: '/repo', config: { context: { snippet_chars: 600 } } }),
      small = buildSessionSummary({ editedFiles: files, cwd: '/repo', config: { context: { snippet_chars: 180 } } });
    expect(big).toContain('f39.js');
    expect(big).not.toContain('more files');
    expect(small).toContain('(+20 more files)');
  });
});
