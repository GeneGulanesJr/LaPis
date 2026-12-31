const { sqlJson, jsonErrNoExit, withTransaction } = require('../../db'),
  { getConfig } = require('../../config'),
  { STALE_SESSION_SQL } = require('../../services/recovery');

function findLatestSession(project) {
  const q = project
      ? 'SELECT id FROM session_log WHERE project = ? ORDER BY started_at DESC LIMIT 1'
      : 'SELECT id FROM session_log ORDER BY started_at DESC LIMIT 1',
    rows = sqlJson(q, project ? [project] : []);
  return rows.length > 0 ? String(rows[0].id) : 'legacy';
}

function sessionStart(deps, args) {
  const { autoRecoverInternal } = deps,
    project = args.project;
  if (!project) {
    return jsonErrNoExit('Missing --project');
  }

  const txFn = deps.withTransaction || withTransaction,
    { sessionId, sessionCount, incompleteSession } = txFn(() => {
      const sessionRows = deps.sqlJson('INSERT INTO session_log (project) VALUES (?) RETURNING id, started_at', [
          project,
        ]),
        sid = sessionRows[0].id,
        countRows = deps.sqlJson('SELECT COUNT(*) as cnt FROM session_log WHERE project = ?', [project]),
        sCnt = countRows[0].cnt,
        incomplete = deps.sqlJson(
          `
      SELECT id FROM session_log
      WHERE project = ? AND ended_at IS NULL AND id != ? AND ${STALE_SESSION_SQL}
      ORDER BY started_at DESC LIMIT 1
    `,
          [project, sid],
        );

      // consolidateDue / archiveCandidates were computed on every session start
      // and read by nothing — dropped (the compact/vacuum cadence lives in
      // sessionEnd, and orphan archiving is a dream-phase concern).
      return {
        sessionId: sid,
        sessionCount: sCnt,
        incompleteSession: incomplete,
      };
    });

  let recoveredSession = null;
  if (incompleteSession.length > 0) {
    recoveredSession = autoRecoverInternal(String(incompleteSession[0].id));
  }

  {
    // `tool_tier` stays for callers that log it; the tier CONCEPT is deprecated
    // and the `available_commands` list (computed from a half-loaded router and
    // read by nothing) is no longer emitted.
    const tierConfig = deps._readTierConfig ? deps._readTierConfig() : { tier: 'full' };

    return {
      sessionId,
      sessionCount,
      recoveredSession,
      hasIncompletePreviousSession: incompleteSession.length > 0,
      incompleteSessionId: incompleteSession.length > 0 ? incompleteSession[0].id : null,
      tool_tier: tierConfig.tier || 'full',
    };
  }
}

function sessionEnd(deps, args) {
  const id = args.id,
    memories = parseInt(args.memories || '0', 10),
    auto = args.auto === 'true' || args.auto === true;
  if (!id) {
    return jsonErrNoExit('Missing --id');
  }

  let trustRecoveryResult = null,
    vacuumResult = null;
  if (auto) {
    trustRecoveryResult = deps.trustRecovery({ session: id });
  }

  deps.sqlRun("UPDATE session_log SET ended_at = datetime('now'), memories_saved = ? WHERE id = ?", [
    memories,
    parseInt(id, 10),
  ]);

  // Always run the cheap, lock-light cleanup (DELETEs + trust decay).
  // The expensive VACUUM + FTS 'optimize' runs every Nth session id, the same
  // cadence sessionStart uses for consolidation. Session id only grows, while
  // runCompactCheap caps session_log rows, so a row count would stall (#389).
  {
    const cheapResult = deps.runCompactCheap ? deps.runCompactCheap() : null;

    if (deps.runVacuum) {
      const sid = parseInt(id, 10),
        compactInterval = getConfig().compact_every_n_sessions || 5,
        vacuumDue = sid > 0 && sid % compactInterval === 0;
      if (vacuumDue) {
        vacuumResult = deps.runVacuum();
      }
    }

    // Quiescent point: reclaim a runaway WAL (size-gated, bounded wait).
    // runVacuum already checkpoints, so skip when it just ran.
    if (!vacuumResult && deps.checkpointWal) {
      deps.checkpointWal();
    }

    {
      const result = { ok: true, sessionId: parseInt(id, 10) };
      if (trustRecoveryResult) {
        result.trustRecovery = trustRecoveryResult;
      }
      if (cheapResult) {
        result.compacted = vacuumResult
          ? {
              startedAt: cheapResult.startedAt,
              ok: cheapResult.ok && vacuumResult.ok,
              steps: { ...cheapResult.steps, ...vacuumResult.steps },
            }
          : cheapResult;
      }
      return result;
    }
  }
}

function sessionSummary(deps, args) {
  const content = args.content,
    project = args.project || null,
    sessionId = args['session-id'] || findLatestSession(project);
  if (!content) {
    return deps.jsonErrNoExit('Missing --content');
  }

  const [row] = (deps.withTransaction || withTransaction)(() => {
    // A running session names itself and keeps one row up to date; its date is that of the latest work.
    const updated = args['session-id']
      ? deps.sqlJson(
          `UPDATE observations SET content = ?, created_at = datetime('now'), updated_at = datetime('now')
           WHERE session_id = ? AND type = 'session_summary' AND title = 'Session Summary'
             AND project IS ? AND deleted_at IS NULL
           RETURNING id, created_at`,
          [content, String(sessionId), project],
        )
      : [];
    return updated.length > 0
      ? updated
      : deps.sqlJson(
          `INSERT INTO observations (session_id, type, title, content, project, scope)
           VALUES (?, ?, ?, ?, ?, ?)
           RETURNING id, created_at`,
          [String(sessionId), 'session_summary', 'Session Summary', content, project, 'project'],
        );
  });
  return { id: row.id, title: 'Session Summary', created_at: row.created_at };
}

module.exports = { findLatestSession, sessionStart, sessionEnd, sessionSummary };
