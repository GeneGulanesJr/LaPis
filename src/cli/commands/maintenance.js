const sesCmd = require('../../../commands/session'),
  wsCmd = require('../../../commands/workspace'),
  cleanupCmd = require('../../../scripts/cleanup-sessions'),
  USAGE = {
    init: '',
    compact: '',
    dream: '',
    'session-start': '--project X',
    'session-end': '--id ID --memories N --auto true',
    'session-summary': '--content TEXT [--project X] [--session-id N]',
    'auto-recover': '--session ID',
    'recover-orphans': '',
    'list-projects': '',
    'list-workspaces': '',
    'create-workspace': '--name X',
    'archive-workspace': '--name X',
    'trust-recovery': '[--repo X]',
    'cleanup-sessions': '[--project X] [--dry-run] [--yes] [--keep-last N] [--include-dream] [--bypass-age-gates]',
    'prune-orphan-rows': '[--yes]',
  },
  // Rows whose parent row is gone, left by deletes made with foreign_keys off.
  ORPHANS_SQL = `SELECT c."table" AS tbl, c.rowid AS rid, f."from" AS col, f.on_delete AS action
    FROM pragma_foreign_key_check c JOIN pragma_foreign_key_list(c."table") f ON f.id = c.fkid`;

function tallyOrphans(rows) {
  const tally = {};
  for (const r of rows) {
    const key = `${r.tbl}.${r.col} (${r.action})`;
    tally[key] = (tally[key] || 0) + 1;
  }
  return tally;
}

// Applies each foreign key's own ON DELETE rule: CASCADE deletes the row, SET NULL clears the column.
// Other rules, and rows without a rowid, are left alone and reported as remaining.
function pruneOrphanRows({ getDb, withTransaction }, { yes }) {
  const db = getDb(),
    found = db.prepare(ORPHANS_SQL).all(),
    fixable = found
      .filter((r) => r.rid !== null && (r.action === 'CASCADE' || r.action === 'SET NULL'))
      .sort((a, b) => (a.action === 'CASCADE' ? 0 : 1) - (b.action === 'CASCADE' ? 0 : 1)),
    stmts = new Map();
  if (!yes) {
    return { dry_run: true, orphans: tallyOrphans(found), message: 'Dry run. Use --yes to prune.' };
  }
  withTransaction(() => {
    for (const r of fixable) {
      const key = `${r.tbl}|${r.col}|${r.action}`;
      if (!stmts.has(key)) {
        stmts.set(
          key,
          db.prepare(
            r.action === 'CASCADE'
              ? `DELETE FROM "${r.tbl}" WHERE rowid = ?`
              : `UPDATE "${r.tbl}" SET "${r.col}" = NULL WHERE rowid = ?`,
          ),
        );
      }
      stmts.get(key).run(r.rid);
    }
  });
  return { pruned: tallyOrphans(fixable), remaining: tallyOrphans(db.prepare(ORPHANS_SQL).all()) };
}

function register(commands, deps) {
  const {
    sqlJson,
    sqlRun,
    softDeleteObservation,
    _readTierConfig,
    TOOL_TIERS,
    ensureDb,
    DB_PATH,
    getEngine,
    withTransaction,
  } = deps;

  commands.init = () => {
    ensureDb();
    return { ok: true, db: DB_PATH, engine: getEngine() };
  };
  commands.compact = () => sesCmd.compact();
  commands.dream = (args) => sesCmd.dream({ sqlJson, sqlRun, softDeleteObservation }, args);
  commands['session-start'] = (args) =>
    sesCmd.sessionStart({ sqlJson, sqlRun, _readTierConfig, TOOL_TIERS, commands, softDeleteObservation }, args);
  commands['session-end'] = (args) => sesCmd.sessionEnd({ sqlJson, sqlRun, softDeleteObservation }, args);
  commands['session-summary'] = (args) => sesCmd.sessionSummary({ sqlJson, jsonErrNoExit: deps.jsonErrNoExit }, args);
  commands['auto-recover'] = (args) =>
    sesCmd.autoRecover({ sqlJson, sqlRun, jsonErrNoExit: deps.jsonErrNoExit, softDeleteObservation }, args);
  commands['recover-orphans'] = () => sesCmd.recoverOrphans({ sqlJson, sqlRun, softDeleteObservation });
  commands['trust-recovery'] = (args) => sesCmd.trustRecovery(args);
  commands['list-projects'] = () => wsCmd.listProjects(deps);
  commands['list-workspaces'] = () => wsCmd.listWorkspaces(deps);
  commands['create-workspace'] = (args) => wsCmd.createWorkspace(deps, args);
  commands['archive-workspace'] = (args) => wsCmd.archiveWorkspace(deps, args);
  commands['cleanup-sessions'] = (args) =>
    cleanupCmd.cleanupSessions(
      { sqlJson, sqlRun, withTransaction, softDeleteObservation },
      {
        keepLast: args['keep-last'] ? parseInt(args['keep-last'], 10) : 10,
        project: args.project || null,
        yes: args.yes === true,
        includeDream: args['include-dream'] === true,
        bypassAgeGates: args['bypass-age-gates'] === true,
      },
    );
  commands['prune-orphan-rows'] = (args) => pruneOrphanRows(deps, { yes: args.yes === true });
}

module.exports = { register, USAGE };
