#!/usr/bin/env node
const { sqlJson, sqlRun, ensureDb, getDb, jsonOut, parseArgs, MemoryError } = require('./db'),
  { getConfig } = require('./config'),
  { buildCommandMap, buildDeps, getAllUsage } = require('./src/cli/gateway');

{
  // The command map eagerly requires all nine feature routers (~166ms of
  // module load on this machine). Only the help text and the default
  // dispatch path need it — `serve`, `mcp`, `claude-code`, `hermes` and
  // `run` own their entry points and never consult it — so build it
  // lazily and let long-lived server modes skip the cost entirely.
  let commands = null;
  function getCommands() {
    if (!commands) {
      commands = buildCommandMap(buildDeps());
    }
    return commands;
  }

  const args = parseArgs(process.argv),
    cmd = process.argv[2],
    // `lapis run <cmd> --help` belongs to the wrapped command; only `lapis run --help` is ours.
    helpFlagged =
      cmd === 'run' ? ['--help', '-h'].includes(process.argv[3]) : args.help === true || args._.includes('-h'),
    isHelpRequest = cmd === 'help' || cmd === '--help' || cmd === '-h' || helpFlagged;

  // With a broken config.jsonc every command stops here, before it can use the wrong database. Hooks skip instead.
  if (!(['claude-code', 'hermes'].includes(cmd) && process.argv[3] === 'hook')) {
    try {
      getConfig();
    } catch (e) {
      process.stderr.write(`${JSON.stringify({ error: e.message })}\n`);
      process.exit(1);
    }
  }

  if (isHelpRequest) {
    printHelp(getCommands()[cmd] ? cmd : null);
    process.exit(0);
  }

  (async () => {
    if (cmd === 'serve') {
      const { startHttpServer } = require('./src/http/server');
      await startHttpServer({
        host: args.host ?? '127.0.0.1',
        port: (() => {
          const parsed = Number(args.port ?? 9100);
          if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
            console.error(`lapis serve: --port must be an integer between 1 and 65535, got "${args.port}"`);
            process.exit(1);
          }
          return parsed;
        })(),
        apiKey: args['api-key'] ?? args.apiKey ?? null,
      });
      return;
    }

    if (cmd === 'mcp') {
      // MCP transport adapter. startMcpServer owns ensureDb() internally.
      const { startMcpServer } = require('./src/mcp/server');
      await startMcpServer();
      return;
    }

    if (cmd === 'claude-code') {
      const sub = process.argv[3],
        subArgv = process.argv.slice(4);
      try {
        if (sub === 'install') {
          const { runInstall } = require('./src/claude-code/install');
          await runInstall(subArgv);
          return;
        }
        if (sub === 'uninstall') {
          const { runUninstall } = require('./src/claude-code/uninstall');
          await runUninstall(subArgv);
          return;
        }
        if (sub === 'doctor') {
          const { runDoctor } = require('./src/claude-code/doctor'),
            { ok } = runDoctor(subArgv);
          process.exitCode = ok ? 0 : 1;
          return;
        }
        if (sub === 'start') {
          const { runStart } = require('./src/claude-code/daemon');
          await runStart(subArgv);
          return;
        }
        if (sub === 'stop') {
          const { runStop } = require('./src/claude-code/daemon');
          await runStop(subArgv);
          return;
        }
        if (sub === 'gc') {
          const { runGc } = require('./src/claude-code/state-store');
          runGc(subArgv);
          return;
        }
      } catch (e) {
        process.stderr.write(`claude-code ${sub}: ${e instanceof Error ? e.message : String(e)}\n`);
        process.exitCode = 1;
        return;
      }
      // Claude Code hooks bridge. Only `hook` routes here — a missing or unknown
      // Subcommand should not fall through into the hook router (which would
      // Print a confusing hook-specific usage). runHook owns ensureDb() internally.
      if (sub === 'hook') {
        const { runHook } = require('./src/claude-code/hooks');
        await runHook(process.argv.slice(3)); // ['hook', '<event>', ...flags]
        return;
      }
      process.stderr.write(
        `Unknown claude-code subcommand${sub ? ` "${sub}"` : ''}.\n` +
          'Usage: lapis claude-code <install|uninstall|doctor|start|stop|gc|hook …>\n',
      );
      process.exitCode = 2;
      return;
    }

    if (cmd === 'hermes') {
      const sub = process.argv[3],
        subArgv = process.argv.slice(4);
      try {
        if (sub === 'install') {
          const { runInstall } = require('./src/hermes/install');
          await runInstall(subArgv);
          return;
        }
        if (sub === 'uninstall') {
          const { runUninstall } = require('./src/hermes/uninstall');
          await runUninstall(subArgv);
          return;
        }
        if (sub === 'doctor') {
          const { runDoctor } = require('./src/hermes/doctor'),
            { ok } = runDoctor(subArgv);
          process.exitCode = ok ? 0 : 1;
          return;
        }
      } catch (e) {
        process.stderr.write(`hermes ${sub}: ${e instanceof Error ? e.message : String(e)}\n`);
        process.exitCode = 1;
        return;
      }
      // Hermes shell-hook bridge. Only `hook` routes here — a missing or unknown
      // Subcommand should not fall through into the hook router. runHook reads
      // The payload from stdin (Hermes sends hook_event_name in the payload).
      if (sub === 'hook') {
        const { runHook } = require('./src/hermes/hook');
        await runHook();
        return;
      }
      process.stderr.write(
        `Unknown hermes subcommand${sub ? ` "${sub}"` : ''}.\n` +
          'Usage: lapis hermes <install|uninstall|doctor|hook …>\n',
      );
      process.exitCode = 2;
      return;
    }

    if (cmd === 'run') {
      ensureDb();
      const { executeAndCompress, formatTextOutput } = require('./src/cli/commands/token-saver'),
        path = require('node:path'),
        { resolveProjectKey } = require('./src/hooks-engine/project'),
        { getKnownRepos, getKnownProjects } = require('./src/platform/project-db'),
        runArgv = process.argv.slice(3),
        runArgs = [];
      let raw = false,
        text = false,
        remember = false,
        cwd = undefined;

      for (let i = 0; i < runArgv.length; i++) {
        if (runArgv[i] === '--raw' && runArgs.length === 0) {
          raw = true;
        } else if (runArgv[i] === '--text' && runArgs.length === 0) {
          text = true;
        } else if (runArgv[i] === '--remember' && runArgs.length === 0) {
          remember = true;
        } else if (runArgv[i] === '--cwd' && runArgs.length === 0 && runArgv[i + 1]) {
          cwd = runArgv[++i];
        } else {
          runArgs.push(runArgv[i]);
        }
      }

      if (runArgs.length === 0) {
        process.stderr.write(
          `${JSON.stringify({ error: 'Usage: lapis run [--raw] [--text] [--remember] <command...>' })}\n`,
        );
        process.exit(1);
      }

      const result = await executeAndCompress(runArgs, { raw, cwd });

      if (remember && result.summary) {
        try {
          sqlRun(
            `INSERT INTO observations (session_id, type, title, content, project, scope)
           VALUES (?, ?, ?, ?, ?, ?)`,
            [
              'token-saver',
              'command-summary',
              `Command: ${result.command}`,
              result.summary,
              // Same short project key every other write path uses, not the folder path.
              resolveProjectKey(path.resolve(cwd || process.cwd()), getKnownRepos(), getKnownProjects()),
              'project',
            ],
          );
        } catch (e) {
          const reason = e instanceof Error ? e.message : String(e);
          process.stderr.write(`${JSON.stringify({ error: `--remember failed: ${reason}` })}\n`);
        }
      }

      if (text) {
        process.stdout.write(`${formatTextOutput(result)}\n`);
      } else {
        jsonOut(result);
      }

      process.exit(result.exitCode ?? 0);
      return;
    }

    // Verify-scan reads only git, so CI runs never create or migrate a memory DB.
    if (cmd !== 'verify-scan') {
      ensureDb();
    }
    const format = args.format || 'json';

    if (cmd && getCommands()[cmd]) {
      const startTime = typeof performance !== 'undefined' ? performance.now() : Date.now();
      let result;
      try {
        result = await getCommands()[cmd](args);
      } catch (e) {
        if (e instanceof MemoryError) {
          process.stderr.write(`${JSON.stringify({ error: e.message })}\n`);
          process.exit(1);
        }
        throw e;
      }

      if (result && result.error) {
        process.stderr.write(`${JSON.stringify(result)}\n`);
        process.exit(1);
      }

      // These two fire gateway's lazy getters, which load the code-analysis
      // graph — keep them at the use site so server modes never load it.
      const { ANALYSIS_TOOLS, _wrapAnalysis } = require('./src/cli/gateway');
      if (ANALYSIS_TOOLS.has(cmd) && !result.error) {
        const repoName = args.repo;
        if (repoName) {
          const repoRow = sqlJson('SELECT id, path, head_commit FROM code_repos WHERE name = ?', [repoName]);
          if (repoRow.length > 0) {
            jsonOut(_wrapAnalysis(cmd, result, repoRow[0], startTime, format, { getDb }));
            return;
          }
        }
      }

      jsonOut(result);
      // Gate commands (verify-scan) report pass/fail for CI through exit_code.
      if (Number.isInteger(result?.exit_code)) {
        process.exitCode = result.exit_code;
      }
    } else {
      console.error(
        `Usage: lapis <subcommand> [--option value ...]\n       lapis run [--raw] [--text] [--remember] <command...>\nSubcommands: ${[...Object.keys(getCommands()), 'run'].sort().join(', ')}`,
      );
      process.exit(1);
    }
  })();
  function printHelp(targetCmd) {
    const usage = getAllUsage();
    if (targetCmd && usage[targetCmd] !== undefined) {
      const spec = usage[targetCmd];
      process.stdout.write(`Usage: lapis ${targetCmd}${spec ? ` ${spec}` : ''}\n`);
      return;
    }
    if (targetCmd) {
      process.stdout.write(`Usage: lapis ${targetCmd} [options]\n`);
      return;
    }
    {
      const subcommands = [...Object.keys(getCommands()), 'run'].sort();
      process.stdout.write(
        `Usage: lapis <subcommand> [--option value ...]\n` +
          `       lapis run [--raw] [--text] [--remember] <command...>\n` +
          `Subcommands: ${subcommands.join(', ')}\n`,
      );
    }
  }
}
