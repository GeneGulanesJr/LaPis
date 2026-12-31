const {
  extractUserPrompt,
  contentToText,
  isSourceAuthoritativePrompt,
  isHistoricalMemoryPrompt,
  isNavigationPrompt,
  isPreflightWorthyPrompt,
  extractMessageText,
} = require('../../src/hooks-engine/prompt-classifiers');

describe('hooks-engine prompt-classifiers: extractUserPrompt', () => {
  test('uses the latest user message content parts', () => {
    expect(
      extractUserPrompt({
        messages: [
          { role: 'system', content: 'System prompt' },
          { role: 'user', content: [{ type: 'text', text: 'Where is x wired?' }] },
        ],
      }),
    ).toBe('Where is x wired?');
  });

  test('falls back to prompt-like event fields', () => {
    expect(extractUserPrompt({ prompt: 'Why FTS5?' })).toBe('Why FTS5?');
  });

  test('returns null when no text prompt is available', () => {
    expect(extractUserPrompt({ messages: [{ role: 'assistant', content: 'Nope' }] })).toBeNull();
  });

  test('truncates long prompts to 500 chars', () => {
    const long = 'x'.repeat(600),
      out = extractUserPrompt({ prompt: long });
    expect(out.length).toBeLessThanOrEqual(503);
    expect(out.endsWith('...')).toBe(true);
  });
});

describe('hooks-engine prompt-classifiers: classifiers', () => {
  test('isSourceAuthoritativePrompt', () => {
    expect(isSourceAuthoritativePrompt('answer from the code')).toBe(true);
    expect(isSourceAuthoritativePrompt('where is the hook wired')).toBe(false);
    expect(isSourceAuthoritativePrompt(null)).toBe(false);
  });

  test('isHistoricalMemoryPrompt', () => {
    expect(isHistoricalMemoryPrompt('Why did we choose SQLite?')).toBe(true);
    expect(isHistoricalMemoryPrompt('what is this')).toBe(false);
  });

  test('isNavigationPrompt', () => {
    expect(isNavigationPrompt('where is the module path')).toBe(true);
    expect(isNavigationPrompt('add a feature')).toBe(false);
  });

  test('isPreflightWorthyPrompt triggers on coding verbs, not questions', () => {
    expect(isPreflightWorthyPrompt('fix the memory leak')).toBe(true);
    expect(isPreflightWorthyPrompt('add a route')).toBe(true);
    expect(isPreflightWorthyPrompt('what is LaPis?')).toBe(false);
    expect(isPreflightWorthyPrompt(null)).toBe(false);
  });

  // Words such as "file", "path", "hook", "where" or "decision" name the topic; they do not make a request a question.
  test.each([
    'Add a function that loads the config file',
    'Fix the path handling on Windows',
    'Replace the file reader with a stream',
    'Rewrite the hook in TypeScript',
    'write a hook that runs the tests before every commit',
    'please remove the unused hook',
    'Implement the decision log',
    'Let the user choose a theme and create a settings page for it',
    'The hook fails when the path contains spaces, fix it',
    'I want to add a column to the module list',
    'In src/app.ts, change the file input to accept PDFs',
    'When the path is empty, create the folder first',
    'Refactor the current code of the parser to use async file reads',
    'Can you add a hook that formats the file on save?',
    'could you please fix the file upload?',
    'Can we move this file to lib?',
    'The path is wrong on Windows, can you fix it?',
    'Why does the hook fail, and could you also fix it?',
    'Can you look at the config file and fix the path?',
    'Explain why the hook fails and fix it',
    'Where is the config loaded? Add a check for missing keys there.',
    'Delete the old migration files. Why are they still there?',
    'Two things for the hook module:\n- add a timeout\n- log the path\nWhat else is missing?',
  ])('a request for a change gets a preflight: %s', (prompt) => {
    expect(isPreflightWorthyPrompt(prompt)).toBe(true);
  });

  test.each([
    'Where is the config file?',
    'What module handles search?',
    'How do I add a hook?',
    'ok so how do i add a route',
    'How do I create and update a session?',
    'How would you add a cache to this module?',
    'What would you change in this file?',
    'Should we fix the path handling first?',
    'Should we rename and move the file?',
    'Why does the fix for Windows break the module?',
    'why did we change the file format',
    'What does the update hook do?',
    'Which file do I change to add a language?',
    'Is there a hook that updates the file?',
    'Do we need to update the module docs?',
    'When does the hook update the index?',
    'Can you explain how to add a hook?',
    'can you tell me where we create the file',
    'Explain how the update hook works',
    'show me the change in this file',
    'So this change moves the file?',
    'I changed the loader to add defaults. Why does the file not load now?',
  ])('a question about code gets none: %s', (prompt) => {
    expect(isPreflightWorthyPrompt(prompt)).toBe(false);
  });

  test('the check stays fast on long pasted text', () => {
    const start = performance.now();
    for (const part of [
      'and ',
      'and then, ',
      'can you ',
      'please ',
      ', ',
      'a, ',
      '- ',
      '1',
      '? ',
      ' ',
      '\n',
      'update it. ',
    ]) {
      isPreflightWorthyPrompt(`how do i add this ${part.repeat(50000)}`);
      isPreflightWorthyPrompt(`${part.repeat(50000)} can you add this`);
    }
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe('hooks-engine prompt-classifiers: extractMessageText', () => {
  test('string content', () => {
    expect(extractMessageText({ content: 'hi' })).toBe('hi');
  });

  test('text parts joined', () => {
    expect(
      extractMessageText({
        content: [
          { type: 'text', text: 'a' },
          { type: 'image', url: 'x' },
          { type: 'text', text: 'b' },
        ],
      }),
    ).toBe('a b');
  });

  test('null/empty', () => {
    expect(extractMessageText(null)).toBe('');
    expect(extractMessageText({})).toBe('');
  });
});
