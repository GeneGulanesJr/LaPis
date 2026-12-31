// Test coverage for db.js database layer
const fs = require('fs'),
  path = require('path'),
  os = require('os'),
  dbModule = require('../db');

describe('db.js (database layer)', () => {
  beforeAll(() => {
    dbModule.ensureDb();
  });

  describe('exports and paths', () => {
    it('should have DB_PATH accessible', () => {
      expect(dbModule.DB_PATH).toBeTruthy();
      expect(dbModule.DB_PATH).toContain('.pi');
      expect(dbModule.DB_PATH).toContain('memory.db');
    });

    it('should have SCHEMA_PATH pointing to a real file', () => {
      expect(fs.existsSync(dbModule.SCHEMA_PATH)).toBe(true);
    });

    it('HOME should be a real directory', () => {
      expect(fs.existsSync(dbModule.HOME)).toBe(true);
    });

    it('should create memory.db in the correct path', () => {
      const dbPath = dbModule.DB_PATH,
        stat = (() => {
          expect(fs.existsSync(dbPath)).toBe(true);

          return fs.statSync(dbPath);
        })();
      expect(stat.size).toBeGreaterThan(0);
    });
  });

  describe('ensureDb and getDb', () => {
    it('ensureDb() should return ok: true', () => {
      const result = dbModule.ensureDb();
      expect(result.ok).toBe(true);
      expect(result.db).toBeTruthy();
      expect(['better-sqlite3']).toContain(result.engine);
    });

    it('ensureDb() should be idempotent', () => {
      const r1 = dbModule.ensureDb(),
        r2 = dbModule.ensureDb();
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(r1.db).toBe(r2.db);
    });

    it('getDb() should return a non-null handle after ensureDb', () => {
      const db = dbModule.getDb();
      expect(db).toBeTruthy();
    });

    it('getEngine() should return a known engine', () => {
      const engine = dbModule.getEngine();
      expect(['better-sqlite3']).toContain(engine);
    });

    it('runMigrations should not throw on version 5 schema', () => {
      const db = dbModule.getDb(),
        result = (() => {
          // Force version to 5
          db.exec('PRAGMA user_version = 5');

          return dbModule.ensureDb();
        })();
      expect(result.ok).toBe(true);
    });

    // V7 rebuilt code_calls and created its indexes before dropping the old
    // Table; the indexes had moved with the rename, so the drop removed them.
    it('code_calls keeps its lookup indexes through V7 and V30', () => {
      const db = dbModule.getDb(),
        ccIndexes = () =>
          dbModule
            .sqlJson(
              "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='code_calls' AND name LIKE 'idx_cc_%'",
            )
            .map((r) => r.name)
            .sort(),
        all = ['idx_cc_callee', 'idx_cc_callee_name', 'idx_cc_caller'];

      db.exec('PRAGMA user_version = 6');
      expect(dbModule.ensureDb().ok).toBe(true);
      expect(ccIndexes()).toEqual(all);

      // A DB upgraded by the old V7: indexes gone, already past V7.
      db.exec('DROP INDEX idx_cc_caller; DROP INDEX idx_cc_callee_name; DROP INDEX idx_cc_callee');
      db.exec('PRAGMA user_version = 29');
      expect(dbModule.ensureDb().ok).toBe(true);
      expect(ccIndexes()).toEqual(all);
    });
  });

  describe('sqlJson', () => {
    it('should query and return results', () => {
      const rows = dbModule.sqlJson('SELECT 1 as val');
      expect(rows.length).toBe(1);
      expect(rows[0].val).toBe(1);
    });

    it('with parameters should use placeholders', () => {
      const rows = dbModule.sqlJson('SELECT ? as a, ? as b', [42, 'test']);
      expect(rows[0].a).toBe(42);
      expect(rows[0].b).toBe('test');
    });

    it('should throw on invalid SQL', () => {
      expect(() => dbModule.sqlJson('SELECT * FROM nonexistent_table_xyz_123')).toThrow();
    });
  });

  describe('sqlRun and sqlRaw', () => {
    it('sqlRun() should execute DML without error', () => {
      dbModule.sqlRun('CREATE TABLE IF NOT EXISTS _db_test (id INTEGER PRIMARY KEY, val TEXT)');
      dbModule.sqlRun('INSERT OR REPLACE INTO _db_test (id, val) VALUES (?, ?)', [1, 'hello']);
      const rows = dbModule.sqlJson('SELECT val FROM _db_test WHERE id = 1');
      expect(rows[0].val).toBe('hello');
      dbModule.sqlRun('DELETE FROM _db_test WHERE id = 1');
    });

    it('sqlRaw() should execute raw SQL', () => {
      dbModule.sqlRaw('DROP TABLE IF EXISTS _db_test');
      expect(() => dbModule.sqlJson('SELECT 1 FROM _db_test')).toThrow();
    });

    it('sqlRun() should throw on invalid SQL', () => {
      expect(() => dbModule.sqlRun('INSERT INTO nonexistent_table VALUES (1)')).toThrow();
    });
  });

  describe('withTransaction', () => {
    it('should commit on success', () => {
      dbModule.ensureDb();
      const result = dbModule.withTransaction(() => {
        dbModule.sqlRun('CREATE TABLE IF NOT EXISTS _txn_test (id INTEGER PRIMARY KEY, val REAL)');
        return { done: true };
      });
      expect(result.done).toBe(true);
      dbModule.sqlRun('DROP TABLE IF EXISTS _txn_test');
    });

    it('should rollback on error', () => {
      dbModule.ensureDb();
      expect(() => {
        dbModule.withTransaction(() => {
          dbModule.sqlRun('CREATE TABLE IF NOT EXISTS _txn_test2 (id INTEGER PRIMARY KEY)');
          throw new Error('forced error');
        });
      }).toThrow('forced error');
      // Table should not exist after rollback
      expect(() => dbModule.sqlJson('SELECT 1 FROM _txn_test2')).toThrow();
    });
  });

  describe('resetDb and createDb', () => {
    it('resetDb should drop the handle; the next getDb re-opens lazily', () => {
      const db = dbModule.getDb();
      expect(db).toBeTruthy(); // Ensure db is initialized
      dbModule.resetDb();
      // Lazy open: getDb() self-ensures, so the old handle is gone but a
      // Fresh one is opened on demand — it must not be the stale instance.
      expect(dbModule.getDb()).toBeTruthy();
      expect(dbModule.getDb()).not.toBe(db);
      dbModule.ensureDb(); // Restore for subsequent tests
    });

    it('createDb should open a database at custom path', () => {
      const tmpPath = path.join(os.tmpdir(), `pi-mem-test-${Date.now()}.db`),
        result = dbModule.createDb({ db_path: tmpPath });
      expect(result.ok).toBe(true);
      // Cleanup
      dbModule.resetDb();
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
      try {
        fs.unlinkSync(`${tmpPath}-wal`);
      } catch {}
      try {
        fs.unlinkSync(`${tmpPath}-shm`);
      } catch {}
      {
        const { resetConfigCache } = require('../config');
        resetConfigCache();
        dbModule.ensureDb();
      }
    });
  });

  describe.skipIf(process.platform === 'win32')('file permissions', () => {
    const { spawnSync } = require('child_process'),
      modeOf = (file) => fs.statSync(file).mode & 0o777;
    let home;
    beforeEach(() => {
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'lapis-modes-'));
    });
    afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

    // Opens the database in a process of its own and prints the modes while it is open.
    const open = (files) => {
      const { stdout, stderr } = spawnSync(
        process.execPath,
        [
          '-e',
          `require(${JSON.stringify(path.join(__dirname, '..', 'db.js'))}).ensureDb();
           const fs = require('fs');
           console.log(JSON.stringify(${JSON.stringify(files)}.map((f) => fs.statSync(f).mode & 0o777)))`,
        ],
        { encoding: 'utf8', env: { ...process.env, LAPIS_HOME: home } },
      );
      expect(stderr).toBe('');
      return JSON.parse(stdout);
    };

    it("LaPis' own folder and the database are for their owner only, also when they were not before", () => {
      const dir = path.join(home, '.pi', 'memory'),
        db = path.join(dir, 'memory.db'),
        all = [dir, db, `${db}-wal`, `${db}-shm`];
      expect(open(all)).toEqual([0o700, 0o600, 0o600, 0o600]);
      fs.chmodSync(dir, 0o755);
      fs.chmodSync(db, 0o644);
      expect(open(all)).toEqual([0o700, 0o600, 0o600, 0o600]);
      expect(modeOf(path.join(home, '.pi'))).toBe(0o777 & ~process.umask());
    });

    it('a folder that db_path points into keeps its mode', () => {
      const shared = path.join(home, 'shared'),
        db = path.join(shared, 'team.db');
      fs.mkdirSync(shared);
      fs.chmodSync(shared, 0o775);
      fs.mkdirSync(path.join(home, '.pi', 'memory'), { recursive: true });
      fs.writeFileSync(path.join(home, '.pi', 'memory', 'config.jsonc'), JSON.stringify({ db_path: db }));
      expect(open([shared, db])).toEqual([0o775, 0o600]);
    });
  });

  describe('MemoryError', () => {
    it('should be an Error subclass with context', () => {
      const err = new dbModule.MemoryError('test', { code: 'TEST' });
      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe('MemoryError');
      expect(err.context).toEqual({ code: 'TEST' });
    });

    it('jsonErr should throw MemoryError', () => {
      expect(() => dbModule.jsonErr('fatal')).toThrow(dbModule.MemoryError);
    });
  });

  describe('utilities', () => {
    it('jsonOut() should not throw on valid object', () => {
      // JsonOut writes to stdout — just verify it doesn't throw
      expect(() => dbModule.jsonOut({ test: 1 })).not.toThrow();
    });

    it('parseArgs() should parse CLI arguments', () => {
      // Simulate node memory-store.js subcommand with repo and path flags
      const args = dbModule.parseArgs([
        'node',
        'memory-store.js',
        'index-repo',
        '--repo',
        'test',
        '--path',
        '/tmp',
        '--force',
      ]);
      expect(args.repo).toBe('test');
      expect(args.path).toBe('/tmp');
      expect(args.force).toBe(true);
    });

    it('parseArgs() should handle --flag style args', () => {
      const args = dbModule.parseArgs(['node', 'memory-store.js', 'search', '--dry-run']);
      expect(args['dry-run']).toBe(true);
    });
  });
});
