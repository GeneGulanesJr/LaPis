const { jsonOk, jsonError } = require('../errors');

function registerSession(repo) {
  return async (req, res, ctx) => {
    const { agentType, sessionId, missionId, milestoneId, unitId } = ctx.body;
    if (!sessionId || !agentType || !missionId) {
      return jsonError(res, 400, 'bad_request', 'sessionId, agentType and missionId are required');
    }
    repo.registerSession({ sessionId, agentType, missionId, milestoneId, unitId });
    jsonOk(res, { ok: true });
  };
}

function getSessionsForMilestone(repo) {
  return async (req, res, ctx) => {
    const sessions = repo.getSessionsForMilestone(ctx.params.milestoneId);
    jsonOk(res, sessions);
  };
}

module.exports = { registerSession, getSessionsForMilestone };
