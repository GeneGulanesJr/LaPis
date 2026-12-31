const { triageReport, cleanupSessions } = require('../scripts/cleanup-sessions');

describe('scripts/cleanup-sessions', () => {
  it('should produce a triage report with zero writes in dry-run mode', () => {
    let runCount = 0;
    const deps = {
        sqlJson: vi.fn((q, params) => {
          if (q.includes('session_log') && q.includes('GROUP BY project')) {
            return [
              {
                project: 'test-proj',
                session_count: 20,
                total_memories: 50,
                first_activity: '2025-01-01',
                last_activity: '2026-06-09',
                orphan_sessions: 2,
                empty_sessions: 15,
              },
            ];
          }
          if (q.includes('user_prompts') && q.includes('NOT IN')) {
            return [{ cnt: 5 }];
          }
          if (q.includes('observations') && q.includes('GROUP BY type')) {
            return [{ type: 'decision', cnt: 10 }];
          }
          if (q.includes('pragma_page_count')) {
            return [{ page_count: 100 }];
          }
          if (q.includes('pragma_page_size')) {
            return [{ page_size: 4096 }];
          }
          return [];
        }),
        sqlRun: vi.fn(() => {
          runCount++;
        }),
      },
      result = triageReport(deps);
    expect(result.projects).toBeDefined();
    expect(result.projects[0].name).toBe('test-proj');
    expect(result.projects[0].sessionCount).toBe(20);
    expect(runCount).toBe(0); // No writes in triage mode
  });

  it('should respect keep-last and prune sessions', () => {
    const deletedSessions = [],
      deps = {
        sqlJson: vi.fn((q, params) => {
          // Triage: session stats
          if (q.includes('GROUP BY project') && q.includes('session_count')) {
            return [
              {
                project: 'test-proj',
                session_count: 20,
                total_memories: 50,
                first_activity: '2025-01-01',
                last_activity: '2026-06-09',
                orphan_sessions: 0,
                empty_sessions: 15,
              },
            ];
          }
          // Triage: orphan prompts
          if (q.includes('user_prompts') && q.includes('NOT IN')) {
            return [{ cnt: 0 }];
          }
          // Triage: observations
          if (q.includes('observations') && q.includes('GROUP BY type')) {
            return [];
          }
          // Triage: pragma
          if (q.includes('pragma_page_count')) {
            return [{ page_count: 100 }];
          }
          if (q.includes('pragma_page_size')) {
            return [{ page_size: 4096 }];
          }
          // Phase 1: sessions to delete (OFFSET 10)
          if (q.includes('OFFSET')) {
            return [{ id: 100 }, { id: 101 }];
          }
          // Phase 1: remaining count check
          if (q.includes('COUNT(*)') && q.includes('session_log') && q.includes('WHERE project')) {
            return [{ cnt: 20 }];
          }
          return [];
        }),
        sqlRun: vi.fn((q, params) => {
          if (q.includes('DELETE FROM session_log')) {
            deletedSessions.push(params);
          }
        }),
        softDeleteObservation: vi.fn(),
        withTransaction: vi.fn((fn) => fn()),
      },
      result = cleanupSessions(deps, { keepLast: 10, project: 'test-proj', yes: true });
    expect(result.ok).toBe(true);
    expect(result.phases.sessionPrune.sessionsCompacted).toBe(2);
    expect(deletedSessions.length).toBe(2);
  });

  it('should refuse to delete when project has 5 or fewer sessions', () => {
    const deps = {
        sqlJson: vi.fn((q, params) => {
          if (q.includes('GROUP BY project') && q.includes('session_count')) {
            return [
              {
                project: 'small-proj',
                session_count: 5,
                total_memories: 10,
                first_activity: '2026-01-01',
                last_activity: '2026-06-09',
                orphan_sessions: 0,
                empty_sessions: 2,
              },
            ];
          }
          if (q.includes('user_prompts') && q.includes('NOT IN')) {
            return [{ cnt: 0 }];
          }
          if (q.includes('observations') && q.includes('GROUP BY type')) {
            return [];
          }
          if (q.includes('pragma_page_count')) {
            return [{ page_count: 50 }];
          }
          if (q.includes('pragma_page_size')) {
            return [{ page_size: 4096 }];
          }
          return [];
        }),
        sqlRun: vi.fn(),
        softDeleteObservation: vi.fn(),
        withTransaction: vi.fn((fn) => fn()),
      },
      result = cleanupSessions(deps, { keepLast: 10, project: 'small-proj', yes: true });
    expect(result.ok).toBe(true);
    expect(result.phases.sessionPrune.sessionsCompacted).toBe(0);
  });

  it('should return dry-run message without --yes', () => {
    const deps = {
        sqlJson: vi.fn((q) => {
          if (q.includes('GROUP BY project') && q.includes('session_count')) {
            return [
              {
                project: 'test-proj',
                session_count: 20,
                total_memories: 50,
                first_activity: '2025-01-01',
                last_activity: '2026-06-09',
                orphan_sessions: 0,
                empty_sessions: 15,
              },
            ];
          }
          if (q.includes('user_prompts') && q.includes('NOT IN')) {
            return [{ cnt: 0 }];
          }
          if (q.includes('observations') && q.includes('GROUP BY type')) {
            return [];
          }
          if (q.includes('pragma_page_count')) {
            return [{ page_count: 100 }];
          }
          if (q.includes('pragma_page_size')) {
            return [{ page_size: 4096 }];
          }
          return [];
        }),
        sqlRun: vi.fn(),
      },
      result = cleanupSessions(deps, { keepLast: 10 });
    expect(result.message).toContain('Dry run');
    expect(result.triage).toBeDefined();
  });

  it('should filter to a specific project when --project is set', () => {
    const deps = {
        sqlJson: vi.fn((q, params) => {
          if (q.includes('GROUP BY project') && q.includes('session_count')) {
            return [
              {
                project: 'proj-a',
                session_count: 20,
                total_memories: 50,
                first_activity: '2025-01-01',
                last_activity: '2026-06-09',
                orphan_sessions: 0,
                empty_sessions: 15,
              },
              {
                project: 'proj-b',
                session_count: 30,
                total_memories: 80,
                first_activity: '2025-01-01',
                last_activity: '2026-06-09',
                orphan_sessions: 0,
                empty_sessions: 20,
              },
            ];
          }
          if (q.includes('user_prompts') && q.includes('NOT IN')) {
            return [{ cnt: 0 }];
          }
          if (q.includes('observations') && q.includes('GROUP BY type')) {
            return [];
          }
          if (q.includes('pragma_page_count')) {
            return [{ page_count: 100 }];
          }
          if (q.includes('pragma_page_size')) {
            return [{ page_size: 4096 }];
          }
          if (q.includes('OFFSET')) {
            return [{ id: 200 }];
          }
          if (q.includes('COUNT(*)') && q.includes('session_log') && q.includes('WHERE project')) {
            return [{ cnt: 30 }];
          }
          return [];
        }),
        sqlRun: vi.fn(),
        softDeleteObservation: vi.fn(),
        withTransaction: vi.fn((fn) => fn()),
      },
      result = cleanupSessions(deps, { keepLast: 10, project: 'proj-b', yes: true });
    expect(result.ok).toBe(true);
    // Should only process proj-b, not proj-a
    expect(result.phases.sessionPrune.sessionsCompacted).toBe(1);
  });
});

describe('cleanup-sessions on a real database', () => {
  const { execFileSync } = require('child_process'),
    path = require('path'),
    dbModule = require('../db'),
    { dispatch } = require('../src/cli/gateway'),
    SCRIPT = path.resolve(__dirname, '..', 'scripts', 'cleanup-sessions.js'),
    count = (table, project) =>
      dbModule.sqlJson(`SELECT COUNT(*) AS n FROM ${table} WHERE project = ?`, [project])[0].n;

  // Open sessions are the oldest, so age alone would pick them first.
  function seedSessions(project, { ended, open = 0 }) {
    dbModule.ensureDb();
    const openIds = [];
    for (let i = 0; i < ended + open; i++) {
      const isOpen = i >= ended,
        [{ id }] = dbModule.sqlJson(
          `INSERT INTO session_log (project, started_at, ended_at)
           VALUES (?, datetime('now', ?), ${isOpen ? 'NULL' : "datetime('now')"}) RETURNING id`,
          [project, `-${i + 1} minutes`],
        );
      dbModule.sqlRun('INSERT INTO user_prompts (session_id, content, project) VALUES (?, ?, ?)', [
        String(id),
        'a prompt',
        project,
      ]);
      if (isOpen) {
        openIds.push(id);
      }
    }
    return openIds;
  }

  it.each([
    { 'dry-run': true, yes: true },
    { 'dry-run': 'true', yes: 'true' },
  ])('--dry-run wins over --yes: %o', async (flags) => {
    seedSessions('dry-run-wins', { ended: 14 });
    const before = count('session_log', 'dry-run-wins');

    const report = await dispatch('cleanup-sessions', { ...flags, project: 'dry-run-wins' });

    expect(report.message).toContain('Dry run');
    expect(count('session_log', 'dry-run-wins')).toBe(before);
    expect(count('user_prompts', 'dry-run-wins')).toBe(before);
  });

  it('--dry-run wins over --yes when the script is started directly', () => {
    seedSessions('dry-run-script', { ended: 14 });

    const out = execFileSync(process.execPath, [SCRIPT, '--dry-run', '--yes'], { encoding: 'utf8' });

    expect(JSON.parse(out).projects.map((p) => p.name)).toContain('dry-run-script');
    expect(count('session_log', 'dry-run-script')).toBe(14);
  });

  it.each(['abc', '10abc', '-3', true])('refuses --keep-last %s and deletes nothing', async (keepLast) => {
    const project = `keep-last-${keepLast}`;
    seedSessions(project, { ended: 14 });

    const report = await dispatch('cleanup-sessions', { yes: true, project, 'keep-last': keepLast });

    expect(report.error).toContain('--keep-last');
    expect(count('session_log', project)).toBe(14);
  });

  it.each([true, 'true'])('--yes (%o) keeps the newest finished sessions and every open one', async (yes) => {
    const project = `keep-open-${typeof yes}`,
      openIds = seedSessions(project, { ended: 14, open: 3 }),
      planned = (await dispatch('cleanup-sessions', { project })).triage.projects.find((p) => p.name === project);

    const report = await dispatch('cleanup-sessions', { yes, project });

    expect(report.phases.sessionPrune.sessionsCompacted).toBe(4);
    expect(planned.sessionsToPrune).toBe(4);
    expect(count('session_log', project)).toBe(13);
    for (const id of openIds) {
      expect(dbModule.sqlJson('SELECT id FROM session_log WHERE id = ?', [id])).toHaveLength(1);
      expect(dbModule.sqlJson('SELECT id FROM user_prompts WHERE session_id = ?', [String(id)])).toHaveLength(1);
    }
  });
});
