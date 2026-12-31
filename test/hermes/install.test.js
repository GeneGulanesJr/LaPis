const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os'),
  install = require('../../src/hermes/install'),
  { runInstall, hookCommand, hookCommandYaml } = install,
  { yamlScalar } = require('../../src/hermes/config-editor'),
  { runUninstall } = require('../../src/hermes/uninstall'),
  doctor = require('../../src/hermes/doctor');

// ---- helpers ----

function makeIo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-hermes-install-')),
    home = path.join(root, 'hermes-home'),
    lines = (() => {
      fs.mkdirSync(home, { recursive: true });

      return [];
    })();
  return { home, log: (l) => lines.push(l), lines, root };
}

function readConfig(home) {
  return fs.readFileSync(path.join(home, 'config.yaml'), 'utf8');
}

function readAllowlist(home) {
  return JSON.parse(fs.readFileSync(path.join(home, 'shell-hooks-allowlist.json'), 'utf8'));
}

// =====================================================================
// RunInstall
// =====================================================================

describe('hermes install: default install', () => {
  let io;
  beforeEach(async () => {
    io = makeIo();
    await runInstall([], io);
  });

  test('writes config.yaml with mcp_servers.lapis entry', () => {
    const text = readConfig(io.home);
    expect(text).toMatch(/mcp_servers:\n  lapis:/);
    expect(text).toContain('memory-store.js');
    expect(text).toContain('- mcp');
    expect(text).toContain('enabled: true');
    // The user's home, not the Hermes home: one database for all hosts.
    expect(text).toContain(`LAPIS_HOME: ${yamlScalar(process.env.LAPIS_HOME)}`);
  });

  test('wires all three hook events with the LaPis hook command', () => {
    const text = readConfig(io.home);
    expect(text).toContain('hooks:');
    expect(text).toContain('  pre_tool_call:');
    expect(text).toContain('  post_tool_call:');
    expect(text).toContain('  on_session_end:');
    expect(text).toContain(`command: ${hookCommandYaml()}`);
    expect(text).toMatch(/hooks_auto_accept:\s*true/);
  });

  test('writes consent for every hook event', () => {
    const allow = readAllowlist(io.home),
      cmd = (() => {
        expect(allow.approvals).toHaveLength(5);

        return hookCommand();
      })();
    for (const event of ['pre_tool_call', 'post_tool_call', 'pre_llm_call', 'on_session_start', 'on_session_end']) {
      expect(allow.approvals.some((a) => a.event === event && a.command === cmd)).toBe(true);
    }
  });

  test('wires pre_llm_call and on_session_start hook events', () => {
    const text = readConfig(io.home);
    expect(text).toContain('  pre_llm_call:');
    expect(text).toContain('  on_session_start:');
  });

  test('pre_tool_call matcher covers search_files', () => {
    const text = readConfig(io.home);
    expect(text).toContain('matcher: "^(read_file|search_files)$"');
  });

  test('installs the bundled skill', () => {
    const skill = path.join(io.home, 'skills', 'memory', 'lapis', 'SKILL.md');
    expect(fs.existsSync(skill)).toBe(true);
    expect(fs.readFileSync(skill, 'utf8')).toContain('mcp_lapis_memory_code');
  });

  test('reports what was written', () => {
    expect(io.lines.some((l) => l.includes('Installed LaPis for Hermes Agent'))).toBe(true);
    expect(io.lines.some((l) => l.includes('lapis hermes doctor'))).toBe(true);
  });
});

describe('hermes install: one database', () => {
  const { spawnSync } = require('node:child_process'),
    STORE = path.resolve(__dirname, '..', '..', 'memory-store.js'),
    lapisHome = process.env.LAPIS_HOME,
    mcpCheck = (io) => doctor.runDoctor([], io).checks.find((c) => c.name.includes('MCP server'));

  test("a memory saved through Hermes' MCP tools is found by `lapis search`", async () => {
    const io = makeIo();
    await runInstall([], io);
    // Start the server with exactly the environment that the config gives it, whatever Hermes was started with.
    const pinned = JSON.parse(/LAPIS_HOME: (.+)/.exec(readConfig(io.home))[1].replace(/^([^"].*)$/, '"$1"')),
      elsewhere = path.join(io.root, 'another-home'),
      request = (id, method, params) => `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`,
      server = spawnSync(process.execPath, [STORE, 'mcp'], {
        encoding: 'utf8',
        cwd: io.root,
        env: { ...process.env, HOME: elsewhere, LAPIS_HOME: pinned },
        input:
          request(1, 'initialize', {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test', version: '1' },
          }) +
          request(2, 'tools/call', {
            name: 'memory-save',
            arguments: { title: 'Zephyrquux deploy window', content: 'Fridays', type: 'decision' },
          }),
      });
    expect(server.stdout).toContain('"id":2');
    const found = spawnSync(process.execPath, [STORE, 'search', '--query', 'Zephyrquux', '--all-projects', 'true'], {
      encoding: 'utf8',
      env: { ...process.env, LAPIS_HOME: lapisHome },
    });
    expect(found.stdout).toContain('Zephyrquux deploy window');
    expect(fs.existsSync(elsewhere)).toBe(false);
  });

  test('names the database that older installs used, and leaves it alone', async () => {
    const io = makeIo(),
      oldDb = path.join(io.home, '.pi', 'memory', 'memory.db');
    await runInstall([], io);
    expect(io.lines.join('\n')).not.toContain(oldDb);
    fs.mkdirSync(path.dirname(oldDb), { recursive: true });
    fs.writeFileSync(oldDb, 'old memories');
    await runInstall([], io);
    expect(io.lines.join('\n')).toContain(oldDb);
    expect(fs.readFileSync(oldDb, 'utf8')).toBe('old memories');
  });

  describe('with memories in the database that older installs used', () => {
    const { sqlJson, sqlRun } = require('../../db'),
      SHARED =
        "SELECT title, type, project, scope, created_at FROM observations WHERE title LIKE 'Xylo%' ORDER BY title",
      lapis = (home, ...args) => {
        const { stdout } = spawnSync(process.execPath, [STORE, ...args], {
          encoding: 'utf8',
          env: { ...process.env, LAPIS_HOME: home },
        });
        return JSON.parse(stdout);
      },
      said = async (argv, io) => {
        io.lines.length = 0;
        await runInstall(argv, io);
        return io.lines.join('\n');
      };
    let io, oldDb;

    beforeEach(() => {
      io = makeIo();
      oldDb = path.join(io.home, '.pi', 'memory', 'memory.db');
      const save = (title, ...flags) =>
        lapis(io.home, 'save', '--title', title, '--content', 'text', '--force', ...flags);
      save('Xylo port is 4711', '--type', 'decision', '--project', 'shop');
      save('Xylo likes tabs', '--type', 'preference', '--scope', 'personal');
      lapis(io.home, 'delete', '--id', String(save('Xylo was wrong').id));
    });
    afterEach(() => sqlRun("DELETE FROM observations WHERE title LIKE 'Xylo%'"));

    test('install offers to copy them, and copies nothing by itself', async () => {
      const text = await said([], io);
      expect(text).toContain(`2 memories in a database of their own: ${oldDb}`);
      expect(text).toContain('--copy-memories');
      expect(sqlJson(SHARED)).toEqual([]);
    });

    test('--copy-memories copies them once, as they are, and leaves the old file alone', async () => {
      const before = fs.readFileSync(oldDb),
        old = lapis(io.home, 'search', '--query', 'Xylo', '--project', 'shop').results[0];
      expect(await said(['--copy-memories'], io)).toContain('Copied 2 memories');
      expect(sqlJson(SHARED)).toEqual([
        expect.objectContaining({ title: 'Xylo likes tabs', type: 'preference', scope: 'personal' }),
        {
          title: 'Xylo port is 4711',
          type: 'decision',
          project: 'shop',
          scope: 'project',
          created_at: old.created_at,
        },
      ]);
      expect(lapis(process.env.LAPIS_HOME, 'search', '--query', 'Xylo port').results).toHaveLength(1);
      expect(readConfig(io.home)).toContain('mcp_servers:');

      // Deleted in the shared database since: another run must not bring it back.
      sqlRun("UPDATE observations SET deleted_at = datetime('now') WHERE title = 'Xylo likes tabs'");
      expect(await said(['--copy-memories'], io)).toContain('Copied 0 memories');
      expect(await said([], io)).not.toContain('--copy-memories');
      expect(sqlJson(SHARED)).toHaveLength(2);
      expect(fs.readFileSync(oldDb).equals(before)).toBe(true);
    });

    test('an old database that cannot be read stops the copy before anything is written, but not an install', async () => {
      fs.writeFileSync(oldDb, 'no database');
      await expect(runInstall(['--copy-memories'], io)).rejects.toThrow(/Cannot copy the memories from .*memory\.db/);
      expect(fs.existsSync(path.join(io.home, 'config.yaml'))).toBe(false);
      expect(await said([], io)).toContain(oldDb);
      expect(readConfig(io.home)).toContain('mcp_servers:');
    });

    test('--copy-memories without an old database says so', async () => {
      expect(await said(['--copy-memories'], makeIo())).toContain('no older database');
    });
  });

  test("doctor fails when this server's LAPIS_HOME is not the home that lapis uses", async () => {
    const io = makeIo(),
      config = path.join(io.home, 'config.yaml'),
      setHome = (value) =>
        fs.writeFileSync(config, readConfig(io.home).replace(/LAPIS_HOME: .+/, `LAPIS_HOME: ${value}`));
    await runInstall([], io);
    expect(mcpCheck(io).ok).toBe(true);
    for (const value of [`'${lapisHome}'`, JSON.stringify(`${lapisHome}/`), `${lapisHome} # shared`]) {
      setHome(value);
      expect(mcpCheck(io).ok).toBe(true);
    }
    setHome(io.home);
    expect(mcpCheck(io)).toMatchObject({ ok: false, detail: expect.stringContaining(io.home) });
    // Another server with the right home does not hide it.
    fs.writeFileSync(
      config,
      readConfig(io.home).replace(
        'mcp_servers:\n',
        `mcp_servers:\n  other:\n    env:\n      LAPIS_HOME: ${lapisHome}\n`,
      ),
    );
    expect(mcpCheck(io).ok).toBe(false);
  });
});

describe('hermes install: idempotency and coexistence', () => {
  test('re-install does not duplicate entries', async () => {
    const io = makeIo();
    await runInstall([], io);
    await runInstall([], io);
    const text = readConfig(io.home),
      allow = (() => {
        expect(text.match(/  lapis:/g)).toHaveLength(1);
        expect(text.match(/- matcher: "\^\(read_file\|search_files\)\$"/g)).toHaveLength(1);

        return readAllowlist(io.home);
      })();
    expect(allow.approvals).toHaveLength(5);
  });

  test('preserves pre-existing MCP servers and user hooks', async () => {
    const io = makeIo();
    fs.writeFileSync(
      path.join(io.home, 'config.yaml'),
      [
        'mcp_servers:',
        '  time:',
        '    command: uvx',
        '    args:',
        '      - mcp-server-time',
        'hooks:',
        '  pre_tool_call:',
        '    - matcher: "^terminal$"',
        '      command: "/user/script.sh"',
        '      timeout: 10',
        'display:',
        '  skin: dark',
        '',
      ].join('\n'),
    );
    await runInstall([], io);
    const text = readConfig(io.home);
    expect(text).toContain('    command: uvx');
    expect(text).toContain('"/user/script.sh"');
    expect(text).toContain('skin: dark');
  });
});

describe('hermes install: flags', () => {
  test('--no-hooks skips hooks and allowlist', async () => {
    const io = makeIo();
    await runInstall(['--no-hooks'], io);
    const text = readConfig(io.home);
    expect(text).toContain('mcp_servers:');
    expect(text).not.toContain('hooks:');
    expect(fs.existsSync(path.join(io.home, 'shell-hooks-allowlist.json'))).toBe(false);
  });

  test('--no-skill skips the skill copy', async () => {
    const io = makeIo();
    await runInstall(['--no-skill'], io);
    expect(fs.existsSync(path.join(io.home, 'skills', 'memory', 'lapis', 'SKILL.md'))).toBe(false);
  });

  test('--mcp-name renames the server entry', async () => {
    const io = makeIo();
    await runInstall(['--mcp-name', 'mymem'], io);
    const text = readConfig(io.home);
    expect(text).toMatch(/mcp_servers:\n  mymem:/);
    expect(text).not.toMatch(/mcp_servers:\n  lapis:/);
  });

  test('rejects unknown flags', async () => {
    const io = makeIo();
    await expect(runInstall(['--bogus'], io)).rejects.toThrow('Unknown flag');
  });
});

// =====================================================================
// RunUninstall
// =====================================================================

describe('hermes uninstall', () => {
  test('removes only LaPis-owned entries', async () => {
    const io = makeIo();
    fs.writeFileSync(
      path.join(io.home, 'config.yaml'),
      [
        'mcp_servers:',
        '  time:',
        '    command: uvx',
        '  lapis:',
        '    command: /usr/bin/node',
        '    enabled: true',
        'hooks:',
        '  pre_tool_call:',
        '    - matcher: "^terminal$"',
        '      command: "/user/script.sh"',
        '      timeout: 10',
        '    - matcher: "^read_file$"',
        `      command: ${hookCommandYaml()}`,
        '      timeout: 15',
        '  on_session_end:',
        `    - command: ${hookCommandYaml()}`,
        '      timeout: 20',
        'hooks_auto_accept: true',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(io.home, 'shell-hooks-allowlist.json'),
      JSON.stringify({
        approvals: [
          { event: 'pre_tool_call', command: hookCommand() },
          { event: 'on_session_end', command: hookCommand() },
          { event: 'pre_tool_call', command: '/user/script.sh' },
        ],
      }),
    );

    const { removed } = await runUninstall([], io),
      text = readConfig(io.home),
      allow = (() => {
        expect(removed).toContain('mcp_servers.lapis');
        expect(removed).toContain('hooks.pre_tool_call');
        expect(removed).toContain('hooks.on_session_end');
        expect(text).not.toContain('lapis:');
        expect(text).not.toContain(hookCommandYaml());
        // A user hook remains, so the shared hooks_auto_accept scalar survives —
        // It may be used by other hooks for headless consent.
        expect(text).toContain('hooks_auto_accept: true');
        expect(removed).not.toContain('hooks_auto_accept');

        // User's server and hook survive.
        expect(text).toContain('    command: uvx');
        expect(text).toContain('"/user/script.sh"');

        return readAllowlist(io.home);
      })();
    expect(allow.approvals).toHaveLength(1);
    expect(allow.approvals[0].command).toBe('/user/script.sh');
  });

  test('is a no-op when nothing is installed', async () => {
    const io = makeIo();
    fs.writeFileSync(path.join(io.home, 'config.yaml'), 'model:\n  default: x\n');
    const { removed } = await runUninstall([], io);
    expect(removed).toEqual([]);
    expect(readConfig(io.home)).toContain('model:');
  });

  test('leaves no empty block shells when removing an installer-created config', async () => {
    const io = makeIo();
    await runInstall([], io);
    await runUninstall([], io);
    const text = readConfig(io.home);
    expect(text.trim()).toBe('');
    expect(text).not.toContain('mcp_servers');
    expect(text).not.toContain('hooks:');
    expect(text).not.toContain('hooks_auto_accept');
    expect(fs.existsSync(path.join(io.home, 'skills', 'memory', 'lapis', 'SKILL.md'))).toBe(false);
    // Zero residue: empty skill parent dirs and the now-empty allowlist file
    // (install's shape is `{approvals:[…]}` only) are removed too.
    expect(fs.existsSync(path.join(io.home, 'skills', 'memory'))).toBe(false);
    expect(fs.existsSync(path.join(io.home, 'skills'))).toBe(false);
    expect(fs.existsSync(path.join(io.home, 'shell-hooks-allowlist.json'))).toBe(false);
  });

  test('keeps the allowlist file when it holds non-approval keys or user approvals', async () => {
    const io = makeIo();
    await runInstall([], io);
    // Simulate a user-added key in the allowlist (Hermes may store more than
    // Approvals): the file must survive with LaPis approvals filtered out.
    const allowPath = path.join(io.home, 'shell-hooks-allowlist.json'),
      allow = JSON.parse(fs.readFileSync(allowPath, 'utf8'));
    allow.version = 1;
    allow.approvals.push({ event: 'pre_tool_call', command: '/user/script.sh' });
    fs.writeFileSync(allowPath, `${JSON.stringify(allow, null, 2)}\n`);

    const { removed } = await runUninstall([], io),
      after = (() => {
        expect(removed.some((r) => r.startsWith('allowlist'))).toBe(true);
        expect(fs.existsSync(allowPath)).toBe(true);

        return JSON.parse(fs.readFileSync(allowPath, 'utf8'));
      })();
    expect(after.version).toBe(1);
    expect(after.approvals).toEqual([{ event: 'pre_tool_call', command: '/user/script.sh' }]);
  });
});

// =====================================================================
// Doctor
// =====================================================================

describe('hermes doctor', () => {
  test('fails when nothing is installed', () => {
    const io = makeIo(),
      { ok, checks } = doctor.runDoctor([], io);
    expect(ok).toBe(false);
    expect(checks.find((c) => c.name.includes('Hermes config file')).ok).toBe(false);
  });

  test('passes config, hooks, consent, and skill checks after install', async () => {
    const io = makeIo();
    await runInstall([], io);
    const { ok, checks } = doctor.runDoctor([], io),
      nameOf = (n) => checks.find((c) => c.name.includes(n));
    expect(nameOf('Hermes config file').ok).toBe(true);
    expect(nameOf('MCP server').ok).toBe(true);
    expect(nameOf('Hooks config').ok).toBe(true);
    expect(nameOf('Hook consent').ok).toBe(true);
    expect(nameOf('Hermes skill').ok).toBe(true);
    expect(ok).toBe(true);
  });
});

describe('hermes config safety (#384)', () => {
  test('uninstall does not create a config that did not exist', async () => {
    const io = makeIo();
    await runUninstall([], io);
    expect(fs.existsSync(path.join(io.home, 'config.yaml'))).toBe(false);
  });

  test('install aborts without writing when config.yaml cannot be read', async () => {
    const io = makeIo();
    // A directory at the config path makes the read fail with something other than ENOENT.
    fs.mkdirSync(path.join(io.home, 'config.yaml'));
    await expect(runInstall([], io)).rejects.toThrow();
    expect(fs.statSync(path.join(io.home, 'config.yaml')).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(io.home, 'shell-hooks-allowlist.json'))).toBe(false);
  });

  test('install refuses to overwrite an allowlist that is not valid JSON', async () => {
    const io = makeIo(),
      allowPath = path.join(io.home, 'shell-hooks-allowlist.json'),
      corrupt = '{"approvals": [{"event": "pre_tool_call", "command": "/user/script.sh"},]}';
    fs.writeFileSync(allowPath, corrupt);
    await expect(runInstall([], io)).rejects.toThrow('not valid JSON');
    expect(fs.readFileSync(allowPath, 'utf8')).toBe(corrupt);
    expect(fs.existsSync(path.join(io.home, 'config.yaml'))).toBe(false);
  });

  test("install keeps the user's hooks_auto_accept: false", async () => {
    const io = makeIo();
    fs.writeFileSync(path.join(io.home, 'config.yaml'), 'hooks_auto_accept: false\n');
    await runInstall([], io);
    expect(readConfig(io.home)).toContain('hooks_auto_accept: false');
    expect(readConfig(io.home)).not.toContain('hooks_auto_accept: true');
  });

  test('uninstall keeps a hooks_auto_accept the user set before install', async () => {
    const io = makeIo();
    fs.writeFileSync(path.join(io.home, 'config.yaml'), 'hooks_auto_accept: true\n');
    await runInstall([], io);
    await runUninstall([], io);
    expect(readConfig(io.home).trim()).toBe('hooks_auto_accept: true');
  });
});

describe('hermes install with a Windows-style node path (spaces + backslashes)', () => {
  const realExecPath = process.execPath;
  beforeEach(() => {
    Object.defineProperty(process, 'execPath', { value: 'C:\\Program Files\\node js\\node.exe', configurable: true });
  });
  afterEach(() => {
    Object.defineProperty(process, 'execPath', { value: realExecPath, configurable: true });
  });

  test('hook command is shell-quoted, not YAML-escaped', () => {
    expect(hookCommand()).toMatch(/^"C:\\Program Files\\node js\\node\.exe" /);
  });

  test('re-install, doctor and uninstall all find the hook entries', async () => {
    const io = makeIo();
    await runInstall([], io);
    await runInstall([], io);
    expect(readConfig(io.home).match(/- matcher: "\^\(read_file\|search_files\)\$"/g)).toHaveLength(1);
    expect(doctor.runDoctor([], io).checks.find((c) => c.name.includes('Hooks config')).ok).toBe(true);
    await runUninstall([], io);
    expect(readConfig(io.home).trim()).toBe('');
  });

  test('re-install and uninstall replace hook entries left by an older node path', async () => {
    const io = makeIo();
    await runInstall([], io);
    Object.defineProperty(process, 'execPath', { value: 'C:\\nvm\\v22.1.0\\node.exe', configurable: true });
    await runInstall([], io);
    expect(readConfig(io.home).match(/ hermes hook/g)).toHaveLength(5);
    expect(readConfig(io.home)).not.toContain('Program Files');
    await runUninstall([], io);
    expect(readConfig(io.home).trim()).toBe('');
    expect(fs.existsSync(path.join(io.home, 'shell-hooks-allowlist.json'))).toBe(false);
  });
});
