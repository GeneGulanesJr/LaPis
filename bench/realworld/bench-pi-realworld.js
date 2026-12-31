#!/usr/bin/env node
// Realworld Pi memory benchmark.
//
// Runs Pi against real code-editing tasks (bugfixes, features, refactors)
// With and without memory, then grades: tests pass, diff correct, answer
// Includes expected facts.
//
// Usage:
//   Npm run bench:pi-realworld
//   Node bench/realworld/bench-pi-realworld.js --runs 3
//   Node bench/realworld/bench-pi-realworld.js --only bugfix-createdb-config
//   Node bench/realworld/bench-pi-realworld.js --brief --model <provider/id>

'use strict';

const fs = require('fs'),
  os = require('os'),
  path = require('path'),
  { execSync, execFileSync, spawnSync } = require('child_process'),
  { spawn } = require('child_process'),
  { forgetSecretsOnExit, parsePiOutput } = require('../bench-pi-paired'),
  { runTests } = require('./graders/run-tests'),
  { checkDiff } = require('./graders/check-diff'),
  { checkAnswer } = require('./graders/check-answer'),
  { checkTrajectory } = require('./graders/check-trajectory'),
  { checkConstraints } = require('./graders/check-constraints'),
  { insertProjectMemory, projectMemory } = require('./project-memory'),
  TASKS_DIR = path.join(__dirname, 'tasks'),
  FIXTURES_DIR = path.join(__dirname, 'fixtures'),
  DEFAULT_RUNS = 3,
  DEFAULT_TIMEOUT_MS = 30 * 60 * 1000,
  PI_CONFIG_FILES = ['models.json', 'settings.json', 'auth.json', 'models-store.json'],
  // The only package the memory-on arm loads. Everything else in the live
  // settings.json (ponytail, PiArgus, PiGen, PiSubagent, PiSync) is not memory and
  // must not leak into the comparison.
  LAPIS_PACKAGE = 'git:github.com/GeneGulanesJr/LaPis',
  BENCH_AGENTS_MD = '# Benchmark environment\n\nNo project instructions.\n',
  // The session-start brief comparison: same commit, same memory, only context.brief differs.
  BRIEF_ARMS = ['brief-off', 'brief-index', 'brief-full'];

// ══════════════════════════════════════════════════════════
// ARG PARSING
// ══════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════
// GIT WORKTREE MANAGEMENT
// ══════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════
// SETUP: PATCH APPLICATION
// ══════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════
// SETUP: MEMORY SEEDING
// ══════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════
// SETUP: NO-MEMORY HOME
// ══════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════
// PI INVOCATION
// ══════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════
// GRADING
// ══════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════
// TASK DISCOVERY
// ══════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════
// MAIN LOOP
// ══════════════════════════════════════════════════════════

async function runTaskSide(task, side, runIndex, args, repoRoot, homeDir) {
  const runId = `${task.id}.${side}.run${runIndex}`,
    withMemory = side !== 'memory-off',
    // Pi reads AGENTS.md from every parent folder: outside this repo there is none to inherit.
    worktreePath = args.brief
      ? path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-rw-task-'))), 'repo')
      : path.join(args.outDir, 'worktrees', runId),
    outFile = path.join(args.outDir, 'transcripts', `${runId}.jsonl`);

  benchLog(`[${runId}] Creating task repo at ${task.setup.checkout}`);
  createTaskRepo(
    repoRoot,
    task.setup.checkout,
    worktreePath,
    task.setup.apply_patch ? path.resolve(FIXTURES_DIR, task.setup.apply_patch) : null,
  );

  try {
    // Install deps in worktree (needed for test running)
    try {
      benchLog(`[${runId}] Installing dependencies`);
      execSync('npm install --ignore-scripts', {
        cwd: worktreePath,
        encoding: 'utf-8',
        timeout: 120_000,
        stdio: 'pipe',
      });
    } catch {
      benchLog(`[${runId}] WARN: npm install failed, tests may fail`);
    }

    // Seed memory for the memory arms into their isolated DB
    if (withMemory && task.setup.seed_memory) {
      const seedPath = path.resolve(FIXTURES_DIR, task.setup.seed_memory);
      benchLog(`[${runId}] Seeding memory from ${task.setup.seed_memory}`);
      seedMemory(seedPath, homeDir);
    }
    let seeds = null;
    if (withMemory && task.setup.seed_project) {
      const rows = projectMemory(repoRoot, task.setup.checkout, path.resolve(FIXTURES_DIR, task.setup.seed_project)),
        ids = insertProjectMemory({ lapisRoot: findLapisRoot(), env: isolatedEnv(homeDir), project: task.repo, rows });
      seeds = rows.filter((r) => r.id).map((r) => ({ ...r, memory_id: ids[r.id] }));
      benchLog(`[${runId}] Seeded ${rows.length} memories`);
    }
    if (withMemory) {
      const repoName = task.repo || path.basename(repoRoot),
        indexed = indexWorktree(homeDir, worktreePath, repoName);
      benchLog(
        `[${runId}] Indexed worktree as ${repoName}: ${indexed.symbol_count ?? indexed.symbols_extracted ?? '?'} symbols, ${indexed.file_count ?? indexed.files_indexed ?? '?'} files`,
      );
    }

    // Run Pi with the appropriate HOME
    const command = (() => {
      benchLog(`[${runId}] Starting Pi (${side})`);

      return buildPiCommand(homeDir, task.prompt, outFile, args.model);
    })();
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    {
      const run = await runCommand(command, worktreePath, args.timeoutMs);
      benchLog(`[${runId}] Pi finished in ${run.elapsed_ms}ms`);

      // Parse output
      let raw = '',
        grade;
      if (fs.existsSync(outFile)) {
        raw = fs.readFileSync(outFile, 'utf-8');
      }
      if (!raw && (run.stdout || run.stderr)) {
        raw = `${run.stdout}\n${run.stderr}`;
      }
      {
        const parsed = parsePiOutput(raw);
        // A session that the provider cut off says nothing about the arm: report it as an error, never as a failure.
        run.error ||= modelError(raw);

        // Grade (skip if Pi timed out or crashed)

        if (run.error) {
          grade = {
            tests: { passed: 0, failed: 0, total: 0, skipped: true },
            diff: { passed: false, touched: [], violations: [], missed: [], linesChanged: 0 },
            answer: { matched: 0, total: 0, score: 0, facts: [], skipped: true },
            trajectory: checkTrajectory(parsed),
            constraints: checkConstraints(task, worktreePath),
            checks: null,
            overall: false,
            incomplete: true,
          };
        } else {
          grade = gradeRun(task, worktreePath, parsed);
        }
        benchLog(
          `[${runId}] Grade: overall=${grade.overall}, tests=${grade.tests.passed}/${grade.tests.total}, diff=${grade.diff.passed}`,
        );

        return {
          side,
          run_index: runIndex,
          elapsed_ms: run.elapsed_ms,
          error: run.error,
          usage: parsed.usage,
          tool_counts: parsed.tool_counts,
          behavior: parsed.behavior,
          ...(seeds ? { memory_use: memoryUse(raw, seeds) } : {}),
          grade,
        };
      }
    }
  } finally {
    if (!args.noCleanup) {
      removeWorktree(repoRoot, args.brief ? path.dirname(worktreePath) : worktreePath);
    }
  }
}

/** The provider's error when it ended the session (after Pi's own retries); null for a normal end. */
function modelError(raw) {
  let last = null;
  for (const line of raw.split(/\r?\n/)) {
    if (line.includes('"message_end"')) {
      try {
        const { type, message } = JSON.parse(line);
        if (type === 'message_end' && message?.role === 'assistant') {
          last = message;
        }
      } catch {
        // Not an event line.
      }
    }
  }
  return last?.stopReason === 'error' ? `model error: ${last.errorMessage || 'unknown'}` : null;
}

/**
 * What a session knew from memory and how it got there. `seen` lists the
 * seeded decisions whose text reached the model, through the injected block or
 * a tool result; a decision that was only a title in the index is not `seen`.
 */
function memoryUse(raw, seeds) {
  const listed = new Set(),
    opened = [],
    use = { searches: 0, loads: 0 };
  let received = '';
  for (const line of raw.split(/\r?\n/)) {
    let event = null;
    try {
      event = JSON.parse(line);
    } catch {
      // Not an event line.
    }
    if (event?.type === 'message_start' && event.message?.role === 'custom') {
      const { content } = event.message,
        block = typeof content === 'string' ? content : content.map((part) => part.text || '').join('\n'),
        brief = (block.split('### Project Brief')[1] || '').split('\n### ')[0];
      received += block;
      for (const [, id] of brief.matchAll(/^- \[#(\d+)\]/gm)) {
        listed.add(Number(id));
      }
    } else if (event?.type === 'tool_execution_end') {
      received += (event.result?.content || []).map((part) => part.text || '').join('\n');
    } else if (event?.type === 'tool_execution_start') {
      if (event.toolName === 'memory-get') {
        opened.push(Number(event.args?.id));
      } else if (event.toolName === 'memory-search') {
        use.searches++;
      } else if (event.toolName === 'memory-load-context') {
        use.loads++;
      }
    }
  }
  return {
    ...use,
    listed: listed.size,
    opened: opened.length,
    opened_from_brief: opened.filter((id) => listed.has(id)).length,
    decisions_listed: seeds.filter((s) => listed.has(s.memory_id)).map((s) => s.id),
    // The first words of a decision are enough: the injected snippets may cut the rest.
    seen: seeds.filter((s) => received.includes(openingWords(s.content))).map((s) => s.id),
  };
}

function openingWords(content) {
  return content
    .split('\n')[0]
    .replace(/^\*\*What\*\*:\s*/, '')
    .slice(0, 60);
}

// ══════════════════════════════════════════════════════════
// REPORTING
// ══════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════
// MAIN
// ══════════════════════════════════════════════════════════

let progressActive = false,
  // The frozen LaPis of a brief comparison; null for the other runs, which use this checkout.
  snapshotRoot = null;

function benchLog(message = '') {
  finishProgress();
  console.log(message);
}

function finishProgress() {
  if (progressActive && process.stdout.isTTY) {
    process.stdout.clearLine(0);
    process.stdout.cursorTo(0);
    progressActive = false;
  }
}

async function runWarmup(warmupFile, repoRoot, outDir, warmupHome) {
  if (!fs.existsSync(warmupFile)) {
    benchLog(`[warmup] WARN: warmup file not found: ${warmupFile}`);
    return;
  }
  const warmup = JSON.parse(fs.readFileSync(warmupFile, 'utf-8'));
  if (!Array.isArray(warmup) || warmup.length === 0) {
    return;
  }

  for (const prompt of warmup) {
    const warmupOut = path.join(outDir, 'warmup', `warmup-${Date.now()}.jsonl`),
      command = (() => {
        fs.mkdirSync(path.dirname(warmupOut), { recursive: true });

        return buildPiCommand(warmupHome, prompt, warmupOut);
      })();
    benchLog(`[warmup] Running: ${prompt.slice(0, 80)}...`);
    // eslint-disable-next-line no-await-in-loop
    await runCommand(command, repoRoot, 120_000);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2)),
    tasks = args.brief
      ? loadTasksFromDir(path.join(TASKS_DIR, 'brief')).filter((t) => !args.only || t.id === args.only)
      : loadTasks(TASKS_DIR, {
          only: args.only,
          onlyLong: args.onlyLong,
          onlyShort: args.onlyShort,
          category: args.category,
        }),
    outDir = (() => {
      if (tasks.length === 0) {
        console.error('No tasks found. Add task JSON files to bench/realworld/tasks/');
        process.exit(2);
      }

      return path.resolve(args.outDir);
    })();
  fs.mkdirSync(outDir, { recursive: true });
  const repoRoot = getRepoRoot();
  if (args.selfTest) {
    process.exitCode = selfTest(tasks, repoRoot) ? 0 : 1;
    return;
  }
  if (args.brief) {
    await runBriefComparison(tasks, args, repoRoot, outDir);
    return;
  }
  const noMemoryHome = prepareNoMemoryHome(outDir);

  // For accumulate mode, create a single shared memory-on HOME
  let accumulateMemoryOnHome = null;
  if (args.accumulate) {
    accumulateMemoryOnHome = prepareMemoryOnHome(outDir, 'accumulate');
  }

  {
    const longCount = tasks.filter((t) => t.horizon === 'long').length,
      shortCount = tasks.length - longCount,
      allResults = (() => {
        benchLog(`[bench] Realworld Pi Memory Benchmark`);
        benchLog(
          `[bench] Tasks: ${tasks.length} (${longCount} long, ${shortCount} short), Runs per side: ${args.runs}`,
        );
        benchLog(`[bench] Output: ${outDir}`);
        benchLog(`[bench] memory-off HOME: ${noMemoryHome}`);
        if (args.accumulate) {
          benchLog(`[bench] Accumulate mode ON — shared memory-on HOME across tasks`);
          benchLog(`[bench] memory-on HOME: ${accumulateMemoryOnHome}`);
        } else {
          benchLog(`[bench] memory-on: isolated HOME per task (seeded from fixtures)`);
        }
        if (args.warmup) {
          benchLog(`[bench] Warmup: ${args.warmup}`);
        }
        benchLog('');

        return [];
      })(); // Warmup once before all tasks (builds organic memory for memory-on side)
    if (args.warmup) {
      const warmupHome = accumulateMemoryOnHome || prepareMemoryOnHome(outDir, 'warmup');
      benchLog(`[warmup] Running warmup prompts into ${warmupHome}`);
      await runWarmup(args.warmup, repoRoot, outDir, warmupHome);
    }

    try {
      for (const task of tasks) {
        for (let runIndex = 0; runIndex < args.runs; runIndex++) {
          // Create or reuse memory-on HOME
          let memoryOnHome;
          if (args.accumulate) {
            memoryOnHome = accumulateMemoryOnHome;
          } else if (runIndex === 0) {
            memoryOnHome = prepareMemoryOnHome(outDir, task.id);
          } else {
            memoryOnHome = prepareMemoryOnHome(outDir, `${task.id}-run${runIndex}`);
          }

          try {
            // Memory-off first, then memory-on
            // eslint-disable-next-line no-await-in-loop
            const off = await runTaskSide(task, 'memory-off', runIndex, args, repoRoot, noMemoryHome),
              // eslint-disable-next-line no-await-in-loop
              on = await runTaskSide(task, 'memory-on', runIndex, args, repoRoot, memoryOnHome);

            allResults.push({ task_id: task.id, category: task.category, ...off });
            allResults.push({ task_id: task.id, category: task.category, ...on });
          } finally {
            // One home is ~19 MB of code index; keeping 34 of them filled the disk.
            if (!args.accumulate && !args.noCleanup) {
              fs.rmSync(memoryOnHome, { recursive: true, force: true });
            }
          }
        }
      }
    } finally {
      // Written on error too so a crashed matrix keeps the completed sessions.
      const report = {
          generated_at: new Date().toISOString(),
          host: os.hostname(),
          runs: args.runs,
          tasks: tasks.map((t) => t.id),
          results: allResults,
        },
        reportPath = path.join(outDir, 'report.json');
      fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);

      if (allResults.length === tasks.length * args.runs * 2) {
        printReport(allResults);
      }
      benchLog(`Report saved to: ${reportPath}`);
    }
  }
}

// ══════════════════════════════════════════════════════════
// SESSION-START BRIEF COMPARISON
// ══════════════════════════════════════════════════════════

/**
 * The commit under test as one local Pi package for every arm. Without bench/:
 * that folder holds the hidden checks, and Pi shows the model where the package lives.
 */
function snapshotPackage(outDir, repoRoot, commit = 'HEAD') {
  const dirty = commit === 'HEAD' ? git(repoRoot, ['status', '--porcelain', '--', '.', ':!bench']).trim() : '';
  if (dirty) {
    throw new Error(`The arms load HEAD. Commit these changes first:\n${dirty}`);
  }
  const dir = path.join(outDir, 'lapis');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  execSync(`git archive ${shellQuote(commit)} | tar -x -C ${shellQuote(dir)} --exclude bench`, {
    cwd: repoRoot,
    timeout: 120_000,
  });
  fs.symlinkSync(
    path.dirname(path.dirname(require.resolve('better-sqlite3/package.json'))),
    path.join(dir, 'node_modules'),
    'dir',
  );
  return { dir, commit: git(repoRoot, ['rev-parse', `${commit}^{commit}`]).trim() };
}

async function runBriefComparison(tasks, args, repoRoot, outDir) {
  // The model sees these paths. The output folder next to them would show it other runs' transcripts.
  const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-rw-arms-'))),
    pkg = snapshotPackage(workDir, repoRoot, args.commit),
    results = [];
  // Seeding and indexing use the snapshot too, so the checkout may change during a long run.
  snapshotRoot = pkg.dir;
  benchLog(`[bench] Brief comparison: ${tasks.length} tasks × ${args.arms.join(', ')} × ${args.runs} runs`);
  benchLog(`[bench] LaPis ${pkg.commit.slice(0, 7)}, model ${args.model || "from Pi's settings"}, output ${outDir}`);
  try {
    // Run by run, all arms at once: whenever it stops, every arm has had the same tasks.
    for (let runIndex = args.firstRun; runIndex < args.firstRun + args.runs; runIndex++) {
      for (const task of tasks) {
        const round = await Promise.all(
          args.arms.map(async (side) => {
            const home = prepareMemoryOnHome(workDir, `${task.id}-${side}-run${runIndex}`, {
              packages: [pkg.dir],
              context: { brief: side.replace('brief-', '') },
              ownLapisHome: true,
            });
            try {
              return await runTaskSide(task, side, runIndex, args, repoRoot, home);
            } finally {
              if (!args.noCleanup) {
                fs.rmSync(home, { recursive: true, force: true });
              }
            }
          }),
        );
        results.push(...round.map((r) => ({ task_id: task.id, category: task.category, ...r })));
        const outOfQuota = round.find((r) => /\b429\b|quota|usage limit|rate.?limit/i.test(r.error || ''));
        if (outOfQuota) {
          benchLog(`[bench] Stopping, the plan's quota is used up: ${outOfQuota.error.slice(0, 200)}`);
          return;
        }
      }
    }
  } finally {
    const reportPath = path.join(outDir, `report-run${args.firstRun}.json`);
    fs.writeFileSync(
      reportPath,
      `${JSON.stringify({ generated_at: new Date().toISOString(), commit: pkg.commit, model: args.model, arms: args.arms, runs: args.runs, tasks: tasks.map((t) => t.id), results }, null, 2)}\n`,
    );
    benchLog(`Report saved to: ${reportPath}`);
    if (!args.noCleanup) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
    if (results.length > 0) {
      printBriefReport(results);
    }
  }
}

/** One line per measure, one column per arm. Medians for costs, totals for outcomes. */
function summarizeBrief(results) {
  const arms = [...new Set(results.map((r) => r.side))],
    of = (arm) => results.filter((r) => r.side === arm && !r.error),
    sum = (rows, pick) => rows.reduce((total, r) => total + pick(r), 0),
    decisions = (r) => r.grade.checks?.decisions || [],
    kept = (r) => decisions(r).filter((d) => d.ok).length,
    row = (label, fn) => [label, ...arms.map((arm) => (of(arm).length > 0 ? fn(of(arm)) : 'n/a'))];
  return {
    arms,
    rows: [
      row('Sessions', (rows) => rows.length),
      row('Solved', (rows) => `${rows.filter((r) => r.grade.overall).length}/${rows.length}`),
      row(
        'Works (function + tests)',
        (rows) =>
          `${rows.filter((r) => r.grade.checks?.functional.every((c) => c.ok) && r.grade.tests.passed === r.grade.tests.total).length}/${rows.length}`,
      ),
      row('Decisions kept', (rows) => `${sum(rows, kept)}/${sum(rows, (r) => decisions(r).length)}`),
      row('Decisions violated', (rows) => sum(rows, (r) => decisions(r).length - kept(r))),
      row('Active tokens (median)', (rows) => fmtNum(median(rows.map((r) => r.usage.active_tokens)))),
      row('Effective tokens (median)', (rows) => fmtNum(median(rows.map((r) => r.usage.effective_tokens)))),
      row('Turns (median)', (rows) => median(rows.map((r) => r.behavior.assistant_turns))),
      row('Tool calls (median)', (rows) => median(rows.map((r) => r.behavior.tool_calls))),
      row('Wall time (median)', (rows) => fmtMs(median(rows.map((r) => r.elapsed_ms)))),
      row('Memories opened (total)', (rows) => sum(rows, (r) => r.memory_use.opened)),
      row('… of those, from the brief', (rows) => sum(rows, (r) => r.memory_use.opened_from_brief)),
      row('Sessions that opened one', (rows) => `${rows.filter((r) => r.memory_use.opened > 0).length}/${rows.length}`),
      row('Memory searches (total)', (rows) => sum(rows, (r) => r.memory_use.searches + r.memory_use.loads)),
      row(
        'Needed decisions seen in full',
        (rows) =>
          `${sum(rows, (r) => decisions(r).filter((d) => r.memory_use.seen.includes(d.id)).length)}/${sum(rows, (r) => decisions(r).length)}`,
      ),
    ],
  };
}

function printBriefReport(results) {
  const { arms, rows } = summarizeBrief(results),
    print = (cells) =>
      benchLog(cells.map((c, i) => (i === 0 ? String(c).padEnd(32) : String(c).padStart(14))).join(''));
  benchLog('');
  print(['', ...arms]);
  rows.forEach(print);
  benchLog('\nPer task (solved, decisions kept):');
  for (const id of [...new Set(results.map((r) => r.task_id))]) {
    print([
      `  ${id.replace('brief-', '')}`,
      ...arms.map((arm) => {
        const rs = results.filter((r) => r.task_id === id && r.side === arm && r.grade.checks),
          all = rs.flatMap((r) => r.grade.checks.decisions);
        return `${rs.filter((r) => r.grade.overall).length}/${rs.length}  ${all.filter((d) => d.ok).length}/${all.length}`;
      }),
    ]);
  }
}

/** Proves the hidden checks can be passed, and that only knowing the decisions passes them. */
function selfTest(tasks, repoRoot) {
  const repo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-rw-selftest-')), 'repo'),
    router = path.join(repo, 'src', 'cli', 'commands', 'maintenance.js');
  let passed = true;
  try {
    createTaskRepo(repoRoot, tasks[0].setup.checkout, repo, null);
    execSync('npm install --ignore-scripts --no-audit --no-fund', { cwd: repo, timeout: 120_000, stdio: 'pipe' });
    fs.copyFileSync(
      path.join(FIXTURES_DIR, 'checks', 'reference-solution.js'),
      path.join(repo, 'commands', 'reference-solution.js'),
    );
    fs.appendFileSync(
      router,
      "\nmodule.exports.register = (c, d) => {\n  register(c, d);\n  require('../../../commands/reference-solution').register(c, d);\n};\n",
    );
    for (const naive of [false, true]) {
      for (const task of tasks) {
        const { functional, decisions } = runChecks(task, repo, { NAIVE: naive ? '1' : '0' }),
          wrong = [
            ...functional.filter((c) => !c.ok),
            ...decisions.filter((c) => c.ok === naive),
            ...task.success.decisions.filter((id) => !decisions.some((d) => d.id === id)).map((id) => ({ id })),
          ];
        passed &&= wrong.length === 0;
        benchLog(
          `[self-test] ${naive ? 'naive    ' : 'reference'} ${task.id}: ${wrong.length === 0 ? 'as expected' : `UNEXPECTED ${JSON.stringify(wrong)}`}`,
        );
      }
    }
  } finally {
    fs.rmSync(path.dirname(repo), { recursive: true, force: true });
  }
  return passed;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.stack || error.message || String(error));
    process.exit(1);
  });
}

module.exports = {
  createTaskRepo,
  removeWorktree,
  applyPatch,
  seedMemory,
  indexWorktree,
  gradeRun,
  printReport,
  loadTasks,
  prepareNoMemoryHome,
  prepareMemoryOnHome,
  memoryUse,
  modelError,
  summarizeBrief,
  snapshotPackage,
};
function parseArgs(argv) {
  const args = {
    runs: DEFAULT_RUNS,
    only: null,
    onlyLong: false,
    onlyShort: false,
    category: null,
    outDir: path.join(__dirname, 'results', `realworld-${new Date().toISOString().replace(/[:.]/g, '-')}`),
    timeoutMs: DEFAULT_TIMEOUT_MS,
    noCleanup: false,
    warmup: null,
    accumulate: false,
    brief: false,
    selfTest: false,
    arms: BRIEF_ARMS,
    firstRun: 0,
    commit: 'HEAD',
    model: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--runs') {
      args.runs = parseInt(argv[++i], 10);
    } else if (arg === '--only') {
      args.only = argv[++i];
    } else if (arg === '--only-long') {
      args.onlyLong = true;
    } else if (arg === '--only-short') {
      args.onlyShort = true;
    } else if (arg === '--category') {
      args.category = argv[++i];
    } else if (arg === '--out-dir') {
      args.outDir = path.resolve(argv[++i]);
    } else if (arg === '--timeout-ms') {
      args.timeoutMs = parseInt(argv[++i], 10);
    } else if (arg === '--no-cleanup') {
      args.noCleanup = true;
    } else if (arg === '--warmup') {
      args.warmup = argv[++i];
    } else if (arg === '--accumulate') {
      args.accumulate = true;
    } else if (arg === '--brief') {
      args.brief = true;
    } else if (arg === '--self-test') {
      args.brief = true;
      args.selfTest = true;
    } else if (arg === '--arms') {
      args.arms = argv[++i].split(',').map((arm) => `brief-${arm.replace('brief-', '')}`);
    } else if (arg === '--first-run') {
      args.firstRun = parseInt(argv[++i], 10);
    } else if (arg === '--commit') {
      args.commit = argv[++i];
    } else if (arg === '--model') {
      args.model = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    }
  }
  return args;
}
function printHelp() {
  console.log(`Usage:
  node bench/realworld/bench-pi-realworld.js

Runs Pi against real code-editing tasks with and without memory.
Each task runs N times per side (default ${DEFAULT_RUNS}).

Options:
  --runs N            Number of repetitions per task per side (default ${DEFAULT_RUNS})
  --only TASK_ID      Run a single task
  --only-long         Run only long-horizon tasks
  --only-short        Run only short regression tasks
  --category CAT      Run only tasks of a given category
  --out-dir DIR       Output directory
  --timeout-ms N      Per-side timeout in ms (default ${DEFAULT_TIMEOUT_MS})
  --no-cleanup        Keep worktrees after run (for debugging)
  --warmup FILE       JSON file with warmup prompts to seed memory before tasks
  --accumulate        Memory persists across tasks (simulates real session)
  --model ID          Model for Pi (provider/id); default: the one in Pi's settings
  --brief             Compare the session-start brief: tasks/brief with context.brief
                      off, index and full, all on the current commit
  --arms LIST         With --brief: only these arms, e.g. --arms off,index
  --first-run N       With --brief: number of the first run, to add runs to earlier ones
  --commit SHA        With --brief: the LaPis commit all arms load (default: HEAD); runs that are
                      judged together need the same one
  --self-test         Check the hidden checks of --brief against two known solutions (no model)
`);
}
function getRepoRoot() {
  return execSync('git rev-parse --show-toplevel', { encoding: 'utf-8' }).trim();
}
// Task repos are standalone repos built from `git archive` — never a worktree of
// this repo. A worktree carries the full upstream history, so the agent could
// `git log --all` / `git show` the reference solution out of a later commit, and
// `git diff` against HEAD would not see an uncommitted injected patch.
// Result: no mineable history, and `git diff` measures only the agent's change.
function createTaskRepo(repoRoot, commitish, repoPath, patchPath) {
  fs.rmSync(repoPath, { recursive: true, force: true });
  fs.mkdirSync(repoPath, { recursive: true });
  execSync(`git archive ${commitish} | tar -x -C ${shellQuote(repoPath)}`, {
    cwd: repoRoot,
    encoding: 'utf-8',
    timeout: 120_000,
  });
  git(repoPath, ['init', '-q']);
  fs.appendFileSync(path.join(repoPath, '.git', 'info', 'exclude'), 'node_modules/\n');
  // The injected bug is baked into the single baseline commit: a second "task
  // patch" commit would hand back the reference fix via `git diff HEAD~1`.
  if (patchPath) {
    applyPatch(repoPath, patchPath);
  }
  gitCommitAll(repoPath, 'task baseline');
  // Graders diff against this, so an agent that commits its work is still graded.
  fs.writeFileSync(path.join(repoPath, '.git', 'bench-baseline'), `${git(repoPath, ['rev-parse', 'HEAD']).trim()}\n`);
}
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
}
function gitCommitAll(cwd, message) {
  git(cwd, ['add', '-A']);
  git(cwd, [
    '-c',
    'user.email=bench@localhost',
    '-c',
    'user.name=bench',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    message,
  ]);
}
function removeWorktree(repoRoot, worktreePath) {
  const dotGit = path.join(worktreePath, '.git');
  // Task repos are plain directories; a legacy git worktree keeps a .git file
  // and needs `git worktree remove` to clear its admin files too.
  if (fs.existsSync(dotGit) && fs.statSync(dotGit).isFile()) {
    try {
      execSync(`git worktree remove --force ${shellQuote(worktreePath)}`, {
        cwd: repoRoot,
        encoding: 'utf-8',
        timeout: 15_000,
      });
    } catch {
      // Best-effort cleanup
    }
  }
  try {
    fs.rmSync(worktreePath, { recursive: true, force: true });
  } catch {
    // Ignore
  }
}
function applyPatch(worktreePath, patchPath) {
  const absolutePatch = path.resolve(patchPath);
  execSync(`git apply "${absolutePatch}"`, {
    cwd: worktreePath,
    encoding: 'utf-8',
    timeout: 15_000,
  });
}
function findLapisRoot() {
  const candidates = [
    snapshotRoot,
    path.resolve(__dirname, '..', '..'),
    process.env.LAPIS_PATH,
    path.join(os.homedir(), '.pi', 'agent', 'git', 'github.com', 'GeneGulanesJr', 'LaPis'),
  ];
  for (const dir of candidates) {
    if (dir && fs.existsSync(path.join(dir, 'memory-store.js'))) {
      return dir;
    }
  }
  // Fallback: use the current repo if it has memory-store.js
  const repoRoot = getRepoRoot();
  if (fs.existsSync(path.join(repoRoot, 'memory-store.js'))) {
    return repoRoot;
  }
  console.error('ERROR: Cannot find LaPis root. Set LAPIS_PATH.');
  process.exit(1);
}
function seedMemory(memorySeedPath, memoryOnHome) {
  if (!memorySeedPath || !fs.existsSync(memorySeedPath)) {
    return;
  }
  const seeds = JSON.parse(fs.readFileSync(memorySeedPath, 'utf-8'));
  if (!Array.isArray(seeds) || seeds.length === 0) {
    return;
  }

  const lapisRoot = findLapisRoot(),
    msPath = path.join(lapisRoot, 'memory-store.js'),
    env = isolatedEnv(memoryOnHome);

  for (const seed of seeds) {
    const args = ['save', '--type', seed.type || 'architecture', '--title', seed.title, '--content', seed.content];
    if (seed.project) {
      args.push('--project', seed.project);
    }
    if (seed.scope) {
      args.push('--scope', seed.scope);
    }
    execFileSync(process.execPath, [msPath, ...args], { cwd: lapisRoot, encoding: 'utf-8', timeout: 10_000, env });
  }
}

// Point both HOME and LAPIS_HOME at the isolated memory-on home: config.js reads
// LAPIS_HOME first, so an ambient LAPIS_HOME would leak seeds/index into another DB.
function isolatedEnv(home) {
  return { ...process.env, HOME: home, LAPIS_HOME: lapisHome(home) };
}

// The brief tasks build LaPis commands, and an agent tries out what it builds.
// Its old checkout only knows HOME, so a LAPIS_HOME of its own keeps the seeded
// memories out of that output.
function lapisHome(home) {
  const own = path.join(home, 'lapis-home');
  return fs.existsSync(own) ? own : home;
}

// Index the task worktree into the memory-on home so the extension resolves the
// project (detectProject matches an indexed repo path exactly) and preflight /
// coding-context actually fire. Without it the memory-on side reports
// "0 memories" (fallback project = worktree dir basename) and "not indexed".
// The repo name is the task fixture's `repo` — the seed memories use that project.
function indexWorktree(memoryOnHome, worktreePath, repoName) {
  const lapisRoot = findLapisRoot(),
    msPath = path.join(lapisRoot, 'memory-store.js'),
    env = { ...isolatedEnv(memoryOnHome), LAPIS_ASYNC_INDEX_THRESHOLD: '999999' },
    // Realpath: Pi reports cwd with symlinks resolved (macOS /tmp → /private/tmp),
    // and project detection matches the stored index path against it.
    indexPath = fs.realpathSync(worktreePath),
    // No --mode full: that forces the async job path. The threshold override
    // keeps the (small) worktree index synchronous so it is ready before Pi runs.
    out = execFileSync(process.execPath, [msPath, 'index-repo', '--path', indexPath, '--name', repoName], {
      cwd: lapisRoot,
      encoding: 'utf-8',
      timeout: 300_000,
      env,
    }).trim(),
    parsed = JSON.parse(out);
  if (parsed.error) {
    throw new Error(`index-repo failed: ${parsed.error}`);
  }
  return parsed;
}
// Both arms get byte-identical bench-owned config; only the package list differs.
function prepareAgentHome(homeDir, packages) {
  const sourceAgentDir = path.join(os.homedir(), '.pi', 'agent'),
    targetAgentDir = path.join(homeDir, '.pi', 'agent'),
    settingsSource = path.join(sourceAgentDir, 'settings.json'),
    settings = fs.existsSync(settingsSource) ? JSON.parse(fs.readFileSync(settingsSource, 'utf-8')) : {};
  fs.mkdirSync(targetAgentDir, { recursive: true });

  // Keep the model/provider selection, drop every live package decision and the
  // changelog bookkeeping, then pin the arm's package list.
  delete settings.packages;
  delete settings.extensionChangelogVersions;
  settings.packages = packages;
  fs.writeFileSync(path.join(targetAgentDir, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`);
  fs.writeFileSync(path.join(targetAgentDir, 'AGENTS.md'), BENCH_AGENTS_MD);
  // Empty skills dir: no user skills on either side.
  fs.mkdirSync(path.join(targetAgentDir, 'skills'), { recursive: true });
  forgetSecretsOnExit(targetAgentDir);

  for (const file of PI_CONFIG_FILES) {
    if (file === 'settings.json') {
      continue;
    }
    const source = path.join(sourceAgentDir, file);
    if (fs.existsSync(source)) {
      fs.copyFileSync(source, path.join(targetAgentDir, file));
    }
  }
  return targetAgentDir;
}
function prepareNoMemoryHome(outDir) {
  const homeDir = path.join(outDir, '.pi-memory-off-home');
  prepareAgentHome(homeDir, []);
  return homeDir;
}
function prepareMemoryOnHome(outDir, taskId, { packages = [LAPIS_PACKAGE], context, ownLapisHome = false } = {}) {
  const sourceAgentDir = path.join(os.homedir(), '.pi', 'agent'),
    homeDir = path.join(outDir, `.pi-memory-on-home-${taskId}`),
    targetAgentDir = prepareAgentHome(homeDir, packages);
  if (ownLapisHome) {
    fs.mkdirSync(path.join(homeDir, 'lapis-home'), { recursive: true });
  }
  const targetMemoryDir = path.join(lapisHome(homeDir), '.pi', 'memory');

  // Pi re-clones every package from settings.json into a fresh HOME (~136 MB per
  // home). Symlink the ambient installs instead; runs are sequential.
  for (const dir of packages.some((name) => /^(git|npm):/.test(name)) ? ['git', 'npm'] : []) {
    const source = path.join(sourceAgentDir, dir),
      target = path.join(targetAgentDir, dir);
    if (fs.existsSync(source) && !fs.existsSync(target)) {
      fs.symlinkSync(source, target, 'dir');
    }
  }

  fs.mkdirSync(targetMemoryDir, { recursive: true });
  {
    const dbPath = path.join(targetMemoryDir, 'memory.db'),
      configContent = JSON.stringify({ db_path: dbPath, ...(context ? { context } : {}) }, null, 2);
    fs.writeFileSync(path.join(targetMemoryDir, 'config.jsonc'), `${configContent}\n`);

    return homeDir;
  }
}
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}
function buildPiCommand(homeDir, prompt, outFile, model) {
  // LAPIS_HOME too: LaPis reads it before HOME, so an ambient one would leak in.
  const homePrefix = homeDir ? `HOME=${shellQuote(homeDir)} LAPIS_HOME=${shellQuote(lapisHome(homeDir))} ` : '',
    modelFlag = model ? `--model ${shellQuote(model)} ` : '';
  return `${homePrefix}pi --print --mode json --no-session ${modelFlag}${shellQuote(prompt)} > ${shellQuote(outFile)} 2>&1`;
}
function runCommand(command, cwd, timeoutMs) {
  const started = Date.now();

  return new Promise((resolve) => {
    let stdout = '',
      stderr = '',
      settled = false;

    const child = spawn(command, {
        cwd,
        shell: true,
        env: { ...process.env },
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
      timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill('SIGTERM');
        }
      }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        resolve({
          status: null,
          signal: null,
          elapsed_ms: Date.now() - started,
          stdout,
          stderr,
          error: error.message,
        });
      }
    });

    child.on('close', (status, signal) => {
      if (!settled) {
        settled = true;
      }
      clearTimeout(timeout);
      resolve({
        status,
        signal,
        elapsed_ms: Date.now() - started,
        stdout,
        stderr,
        error: signal === 'SIGTERM' ? `Timed out after ${timeoutMs}ms` : null,
      });
    });
  });
}
/** Runs a task's hidden checks (fixtures/checks) in the finished repo; null when it has none. */
function runChecks(task, worktreePath, env = {}) {
  if (!task.success?.checks) {
    return null;
  }
  const r = spawnSync(process.execPath, [path.resolve(FIXTURES_DIR, task.success.checks)], {
    cwd: worktreePath,
    env: { ...process.env, ...env },
    encoding: 'utf-8',
    timeout: 300_000,
  });
  try {
    return JSON.parse(r.stdout);
  } catch {
    const detail = `checks did not run: ${(r.stderr || r.error?.message || '').slice(0, 300)}`;
    return {
      functional: [{ id: 'checks', ok: false, detail }],
      decisions: (task.success.decisions || []).map((id) => ({ id, ok: false, detail })),
    };
  }
}
function gradeRun(task, worktreePath, parsedOutput) {
  const testResult = runTests(task, worktreePath),
    checks = runChecks(task, worktreePath),
    checksPassed = !checks || [...checks.functional, ...checks.decisions].every((c) => c.ok),
    diffResult = checkDiff(task, worktreePath),
    answerResult = checkAnswer(parsedOutput.answer, task.success?.expected_facts || []),
    trajectoryResult = checkTrajectory(parsedOutput),
    constraintResult = checkConstraints(task, worktreePath),
    // Answer-only tasks (no test commands) are graded on their answer, otherwise
    // they can never be solved (tests.total is 0).
    answerOnly = testResult.total === 0,
    testsPassed = !answerOnly && testResult.passed === testResult.total,
    answerPassed = answerResult.total > 0 && answerResult.matched === answerResult.total && !answerResult.skipped;

  return {
    tests: testResult,
    diff: diffResult,
    answer: answerResult,
    trajectory: trajectoryResult,
    constraints: constraintResult,
    ...(checks ? { checks } : {}),
    overall: (answerOnly ? answerPassed : testsPassed) && diffResult.passed && constraintResult.passed && checksPassed,
  };
}
function loadTasksFromDir(dir) {
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const task = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8'));
      return task;
    });
}
function loadTasks(tasksDir, opts) {
  const { only, onlyLong, onlyShort, category } = opts || {},
    shortDir = path.join(tasksDir, 'short'),
    longTasks = loadTasksFromDir(tasksDir),
    shortTasks = loadTasksFromDir(shortDir);
  let tasks;
  if (onlyLong && onlyShort) {
    tasks = [...longTasks, ...shortTasks];
  } else if (onlyLong) {
    tasks = longTasks;
  } else if (onlyShort) {
    tasks = shortTasks;
  } else {
    tasks = [...longTasks, ...shortTasks];
  }
  if (only) {
    tasks = tasks.filter((t) => t.id === only);
  }
  if (category) {
    tasks = tasks.filter((t) => t.category === category);
  }
  tasks.sort((a, b) => a.id.localeCompare(b.id));
  return tasks;
}
function median(values) {
  const sorted = [...values].sort((a, b) => a - b),
    mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
function fmtMs(ms) {
  if (!ms) {
    return 'n/a';
  }
  const s = Math.round(ms / 1000),
    m = !(s < 60) ? Math.floor(s / 60) : undefined;
  if (s < 60) {
    return `${s}s`;
  }
  return `${m}m ${s % 60}s`;
}
function fmtNum(n) {
  if (n === undefined || n === null) {
    return 'n/a';
  }
  return n.toLocaleString();
}
function printReport(results) {
  const sides = ['memory-off', 'memory-on'],
    taskIds = [...new Set(results.map((r) => r.task_id))],
    bySide = {};
  for (const side of sides) {
    const sideResults = results.filter((r) => r.side === side),
      solved = sideResults.filter((r) => r.grade.overall).length,
      testPassed = sideResults.filter(
        (r) => r.grade.tests.passed === r.grade.tests.total && r.grade.tests.total > 0,
      ).length,
      activeTokens = sideResults.map((r) => r.usage.active_tokens || 0),
      wallTimes = sideResults.map((r) => r.elapsed_ms || 0),
      toolCalls = sideResults.map((r) => r.behavior?.tool_calls || 0),
      wrongFile = sideResults.filter((r) => !r.grade.diff.passed).length,
      constraintViolations = sideResults.filter((r) => !r.grade.constraints.passed).length,
      trajectoryScores = sideResults.map((r) => r.grade.trajectory?.score || 0).filter((s) => s > 0),
      linesChanged = sideResults.map((r) => r.grade.diff?.linesChanged || 0),
      readEditRatios = sideResults.map((r) => r.grade.trajectory?.readEditRatio || 0).filter((r) => r > 0);

    bySide[side] = {
      solved: `${solved}/${sideResults.length}`,
      testPassed: `${testPassed}/${sideResults.length}`,
      medianTokens: median(activeTokens),
      medianWallTime: median(wallTimes),
      medianToolCalls: median(toolCalls),
      wrongFileEdits: wrongFile,
      constraintViolations,
      medianTrajectoryScore: trajectoryScores.length > 0 ? median(trajectoryScores).toFixed(2) : 'n/a',
      medianLinesChanged: linesChanged.some((l) => l > 0) ? fmtNum(median(linesChanged)) : 'n/a',
      medianReadEditRatio: readEditRatios.length > 0 ? median(readEditRatios).toFixed(2) : 'n/a',
    };
  }

  // Print table
  {
    const col1 = 24,
      colN = 12,
      rows = (() => {
        benchLog('');
        benchLog(`╔${'═'.repeat(col1 + 2)}╤${'═'.repeat(colN + 2)}╤${'═'.repeat(colN + 2)}╗`);
        benchLog(
          `║${'Metric'.padEnd(col1 + 2)}│${'Memory Off'.padStart(colN + 1)} │${'Memory On'.padStart(colN + 1)} ║`,
        );
        benchLog(`╟${'─'.repeat(col1 + 2)}┼${'─'.repeat(colN + 2)}┼${'─'.repeat(colN + 2)}╢`);

        return [
          ['Tasks solved', bySide['memory-off'].solved, bySide['memory-on'].solved],
          ['Tests passed', bySide['memory-off'].testPassed, bySide['memory-on'].testPassed],
          ['Median active tokens', fmtNum(bySide['memory-off'].medianTokens), fmtNum(bySide['memory-on'].medianTokens)],
          ['Median wall time', fmtMs(bySide['memory-off'].medianWallTime), fmtMs(bySide['memory-on'].medianWallTime)],
          [
            'Median tool calls',
            fmtNum(bySide['memory-off'].medianToolCalls),
            fmtNum(bySide['memory-on'].medianToolCalls),
          ],
          ['Wrong-file edits', String(bySide['memory-off'].wrongFileEdits), String(bySide['memory-on'].wrongFileEdits)],
          [
            'Constraint violations',
            String(bySide['memory-off'].constraintViolations),
            String(bySide['memory-on'].constraintViolations),
          ],
          [
            'Median trajectory score',
            String(bySide['memory-off'].medianTrajectoryScore),
            String(bySide['memory-on'].medianTrajectoryScore),
          ],
          [
            'Median lines changed',
            String(bySide['memory-off'].medianLinesChanged),
            String(bySide['memory-on'].medianLinesChanged),
          ],
          [
            'Median read-before-edit',
            String(bySide['memory-off'].medianReadEditRatio),
            String(bySide['memory-on'].medianReadEditRatio),
          ],
        ];
      })();
    for (const [label, offVal, onVal] of rows) {
      benchLog(
        `║ ${label.padEnd(col1)} ` +
          `│${String(offVal).padStart(colN + 1)} ` +
          `│${String(onVal).padStart(colN + 1)} ` +
          `║`,
      );
    }

    benchLog(`╚${'═'.repeat(col1 + 2)}╧${'═'.repeat(colN + 2)}╧${'═'.repeat(colN + 2)}╝`);
    benchLog('');

    // Per-task detail
    benchLog('Per-task results:');
    for (const taskId of taskIds) {
      for (const side of sides) {
        const taskResults = results.filter((r) => r.task_id === taskId && r.side === side),
          overall = taskResults.filter((r) => r.grade.overall).length,
          tokens = taskResults.map((r) => r.usage.active_tokens || 0),
          tools = taskResults.map((r) => r.behavior?.tool_calls || 0),
          trajScore = taskResults.map((r) => r.grade.trajectory?.score || 0),
          constraints = taskResults.filter((r) => !r.grade.constraints.passed).length,
          lines = taskResults.map((r) => r.grade.diff?.linesChanged || 0);
        benchLog(
          `  ${taskId} (${side}): ${overall}/${taskResults.length} solved, ` +
            `median ${fmtNum(median(tokens))} tokens, ${fmtNum(median(tools))} tools, ` +
            `traj=${median(trajScore).toFixed(2)}, lines=${fmtNum(median(lines))}, ` +
            `constraint_violations=${constraints}`,
        );
      }
    }
  }
}
