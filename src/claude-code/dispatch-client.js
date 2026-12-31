'use strict';

/**
 * Claude Code bridge: dispatch-client (direct + daemon mode).
 *
 * The single module owning process/DB access so the lifecycle handlers stay
 * transport-agnostic and unit-testable with a fake dispatch.
 *
 * Backends (auto-selected):
 *   1. Daemon mode — when LAPIS_DAEMON_URL or the daemon lockfile points at a
 *      live `lapis serve`, POST {cmd,args} to /dispatch (~ms latency).
 *   2. Direct mode — in-process gateway.dispatch (Phase 2 fallback).
 *
 * Handlers receive `dispatch` (writes) and the read helpers below. In tests
 * both can be stubbed; nothing here touches the real DB unless invoked.
 */

const { resolveDaemonUrl, ensureDaemonRunning } = require('./daemon'),
  { resolveHttpApiKey } = require('../http/auth'),
  { CONTEXT } = require('../../constants'),
  { getKnownRepos, getKnownProjects } = require('../platform/project-db');

/**
 * Coerce an args bag into the string-only record the gateway expects.
 * Mirrors host/memory-client.ts:33-39 (skip undefined/null/'').
 */
function stringifyArgs(args) {
  const out = {};
  for (const [k, v] of Object.entries(args || {})) {
    if (v !== undefined && v !== null && v !== '') {
      out[k] = String(v);
    }
  }
  return out;
}

let _directDispatch = null;

function loadDirectDispatch() {
  if (!_directDispatch) {
    _directDispatch = require('../cli/gateway').dispatch;
  }
  return _directDispatch;
}

// A daemon that accepts the connection but never responds (wedged event
// Loop, stuck write) must not hang the calling hook until the external
// Timeout kills it. Reads fall back to direct mode; writes fail (hooks fail open).
const DAEMON_TIMEOUT_MS = 5000,
  // Read-only commands: running them twice (daemon + direct) is harmless.
  SAFE_TO_RERUN = new Set(['search', 'get', 'context', 'brief', 'coding-context', 'preflight']);

/**
 * POST to a running daemon. Injectable fetch/http for tests.
 */
async function dispatchViaDaemon(baseUrl, cmd, args, opts = {}) {
  const fetchFn = opts.fetch || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('fetch is unavailable for daemon dispatch');
  }
  // Args.project is already serialized into payload.args.project by
  // StringifyArgs; the server's mergeDispatchArgs reads it from there. A
  // Redundant top-level `project` field was never consumed and only obscured
  // The real source of truth (#229).
  {
    const payload = { cmd, args: stringifyArgs(args) },
      apiKey = resolveHttpApiKey(),
      res = await fetchFn(`${baseUrl.replace(/\/$/, '')}/dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(apiKey ? { 'x-api-key': apiKey } : {}) },
        body: JSON.stringify(payload),
        signal: opts.timeoutMs === null ? undefined : AbortSignal.timeout(opts.timeoutMs ?? DAEMON_TIMEOUT_MS),
      });
    if (!res.ok) {
      let message = `Daemon dispatch failed (${res.status})`;
      try {
        const errBody = await res.json();
        if (errBody?.error?.message) {
          message = errBody.error.message;
        }
      } catch {
        // Ignore parse errors
      }
      throw new Error(message);
    }
    return res.json();
  }
}

/**
 * Dispatch a gateway command. Uses daemon mode when available, else direct.
 * With LAPIS_HOOK_AUTODAEMON=1/true, a hook process that finds no running
 * daemon starts one (bounded wait) before falling back to direct mode, so
 * every later hook dispatches over HTTP instead of paying in-process module
 * loading and a cold SQLite open.
 */
async function dispatch(cmd, args, opts = {}) {
  const resolveUrl = opts.resolveDaemonUrl || resolveDaemonUrl;
  let daemonUrl = await resolveUrl(opts);
  if (!daemonUrl && !opts.forceDirect) {
    daemonUrl = await ensureDaemonRunning(opts);
  }
  if (daemonUrl && !opts.forceDirect) {
    try {
      return await dispatchViaDaemon(daemonUrl, cmd, args || {}, opts);
    } catch (e) {
      // A timed-out request is still queued in the daemon; only reads may also run directly (#392).
      const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
      if (opts.requireDaemon || (timedOut && !SAFE_TO_RERUN.has(cmd))) {
        throw e;
      }
      process.stderr.write(
        `claude-code: daemon dispatch failed, falling back to direct mode: ${e instanceof Error ? e.message : String(e)}\n`,
      );
    }
  }
  {
    const directFn = opts.directDispatch || loadDirectDispatch();
    return directFn(cmd, stringifyArgs(args));
  }
}

/**
 * DB-derived count of observations saved under a session. Used by session-end
 * instead of the fragile in-process counter (issue #207). Best-effort: returns
 * 0 if the DB/session can't be read.
 */
function countSessionMemories(sessionId) {
  if (sessionId === undefined || sessionId === null || sessionId === '') {
    return 0;
  }
  try {
    const { getDb } = require('../../db'),
      // The session's own logs (summary, checkpoints) are no saved memories.
      logs = CONTEXT.EXCLUDED_TYPES,
      row = getDb()
        .prepare(
          `SELECT COUNT(*) AS n FROM observations WHERE session_id = ? AND type NOT IN (${logs.map(() => '?').join(', ')})`,
        )
        // The column is TEXT, and better-sqlite3 binds the number 7 as 7.0, which never equals '7'.
        .get(String(sessionId), ...logs);
    return Number(row?.n) || 0;
  } catch {
    return 0;
  }
}

module.exports = {
  dispatch,
  dispatchViaDaemon,
  countSessionMemories,
  getKnownRepos,
  getKnownProjects,
  stringifyArgs,
  loadDirectDispatch,
};
