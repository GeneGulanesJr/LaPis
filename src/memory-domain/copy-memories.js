const COLUMNS = ['type', 'title', 'content', 'project', 'scope', 'topic_key', 'expires_at', 'created_at', 'updated_at'];

/**
 * Copy the memories of another LaPis database into this one, with their dates. Those that are here already are left
 * out, also when they were deleted here since: they must not come back.
 *
 * @param {object} db    db.js
 * @param {string} file  the other database, which is only read
 * @param {{ dryRun?: boolean }} [opts]
 * @returns {number} how many memories were copied, or would be
 */
function copyMemories(db, file, { dryRun = false } = {}) {
  const missing = db
    .queryFile(
      file,
      `SELECT ${COLUMNS.join(', ')} FROM observations
       WHERE deleted_at IS NULL AND (expires_at IS NULL OR expires_at > datetime('now')) ORDER BY id`,
    )
    .filter(
      (m) =>
        db.sqlJson('SELECT 1 FROM observations WHERE title = ? AND content = ? AND project IS ? LIMIT 1', [
          m.title,
          m.content,
          m.project,
        ]).length === 0,
    );
  if (!dryRun) {
    // The sessions stay behind, so the copies get no session number: here it would mean another session.
    const insert = `INSERT INTO observations (session_id, ${COLUMNS.join(', ')}) VALUES ('copied'${', ?'.repeat(COLUMNS.length)})`;
    db.withTransaction(() => {
      for (const m of missing) {
        db.sqlRun(
          insert,
          COLUMNS.map((column) => m[column]),
        );
      }
    });
  }
  return missing.length;
}

module.exports = { copyMemories };
