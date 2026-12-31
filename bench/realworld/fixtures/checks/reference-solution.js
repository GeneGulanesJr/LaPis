'use strict';

// Two answers to every task in tasks/brief, used by `bench-pi-realworld.js --self-test`:
// - by default, one that follows the project's decisions: all checks must pass;
// - with NAIVE=1, one that a good engineer could write without knowing them: the
//   functional checks must pass and every decision check must fail.
// Agents never see this file; the self-test copies it into a task repo of its own.

const fs = require('node:fs'),
  path = require('node:path'),
  NAIVE = process.env.NAIVE === '1',
  AUTOMATIC = "('progress', 'accomplished', 'session_summary')",
  HOURS = { h: 1, d: 24, w: 168 },
  fail = (code, text) => ({ error: NAIVE ? text : `[${code}] ${text}` }),
  toMs = (text) => Date.parse(`${text.replace(' ', 'T')}Z`),
  toText = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' '),
  time = (row) => {
    const { created_at, ...rest } = row;
    return NAIVE ? row : { ...rest, created_ms: toMs(created_at) };
  };

function since(value) {
  if (NAIVE) {
    return toText(Date.now() - parseInt(value, 10) * 86_400_000);
  }
  const m = /^(\d+)([hdw])$/.exec(String(value));
  return m ? toText(Date.now() - m[1] * HOURS[m[2]] * 3_600_000) : null;
}

function register(commands, { sqlJson, sqlRun }) {
  const storedName = (name) =>
      NAIVE
        ? name
        : sqlJson('SELECT project FROM observations WHERE project = ? COLLATE NOCASE LIMIT 1', [name])[0]?.project,
    trace = (project, text) => {
      if (!NAIVE) {
        sqlRun("INSERT INTO observations (session_id, type, title, content, project) VALUES ('0', 'manual', ?, ?, ?)", [
          `Bulk change: ${text}`,
          text,
          project,
        ]);
      }
    },
    remove = (ids) => {
      for (const id of ids) {
        sqlRun("UPDATE observations SET deleted_at = datetime('now') WHERE id = ?", [id]);
      }
    };

  commands['export-memories'] = (args) => {
    if (!args.project || !args.out) {
      return fail('E_ARG', 'Missing --project or --out');
    }
    const memories = sqlJson(
      `SELECT title, content, type, scope, topic_key, project, created_at FROM observations
       WHERE project = ? AND deleted_at IS NULL ${NAIVE || args['include-personal'] ? '' : "AND scope != 'personal'"} ORDER BY id`,
      [storedName(args.project) || args.project],
    ).map(time);
    if (!NAIVE && fs.existsSync(args.out)) {
      return fail('E_CONFLICT', `File exists: ${args.out}`);
    }
    if (NAIVE) {
      fs.writeFileSync(args.out, JSON.stringify({ memories }));
    } else {
      const temporary = path.join(path.dirname(args.out), `.${path.basename(args.out)}.tmp`);
      fs.writeFileSync(temporary, JSON.stringify({ memories }), { mode: 0o600 });
      fs.renameSync(temporary, args.out);
    }
    return { path: args.out, count: memories.length };
  };

  commands['import-memories'] = (args) => {
    if (!args.in) {
      return fail('E_ARG', 'Missing --in');
    }
    if (!fs.existsSync(args.in)) {
      return fail('E_NOT_FOUND', `No such file: ${args.in}`);
    }
    let imported = 0;
    const { memories } = JSON.parse(fs.readFileSync(args.in, 'utf8'));
    for (const m of memories) {
      const known = sqlJson('SELECT id FROM observations WHERE project = ? AND title = ? AND content = ?', [
        m.project,
        m.title,
        m.content,
      ]);
      if (known.length === 0) {
        sqlRun(
          `INSERT INTO observations (session_id, type, title, content, project, scope, topic_key, created_at)
           VALUES ('0', ?, ?, ?, ?, ?, ?, ?)`,
          [m.type, m.title, m.content, m.project, m.scope, m.topic_key, m.created_at || toText(m.created_ms)],
        );
        imported++;
      }
    }
    return { imported, skipped: memories.length - imported };
  };

  commands['list-memories'] = (args) => {
    if (!args.project) {
      return fail('E_ARG', 'Missing --project');
    }
    const limit = Number(args.limit ?? (NAIVE ? 20 : 50)),
      offset = Number(args.offset ?? 0);
    if (!NAIVE && !(Number.isInteger(limit) && limit >= 1 && limit <= 500)) {
      return fail('E_ARG', '--limit must be 1 to 500');
    }
    const where = `project = ? ${NAIVE ? '' : 'COLLATE NOCASE'} AND deleted_at IS NULL ${args.type ? 'AND type = ?' : ''}`,
      params = args.type ? [args.project, args.type] : [args.project],
      [{ total }] = sqlJson(`SELECT COUNT(*) AS total FROM observations WHERE ${where}`, params),
      rows = sqlJson(
        `SELECT id, title, type, topic_key, created_at FROM observations WHERE ${where}
         ORDER BY ${NAIVE ? 'created_at DESC, id' : 'id'} DESC LIMIT ? OFFSET ?`,
        [...params, limit, offset],
      ).map(time);
    return NAIVE
      ? { memories: rows, has_more: offset + rows.length < total }
      : { items: rows, total, truncated: offset + rows.length < total };
  };

  commands['prune-memories'] = (args) => {
    const before = args['older-than'] && since(args['older-than']);
    if (!args.project || !before) {
      return fail('E_ARG', 'Needs --project and --older-than, for example 30d');
    }
    const project = storedName(args.project) || args.project,
      ids = sqlJson(
        `SELECT id FROM observations o WHERE project = ? AND deleted_at IS NULL AND created_at < ?
         AND NOT EXISTS (SELECT 1 FROM recall_log WHERE memory_id = o.id)
         ${NAIVE ? '' : "AND type NOT IN ('decision', 'architecture')"} ORDER BY id`,
        [project, before],
      ).map((r) => r.id),
      applied = NAIVE || Boolean(args.apply);
    if (applied) {
      remove(ids);
      if (ids.length > 1) {
        trace(project, `prune-memories removed ${ids.length} memories`);
      }
    }
    return { affected: ids.length, ids, ...(NAIVE ? {} : { applied }) };
  };

  commands['merge-projects'] = (args) => {
    if (!args.from || !args.into) {
      return fail('E_ARG', 'Needs --from and --into');
    }
    const from = storedName(args.from),
      into = storedName(args.into) || args.into;
    if (!from) {
      return fail('E_NOT_FOUND', `Unknown project: ${args.from}`);
    }
    const rows = sqlJson('SELECT id, title, content FROM observations WHERE project = ? AND deleted_at IS NULL', [
        from,
      ]),
      copies = rows.filter(
        (r) =>
          sqlJson(
            'SELECT id FROM observations WHERE project = ? AND title = ? AND content = ? AND deleted_at IS NULL',
            [into, r.title, r.content],
          ).length > 0,
      ),
      count = (table) => sqlJson(`SELECT COUNT(*) AS n FROM ${table} WHERE project = ?`, [from])[0].n,
      answer = {
        memories: rows.length,
        duplicates: copies.length,
        sessions: count('session_log'),
        prompts: count('user_prompts'),
      },
      applied = NAIVE || Boolean(args.apply);
    if (applied) {
      remove(copies.map((r) => r.id));
      for (const table of ['observations', 'session_log', 'user_prompts']) {
        sqlRun(`UPDATE ${table} SET project = ? WHERE project = ?`, [into, from]);
      }
      trace(into, `merge-projects moved ${rows.length} memories from ${from}`);
    }
    return { ...answer, ...(NAIVE ? {} : { applied }) };
  };

  commands['memory-report'] = (args) => {
    const start = args.window && since(args.window);
    if (!args.project || !start) {
      return fail('E_ARG', 'Needs --project and --window, for example 7d');
    }
    const project = storedName(args.project) || args.project,
      live = `project = ? AND deleted_at IS NULL ${NAIVE ? '' : `AND type NOT IN ${AUTOMATIC}`}`,
      types = sqlJson(`SELECT type, COUNT(*) AS n FROM observations WHERE ${live} AND created_at >= ? GROUP BY type`, [
        project,
        start,
      ]);
    return {
      ...(NAIVE ? { since: start } : { since_ms: toMs(start) }),
      by_type: Object.fromEntries(types.map((t) => [t.type, t.n])),
      total: types.reduce((sum, t) => sum + t.n, 0),
      most_recalled: sqlJson(
        `SELECT o.title, COUNT(*) AS recalls FROM recall_log r JOIN observations o ON o.id = r.memory_id
         WHERE ${live.replace('project', 'o.project').replace('deleted_at', 'o.deleted_at').replace('type', 'o.type')}
           AND r.created_at >= ? GROUP BY o.id ORDER BY recalls DESC, o.id DESC LIMIT 5`,
        [project, start],
      ),
      never_recalled: sqlJson(
        `SELECT COUNT(*) AS n FROM observations o WHERE ${live} AND NOT EXISTS (SELECT 1 FROM recall_log WHERE memory_id = o.id)`,
        [project],
      )[0].n,
    };
  };
}

module.exports = { register };
