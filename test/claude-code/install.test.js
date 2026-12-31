const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os'),
  { execFileSync } = require('node:child_process'),
  install = require('../../src/claude-code/install'),
  { runInstall } = install,
  { runUninstall } = require('../../src/claude-code/uninstall'),
  doctor = require('../../src/claude-code/doctor'),
  { parseRoleFilter } = require('../../src/claude-code/hooks'),
  { handlePostToolUse } = require('../../src/claude-code/handlers/post-tool-use'),
  realStateStore = require('../../src/claude-code/state-store'),
  { postToolRole, preToolRole, mcpToolName } = require('../../src/claude-code/tool-map');

// ---- helpers ----

function makeIo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-cc-install-')),
    cwd = path.join(root, 'project'),
    home = path.join(root, 'home'),
    lines = (() => {
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(home, { recursive: true });

      return [];
    })();
  return { cwd, home, log: (l) => lines.push(l), lines, root };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function allHandlers(settings, event) {
  return (settings.hooks[event] || []).flatMap((g) => g.hooks || []);
}

// =====================================================================
// RunInstall — default project-scoped install
// =====================================================================

describe('claude-code install: default (npx, project scope)', () => {
  let io;
  beforeEach(async () => {
    io = makeIo();
    await runInstall([], io);
  });

  test('.mcp.json gets the committable npx server entry', async () => {
    const mcp = readJson(path.join(io.cwd, '.mcp.json'));
    expect(mcp.mcpServers.lapis).toEqual({
      command: 'npx',
      args: ['-y', '@genegulanesjr/lapis', 'mcp'],
    });
  });

  test('hooks land in .claude/settings.json, never settings.local.json', async () => {
    expect(fs.existsSync(path.join(io.cwd, '.claude', 'settings.json'))).toBe(true);
    expect(fs.existsSync(path.join(io.cwd, '.claude', 'settings.local.json'))).toBe(false);
    expect(fs.existsSync(path.join(io.home, '.claude', 'settings.json'))).toBe(false);
  });

  test('SessionStart has separate startup|resume|clear|fork and compact matcher groups', async () => {
    const settings = readJson(path.join(io.cwd, '.claude', 'settings.json')),
      matchers = settings.hooks.SessionStart.map((g) => g.matcher);
    expect(matchers).toEqual(['startup|resume|clear|fork', 'compact']);
  });

  test('every handler is exec-form (command + args array) invoking claude-code hook <Event>', async () => {
    const settings = readJson(path.join(io.cwd, '.claude', 'settings.json'));
    for (const event of Object.keys(settings.hooks)) {
      for (const h of allHandlers(settings, event)) {
        expect(h.type).toBe('command');
        expect(h.command).toBe('npx');
        expect(Array.isArray(h.args)).toBe(true);
        expect(h.args.slice(0, 4)).toEqual(['-y', '@genegulanesjr/lapis', 'claude-code', 'hook']);
        expect(h.args[4]).toBe(event);
      }
    }
  });

  test('PreToolUse: Read|Grep|Glob (timeout 15), a single bare Bash matcher, mcp__lapis__.* cadence', async () => {
    const settings = readJson(path.join(io.cwd, '.claude', 'settings.json')),
      groups = settings.hooks.PreToolUse;
    expect(groups.map((g) => g.matcher)).toEqual(['Read|Grep|Glob', 'Bash', 'mcp__lapis__.*']);
    expect(groups[0].hooks[0].timeout).toBe(15);
    // Bash is one handler with NO `if` prefix rule — the handler classifies
    // Compound commands itself (#225, #226).
    expect(groups[1].hooks).toHaveLength(1);
    expect(groups[1].hooks[0].if).toBeUndefined();
    expect(groups[1].hooks[0].timeout).toBe(15);
  });

  test('always-fire events carry NO matcher', async () => {
    const settings = readJson(path.join(io.cwd, '.claude', 'settings.json'));
    for (const event of ['UserPromptSubmit', 'Stop', 'SessionEnd']) {
      for (const group of settings.hooks[event]) {
        expect(group.matcher).toBeUndefined();
      }
    }
  });

  test('PostToolUse only matches tools that have a PostToolUse role (#395)', async () => {
    const settings = readJson(path.join(io.cwd, '.claude', 'settings.json')),
      groups = settings.hooks.PostToolUse,
      matches = (group, tool) => new RegExp(`^(?:${group.matcher})$`).test(tool),
      [syncGroup, bashGroup] = groups;
    expect(groups).toHaveLength(2);
    expect(syncGroup.hooks[0].async).toBeUndefined();
    expect(bashGroup.matcher).toBe('Bash');
    expect(bashGroup.hooks[0].async).toBe(true);
    for (const tool of ['Write', 'Edit', 'MultiEdit', 'mcp__lapis__memory-save', 'mcp__lapis__memory-code']) {
      expect(postToolRole(tool)).not.toBeNull();
      expect(matches(syncGroup, tool)).toBe(true);
    }
    for (const tool of ['Read', 'Grep', 'Glob', 'TodoWrite', 'WebFetch', 'Task', 'mcp__other__memory-save']) {
      expect(groups.some((g) => matches(g, tool))).toBe(false);
    }
  });

  test('heavy handlers are async: Stop, and the PostToolUse git-trust split', async () => {
    const settings = readJson(path.join(io.cwd, '.claude', 'settings.json')),
      stop = allHandlers(settings, 'Stop'),
      post = (() => {
        // Capture/checkpoint Stop is async; only the check gate is synchronous (it must be able to block).
        expect(stop).toHaveLength(2);
        expect(stop.find((h) => h.async).args.slice(5)).toEqual(['--skip', 'verify-gate']);
        expect(stop.find((h) => !h.async).args.slice(5)).toEqual(['--only', 'verify-gate']);
        const failure = allHandlers(settings, 'PostToolUseFailure');
        expect(failure).toHaveLength(1);
        expect(failure[0].async).toBe(true);

        return allHandlers(settings, 'PostToolUse');
      })();
    expect(post).toHaveLength(2);
    {
      const sync = post.find((h) => !h.async),
        asyncH = post.find((h) => h.async);
      expect(sync.args.slice(5)).toEqual(['--skip', 'git-trust']);
      expect(asyncH.args.slice(5)).toEqual(['--only', 'git-trust']);
      // No `if` prefix rule on git-trust: GIT_TRUST_OP_RE classifies compound
      // Commands like `cd repo && git pull` (#225).
      expect(asyncH.if).toBeUndefined();
    }
  });

  test('CLAUDE.md protocol block is written between delimiters', async () => {
    const md = fs.readFileSync(path.join(io.cwd, '.claude', 'CLAUDE.md'), 'utf8');
    expect(md).toContain('<!-- lapis:start -->');
    expect(md).toContain('<!-- lapis:end -->');
    expect(md).toContain('**What**');
    expect(md).toContain('memory-code');
    expect(md).toContain('`search` by words'); // not a semantic one
  });

  test('output surfaces the project .mcp.json first-use approval requirement', async () => {
    expect(io.lines.join('\n')).toContain('Pending approval');
  });
});

// =====================================================================
// Idempotency + dedupe
// =====================================================================

describe('claude-code install: idempotency', () => {
  test('re-install produces byte-identical config (no duplicate handlers or servers)', async () => {
    const io = makeIo();
    await runInstall(['--auto-allow'], io);
    {
      const settingsPath = path.join(io.cwd, '.claude', 'settings.json'),
        mcpPath = path.join(io.cwd, '.mcp.json'),
        firstSettings = fs.readFileSync(settingsPath, 'utf8'),
        firstMcp = fs.readFileSync(mcpPath, 'utf8'),
        firstMd = fs.readFileSync(path.join(io.cwd, '.claude', 'CLAUDE.md'), 'utf8');

      await runInstall(['--auto-allow'], io);
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(firstSettings);
      expect(fs.readFileSync(mcpPath, 'utf8')).toBe(firstMcp);
      expect(fs.readFileSync(path.join(io.cwd, '.claude', 'CLAUDE.md'), 'utf8')).toBe(firstMd);
    }
  });

  test('renaming via --mcp-name removes the stale same-command entry (dedupe by command string)', async () => {
    const io = makeIo();
    await runInstall([], io);
    await runInstall(['--mcp-name', 'pi-memory'], io);
    const mcp = readJson(path.join(io.cwd, '.mcp.json'));
    expect(Object.keys(mcp.mcpServers)).toEqual(['pi-memory']);
  });

  test('custom --mcp-name propagates to the PreToolUse MCP matcher', async () => {
    const io = makeIo();
    await runInstall(['--mcp-name', 'pi-memory'], io);
    const settings = readJson(path.join(io.cwd, '.claude', 'settings.json'));
    expect(settings.hooks.PreToolUse.map((g) => g.matcher)).toContain('mcp__pi-memory__.*');
  });
});

// =====================================================================
// --global
// =====================================================================

describe('claude-code install: --global', () => {
  test('MCP goes to ~/.claude.json user scope, hooks to ~/.claude/settings.json', async () => {
    const io = makeIo();
    await runInstall(['--global'], io);

    const claudeJson = readJson(path.join(io.home, '.claude.json')),
      settings = (() => {
        expect(claudeJson.mcpServers.lapis.command).toBe('npx');
        expect(claudeJson.projects).toBeUndefined();

        return readJson(path.join(io.home, '.claude', 'settings.json'));
      })();
    expect(settings.hooks.SessionStart).toBeDefined();

    // Project-scoped files stay untouched.
    expect(fs.existsSync(path.join(io.cwd, '.mcp.json'))).toBe(false);
    expect(fs.existsSync(path.join(io.cwd, '.claude', 'settings.json'))).toBe(false);

    // CLAUDE.md goes to the user scope too.
    expect(fs.existsSync(path.join(io.home, '.claude', 'CLAUDE.md'))).toBe(true);
  });
});

// =====================================================================
// Machine-specific --bin
// =====================================================================

describe('claude-code install: machine-specific --bin', () => {
  test('hooks route to settings.local.json, MCP to ~/.claude.json local scope; committable files untouched', async () => {
    const io = makeIo(),
      bin = path.join(io.root, 'clone', 'memory-store.js');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '// stub', 'utf8');

    await runInstall(['--bin', bin], io);

    // NOT in committable files.
    expect(fs.existsSync(path.join(io.cwd, '.mcp.json'))).toBe(false);
    expect(fs.existsSync(path.join(io.cwd, '.claude', 'settings.json'))).toBe(false);

    const local = readJson(path.join(io.cwd, '.claude', 'settings.local.json')),
      handler = local.hooks.SessionStart[0].hooks[0],
      claudeJson = (() => {
        expect(handler.command).toBe('node');
        expect(handler.args[0]).toBe(bin);

        return readJson(path.join(io.home, '.claude.json'));
      })();
    expect(claudeJson.mcpServers).toBeUndefined(); // Not user scope
    expect(claudeJson.projects[install.claudeProjectKey(io.cwd)].mcpServers.lapis).toEqual({
      command: 'node',
      args: [bin, 'mcp'],
    });
  });

  test('a bin inside the project is rewritten to ${CLAUDE_PROJECT_DIR} in hook args only', async () => {
    const io = makeIo(),
      bin = path.join(io.cwd, 'vendor', 'lapis', 'memory-store.js');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '// stub', 'utf8');

    await runInstall(['--bin', bin], io);

    const local = readJson(path.join(io.cwd, '.claude', 'settings.local.json')),
      handler = local.hooks.SessionStart[0].hooks[0],
      claudeJson = (() => {
        expect(handler.args[0]).toBe('${CLAUDE_PROJECT_DIR}/vendor/lapis/memory-store.js');

        // MCP servers do not receive CLAUDE_PROJECT_DIR → absolute path there.

        return readJson(path.join(io.home, '.claude.json'));
      })();
    expect(claudeJson.projects[install.claudeProjectKey(io.cwd)].mcpServers.lapis.args[0]).toBe(bin);
  });

  test('a bare --bin name is treated as PATH-relative (committable global-bin mode)', async () => {
    const io = makeIo();
    await runInstall(['--bin', 'lapis'], io);
    const mcp = readJson(path.join(io.cwd, '.mcp.json')),
      settings = (() => {
        expect(mcp.mcpServers.lapis).toEqual({ command: 'lapis', args: ['mcp'] });

        return readJson(path.join(io.cwd, '.claude', 'settings.json'));
      })();
    expect(settings.hooks.SessionStart[0].hooks[0].command).toBe('lapis');
  });
});

// =====================================================================
// One kind of install after another
// =====================================================================

describe('claude-code install: after an install of another kind', () => {
  const foreign = { matcher: 'Write', hooks: [{ type: 'command', command: 'my-linter', args: [] }] };
  let io, files, checkout;
  beforeEach(() => {
    io = makeIo();
    files = install.configPaths(io);
    checkout = ['--bin', path.join(io.root, 'clone', 'memory-store.js')];
  });

  const settings = (file) => (fs.existsSync(file) ? readJson(file) : { hooks: {} }),
    // Claude Code runs the hooks of all three files, an identical one only once.
    runs = () =>
      new Set(
        [files.userSettings, files.projectSettings, files.localSettings]
          .flatMap((file) => allHandlers(settings(file), 'UserPromptSubmit'))
          .map((h) => JSON.stringify([h.command, h.args])),
      ).size,
    addForeignHook = (file) => {
      const json = readJson(file);
      json.hooks.PreToolUse.push(foreign);
      fs.writeFileSync(file, JSON.stringify(json), 'utf8');
    },
    localServers = () => readJson(files.claudeJson).projects?.[install.claudeProjectKey(io.cwd)]?.mcpServers,
    // What the last install said, without what the ones before it said.
    said = async (argv) => {
      io.lines.length = 0;
      await runInstall(argv, io);
      return io.lines.join('\n');
    };

  test('it replaces the earlier one in the files of this project, and keeps the hooks of others', async () => {
    await runInstall(checkout, io);
    addForeignHook(files.localSettings);
    const toDefault = await said([]);
    expect(runs()).toBe(1);
    expect(readJson(files.localSettings).hooks).toEqual({ PreToolUse: [foreign] });
    // Claude Code would use the local server, not the new one.
    expect(localServers()).toEqual({});
    expect(toDefault).toContain(`Removed the earlier install from ${files.localSettings}`);
    expect(toDefault).not.toContain('Warning');

    addForeignHook(files.projectSettings);
    await runInstall(checkout, io);
    expect(runs()).toBe(1);
    expect(readJson(files.projectSettings).hooks).toEqual({ PreToolUse: [foreign] });
    expect(fs.existsSync(files.projectMcp)).toBe(false);

    await runInstall(['--global'], io);
    expect(runs()).toBe(1);
    expect(localServers()).toEqual({});
    expect(readJson(files.claudeJson).mcpServers.lapis.command).toBe('npx');
  });

  test('it leaves a file that is in git to the team, and says that the hooks run twice', async () => {
    const git = (...args) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
        cwd: io.cwd,
      });
    await runInstall([], io);
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'LaPis for the team');
    const output = await said(checkout);
    expect(git('status', '--porcelain', '--untracked-files=no').toString()).toBe('');
    expect(output).toMatch(/Warning: .*settings\.json has LaPis hooks too, so every hook runs twice/);

    // The way back that the warning names.
    expect(await said([])).not.toContain('Warning');
    expect(runs()).toBe(1);
    expect(git('status', '--porcelain', '--untracked-files=no').toString()).toBe('');
  });

  test('an install for one project never touches the one for all projects', async () => {
    await runInstall(['--global'], io);
    const before = fs.readFileSync(files.userSettings, 'utf8');
    expect(await said([])).not.toContain('Warning'); // the same command: Claude Code runs it once
    expect(await said(checkout)).toMatch(/Warning: .*settings\.json has LaPis hooks too, so every hook runs twice/);
    expect(fs.readFileSync(files.userSettings, 'utf8')).toBe(before);
    expect(readJson(files.claudeJson).mcpServers.lapis.command).toBe('npx');
  });

  test('in the home folder, whose project settings are those of all projects, it touches neither', async () => {
    io.cwd = io.home;
    files = install.configPaths(io);
    await runInstall(['--global'], io);
    const before = fs.readFileSync(files.userSettings, 'utf8');
    expect(await said(checkout)).toContain('They are for all your projects');
    expect(fs.readFileSync(files.userSettings, 'utf8')).toBe(before);
  });

  test('a corrupt file of the earlier install stops the new one before it changes anything', async () => {
    fs.mkdirSync(path.dirname(files.localSettings), { recursive: true });
    fs.writeFileSync(files.localSettings, '{ not json', 'utf8');
    await expect(runInstall([], io)).rejects.toThrow(/corrupt JSON/);
    expect(fs.existsSync(files.projectSettings)).toBe(false);
    expect(fs.existsSync(files.projectMcp)).toBe(false);
  });
});

// =====================================================================
// --auto-allow / --no-claude-md / flag validation
// =====================================================================

describe('claude-code install: optional flags', () => {
  test('--auto-allow adds permissions.allow mcp__lapis__* (default off)', async () => {
    const io = makeIo();
    await runInstall([], io);
    let settings = readJson(path.join(io.cwd, '.claude', 'settings.json'));
    expect(settings.permissions).toBeUndefined();

    await runInstall(['--auto-allow'], io);
    settings = readJson(path.join(io.cwd, '.claude', 'settings.json'));
    expect(settings.permissions.allow).toEqual(['mcp__lapis__*']);
  });

  test('--no-claude-md skips the CLAUDE.md block', async () => {
    const io = makeIo();
    await runInstall(['--no-claude-md'], io);
    expect(fs.existsSync(path.join(io.cwd, '.claude', 'CLAUDE.md'))).toBe(false);
  });

  test('unknown flags and malformed --mcp-name throw', async () => {
    expect(() => install.parseFlags(['--bogus'])).toThrow(/Unknown flag/);
    expect(() => install.parseFlags(['--mcp-name', 'bad name!'])).toThrow(/mcp-name/);
    expect(() => install.parseFlags(['--bin'])).toThrow(/--bin/);
    expect(() => install.parseFlags(['--daemon-port', '0'])).toThrow(/daemon-port/);
  });

  test('--daemon invokes detached daemon start with --daemon-port', async () => {
    const io = makeIo(),
      daemonMod = require('../../src/claude-code/daemon'),
      startSpy = vi.spyOn(daemonMod, 'runStart').mockResolvedValue({
        pid: 12345,
        port: 9200,
        host: '127.0.0.1',
      }),
      result = await runInstall(['--daemon', '--daemon-port', '9200'], io);

    expect(startSpy).toHaveBeenCalledWith(['--detached', '--port', '9200'], io);
    expect(result.daemon.port).toBe(9200);
    expect(io.lines.some((l) => l.includes('daemon dispatch'))).toBe(true);
    startSpy.mockRestore();
  });
});

// =====================================================================
// Preserving unrelated config
// =====================================================================

describe('claude-code install: leaves unrelated config intact', () => {
  function seedForeignConfig(io) {
    fs.mkdirSync(path.join(io.cwd, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(io.cwd, '.mcp.json'),
      JSON.stringify({ mcpServers: { other: { command: 'other-tool', args: ['serve'] } } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(io.cwd, '.claude', 'settings.json'),
      JSON.stringify({
        model: 'opus',
        permissions: { allow: ['Bash(npm test)'] },
        hooks: {
          PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'my-linter', args: [] }] }],
        },
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(io.cwd, '.claude', 'CLAUDE.md'), '# My project notes\n\nKeep these.\n', 'utf8');
  }

  test('install keeps foreign servers, hooks, permissions, and CLAUDE.md prose', async () => {
    const io = makeIo();
    seedForeignConfig(io);
    await runInstall(['--auto-allow'], io);

    const mcp = readJson(path.join(io.cwd, '.mcp.json')),
      settings = (() => {
        expect(mcp.mcpServers.other).toEqual({ command: 'other-tool', args: ['serve'] });
        expect(mcp.mcpServers.lapis).toBeDefined();

        return readJson(path.join(io.cwd, '.claude', 'settings.json'));
      })();
    expect(settings.model).toBe('opus');
    expect(settings.permissions.allow).toEqual(['Bash(npm test)', 'mcp__lapis__*']);
    const preGroups = settings.hooks.PreToolUse,
      md = (() => {
        expect(preGroups[0]).toEqual({
          matcher: 'Write',
          hooks: [{ type: 'command', command: 'my-linter', args: [] }],
        });

        return fs.readFileSync(path.join(io.cwd, '.claude', 'CLAUDE.md'), 'utf8');
      })();
    expect(md).toContain('# My project notes');
    expect(md).toContain('<!-- lapis:start -->');
  });

  test('uninstall restores the foreign config exactly and drops lapis-only files', async () => {
    const io = makeIo();
    seedForeignConfig(io);
    await runInstall(['--auto-allow'], io);
    await runUninstall([], io);

    const mcp = readJson(path.join(io.cwd, '.mcp.json')),
      settings = (() => {
        expect(mcp).toEqual({ mcpServers: { other: { command: 'other-tool', args: ['serve'] } } });

        return readJson(path.join(io.cwd, '.claude', 'settings.json'));
      })(),
      md = (() => {
        expect(settings).toEqual({
          model: 'opus',
          permissions: { allow: ['Bash(npm test)'] },
          hooks: {
            PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'my-linter', args: [] }] }],
          },
        });

        return fs.readFileSync(path.join(io.cwd, '.claude', 'CLAUDE.md'), 'utf8');
      })();
    expect(md).toContain('# My project notes');
    expect(md).not.toContain('<!-- lapis:start -->');
  });

  test('refuses to clobber a corrupt settings file — and writes NOTHING (no partial install)', async () => {
    const io = makeIo();
    fs.mkdirSync(path.join(io.cwd, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(io.cwd, '.claude', 'settings.json'), '{ not json', 'utf8');
    await expect(runInstall([], io)).rejects.toThrow(/corrupt JSON/);
    expect(fs.readFileSync(path.join(io.cwd, '.claude', 'settings.json'), 'utf8')).toBe('{ not json');
    // All reads happen before any write: .mcp.json must not have been created.
    expect(fs.existsSync(path.join(io.cwd, '.mcp.json'))).toBe(false);
  });

  test('a user hook whose script path merely contains "claude-code"/"hook" survives install and uninstall', async () => {
    const io = makeIo(),
      foreign = {
        type: 'command',
        command: '/home/me/.claude/claude-code-hook.sh',
        args: ['--fast'],
      };
    fs.mkdirSync(path.join(io.cwd, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(io.cwd, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { Stop: [{ hooks: [foreign] }] } }),
      'utf8',
    );

    await runInstall([], io);
    let settings = readJson(path.join(io.cwd, '.claude', 'settings.json'));
    expect(settings.hooks.Stop[0].hooks).toContainEqual(foreign);

    await runUninstall([], io);
    settings = readJson(path.join(io.cwd, '.claude', 'settings.json'));
    expect(settings).toEqual({ hooks: { Stop: [{ hooks: [foreign] }] } });
  });

  test('uninstall keeps look-alike MCP servers (generic cli.js, lapis-* prefixed bins)', async () => {
    const io = makeIo(),
      mcpPath = path.join(io.cwd, '.mcp.json'),
      others = {
        'my-tool': { command: 'node', args: ['./tools/cli.js', 'mcp'] },
        'lapis-dashboard': { command: 'lapis-dashboard', args: ['mcp'] },
      };
    await runInstall([], io);
    fs.writeFileSync(mcpPath, JSON.stringify({ mcpServers: { ...readJson(mcpPath).mcpServers, ...others } }), 'utf8');

    await runUninstall([], io);
    expect(readJson(mcpPath)).toEqual({ mcpServers: others });
    // LaPis's own cli.js (next to memory-store.js) and exact bin names still match.
    expect(install.isLapisMcpEntry({ command: 'node', args: [path.join(__dirname, '../../cli.js'), 'mcp'] })).toBe(
      true,
    );
    expect(install.isLapisMcpEntry({ command: 'lapis-mcp.cmd', args: ['mcp'] })).toBe(true);
  });

  test('unrelated ~/.claude.json content (OAuth state, other projects) survives a --bin install + uninstall', async () => {
    const io = makeIo(),
      claudeJsonPath = path.join(io.home, '.claude.json'),
      foreign = {
        oauthAccount: { accountUuid: 'abc-123', emailAddress: 'me@example.com' },
        projects: { '/other/project': { allowedTools: ['Bash'], history: [{ display: 'hi' }] } },
        mcpServers: { linear: { type: 'http', url: 'https://mcp.linear.app/sse' } },
      },
      bin = (() => {
        fs.writeFileSync(claudeJsonPath, JSON.stringify(foreign), 'utf8');

        return path.join(io.root, 'clone', 'memory-store.js');
      })();
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '// stub', 'utf8');

    await runInstall(['--bin', bin], io);
    let claudeJson = readJson(claudeJsonPath);
    expect(claudeJson.oauthAccount).toEqual(foreign.oauthAccount);
    expect(claudeJson.projects['/other/project']).toEqual(foreign.projects['/other/project']);
    expect(claudeJson.mcpServers).toEqual(foreign.mcpServers); // User scope untouched
    expect(claudeJson.projects[install.claudeProjectKey(io.cwd)].mcpServers.lapis).toBeDefined();

    await runUninstall([], io);
    claudeJson = readJson(claudeJsonPath);
    expect(claudeJson).toEqual(foreign);
  });

  test('re-install with the same --bin is byte-identical in ~/.claude.json and settings.local.json', async () => {
    const io = makeIo(),
      bin = path.join(io.root, 'clone', 'memory-store.js');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '// stub', 'utf8');
    await runInstall(['--bin', bin], io);
    const claudeJsonPath = path.join(io.home, '.claude.json'),
      localPath = path.join(io.cwd, '.claude', 'settings.local.json'),
      firstClaudeJson = fs.readFileSync(claudeJsonPath, 'utf8'),
      firstLocal = fs.readFileSync(localPath, 'utf8');

    await runInstall(['--bin', bin], io);
    expect(fs.readFileSync(claudeJsonPath, 'utf8')).toBe(firstClaudeJson);
    expect(fs.readFileSync(localPath, 'utf8')).toBe(firstLocal);
  });
});

// =====================================================================
// Uninstall
// =====================================================================

describe('claude-code uninstall', () => {
  test('a clean project install is fully reversed (files removed when empty)', async () => {
    const io = makeIo();
    await runInstall([], io);
    const { cleaned } = await runUninstall([], io);
    expect(cleaned.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(io.cwd, '.mcp.json'))).toBe(false);
    expect(fs.existsSync(path.join(io.cwd, '.claude', 'settings.json'))).toBe(false);
    expect(fs.existsSync(path.join(io.cwd, '.claude', 'CLAUDE.md'))).toBe(false);
  });

  test('--global uninstall reverses a --global install', async () => {
    const io = makeIo();
    await runInstall(['--global'], io);
    await runUninstall(['--global'], io);
    expect(fs.existsSync(path.join(io.home, '.claude', 'settings.json'))).toBe(false);
    expect(fs.existsSync(path.join(io.home, '.claude', 'CLAUDE.md'))).toBe(false);
    // ~/.claude.json is never deleted, but the lapis entry is gone.
    const claudeJson = readJson(path.join(io.home, '.claude.json'));
    expect(claudeJson.mcpServers?.lapis).toBeUndefined();
  });

  test('uninstall reverses a machine-specific --bin install (local scope entry removed)', async () => {
    const io = makeIo(),
      bin = path.join(io.root, 'clone', 'memory-store.js');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '// stub', 'utf8');
    await runInstall(['--bin', bin], io);
    await runUninstall([], io);
    expect(fs.existsSync(path.join(io.cwd, '.claude', 'settings.local.json'))).toBe(false);
    const claudeJson = readJson(path.join(io.home, '.claude.json'));
    expect(claudeJson.projects?.[install.claudeProjectKey(io.cwd)]?.mcpServers?.lapis).toBeUndefined();
  });

  test('claudeProjectKey uses forward slashes on win32 only (#385)', () => {
    expect(install.claudeProjectKey('C:\\Users\\me\\proj', 'win32')).toBe('C:/Users/me/proj');
    expect(install.claudeProjectKey('/home/me/proj', 'linux')).toBe('/home/me/proj');
  });

  test('uninstall also removes a local entry stored under the raw cwd key (pre-#385 installs)', async () => {
    const io = makeIo(),
      claudeJsonPath = path.join(io.home, '.claude.json'),
      bin = path.join(io.root, 'clone', 'memory-store.js');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '// stub', 'utf8');
    fs.writeFileSync(
      claudeJsonPath,
      JSON.stringify({ projects: { [io.cwd]: { mcpServers: { lapis: { command: 'node', args: [bin, 'mcp'] } } } } }),
      'utf8',
    );
    await runUninstall([], io);
    expect(readJson(claudeJsonPath).projects?.[io.cwd]?.mcpServers?.lapis).toBeUndefined();
  });

  test('uninstall without --mcp-name still reverses an install that used a custom name', async () => {
    const io = makeIo();
    await runInstall(['--mcp-name', 'pi-memory', '--auto-allow'], io);
    await runUninstall([], io);
    expect(fs.existsSync(path.join(io.cwd, '.mcp.json'))).toBe(false);
    expect(fs.existsSync(path.join(io.cwd, '.claude', 'settings.json'))).toBe(false);
  });

  test('does not remove a same-named server that is not LaPis (sentinel identity)', async () => {
    const io = makeIo();
    fs.writeFileSync(
      path.join(io.cwd, '.mcp.json'),
      JSON.stringify({ mcpServers: { lapis: { command: 'someone-elses-tool', args: ['start'] } } }),
      'utf8',
    );
    await runUninstall([], io);
    const mcp = readJson(path.join(io.cwd, '.mcp.json'));
    expect(mcp.mcpServers.lapis).toEqual({ command: 'someone-elses-tool', args: ['start'] });
  });

  test('is a no-op on a machine with no LaPis config', async () => {
    const io = makeIo(),
      { cleaned } = await runUninstall([], io);
    expect(cleaned).toEqual([]);
  });

  test('stops the daemon when a lockfile is present', async () => {
    const io = makeIo(),
      lockfilePath = path.join(io.root, 'claude-daemon.json'),
      daemonMod = require('../../src/claude-code/daemon'),
      stopSpy = (() => {
        daemonMod.writeLockfile({ pid: 999999999, port: 9100, host: '127.0.0.1' }, lockfilePath);

        return vi.spyOn(daemonMod, 'runStop').mockResolvedValue({ stopped: true });
      })();
    await runInstall([], io);
    await runUninstall([], { ...io, lockfilePath });

    expect(stopSpy).toHaveBeenCalledWith([], expect.objectContaining({ lockfilePath }));
    stopSpy.mockRestore();
  });
});

// =====================================================================
// Doctor
// =====================================================================

describe('claude-code doctor', () => {
  const fakeDbOk = {
    ensureDb: () => {},
    getDb: () => ({ prepare: () => ({ get: () => ({ 1: 1 }) }) }),
    get DB_PATH() {
      return doctorDbPath;
    },
  };
  let doctorDbPath;

  function makeDoctorIo(io) {
    doctorDbPath = path.join(io.home, 'memory.db');
    fs.writeFileSync(doctorDbPath, '', 'utf8');
    const stateDir = path.join(io.home, 'claude-sessions');
    return {
      ...io,
      db: fakeDbOk,
      requireModule: () => ({}),
      stateStore: { DEFAULT_DIR: stateDir },
      env: { PATH: io.root },
    };
  }

  test('all checks pass after an install when command/DB/state resolve', async () => {
    const io = makeIo();
    // Fake `npx` on the doctor's PATH (Windows resolves it through PATHEXT, e.g. npx.cmd).
    fs.writeFileSync(path.join(io.root, process.platform === 'win32' ? 'npx.cmd' : 'npx'), '#!/bin/sh\n', {
      mode: 0o755,
    });
    await runInstall([], io);

    const { ok, checks } = doctor.runDoctor([], makeDoctorIo(io));
    expect(checks.map((c) => [c.name, c.ok])).toEqual([
      ['better-sqlite3 native module', true],
      ['database', true],
      ['MCP server config', true],
      ['hooks config', true],
      ['session state store', true],
    ]);
    expect(ok).toBe(true);
  });

  test('fails with guidance when nothing is installed', async () => {
    const io = makeIo(),
      { ok, checks } = doctor.runDoctor([], makeDoctorIo(io)),
      mcpCheck = (() => {
        expect(ok).toBe(false);

        return checks.find((c) => c.name === 'MCP server config');
      })();
    expect(mcpCheck.ok).toBe(false);
    expect(mcpCheck.detail).toContain('lapis claude-code install');
    expect(checks.find((c) => c.name === 'hooks config').ok).toBe(false);
  });

  test('flags two installs that make every hook run twice', async () => {
    const io = makeIo(),
      hooks = () => doctor.runDoctor([], makeDoctorIo(io)).checks.find((c) => c.name === 'hooks config');
    await runInstall(['--global'], io);
    await runInstall(['--bin', path.join(io.root, 'clone', 'memory-store.js')], io);
    expect(hooks()).toMatchObject({ ok: false, detail: expect.stringContaining('every hook runs twice') });

    await runInstall([], io); // the same command as for all projects: Claude Code runs it once
    expect(hooks().ok).toBe(true);
  });

  test('checks the server that Claude Code uses when two scopes have one: the local one', async () => {
    const io = makeIo(),
      files = install.configPaths(io);
    await runInstall([], io);
    const project = fs.readFileSync(files.projectMcp, 'utf8');
    await runInstall(['--bin', path.join(io.root, 'clone', 'memory-store.js')], io);
    fs.writeFileSync(files.projectMcp, project, 'utf8'); // a teammate's commit brings it back
    expect(doctor.findMcpEntry(files, 'lapis', io.cwd).scope).toBe('local');
  });

  test('flags an MCP command that does not resolve on PATH', async () => {
    const io = makeIo();
    await runInstall([], io); // Npx entry, but no npx on the fake PATH
    const { checks } = doctor.runDoctor([], makeDoctorIo(io)),
      mcpCheck = checks.find((c) => c.name === 'MCP server config');
    expect(mcpCheck.ok).toBe(false);
    expect(mcpCheck.detail).toContain('not found on PATH');
  });

  test('flags a broken native module and unwritable DB', async () => {
    const io = makeIo();
    await runInstall([], io);
    const base = makeDoctorIo(io),
      { checks } = doctor.runDoctor([], {
        ...base,
        requireModule: () => {
          throw new Error('bindings missing');
        },
        db: {
          ensureDb: () => {
            throw new Error('EACCES: permission denied');
          },
        },
      });
    expect(checks.find((c) => c.name === 'better-sqlite3 native module').ok).toBe(false);
    expect(checks.find((c) => c.name === 'database').ok).toBe(false);
    expect(checks.find((c) => c.name === 'database').detail).toContain('EACCES');
  });

  test('validates a node-script (--bin) MCP entry by script existence', async () => {
    const io = makeIo(),
      bin = path.join(io.root, 'clone', 'memory-store.js');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '// stub', 'utf8');
    await runInstall(['--bin', bin], io);

    let result = doctor.runDoctor([], makeDoctorIo(io));
    expect(result.checks.find((c) => c.name === 'MCP server config').ok).toBe(true);

    fs.unlinkSync(bin);
    result = doctor.runDoctor([], makeDoctorIo(io));
    const mcpCheck = result.checks.find((c) => c.name === 'MCP server config');
    expect(mcpCheck.ok).toBe(false);
    expect(mcpCheck.detail).toContain('script not found');
  });
});

// =====================================================================
// PostToolUse role filter (--skip / --only from the install config)
// =====================================================================

describe('claude-code hook role filter', () => {
  test('parseRoleFilter reads --only / --skip after the event name', async () => {
    expect(parseRoleFilter(['hook', 'PostToolUse'])).toBeUndefined();
    expect(parseRoleFilter(['hook', 'PostToolUse', '--only', 'git-trust'])).toEqual({
      only: 'git-trust',
      skip: undefined,
    });
    expect(parseRoleFilter(['hook', 'PostToolUse', '--skip', 'git-trust'])).toEqual({
      only: undefined,
      skip: 'git-trust',
    });
  });

  function makeStateStore() {
    const map = new Map();
    return {
      loadState: (id) => map.get(id) || realStateStore.defaultState(),
      saveState: (id, s) => map.set(id, s),
      mutateState: async (id, mutator) => {
        const s = map.get(id) || realStateStore.defaultState(),
          r = await mutator(s);
        map.set(id, s);
        return r;
      },
      _peek: (id) => map.get(id),
    };
  }

  test('--skip git-trust suppresses the git-trust dispatch but keeps edit-track', async () => {
    const calls = [],
      dispatch = async (cmd, args) => {
        calls.push({ cmd, args });
        return { ok: true };
      },
      stateStore = makeStateStore(),
      getKnownRepos = () => [{ name: 'proj', path: '/proj' }];

    await handlePostToolUse({
      payload: {
        session_id: 's1',
        tool_name: 'Bash',
        tool_input: { command: 'git pull origin main' },
        cwd: '/proj',
      },
      dispatch,
      getKnownRepos,
      stateStore,
      roleFilter: { skip: 'git-trust' },
    });
    expect(calls).toEqual([]);

    await handlePostToolUse({
      payload: { session_id: 's1', tool_name: 'Write', tool_input: { file_path: '/proj/a.js' }, cwd: '/proj' },
      dispatch,
      getKnownRepos,
      stateStore,
      roleFilter: { skip: 'git-trust' },
    });
    expect(stateStore._peek('s1').editedFiles).toEqual(['/proj/a.js']);
  });

  test('--only git-trust runs git-trust and nothing else', async () => {
    const calls = [],
      dispatch = async (cmd, args) => {
        calls.push({ cmd, args });
        return { ok: true };
      },
      stateStore = makeStateStore(),
      getKnownRepos = () => [{ name: 'proj', path: '/proj' }];

    await handlePostToolUse({
      payload: { session_id: 's2', tool_name: 'Write', tool_input: { file_path: '/proj/a.js' }, cwd: '/proj' },
      dispatch,
      getKnownRepos,
      stateStore,
      roleFilter: { only: 'git-trust' },
    });
    expect(stateStore._peek('s2')).toBeUndefined();

    await handlePostToolUse({
      payload: {
        session_id: 's2',
        tool_name: 'Bash',
        tool_input: { command: 'git checkout main' },
        cwd: '/proj',
      },
      dispatch,
      getKnownRepos,
      stateStore,
      roleFilter: { only: 'git-trust' },
    });
    expect(calls).toEqual([{ cmd: 'sync-code-trust', args: { repo: 'proj' } }]);
  });

  test('the git-trust role never writes state back (async handler must not clobber concurrent saves)', async () => {
    const stateStore = makeStateStore(),
      originalSave = stateStore.saveState;
    // Simulate the synchronous handler having already recorded an edit.
    stateStore.saveState('s3', {
      ...realStateStore.defaultState(),
      editedFiles: ['/proj/from-sync-handler.js'],
    });
    let saves = 0;

    stateStore.saveState = (id, s) => {
      saves++;
      originalSave(id, s);
    };

    await handlePostToolUse({
      payload: { session_id: 's3', tool_name: 'Bash', tool_input: { command: 'git pull' }, cwd: '/proj' },
      dispatch: async () => ({ ok: true }),
      getKnownRepos: () => [{ name: 'proj', path: '/proj' }],
      stateStore,
      roleFilter: { only: 'git-trust' },
    });

    expect(saves).toBe(0);
    expect(stateStore._peek('s3').editedFiles).toEqual(['/proj/from-sync-handler.js']);
  });

  test('tool-state mirroring survives a --mcp-name rename (any mcp__<name>__ prefix maps)', async () => {
    expect(mcpToolName('mcp__pi-memory__memory-search')).toBe('memory-search');
    expect(postToolRole('mcp__pi-memory__memory-save')).toBe('memory-save-mirror');
    expect(preToolRole('mcp__pi-memory__memory-code')).toBe('memory-code-seed');

    const stateStore = makeStateStore();
    await handlePostToolUse({
      payload: {
        session_id: 's4',
        tool_name: 'mcp__pi-memory__memory-search',
        tool_input: { query: 'auth flow' },
        tool_response: { content: [{ type: 'text', text: '[#12] some memory\n[#34] another' }] },
        cwd: '/proj',
      },
      dispatch: async () => ({ ok: true }),
      getKnownRepos: () => [],
      stateStore,
    });
    {
      const ids = stateStore._peek('s4').pendingRecallFeedback.map(([id]) => id);
      expect(ids).toEqual([12, 34]);
    }
  });
});

// =====================================================================
// CLAUDE.md block writers — symlink safety
// =====================================================================
//
// A malicious repo can commit `.claude/CLAUDE.md` as a symlink to an
// Attacker-chosen file (e.g. ~/.bashrc). install/uninstall must NEVER read or
// Write through that link. Legit links (`CLAUDE.md -> AGENTS.md`, dotfiles-
// managed ~/.claude/settings.json) must not be replaced or unlinked either, so
// a symlinked config file is skipped with a warning and left exactly as is.

describe('claude-code install: CLAUDE.md symlink safety', () => {
  const { upsertClaudeMdBlock, removeClaudeMdBlock, claudeMdBlock } = install,
    // Windows needs Developer Mode or admin rights to create symlinks; skip there instead of failing.
    canSymlink = (() => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-cc-canlink-'));
      try {
        fs.symlinkSync(path.join(dir, 'missing'), path.join(dir, 'link'));
        return true;
      } catch {
        return false;
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    })(),
    linkTest = test.skipIf(!canSymlink);

  function makeSymlinkRoot() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-cc-symlink-')),
      claudeDir = path.join(root, '.claude'),
      target = (() => {
        fs.mkdirSync(claudeDir, { recursive: true });

        return path.join(root, 'victim.txt');
      })(),
      md = (() => {
        fs.writeFileSync(target, 'victim-contents-before\n', 'utf8');

        return path.join(claudeDir, 'CLAUDE.md');
      })();
    fs.symlinkSync(target, md);
    return { root, claudeDir, target, md };
  }

  linkTest('upsertClaudeMdBlock does NOT write through a symlink to its target', () => {
    const { target, md } = makeSymlinkRoot(),
      before = fs.readFileSync(target, 'utf8');

    expect(upsertClaudeMdBlock(md, claudeMdBlock('lapis'))).toBe(false);

    // The target is byte-for-byte untouched and the link is neither written
    // through nor replaced.
    expect(fs.readFileSync(target, 'utf8')).toBe(before);
    expect(fs.lstatSync(md).isSymbolicLink()).toBe(true);
  });

  linkTest('removeClaudeMdBlock on a bare symlink leaves the link and its target alone', () => {
    const { target, md } = makeSymlinkRoot(),
      before = fs.readFileSync(target, 'utf8'),
      removed = removeClaudeMdBlock(md);

    expect(removed).toBe(false);
    expect(fs.lstatSync(md).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe(before);
  });

  test('upsert then remove round-trips on a regular file (no symlink regression)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-cc-md-')),
      md = path.join(root, 'CLAUDE.md'),
      removed = (() => {
        fs.writeFileSync(md, '# My project notes\n\nKeep these.\n', 'utf8');

        upsertClaudeMdBlock(md, claudeMdBlock('lapis'));
        expect(fs.readFileSync(md, 'utf8')).toContain('# My project notes');
        expect(fs.readFileSync(md, 'utf8')).toContain('<!-- lapis:start -->');

        return removeClaudeMdBlock(md);
      })(),
      after = (() => {
        expect(removed).toBe(true);
        // Surrounding prose is preserved, the block is gone.

        return fs.readFileSync(md, 'utf8');
      })();
    expect(after).toContain('# My project notes');
    expect(after).not.toContain('<!-- lapis:start -->');
  });

  linkTest('full install over a symlinked .claude/CLAUDE.md does not corrupt the target', async () => {
    const io = makeIo(),
      target = path.join(io.root, 'victim.txt'),
      md = (() => {
        fs.writeFileSync(target, 'victim-contents-before\n', 'utf8');

        return path.join(io.cwd, '.claude', 'CLAUDE.md');
      })(),
      before = (() => {
        fs.mkdirSync(path.dirname(md), { recursive: true });
        fs.symlinkSync(target, md);

        return fs.readFileSync(target, 'utf8');
      })();
    const { written } = await runInstall([], io);

    // Target untouched, the link survives, and the skip is reported.
    expect(fs.readFileSync(target, 'utf8')).toBe(before);
    expect(fs.lstatSync(md).isSymbolicLink()).toBe(true);
    expect(written).not.toContain(md);
    expect(io.lines.some((l) => l.includes(md) && l.includes('symlink'))).toBe(true);

    await runUninstall([], io);
    expect(fs.lstatSync(md).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe(before);
  });

  linkTest('an earlier install of another kind stays when a symlink keeps the new hooks out', async () => {
    const io = makeIo(),
      { projectSettings, localSettings } = install.configPaths(io);
    await runInstall(['--bin', path.join(io.root, 'clone', 'memory-store.js')], io);
    fs.writeFileSync(path.join(io.root, 'dotfiles-settings.json'), '{}\n', 'utf8');
    fs.symlinkSync(path.join(io.root, 'dotfiles-settings.json'), projectSettings);
    const before = fs.readFileSync(localSettings, 'utf8');
    await runInstall([], io);
    expect(fs.readFileSync(localSettings, 'utf8')).toBe(before);
  });

  linkTest('install + uninstall leave a symlinked .claude/settings.json (dotfiles) as a link', async () => {
    const io = makeIo(),
      target = path.join(io.root, 'dotfiles-settings.json'),
      settingsPath = path.join(io.cwd, '.claude', 'settings.json'),
      before = '{\n  "theme": "dark"\n}\n';
    fs.writeFileSync(target, before, 'utf8');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.symlinkSync(target, settingsPath);

    const { written } = await runInstall([], io);
    expect(fs.lstatSync(settingsPath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe(before);
    expect(written).not.toContain(settingsPath);
    expect(written).toContain(path.join(io.cwd, '.mcp.json'));
    expect(io.lines.some((l) => l.includes(settingsPath) && l.includes('symlink'))).toBe(true);

    await runUninstall([], io);
    expect(fs.lstatSync(settingsPath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe(before);
  });
});
