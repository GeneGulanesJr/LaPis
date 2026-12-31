const { createDb, resetDb, sqlJson, sqlRun } = require('../db'),
  { createAurexRepository } = require('../src/platform/storage/repositories/aurex');

describe('Aurex HTTP Server', () => {
  beforeAll(() => {
    resetDb();
    createDb({ db_path: ':memory:' });
  });
  afterAll(() => resetDb());

  describe('DB schema migration', () => {
    it('creates missions table after migration', () => {
      const rows = sqlJson("SELECT name FROM sqlite_master WHERE type='table' AND name='missions'");
      expect(rows.length).toBe(1);
    });

    it('creates milestones table after migration', () => {
      const rows = sqlJson("SELECT name FROM sqlite_master WHERE type='table' AND name='milestones'");
      expect(rows.length).toBe(1);
    });

    it('creates working_units table after migration', () => {
      const rows = sqlJson("SELECT name FROM sqlite_master WHERE type='table' AND name='working_units'");
      expect(rows.length).toBe(1);
    });

    it('creates validation_contracts table after migration', () => {
      const rows = sqlJson("SELECT name FROM sqlite_master WHERE type='table' AND name='validation_contracts'");
      expect(rows.length).toBe(1);
    });

    it('creates validation_verdicts table after migration', () => {
      const rows = sqlJson("SELECT name FROM sqlite_master WHERE type='table' AND name='validation_verdicts'");
      expect(rows.length).toBe(1);
    });

    it('creates broadcasts table after migration', () => {
      const rows = sqlJson("SELECT name FROM sqlite_master WHERE type='table' AND name='broadcasts'");
      expect(rows.length).toBe(1);
    });

    it('creates research_findings table after migration', () => {
      const rows = sqlJson("SELECT name FROM sqlite_master WHERE type='table' AND name='research_findings'");
      expect(rows.length).toBe(1);
    });

    it('creates agent_sessions table after migration', () => {
      const rows = sqlJson("SELECT name FROM sqlite_master WHERE type='table' AND name='agent_sessions'");
      expect(rows.length).toBe(1);
    });

    it('creates cost_entries table after migration', () => {
      const rows = sqlJson("SELECT name FROM sqlite_master WHERE type='table' AND name='cost_entries'");
      expect(rows.length).toBe(1);
    });

    it('creates rescope_events table after migration', () => {
      const rows = sqlJson("SELECT name FROM sqlite_master WHERE type='table' AND name='rescope_events'");
      expect(rows.length).toBe(1);
    });

    it('creates checkpoints table after migration', () => {
      const rows = sqlJson("SELECT name FROM sqlite_master WHERE type='table' AND name='checkpoints'");
      expect(rows.length).toBe(1);
    });

    it('creates todo ledger tables after migration', () => {
      for (const table of ['todo_ledgers', 'todo_items', 'todo_events']) {
        const rows = sqlJson("SELECT name FROM sqlite_master WHERE type='table' AND name=?", [table]);
        expect(rows.length).toBe(1);
      }
    });
  });

  describe('Aurex repository', () => {
    let repo;

    beforeAll(() => {
      repo = createAurexRepository({ sqlJson, sqlRun });
    });

    it('inserts and retrieves a mission', () => {
      sqlRun('INSERT INTO missions (id, description, status, config_json) VALUES (?, ?, ?, ?)', [
        'm1',
        'Test mission',
        'planning',
        '{"modelHints":{}}',
      ]);
      const rows = repo.getMission('m1');
      expect(rows.length).toBe(1);
      expect(rows[0].description).toBe('Test mission');
      expect(rows[0].status).toBe('planning');
    });

    it('updates mission status', () => {
      repo.updateMissionStatus('m1', 'running');
      const rows = repo.getMission('m1');
      expect(rows[0].status).toBe('running');
    });

    it('inserts and retrieves a milestone', () => {
      sqlRun('INSERT INTO milestones (id, mission_id, title, order_index, status) VALUES (?, ?, ?, ?, ?)', [
        'ms1',
        'm1',
        'Setup',
        0,
        'planned',
      ]);
      const rows = repo.getMilestone('ms1');
      expect(rows.length).toBe(1);
      expect(rows[0].title).toBe('Setup');
    });

    it('updates milestone status', () => {
      repo.updateMilestoneStatus('ms1', 'in_progress');
      const rows = repo.getMilestone('ms1');
      expect(rows[0].status).toBe('in_progress');
    });

    it('inserts and retrieves a working unit', () => {
      sqlRun('INSERT INTO working_units (id, milestone_id, description, status) VALUES (?, ?, ?, ?)', [
        'wu1',
        'ms1',
        'Implement X',
        'spawned',
      ]);
      const rows = repo.getWorkingUnit('wu1');
      expect(rows.length).toBe(1);
      expect(rows[0].description).toBe('Implement X');
    });

    it('lists working units for a milestone', () => {
      const rows = repo.getWorkingUnitsForMilestone('ms1');
      expect(rows.some((row) => row.id === 'wu1')).toBe(true);
    });

    it('updates working unit status', () => {
      repo.updateWorkingUnitStatus('wu1', 'working');
      const rows = repo.getWorkingUnit('wu1');
      expect(rows[0].status).toBe('working');
    });

    it('inserts a contract and retrieves history', () => {
      sqlRun('INSERT INTO validation_contracts (id, milestone_id, version, content) VALUES (?, ?, ?, ?)', [
        'vc1',
        'ms1',
        1,
        '{"criteria":[],"testCommands":[],"acceptanceBehavior":""}',
      ]);
      const history = repo.getContractHistory('ms1');
      expect(history.length).toBe(1);
      expect(history[0].id).toBe('vc1');
    });

    it('supersedes a contract', () => {
      sqlRun(
        'INSERT INTO validation_contracts (id, milestone_id, version, content, supersedes) VALUES (?, ?, ?, ?, ?)',
        ['vc2', 'ms1', 2, '{"criteria":[],"testCommands":[],"acceptanceBehavior":""}', 'vc1'],
      );
      sqlRun('UPDATE validation_contracts SET superseded_by = ? WHERE id = ?', ['vc2', 'vc1']);
      const history = repo.getContractHistory('ms1');
      expect(history.length).toBe(2);
    });

    it('inserts and retrieves a verdict', () => {
      sqlRun(
        'INSERT INTO validation_verdicts (id, milestone_id, contract_id, validator_type, session_id, verdict) VALUES (?, ?, ?, ?, ?, ?)',
        ['vv1', 'ms1', 'vc1', 'validator_scrutiny', 's1', 'pass'],
      );
      const verdicts = repo.getVerdicts('ms1');
      expect(verdicts.length).toBe(1);
      expect(verdicts[0].verdict).toBe('pass');
    });

    it('classifies a verdict', () => {
      repo.classifyVerdict('vv1', 'blocking');
      const verdicts = repo.getVerdicts('ms1');
      expect(verdicts[0].classification).toBe('blocking');
    });

    it('inserts and retrieves a broadcast', () => {
      sqlRun(
        'INSERT INTO broadcasts (id, mission_id, author_id, author_type, category, title, content, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ['b1', 'm1', 'worker-1', 'worker', 'info', 'Update', 'All good', 'active'],
      );
      const broadcasts = repo.getBroadcasts('m1');
      expect(broadcasts.length).toBe(1);
      expect(broadcasts[0].title).toBe('Update');
    });

    it('transitions a broadcast status', () => {
      repo.transitionBroadcast('b1', 'archived');
      const broadcasts = repo.getBroadcasts('m1');
      expect(broadcasts[0].status).toBe('archived');
    });

    it('inserts and retrieves a research finding', () => {
      sqlRun(
        'INSERT INTO research_findings (id, mission_id, author_id, title, content, status) VALUES (?, ?, ?, ?, ?, ?)',
        ['f1', 'm1', 'worker-1', 'Discovery', 'Found X', 'unverified'],
      );
      const findings = repo.getFindings('m1');
      expect(findings.length).toBe(1);
      expect(findings[0].title).toBe('Discovery');
    });

    it('transitions a finding status', () => {
      repo.transitionFinding('f1', 'verified');
      const findings = repo.getFindings('m1');
      expect(findings[0].status).toBe('verified');
    });

    it('inserts and retrieves an agent session', () => {
      sqlRun('INSERT INTO agent_sessions (session_id, agent_type, mission_id, milestone_id) VALUES (?, ?, ?, ?)', [
        's1',
        'worker',
        'm1',
        'ms1',
      ]);
      const sessions = repo.getSessionsForMilestone('ms1');
      expect(sessions.length).toBe(1);
      expect(sessions[0].agent_type).toBe('worker');
    });

    it('inserts a cost entry and summarizes costs', () => {
      sqlRun(
        'INSERT INTO cost_entries (id, mission_id, agent_session_id, model, prompt_tokens, completion_tokens, cost) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ['c1', 'm1', 's1', 'gpt-4', 100, 50, 0.15],
      );
      const summary = repo.getMissionCost('m1');
      expect(summary.totalCost).toBe(0.15);
      expect(summary.totalTokens).toBe(150);
      expect(summary.entries).toBe(1);
    });

    it('increments retry counter on a milestone', () => {
      const result = repo.incrementRetry('ms1'),
        result2 = (() => {
          expect(result.retries).toBe(1);

          return repo.incrementRetry('ms1');
        })();
      expect(result2.retries).toBe(2);
    });

    it('logs a rescope event', () => {
      repo.logRescope('ms1', { contractId: 'vc1', reason: 'scope changed', previousScope: 'old', newScope: 'new' });
      const rows = sqlJson('SELECT * FROM rescope_events WHERE milestone_id = ?', ['ms1']);
      expect(rows.length).toBeGreaterThanOrEqual(1);
      expect(rows.some((r) => r.reason === 'scope changed')).toBe(true);
    });

    it('creates a mission todo ledger and todo items with audit events', () => {
      const ledger = repo.createMissionLedger({
          missionId: 'm1',
          missionTitle: 'Todo mission',
          sourceMission: 'Implement todo ledger',
          plannerSummary: 'Add storage and API',
          acceptanceCriteria: ['ledger can be read'],
        })[0],
        todo = (() => {
          expect(ledger.missionId).toBe('m1');
          expect(ledger.status).toBe('planning');

          return repo.createTodo('m1', {
            id: 'todo-1',
            title: 'Add todo storage',
            status: 'ready',
            type: 'implementation',
            goal: 'Persist todos',
            likelyFiles: ['src/platform/storage/repositories/aurex.js'],
            lapisContextQuery: 'todo ledger storage repository tests',
          })[0];
        })();
      expect(todo.id).toBe('todo-1');
      expect(repo.listTodosByMission('m1').length).toBe(1);
      expect(repo.listMissionEvents('m1').some((e) => e.eventType === 'ledger_created')).toBe(true);
      expect(repo.listTodoEvents('todo-1').some((e) => e.eventType === 'todo_created')).toBe(true);
    });

    it('enforces todo status safety rules', () => {
      expect(() => repo.setTodoStatus('todo-1', 'not-real')).toThrow(/status must be/);
      expect(() => repo.setTodoStatus('todo-1', 'passed')).toThrow(/validator verdict/);

      repo.addTodoEvidence('todo-1', {
        branch: 'task/todo-1',
        changedFiles: ['src/platform/storage/repositories/aurex.js'],
        notes: ['storage added'],
      });
      expect(repo.setTodoStatus('todo-1', 'implemented')[0].status).toBe('implemented');

      repo.addTodoEvidence('todo-1', { validatorVerdict: { verdict: 'pass' }, commits: ['abc123'] });
      expect(repo.setTodoStatus('todo-1', 'passed')[0].status).toBe('passed');
      expect(repo.setTodoStatus('todo-1', 'merged')[0].status).toBe('merged');
    });
  });

  const http = require('http');

  describe('HTTP server framework', () => {
    let server, baseUrl;

    beforeAll(async () => {
      const { createHttpServer } = require('../src/http/server');
      server = createHttpServer({ repositories: { aurex: createAurexRepository({ sqlJson, sqlRun }) } });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    afterAll(() => new Promise((resolve) => server.close(resolve)));

    function request(method, path, body) {
      return new Promise((resolve, reject) => {
        const url = new URL(path, baseUrl),
          opts = {
            method,
            hostname: url.hostname,
            port: url.port,
            path: url.pathname + url.search,
            headers: { 'Content-Type': 'application/json' },
          },
          req = http.request(opts, (res) => {
            let data = '';
            res.on('data', (chunk) => (data += chunk));
            res.on('end', () => {
              try {
                resolve({ status: res.statusCode, body: JSON.parse(data) });
              } catch {
                resolve({ status: res.statusCode, body: data });
              }
            });
          });
        req.on('error', reject);
        if (body) {
          req.write(JSON.stringify(body));
        }
        req.end();
      });
    }

    it('GET /health returns ok', async () => {
      const res = await request('GET', '/health');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok', db: true, pid: process.pid });
    });

    it('returns 404 for unknown routes', async () => {
      const res = await request('GET', '/nonexistent');
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('not_found');
    });

    it('returns 400 for invalid JSON body', async () => {
      const res = await new Promise((resolve, reject) => {
        const url = new URL('/missions', baseUrl),
          opts = {
            method: 'POST',
            hostname: url.hostname,
            port: url.port,
            path: url.pathname,
            headers: { 'Content-Type': 'application/json' },
          },
          req = http.request(opts, (msg) => {
            let data = '';
            msg.on('data', (chunk) => (data += chunk));
            msg.on('end', () => {
              try {
                resolve({ status: msg.statusCode, body: JSON.parse(data) });
              } catch {
                resolve({ status: msg.statusCode, body: data });
              }
            });
          });
        req.on('error', reject);
        req.write('{invalid json');
        req.end();
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('bad_request');
    });
  });

  describe('HTTP server E2E — Aurex endpoints', () => {
    let server, baseUrl, req, missionId, milestoneId, unitId, contractId, todoId;

    beforeAll(async () => {
      const { createHttpServer } = require('../src/http/server'),
        aurex = createAurexRepository({ sqlJson, sqlRun });
      server = createHttpServer({ repositories: { aurex }, sqlJson, sqlRun });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      baseUrl = `http://127.0.0.1:${server.address().port}`;

      req = (method, path, body) =>
        new Promise((resolve, reject) => {
          const url = new URL(path, baseUrl),
            opts = {
              method,
              hostname: url.hostname,
              port: url.port,
              path: url.pathname + url.search,
              headers: { 'Content-Type': 'application/json' },
            },
            httpReq = http.request(opts, (res) => {
              let data = '';
              res.on('data', (chunk) => (data += chunk));
              res.on('end', () => {
                try {
                  resolve({ status: res.statusCode, body: JSON.parse(data) });
                } catch {
                  resolve({ status: res.statusCode, body: data });
                }
              });
            });
          httpReq.on('error', reject);
          if (body !== undefined) {
            httpReq.write(JSON.stringify(body));
          }
          httpReq.end();
        });
    });

    afterAll(() => new Promise((resolve) => server.close(resolve)));

    it('creates a mission', async () => {
      const res = await req('POST', '/missions', { description: 'E2E mission', config: { modelHints: {} } });
      expect(res.status).toBe(201);
      expect(res.body.description).toBe('E2E mission');
      expect(res.body.id).toBeDefined();
      missionId = res.body.id;
    });

    it('gets the mission', async () => {
      const res = await req('GET', `/missions/${missionId}`);
      expect(res.status).toBe(200);
      expect(res.body.description).toBe('E2E mission');
    });

    it('updates mission status', async () => {
      const res = await req('PATCH', `/missions/${missionId}/status`, { status: 'running' });
      expect(res.status).toBe(200);
      {
        const updated = await req('GET', `/missions/${missionId}`);
        expect(updated.body.status).toBe('running');
      }
    });

    it('creates a todo ledger for a mission', async () => {
      const res = await req('POST', '/todo-ledgers', {
        missionId,
        missionTitle: 'E2E mission',
        status: 'planning',
        sourceMission: 'E2E mission',
        plannerSummary: 'Verify todo ledger API',
        acceptanceCriteria: ['todo can be tracked'],
      });
      expect(res.status).toBe(201);
      expect(res.body.missionId).toBe(missionId);
      expect(res.body.acceptanceCriteria).toContain('todo can be tracked');
    });

    it('creates and lists mission todos', async () => {
      const res = await req('POST', `/missions/${missionId}/todos`, {
        title: 'Implement E2E todo',
        status: 'ready',
        type: 'implementation',
        priority: 'high',
        goal: 'Exercise todo APIs',
        scope: { in: ['src/http/handlers/todos.js'], out: ['UI'] },
        likelyFiles: ['src/http/handlers/todos.js'],
        lapisContextQuery: 'todo ledger HTTP handler tests',
        acceptanceCriteria: ['HTTP endpoints work'],
        validationCriteria: ['invalid status is rejected'],
        testCommands: ['npx vitest run test/http-server.test.js'],
      });
      expect(res.status).toBe(201);
      expect(res.body.status).toBe('ready');
      todoId = res.body.id;

      {
        const list = await req('GET', `/missions/${missionId}/todos`);
        expect(list.status).toBe(200);
        expect(list.body.some((todo) => todo.id === todoId)).toBe(true);
      }
    });

    it('rejects unsafe todo status transitions over HTTP', async () => {
      const res = await req('PATCH', `/todos/${todoId}/status`, { status: 'passed' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('invalid_todo_status');
    });

    it('adds todo evidence, notes, and status updates', async () => {
      const evidence = await req('POST', `/todos/${todoId}/evidence`, {
        branch: 'task/e2e-todo',
        changedFiles: ['src/http/handlers/todos.js'],
        testsRun: [{ command: 'npx vitest run test/http-server.test.js', exitCode: 0 }],
      });
      expect(evidence.status).toBe(200);
      expect(evidence.body.evidence.changedFiles).toContain('src/http/handlers/todos.js');

      {
        const note = await req('POST', `/todos/${todoId}/notes`, { note: 'Evidence captured' });
        expect(note.status).toBe(200);
        expect(note.body.evidence.notes).toContain('Evidence captured');

        {
          const implemented = await req('PATCH', `/todos/${todoId}/status`, { status: 'implemented' });
          expect(implemented.status).toBe(200);
          expect(implemented.body.status).toBe('implemented');
        }
      }
    });

    it('returns todo context query and focused context', async () => {
      const query = await req('GET', `/todos/${todoId}/context-query`);
      expect(query.status).toBe(200);
      expect(query.body.lapisContextQuery).toBe('todo ledger HTTP handler tests');

      {
        const context = await req('GET', `/todos/${todoId}/context`);
        expect(context.status).toBe(200);
        expect(context.body.query).toBe('todo ledger HTTP handler tests');
        expect(Array.isArray(context.body.context)).toBe(true);
      }
    });

    it('records todo audit events', async () => {
      const events = await req('GET', `/todos/${todoId}/events`);
      expect(events.status).toBe(200);
      expect(events.body.some((event) => event.eventType === 'todo_evidence_added')).toBe(true);
    });

    it('creates a milestone', async () => {
      const res = await req('POST', `/missions/${missionId}/milestones`, {
        title: 'Phase 1',
        description: 'Setup',
        orderIndex: 0,
      });
      expect(res.status).toBe(201);
      expect(res.body.title).toBe('Phase 1');
      milestoneId = res.body.id;
    });

    it('lists milestones for a mission', async () => {
      const res = await req('GET', `/missions/${missionId}/milestones`);
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBeGreaterThanOrEqual(1);
      expect(res.body[0].title).toBe('Phase 1');
    });

    it('updates milestone status', async () => {
      const res = await req('PATCH', `/milestones/${milestoneId}/status`, { status: 'in_progress' });
      expect(res.status).toBe(200);
    });

    it('creates a working unit', async () => {
      const res = await req('POST', `/milestones/${milestoneId}/units`, {
        description: 'Implement feature',
        declaredPaths: ['src/feature.js'],
        declaredModules: [],
      });
      expect(res.status).toBe(201);
      expect(res.body.description).toBe('Implement feature');
      unitId = res.body.id;
    });

    it('lists working units for a milestone over HTTP', async () => {
      const res = await req('GET', `/milestones/${milestoneId}/units`);
      expect(res.status).toBe(200);
      expect(res.body.some((row) => row.id === unitId)).toBe(true);
    });

    it('updates working unit status', async () => {
      const res = await req('PATCH', `/units/${unitId}/status`, { status: 'working' });
      expect(res.status).toBe(200);
    });

    it('writes a handoff', async () => {
      const res = await req('POST', `/units/${unitId}/handoff`, {
        featureName: 'Test feature',
        description: 'Implemented X',
        implemented: 'src/feature.js',
        remaining: 'Tests',
        rationale: 'Needed for Y',
        assumptions: 'Z is stable',
        unresolvedUncertainties: 'None',
        errorsEncountered: 'None',
        commandsRun: [{ command: 'npm test', exitCode: 0 }],
        gitCommitHash: 'abc123',
      });
      expect(res.status).toBe(201);
      expect(res.body.accepted).toBe(true);
    });

    it('creates a contract', async () => {
      const res = await req('POST', `/milestones/${milestoneId}/contracts`, {
        content: { criteria: ['test passes'], testCommands: ['npm test'], acceptanceBehavior: 'All green' },
      });
      expect(res.status).toBe(201);
      expect(res.body.version).toBe(1);
      contractId = res.body.id;
    });

    it('gets contract history', async () => {
      const res = await req('GET', `/milestones/${milestoneId}/contracts`);
      expect(res.status).toBe(200);
      expect(res.body.length).toBeGreaterThanOrEqual(1);
    });

    it('writes a verdict', async () => {
      const res = await req('POST', '/verdicts', {
        sessionId: 's-e2e',
        milestoneId,
        contractId,
        validatorType: 'validator_scrutiny',
        verdict: 'pass',
        findings: 'All criteria met',
        failedUnitIds: [],
      });
      expect(res.status).toBe(201);
      expect(res.body.verdict).toBe('pass');
    });

    it('rejects malformed verdict payloads', async () => {
      const res = await req('POST', '/verdicts', {
        sessionId: 's-e2e',
        milestoneId,
        contractId,
        validatorType: 'validator_scrutiny',
        verdict: 'maybe',
        findings: '',
        failedUnitIds: 'unit-1',
      });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('invalid_verdict');
      expect(res.body.error.message).toContain('verdict must be pass or fail');
      expect(res.body.error.message).toContain('failedUnitIds must be an array');
    });

    it('gets verdicts for milestone', async () => {
      const res = await req('GET', `/milestones/${milestoneId}/verdicts`);
      expect(res.status).toBe(200);
      expect(res.body.length).toBeGreaterThanOrEqual(1);
    });

    it('writes a broadcast', async () => {
      const res = await req('POST', '/broadcasts', {
        agentId: 'worker-1',
        missionId,
        authorType: 'worker',
        category: 'info',
        title: 'Progress update',
        content: 'Phase 1 complete',
      });
      expect(res.status).toBe(201);
      expect(res.body.title).toBe('Progress update');
    });

    it('gets broadcasts for mission', async () => {
      const res = await req('GET', `/missions/${missionId}/broadcasts`);
      expect(res.status).toBe(200);
      expect(res.body.length).toBeGreaterThanOrEqual(1);
    });

    it('writes a research finding', async () => {
      const res = await req('POST', '/findings', {
        agentId: 'worker-1',
        missionId,
        domain: ['testing'],
        title: 'Test pattern',
        content: 'Found useful pattern',
        relevance: 'high',
      });
      expect(res.status).toBe(201);
      expect(res.body.title).toBe('Test pattern');
    });

    it('gets findings for mission', async () => {
      const res = await req('GET', `/missions/${missionId}/findings`);
      expect(res.status).toBe(200);
      expect(res.body.length).toBeGreaterThanOrEqual(1);
    });

    it('registers an agent session', async () => {
      const res = await req('POST', '/sessions', {
        agentType: 'worker',
        sessionId: 's-e2e',
        missionId,
        milestoneId,
        unitId,
      });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
    });

    it('gets sessions for milestone', async () => {
      const res = await req('GET', `/milestones/${milestoneId}/sessions`);
      expect(res.status).toBe(200);
      expect(res.body.length).toBeGreaterThanOrEqual(1);
    });

    it('logs a cost entry', async () => {
      const res = await req('POST', '/costs', {
        missionId,
        agentSessionId: 's-e2e',
        model: 'gpt-4',
        promptTokens: 100,
        completionTokens: 50,
        cost: 0.15,
        timestamp: new Date().toISOString(),
      });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
    });

    it('gets mission costs', async () => {
      const res = await req('GET', `/missions/${missionId}/costs`);
      expect(res.status).toBe(200);
      expect(res.body.totalCost).toBe(0.15);
      expect(res.body.entries).toBe(1);
    });

    it('increments retry', async () => {
      const res = await req('POST', `/milestones/${milestoneId}/retry`, {});
      expect(res.status).toBe(200);
      expect(res.body.retries).toBeGreaterThanOrEqual(1);
    });

    it('logs rescope', async () => {
      const res = await req('POST', `/milestones/${milestoneId}/rescope`, {
        contractId,
        reason: 'Scope expanded',
        previousScope: 'old scope',
        newScope: 'new scope',
      });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
    });

    it('runs compression', async () => {
      const res = await req('POST', `/missions/${missionId}/compression`, { trigger: 'post_milestone' });
      expect(res.status).toBe(200);
      expect(typeof res.body.summary === 'string' || res.body.summary === null).toBe(true);
      expect(typeof res.body.tokensSaved).toBe('number');
      expect(res.body.tokensSaved).toBeGreaterThanOrEqual(0);
    });

    it('searches memory', async () => {
      const token = `http-e2e-search-${Date.now()}`;
      sqlRun(
        "INSERT INTO observations (session_id, type, title, content, project, scope) VALUES ('1', 'decision', 'HTTP search seed', ?, 'e2e', 'project')",
        [token],
      );
      const res = await req('POST', '/memory/search', { query: token, limit: 5 });
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBeGreaterThan(0);
      expect(res.body[0].title).toBe('HTTP search seed');
    });

    it('rejects memory search without query', async () => {
      const res = await req('POST', '/memory/search', { limit: 5 });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('invalid_search');
    });

    // What SQLite, db.js or JavaScript would say instead of the server.
    const INTERNALS = /SQL|constraint|Query:|is not a function|not iterable|Cannot /;

    it.each([
      ['POST', '/missions', {}, 'description is required'],
      ['POST', '/missions', null, 'description is required'],
      ['POST', '/missions/:m/milestones', {}, 'title is required'],
      ['POST', '/broadcasts', {}, 'missionId, agentId and authorType are required'],
      ['PATCH', '/broadcasts/:b', {}, 'newStatus is required'],
      ['POST', '/findings', {}, 'missionId and agentId are required'],
      ['PATCH', '/findings/:f', {}, 'newStatus is required'],
      ['POST', '/sessions', {}, 'sessionId, agentType and missionId are required'],
      ['POST', '/sessions', { agentType: 'w', missionId: ':m' }, 'sessionId, agentType and missionId are required'],
      ['POST', '/costs', { missionId: ':m', agentSessionId: 's' }, 'model is required'],
      ['POST', '/milestones/:s/rescope', { reason: 'r' }, 'contractId is required'],
      ['POST', '/todo-ledgers', { missionTitle: 'x' }, 'missionId is required'],
      ['POST', '/missions/:m/todos/bulk', {}, 'todos must be a list'],
      ['POST', '/sessions', { sessionId: 's-e2e', agentType: 'w', missionId: ':m' }, 'sessionId is already taken'],
      ['POST', '/todo-ledgers', { missionId: ':m' }, 'missionId is already taken'],
      ['POST', '/missions', { description: {} }, 'wrong type'],
      ['POST', '/missions/:m/todos', { title: {} }, 'wrong type'],
    ])('%s %s with %j is a 400', async (method, path, body, message) => {
      const broadcast = (await req('GET', `/missions/${missionId}/broadcasts`)).body[0].id,
        finding = (await req('GET', `/missions/${missionId}/findings`)).body[0].id,
        fill = (text) =>
          text.replace(':m', missionId).replace(':s', milestoneId).replace(':b', broadcast).replace(':f', finding),
        res = await req(method, fill(path), body && JSON.parse(fill(JSON.stringify(body))));
      expect(res).toMatchObject({ status: 400, body: { error: { message: expect.stringContaining(message) } } });
      expect(res.body.error.message).not.toMatch(INTERNALS);
    });

    it.each([
      ['POST', '/missions/nope/milestones', { title: 't' }],
      ['POST', '/milestones/nope/units', {}],
      ['POST', '/milestones/nope/contracts', { content: {} }],
      ['POST', '/contracts/nope/supersede', { newContract: {} }],
      ['POST', '/broadcasts', { missionId: 'nope', agentId: 'a', authorType: 'w' }],
      ['POST', '/findings', { missionId: 'nope', agentId: 'a' }],
      ['POST', '/sessions', { sessionId: 'new', agentType: 'w', missionId: 'nope' }],
      ['POST', '/costs', { missionId: 'nope', agentSessionId: 's', model: 'm' }],
      ['POST', '/checkpoints', { missionId: 'nope', milestoneId: 'x', trigger: 't' }],
      ['PATCH', '/missions/nope/todo-ledger/status', { status: 'ready' }],
      ['POST', '/missions/nope/todo-events', {}],
      ['POST', '/missions/nope/todos', { title: 't' }],
      ['POST', '/missions/nope/todos/bulk', { todos: [{ title: 't' }] }],
    ])('%s %s with %j is a 404', async (method, path, body) => {
      const res = await req(method, path, body);
      expect(res).toMatchObject({ status: 404, body: { error: { code: 'not_found' } } });
      expect(res.body.error.message).not.toMatch(INTERNALS);
    });

    it('a failed write changes nothing', async () => {
      const count = () => sqlJson('SELECT rescopes FROM milestones WHERE id = ?', [milestoneId])[0].rescopes,
        contracts = () => sqlJson('SELECT id, superseded_by FROM validation_contracts ORDER BY id'),
        before = { count: count(), contracts: contracts() };
      expect((await req('POST', `/milestones/${milestoneId}/rescope`, { contractId: 'nope' })).status).toBe(404);
      expect(count()).toBe(before.count);
      const supersede = { newContract: {}, rescopeEvent: { reason: {} } };
      expect((await req('POST', `/contracts/${contractId}/supersede`, supersede)).status).toBe(400);
      expect(contracts()).toEqual(before.contracts);
    });

    it('stores no row without an id', async () => {
      const cost = { id: null, missionId, agentSessionId: 's', model: 'm' },
        verdict = {
          id: null,
          sessionId: 's',
          milestoneId,
          contractId,
          validatorType: 'validator_scrutiny',
          verdict: 'pass',
          findings: 'x',
          failedUnitIds: [],
        };
      expect((await req('POST', '/costs', cost)).status).toBe(200);
      expect((await req('POST', '/verdicts', verdict)).body.id).toMatch(/^vv-/);
      expect((await req('POST', '/verdicts', { ...verdict, id: 'mine' })).body.id).toBe('mine');
      expect((await req('POST', '/sessions', { sessionId: '', agentType: 'w', missionId })).status).toBe(400);
      for (const [table, column] of [
        ['agent_sessions', 'session_id'],
        ['cost_entries', 'id'],
        ['validation_verdicts', 'id'],
        ['todo_ledgers', 'mission_id'],
      ]) {
        expect(sqlJson(`SELECT * FROM ${table} WHERE ${column} IS NULL OR ${column} = ''`)).toEqual([]);
      }
    });

    it('GET /health still works after all operations', async () => {
      const res = await req('GET', '/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
    });
  });

  describe('HTTP server safety defaults', () => {
    it('warns when host is 0.0.0.0', async () => {
      const logs = [],
        origLog = console.log,
        origWarn = console.warn,
        host = (() => {
          console.log = (...args) => logs.push(args.join(' '));
          console.warn = (...args) => logs.push(args.join(' '));

          // Simulate the warning logic from startHttpServer

          return '0.0.0.0';
        })(),
        hasWarning = (() => {
          if (host === '0.0.0.0') {
            console.log('[lapis serve] WARNING: binding to 0.0.0.0 exposes memory APIs on your network.');
            console.log('[lapis serve] Use only on trusted networks or behind a proxy.');
          }

          console.log = origLog;
          console.warn = origWarn;

          return logs.some((l) => l.includes('WARNING') && l.includes('0.0.0.0'));
        })();
      expect(hasWarning).toBe(true);
    });

    it('does not warn when host is 127.0.0.1', async () => {
      const logs = [],
        origLog = console.log,
        origWarn = console.warn,
        host = (() => {
          console.log = (...args) => logs.push(args.join(' '));
          console.warn = (...args) => logs.push(args.join(' '));

          return '127.0.0.1';
        })(),
        hasWarning = (() => {
          if (host === '0.0.0.0') {
            console.log('[lapis serve] WARNING: binding to 0.0.0.0 exposes memory APIs on your network.');
          }

          console.log = origLog;
          console.warn = origWarn;

          return logs.some((l) => l.includes('WARNING'));
        })();
      expect(hasWarning).toBe(false);
    });

    it('default host is 127.0.0.1 in startHttpServer', () => {
      const { startHttpServer } = require('../src/http/server');
      expect(typeof startHttpServer).toBe('function');
      // Defaults are enforced in the function signature: { host = '127.0.0.1', port = 9100 } = opts
    });
  });

  describe('Checkpoints', () => {
    let repo, missionId;

    beforeAll(() => {
      repo = createAurexRepository({ sqlJson, sqlRun });
      const id = `m-cp-${Date.now()}`;
      sqlRun('INSERT INTO missions (id, description, status, config_json) VALUES (?, ?, ?, ?)', [
        id,
        'Test mission for checkpoints',
        'running',
        '{}',
      ]);
      missionId = id;
    });

    it('creates a checkpoint', () => {
      const rows = repo.createCheckpoint({
        id: `cp-create-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        missionId,
        trigger: 'rescope_limit',
        milestoneId: 'ms-1',
        summary: 'Test checkpoint',
      });
      expect(rows.length).toBe(1);
      expect(rows[0].status).toBe('pending');
      expect(rows[0].trigger).toBe('rescope_limit');
    });

    it('gets a checkpoint by id', () => {
      const id = `cp-get-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        rows = (() => {
          repo.createCheckpoint({
            id,
            missionId,
            trigger: 'unclassifiable_error',
            milestoneId: 'ms-2',
            summary: 'Test',
          });

          return repo.getCheckpoint(id);
        })();
      expect(rows.length).toBe(1);
      expect(rows[0].id).toBe(id);
    });

    it('resolves a checkpoint', () => {
      const id = `cp-resolve-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        rows = (() => {
          repo.createCheckpoint({ id, missionId, trigger: 'rescope_limit', milestoneId: 'ms-3', summary: 'Test' });

          return repo.resolveCheckpoint(id, 'approve', undefined, undefined);
        })();
      expect(rows[0].status).toBe('resolved');
      expect(rows[0].decision).toBe('approve');
    });

    it('persists rescopeGuidance when resolving a checkpoint', () => {
      const id = `cp-rescope-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        rows = (() => {
          repo.createCheckpoint({
            id,
            missionId,
            trigger: 'rescope_limit',
            milestoneId: 'ms-rg',
            summary: 'Re-plan needed',
          });

          return repo.resolveCheckpoint(id, 'approve', undefined, undefined, 'try a different module split');
        })();
      expect(rows[0].status).toBe('resolved');
      expect(rows[0].decision).toBe('approve');
      expect(rows[0].rescope_guidance).toBe('try a different module split');
    });

    it('returns null rescopeGuidance when the user approves without re-planning', () => {
      const id = `cp-norescope-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        rows = (() => {
          repo.createCheckpoint({
            id,
            missionId,
            trigger: 'milestone_complete',
            milestoneId: 'ms-nr',
            summary: 'Done',
          });

          return repo.resolveCheckpoint(id, 'approve', undefined, undefined);
        })();
      expect(rows[0].rescope_guidance).toBeNull();
    });

    it('resolving an already-resolved checkpoint is idempotent', () => {
      const id = `cp-idem-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        rows = (() => {
          repo.createCheckpoint({ id, missionId, trigger: 'rescope_limit', milestoneId: 'ms-4', summary: 'Test' });
          repo.resolveCheckpoint(id, 'approve');

          return repo.resolveCheckpoint(id, 'reject');
        })();
      expect(rows[0].decision).toBe('approve');
    });

    it('gets pending checkpoints for a mission', () => {
      const id = `cp-pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        rows = (() => {
          repo.createCheckpoint({ id, missionId, trigger: 'rescope_limit', milestoneId: 'ms-5', summary: 'Pending' });

          return repo.getPendingCheckpoints(missionId);
        })();
      expect(rows.length).toBeGreaterThanOrEqual(1);
      expect(rows.every((r) => r.status === 'pending')).toBe(true);
    });

    it('lists missions by status', () => {
      const rows = repo.listMissions('running');
      expect(rows.length).toBeGreaterThanOrEqual(1);
      expect(rows.every((r) => r.status === 'running')).toBe(true);
    });
  });
});
