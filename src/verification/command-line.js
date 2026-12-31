// Reads the shell command an agent ran, as far as a check result needs it: which simple commands it
// consists of, whether one of them is known to have succeeded, and in which folder it ran.
// Not a shell parser: what it does not understand proves nothing.

const fs = require('fs'),
  os = require('os'),
  path = require('path');

// Text that runs nothing: here-documents, quotes (except the script of `sh -c`), line continuations and comments.
const INERT_RE =
    /(?<!<)<<(?!<)-?[ \t]*(['"]?)([A-Za-z_]\w*)\1[^\n]*\n[\s\S]*?(?:\n[ \t]*\2(?=\s|$)|$)|(?<!\b(?:ba|z|da)?sh\s+-\w*c\s+)(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*")|\\\n|(?<![^\s;&|(])#[^\n]*/g,
  // `2>&1` and `&>` are redirects, not operators.
  OPERATOR_RE = /&&|\|\|?&?|;|\n|(?<![<>&])&(?![>&])/g,
  // Words that may stand before the program they run.
  RUNNER =
    '(?:\\w+=\\S*|npx|pnpx|bunx|npm|pnpm|yarn|bun|node|exec|run|dlx|x|time|g?timeout|env|cross-env|sudo|nice|nohup|command|\\d+[smh]?|--?[\\w-]*(?:=\\S+)?|typescript(?:@\\S+)?)\\s+',
  PACKAGE_SCRIPT_RE = /^(?:\w+=\S*\s+)*(?:npm|pnpm|yarn|bun)\s/,
  // Prints something and exits with 0 without checking anything.
  NO_CHECK_RE = /\s--?(?:v|version|h|help|all|init|showConfig|listFilesOnly|print-config|env-info)\b/i;

/** The command with inert text blanked out; every other character keeps its place. */
function maskCommand(command) {
  return command.replace(INERT_RE, (m) => {
    if (m.startsWith('<<')) {
      const body = m.indexOf('\n') + 1;
      return m.slice(0, body) + ' '.repeat(m.length - body);
    }
    return /^['"]/.test(m) ? m[0] + ' '.repeat(m.length - 2) + m[0] : ' '.repeat(m.length);
  });
}

const count = (text, char) => text.split(char).length - 1;

/**
 * The simple commands in order: [{ text, mask, next, opens, closes }], `next` being the operator after
 * each, `opens` and `closes` the brackets of groups that begin or end with it.
 */
function simpleCommands(command) {
  const mask = maskCommand(command),
    found = [];
  let from = 0;
  for (const operator of [...mask.matchAll(OPERATOR_RE), { 0: '', index: mask.length }]) {
    const part = mask.slice(from, operator.index),
      start = part.search(/[^\s({]/),
      end = part.replace(/[\s)}]+$/, '').length;
    if (start >= 0 && end > start) {
      found.push({
        text: command.slice(from + start, from + end),
        mask: part.slice(start, end),
        next: operator[0],
        opens: count(part, '('),
        closes: count(part, ')'),
      });
    }
    from = operator.index + operator[0].length;
  }
  return found;
}

const unquote = (s) => s.replace(/^(["'])([\s\S]*)\1$/, '$2');

function runs(mask, program) {
  return (
    new RegExp(`^(?:${RUNNER})*(?:\\S*/)?${program}(?:\\.cmd|\\.exe)?(?=\\s|$)`).test(mask) && !NO_CHECK_RE.test(mask)
  );
}

/** What an `echo` prints, with `$?` left in; null for any other command. */
function echoText({ text }) {
  const m = /^echo\s+([\s\S]+)$/.exec(text);
  return m && unquote(m[1].trim()).trim();
}

/** Whether command `i` is known to have exited with 0. `ok`: the whole command line did. */
function succeeded(commands, i, outputLines, ok) {
  const rest = commands.slice(i);
  if (ok && rest.at(-1).next !== '&' && rest.slice(0, -1).every((c) => c.next === '&&')) {
    return true;
  }
  // `tsc; echo "exit $?"` prints the status, `tsc && echo clean` prints only after a success.
  const { next } = commands[i],
    said = commands[i + 1] && echoText(commands[i + 1]);
  if (!said || !(next === '&&' || (/^[;\n]$/.test(next) && said.includes('$?')))) {
    return false;
  }
  // The same words can come from several commands: every one of them must have said them, with status 0.
  const parts = said.split('$?').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    pattern = new RegExp(`^${parts.join('\\d+')}$`),
    printed = outputLines.map((line) => line.trim()).filter((line) => pattern.test(line));
  return (
    printed.length >= commands.filter((c) => echoText(c) === said).length &&
    printed.every((line) => line === said.replaceAll('$?', '0'))
  );
}

/**
 * Whether the command line proves that `program` (a regex source), which prints nothing when it finds
 * no error, ran and ended without one every time. Its output may be mixed with that of other commands.
 */
function endedClean(command, output, program, ok) {
  const commands = simpleCommands(command),
    outputLines = output.split('\n'),
    proven = commands.map((_, i) => succeeded(commands, i, outputLines, ok)),
    direct = commands.flatMap(({ mask, next }, i) => {
      // Nothing printed at all: it did run to its end, and did not print into a file.
      const silent = !output.trim() && next !== '&' && !/(?<!2)>(?!&)/.test(mask);
      return runs(mask, program) ? [silent || proven[i]] : [];
    }),
    // A package script prints the command it runs: `> tsc --noEmit` (npm, pnpm), `$ tsc --noEmit` (yarn, bun).
    scripts = outputLines.flatMap((line) => {
      const script = simpleCommands(/^(?:>|\$) (.+)$/.exec(line)?.[1] ?? '');
      return script.flatMap((c, i) => (runs(c.mask, program) ? [succeeded(script, i, [], true)] : []));
    });
  return (
    direct.length + scripts.length > 0 &&
    [...direct, ...scripts].every(Boolean) &&
    (!scripts.length || commands.every((c, i) => !PACKAGE_SCRIPT_RE.test(c.mask) || proven[i]))
  );
}

/** The folder a check ran in: `cwd`, or where the `cd`s before the check lead. */
function checkDir(command, cwd, isCheck) {
  const outside = [];
  let dir = cwd;
  for (const { text, mask, opens, closes } of simpleCommands(command)) {
    for (let i = 0; i < opens; i++) {
      outside.push(dir);
    }
    if (isCheck(mask)) {
      break;
    }
    const cd = /^cd\s+(?:--\s+)?("[^"]+"|'[^']+'|\S+)$/.exec(text),
      to = cd && path.resolve(dir, unquote(cd[1]).replace(/^~(?=\/|$)/, os.homedir()));
    if (to && fs.existsSync(to)) {
      dir = to;
    }
    for (let i = 0; i < closes; i++) {
      dir = outside.pop() ?? dir;
    }
  }
  return dir;
}

module.exports = { maskCommand, simpleCommands, endedClean, checkDir };
