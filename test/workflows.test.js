// Some tests read old commits, so a job that runs all tests needs the whole git history. Without this check, a job that
// Only runs during a release fails in the middle of it, as `publish.yml` did for 1.5.0.
const fs = require('node:fs'),
  path = require('node:path'),
  dir = path.join(__dirname, '..', '.github', 'workflows'),
  jobs = fs.readdirSync(dir).flatMap((file) =>
    fs
      .readFileSync(path.join(dir, file), 'utf8')
      .split(/^(?= {2}[\w-]+:$)/m)
      .filter((job) => /run: npm test$/m.test(job))
      .map((job) => [`${file} ${job.match(/^ {2}([\w-]+):/)[1]}`, job]),
  );

describe('GitHub workflows', () => {
  test.each(jobs)('%s checks out the whole history for its tests', (_name, job) => {
    expect(job).toMatch(/uses: actions\/checkout@[^]*?fetch-depth: 0/);
  });

  test('every workflow that runs all tests is covered', () => {
    expect(jobs.map(([name]) => name).sort()).toEqual(['auto-release.yml gate', 'publish.yml test', 'test.yml test']);
  });
});
