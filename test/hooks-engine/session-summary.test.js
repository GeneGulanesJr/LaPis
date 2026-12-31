const { buildSessionSummary, summarizeSession } = require('../../src/hooks-engine/session-summary');

describe('hooks-engine session-summary: buildSessionSummary', () => {
  const userMessages = [
    { message: { role: 'user', content: [{ type: 'text', text: 'How do I configure the DB?' }] } },
    { message: { role: 'user', content: [{ type: 'text', text: 'Now add a migration step.' }] } },
  ];

  test('renders Goal, Topics, Accomplished sections', () => {
    const out = buildSessionSummary({
      userMessages,
      assistantCount: 3,
      turnCount: 12,
      memoriesSaved: 2,
      editedFiles: [],
      cwd: process.cwd(),
    });
    expect(out).toContain('## Goal');
    expect(out).toContain('How do I configure the DB?');
    expect(out).toContain('## Topics Discussed');
    expect(out).toContain('- How do I configure the DB');
    expect(out).toContain('## Accomplished');
    expect(out).toContain('2 memories saved, 3 assistant turns, 12 total turns');
  });

  test('Goal line reads string content (Claude Code transcript shape), not just content-block arrays', () => {
    // Claude Code transcripts carry user messages as { message: { role, content: '<string>' } }.
    // The Goal line previously used `.content[0].text`, which for a string returned the first
    // CHARACTER and fell back to "Session work" — losing the goal for every Claude Code session.
    const stringContentMessages = [{ message: { role: 'user', content: 'Fix the login bug in auth.ts' } }],
      out = buildSessionSummary({
        userMessages: stringContentMessages,
        assistantCount: 1,
        turnCount: 1,
        memoriesSaved: 0,
        editedFiles: [],
        cwd: process.cwd(),
      });
    expect(out).toContain('## Goal');
    expect(out).toContain('Fix the login bug in auth.ts');
    expect(out).not.toContain('Session work');
  });

  test('includes Files Modified section when files present', () => {
    const out = buildSessionSummary({
      userMessages,
      assistantCount: 1,
      turnCount: 1,
      memoriesSaved: 0,
      editedFiles: new Set(['/tmp/repo/src/a.js']),
      cwd: '/tmp/repo',
    });
    expect(out).toContain('## Files Modified');
    expect(out).toContain('src/a.js');
  });

  test('falls back to "Session work" when no user messages', () => {
    const out = buildSessionSummary({
      userMessages: [],
      assistantCount: 0,
      turnCount: 0,
      memoriesSaved: 0,
      editedFiles: [],
      cwd: process.cwd(),
    });
    expect(out).toContain('## Goal');
    expect(out).toContain('Session work');
  });

  test('accepts array or Set for editedFiles', () => {
    const a = buildSessionSummary({
      userMessages: [],
      assistantCount: 0,
      turnCount: 0,
      memoriesSaved: 0,
      editedFiles: ['/x/a.js'],
      cwd: '/',
    });
    expect(a).toContain('## Files Modified');
  });

  test('every list starts with the newest entry and says how many older ones it left out', () => {
    const n = 100,
      out = buildSessionSummary({
        userMessages: Array.from({ length: n }, (_, i) => ({
          message: { content: `Prompt ${i} about src/f${i}.js. More` },
        })),
        editedFiles: ['/r/f0.js', ...Array.from({ length: n }, (_, i) => `/r/f${i}.js`), '/r/f7.js'],
        savedMemories: Array.from({ length: n }, (_, i) => ({
          title: `Memory ${i}`,
          content: `**What**: w${i} **Why**: y`,
        })),
        cwd: '/r',
      }),
      list = (title) =>
        out
          .split(/^## /m)
          .find((part) => part.startsWith(title))
          .trim()
          .split('\n')
          .slice(1);
    expect(list('Topics Discussed').slice(0, 2)).toEqual([
      '- Prompt 99 about src/f99.js',
      '- Prompt 98 about src/f98.js',
    ]);
    expect(list('Files Modified').slice(0, 3)).toEqual(['- f7.js', '- f99.js', '- f98.js']);
    expect(list('Files Modified').at(-1)).toBe('- … (+40 more files)');
    expect(list('Memories Saved')[0]).toBe('- Memory 99 — What: w99 | Why: y');
    expect(list('Memories Saved').at(-1)).toMatch(/more memories\)$/);
    expect(out).toContain('## Goal\nPrompt 0');
  });

  test('keeps the last reply, and leaves its own headings as the only ones', () => {
    const out = buildSessionSummary({
      userMessages: [{ message: { content: '# Task\n## Objective\nFix the gate' } }],
      lastReply: `## Done\nThe gate opens. ${'More text. '.repeat(500)}`,
    });
    expect(out.match(/^#+ .*/gm)).toEqual([
      '## Goal',
      '## Topics Discussed (newest first)',
      '## Last Reply',
      '## Accomplished',
    ]);
    expect(out).toContain('## Goal\nTask\nObjective\nFix the gate\n');
    expect(out).toContain('## Last Reply\nDone\nThe gate opens.');
    expect(out).toContain('…\n');
    expect(out.length).toBeLessThan(2500);
  });

  test('names files changed by scripts apart from those the edit tools wrote', () => {
    const out = buildSessionSummary({
      editedFiles: ['a.js'],
      otherFiles: ['/r/gen.js', '/r/a.js'],
      cwd: '/r',
    });
    expect(out).toContain('## Files Modified (newest first)\n- a.js\n\n## Other Files Changed');
    expect(out).toContain('by Scripts or Another Session (newest first)\n- gen.js\n\n');
  });

  test('is only worth saving when there is something to pick up later', async () => {
    const session = {
        userMessages: [{ message: { content: 'hi' } }],
        assistantCount: 2,
        memoriesSaved: 0,
        editedFiles: [],
      },
      isSaved = async (extra) => (await summarizeSession({ ...session, cwd: '/', ...extra })) !== null;
    expect(await isSaved({})).toBe(false);
    expect(await isSaved({ userMessages: [...session.userMessages, ...session.userMessages] })).toBe(true);
    expect(await isSaved({ assistantCount: 10 })).toBe(true);
    expect(await isSaved({ memoriesSaved: 1 })).toBe(true);
    expect(await isSaved({ editedFiles: new Set(['/a.js']) })).toBe(true);
  });

  test('lists same-named files in different folders once each', () => {
    const out = buildSessionSummary({
      userMessages: [],
      assistantCount: 0,
      turnCount: 0,
      memoriesSaved: 0,
      editedFiles: ['/tmp/repo/src/a/index.js', '/tmp/repo/src/b/index.js', '/tmp/repo/src/a/index.js'],
      cwd: '/tmp/repo',
    });
    expect(out.match(/- src\/a\/index\.js/g)).toHaveLength(1);
    expect(out.match(/- src\/b\/index\.js/g)).toHaveLength(1);
  });
});
