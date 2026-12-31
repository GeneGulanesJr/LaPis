const obsService = require('../src/memory-domain/observations'),
  obsDA = require('../data-access/observations'),
  dedupService = require('../src/memory-domain/dedupe'),
  sessionsService = require('../src/memory-domain/sessions'),
  { parseExpiresIn } = require('../src/memory-domain/ttl'),
  { decisionVerifyDuplicates, dedupeDecisionEnabled } = require('../src/memory-domain/dedupe-decision');

function getMemoryRepository(deps) {
  if (deps.memoryRepository) {
    return deps.memoryRepository;
  }
  return {
    insertObservation: (params) => obsDA.insertObservation(deps, params),
    insertObservationRelation: (params) => obsDA.insertObservationRelation(deps, params),
    softDeleteObservation: (id) => obsDA.softDeleteObservation(deps, id),
    hardDeleteObservation: (id) => obsDA.hardDeleteObservation(deps, id),
    getObservation: (id) => obsDA.getObservation(deps, id),
    getSymbolLinksForMemory: (memoryId) => obsDA.getSymbolLinksForMemory(deps, memoryId),
    getRecallCountForMemory: (memoryId) => obsDA.getRecallCountForMemory(deps, memoryId),
    getObservationVersions: (id) => obsDA.getObservationVersions(deps, id),
    getObservationRelations: (id) => obsDA.getObservationRelations(deps, id),
    updateObservation: (params) => obsDA.updateObservation(deps, params),
    getTimeline: (params) => obsDA.getTimeline(deps, params),
    insertUserPrompt: (params) => obsDA.insertUserPrompt(deps, params),
    insertCapturePassiveObservation: (params) => obsDA.insertCapturePassiveObservation(deps, params),
    getObservationStats: () => obsDA.getObservationStats(deps),
  };
}

// Slice D (judgment): Advisory semantic verification of duplicate warnings.
// Opt-in only (dedupeDecisionEnabled); READ-ONLY — enriches the potential_duplicate
// Payload with `decisionVerified` probabilities. Any failure or disabled state
// Degrades to today's payload untouched. The gateway dispatch awaits, so an
// Async wrapper is safe.
async function save(deps, args) {
  const memoryRepository = getMemoryRepository(deps),
    result = obsService.save(
      {
        ...deps,
        insertObservation: (params) => memoryRepository.insertObservation(params),
        insertObservationRelation: (params) => memoryRepository.insertObservationRelation(params),
        softDeleteObservation: (id) => memoryRepository.softDeleteObservation(id),
        checkDuplicate: (title, type, project, topicKey) =>
          dedupService.checkDuplicate({ sqlJson: deps.sqlJson }, title, type, project, topicKey),
        findLatestSession: sessionsService.findLatestSession,
      },
      args,
    );
  try {
    if (
      result &&
      result.status === 'potential_duplicate' &&
      Array.isArray(result.matches) &&
      result.matches.length > 0 &&
      dedupeDecisionEnabled()
    ) {
      const res = await decisionVerifyDuplicates({ sqlJson: deps.sqlJson }, result.matches, {
        incomingTitle: args.title,
        incomingContent: args.content,
      });
      if (!res.unavailable && res.verified.length > 0) {
        result.decisionVerified = res.verified;
      }
    }
  } catch {
    // Advisory: judgment must never break the save path.
  }
  return result;
}

// How much of an edit's old and new value memory-get shows; --full-history true gives all of it.
const VERSION_VALUE_CHARS = 200;

// Same guard Pi's memory-get applies: a project-scoped memory of another project
// Needs allow-cross-project. Callers that pass no --current-project are unguarded.
function crossProjectBlock(args, obs) {
  const current = args['current-project'],
    allow = args['allow-cross-project'] === 'true' || args['allow-cross-project'] === true;
  if (!current || allow || !obs || obs.scope !== 'project' || !obs.project || obs.project === current) {
    return null;
  }
  return {
    error:
      `Memory #${obs.id} belongs to project "${obs.project}", not current project "${current}". ` +
      'Search current project memory first, or retry with allow_cross_project=true if this cross-project memory is intentional.',
    id: obs.id,
    title: obs.title,
    type: obs.type,
    scope: obs.scope,
    project: obs.project,
    current_project: current,
  };
}

/** One memory by --id, or several (`--id 1,2,3`) as { memories, errors }. */
function get(deps, args) {
  const ids = [
    ...new Set(
      String(args.id ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ];
  if (ids.length === 0) {
    return deps.jsonErrNoExit('Missing --id');
  }
  if (ids.length === 1) {
    return getOne(deps, args, ids[0]);
  }
  const memories = [],
    errors = [];
  for (const id of ids) {
    const obs = getOne(deps, args, id);
    if (obs.error) {
      errors.push({ id: Number(id), error: obs.error });
    } else {
      memories.push(obs);
    }
  }
  return { memories, ...(errors.length > 0 ? { errors } : {}) };
}

function getOne(deps, args, id) {
  const memoryRepository = getMemoryRepository(deps),
    [obs] = memoryRepository.getObservation(id);
  if (!obs) {
    return { error: 'Observation not found' };
  }
  const blocked = crossProjectBlock(args, obs);
  if (blocked) {
    return blocked;
  }
  // A fetch in a session means the memory was used — Dream keeps memories with a useful recall.
  if (args['session-id']) {
    obsDA.insertRecallLog(deps, [{ memoryId: obs.id, sessionId: Number(args['session-id']), query: null }]);
  }

  const links = memoryRepository.getSymbolLinksForMemory(id),
    versions = memoryRepository.getObservationVersions ? memoryRepository.getObservationVersions(id) : [],
    // Every edit stores the old and the new text in full: up to 20 times the memory itself.
    short = (text) =>
      args['full-history'] !== 'true' && text?.length > VERSION_VALUE_CHARS
        ? `${text.slice(0, VERSION_VALUE_CHARS)}…`
        : text;
  if (links.length > 0) {
    obs.symbols = links;
  }
  obs.recall_count = memoryRepository.getRecallCountForMemory(id)[0].cnt;
  obs.versions = versions.map((v) => ({ ...v, old_value: short(v.old_value), new_value: short(v.new_value) }));
  obs.relations = memoryRepository.getObservationRelations ? memoryRepository.getObservationRelations(id) : [];
  return obs;
}

function update(deps, args) {
  const { jsonErrNoExit } = deps,
    id = args.id,
    memoryRepository = id ? getMemoryRepository(deps) : undefined;
  if (!id) {
    return jsonErrNoExit('Missing --id');
  }
  if (args['current-project']) {
    const blocked = crossProjectBlock(args, memoryRepository.getObservation(id)[0]);
    if (blocked) {
      return blocked;
    }
  }

  let expiresAt,
    clearExpiry = false;
  if (args['clear-expiry'] === 'true' || args['clear-expiry'] === true) {
    clearExpiry = true;
  } else if (args['expires-in']) {
    expiresAt = parseExpiresIn(args['expires-in']);
    if (expiresAt === null) {
      return jsonErrNoExit(
        `Invalid --expires-in value: ${args['expires-in']}. Use formats like "7d", "2w", "1m", "12h".`,
      );
    }
  } else if (args['expires-at']) {
    expiresAt = String(args['expires-at']);
  }

  {
    const result = memoryRepository.updateObservation({
      id,
      title: args.title,
      content: args.content,
      type: args.type,
      project: args.project,
      scope: args.scope,
      topicKey: args['topic-key'],
      expiresAt,
      clearExpiry,
    });
    if (result === null) {
      return jsonErrNoExit('Nothing to update');
    }
    return result.length > 0 ? result[0] : { error: 'Observation not found' };
  }
}

function del(deps, args) {
  const id = args.id,
    hard = args.hard === 'true' || args.hard === true,
    memoryRepository = id ? getMemoryRepository(deps) : undefined,
    existing = id ? memoryRepository.getObservation(id) : undefined;
  if (!id) {
    return deps.jsonErrNoExit('Missing --id');
  }
  if (!existing || existing.length === 0) {
    return deps.jsonErrNoExit('Observation not found');
  }
  const blocked = crossProjectBlock(args, existing[0]);
  if (blocked) {
    return blocked;
  }
  if (hard) {
    memoryRepository.hardDeleteObservation(id);
    return { ok: true, hardDeleted: true };
  }
  memoryRepository.softDeleteObservation(id);
  return { ok: true, hardDeleted: false };
}

function timeline(deps, args) {
  const id = parseInt(args.id),
    before = parseInt(args.before || '5', 10),
    after = parseInt(args.after || '5', 10);
  if (isNaN(id)) {
    return deps.jsonErrNoExit('Missing --id');
  }
  const memoryRepository = getMemoryRepository(deps);
  return memoryRepository.getTimeline({ id, before, after });
}

function suggestTopicKey(args) {
  return obsService.suggestTopicKey(args);
}

function savePrompt(deps, args) {
  const { jsonErrNoExit } = deps,
    content = args.content,
    project = args.project || null,
    sessionId = args['session-id'] || sessionsService.findLatestSession(project),
    memoryRepository = content ? getMemoryRepository(deps) : undefined,
    rows = content ? memoryRepository.insertUserPrompt({ sessionId, content, project }) : undefined;
  if (!content) {
    return jsonErrNoExit('Missing --content');
  }
  return { id: rows[0].id, created_at: rows[0].created_at };
}

function capturePassive(deps, args) {
  const memoryRepository = getMemoryRepository(deps);
  if (!args.project) {
    // Same short project key every other write path uses, so the learnings show up in project-scoped search.
    const { resolveProjectKey } = require('../src/hooks-engine/project'),
      { getKnownRepos, getKnownProjects } = require('../src/platform/project-db');
    args = { ...args, project: resolveProjectKey(process.cwd(), getKnownRepos(), getKnownProjects()) };
  }
  return obsService.capturePassive(
    {
      ...deps,
      insertCapturePassiveObservation: (params) => memoryRepository.insertCapturePassiveObservation(params),
      findLatestSession: sessionsService.findLatestSession,
    },
    args,
  );
}

function getStats(deps) {
  const memoryRepository = getMemoryRepository(deps);
  return memoryRepository.getObservationStats();
}

function logNegativeRecall(deps, args) {
  let entries;
  try {
    entries = JSON.parse(args.entries || '[]');
  } catch {
    return { error: 'Invalid --entries JSON' };
  }
  if (!entries.length) {
    return { logged: 0 };
  }
  obsDA.insertRecallLog(
    deps,
    entries.map((e) => ({
      memoryId: e.memoryId,
      sessionId: e.sessionId,
      query: e.query,
      wasUseful: false,
    })),
  );
  return { logged: entries.length };
}

module.exports = {
  save,
  get,
  update,
  del,
  timeline,
  suggestTopicKey,
  savePrompt,
  capturePassive,
  getStats,
  logNegativeRecall,
};
