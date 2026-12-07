// Guard: under vitest, LaPis refuses to open the user's real memory DB (a run that skipped setup-lapis-home.js).
const os = require('os'),
  path = require('path'),
  dbModule = require('../db'),
  live = path.join(os.userInfo().homedir, '.pi', 'memory', 'memory.db');

describe('live DB guard', () => {
  it('refuses the real memory DB under vitest and allows a throwaway one', () => {
    expect(() => dbModule.assertNotLiveDbUnderTest(live)).toThrow(/Refusing to open the real memory DB/);
    expect(() => dbModule.assertNotLiveDbUnderTest(path.join(os.tmpdir(), 'x', 'memory.db'))).not.toThrow();
    // Outside vitest (the normal CLI and hooks) nothing changes.
    expect(() => dbModule.assertNotLiveDbUnderTest(live, {})).not.toThrow();
  });

  it('this run uses a throwaway home', () => {
    expect(path.resolve(dbModule.getDbPath())).not.toBe(live);
  });
});
