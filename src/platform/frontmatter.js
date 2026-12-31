'use strict';

/**
 * The YAML header of a Markdown file, as far as LaPis needs it: top-level
 * `key: value` pairs, with folded (`>`) and indented values joined to one line.
 * A header that never closes counts as no header, so a broken file is read as
 * plain text instead of failing.
 *
 * @param {string} content
 * @returns {{ fields: Record<string, string>, body: string }}
 */
function parseFrontmatter(content) {
  const header = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n|$)/.exec(content),
    fields = {};
  if (!header) {
    return { fields, body: content };
  }
  let key = null;
  for (const line of (header[1] || '').split(/\r?\n/)) {
    const pair = /^([\w-]+):(?:[ \t]+(.*))?$/.exec(line);
    if (pair) {
      key = pair[1];
      fields[key] = (pair[2] || '')
        .trim()
        .replace(/^(['"])(.*)\1$/, '$2')
        .replace(/^[>|][+-]?$/, '');
    } else if (key && /^[ \t]+\S/.test(line)) {
      fields[key] = `${fields[key]} ${line.trim()}`.trim();
    }
  }
  return { fields, body: content.slice(header[0].length) };
}

module.exports = { parseFrontmatter };
