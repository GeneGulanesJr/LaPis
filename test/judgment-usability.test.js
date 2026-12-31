// scripts/judgment-usability.js: the judge must see every memory of a batch, because --apply deletes on its answer.
const { buildQuestion } = require('../scripts/judgment-usability'),
  { createDecisionAdapter } = require('../src/judgment/adapters/decision');

describe('judgment-usability', () => {
  it('sends every memory of a batch and points each question at its own', async () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({
        id: 100 + i,
        title: `Title ${i}`,
        type: 'decision',
        project: 'p',
        created: '2026-12-31',
        content: `content number ${i}`,
      })),
      questions = rows.map(buildQuestion);
    let sent;
    await createDecisionAdapter({
      apiKey: 'test-key',
      fetchImpl: async (_url, init) => {
        sent = JSON.parse(init.body);
        return { ok: true, json: async () => ({ answers: {} }) };
      },
    }).judge(questions);

    for (const [i, q] of questions.entries()) {
      const [key] = Object.keys(q.state);
      expect(sent.state[key]).toMatchObject({ id: 100 + i, content: `content number ${i}` });
      expect(sent.questions[q.id].instructions).toContain(`\`${key}\``);
    }
  });
});
