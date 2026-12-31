// Unit tests for parse-code (WASM tree-sitter)
const path = require('path'),
  os = require('os'),
  fs = require('fs'),
  codeParser = require('../parse-code');

function writeTmpTest(filePath, content) {
  fs.writeFileSync(filePath, content);
  return codeParser.parseFile(filePath);
}

describe('parse-code (WASM tree-sitter)', () => {
  beforeAll(async () => {
    await codeParser.init();
  });

  describe('initialization', () => {
    it('should initialize successfully', () => {
      expect(codeParser.isReady()).toBe(true);
    });

    it('should report loaded grammars via info()', () => {
      const info = codeParser.info();
      expect(info.ready).toBe(true);
      expect(info.grammars.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe('parse-code: JavaScript', () => {
    it('should extract JS function declarations', () => {
      const tmpFile = path.join(os.tmpdir(), 'test-parse-fn.js'),
        symbols = writeTmpTest(tmpFile, 'function hello(name) {\n  return name;\n}'),
        fn = (() => {
          fs.unlinkSync(tmpFile);

          return symbols.find((s) => s.name === 'hello');
        })();
      expect(fn.kind).toBe('function');
      expect(fn.start_line).toBe(1);
      expect(fn.signature).toContain('hello');
      expect(fn.language).toBe('javascript');
    });

    it('should extract JS class declarations and methods', () => {
      const tmpFile = path.join(os.tmpdir(), 'test-class.js'),
        symbols = (() => {
          fs.writeFileSync(tmpFile, 'class MyClass {\n  greet() {\n    return "hi";\n  }\n}');

          return codeParser.parseFile(tmpFile);
        })();
      fs.unlinkSync(tmpFile);

      {
        const cls = symbols.find((s) => s.name === 'MyClass' && s.kind === 'class'),
          method = (() => {
            expect(cls).toBeDefined();

            return symbols.find((s) => s.name === 'greet' && s.kind === 'method');
          })();
        expect(method).toBeDefined();
        expect(method.parent_name).toBe('MyClass');
        expect(method.qualified_name).toBe('MyClass.greet');
      }
    });

    it('should extract arrow function variables', () => {
      const tmpFile = path.join(os.tmpdir(), 'test-arrow.js'),
        symbols = (() => {
          fs.writeFileSync(tmpFile, 'const add = (a, b) => a + b;');

          return codeParser.parseFile(tmpFile);
        })(),
        fn = (() => {
          fs.unlinkSync(tmpFile);

          return symbols.find((s) => s.name === 'add' && s.kind === 'function');
        })();
      expect(fn).toBeDefined();
    });

    it('should extract docstrings from JSDoc comments', () => {
      const tmpFile = path.join(os.tmpdir(), 'test-docstring.js'),
        symbols = (() => {
          fs.writeFileSync(tmpFile, '/** A greeter function */\nfunction greet(who) {\n  return "Hello " + who;\n}');

          return codeParser.parseFile(tmpFile);
        })(),
        fn = (() => {
          fs.unlinkSync(tmpFile);

          return symbols.find((s) => s.name === 'greet');
        })();
      expect(fn).toBeDefined();
      expect(fn.docstring).toContain('greeter');
    });

    it('should extract JSX components from .jsx files', () => {
      const tmpFile = path.join(os.tmpdir(), 'test-comp.jsx'),
        symbols = (() => {
          fs.writeFileSync(tmpFile, 'export function Card({ title }) {\n  return <section>{title}</section>;\n}');

          return codeParser.parseFile(tmpFile);
        })(),
        fn = (() => {
          fs.unlinkSync(tmpFile);

          return symbols.find((sym) => sym.name === 'Card');
        })();
      expect(fn).toBeDefined();
      expect(fn.language).toBe('javascript');
    });

    it('should return output with all required fields', () => {
      const tmpFile = path.join(os.tmpdir(), 'test-schema.js'),
        symbols = (() => {
          fs.writeFileSync(tmpFile, 'function myFunc(x) { return x; }');

          return codeParser.parseFile(tmpFile);
        })();
      fs.unlinkSync(tmpFile);

      const fn = symbols.find((s) => s.name === 'myFunc'),
        requiredFields = (() => {
          expect(fn).toBeDefined();

          return [
            'name',
            'kind',
            'language',
            'file',
            'signature',
            'qualified_name',
            'start_line',
            'end_line',
            'start_byte',
            'end_byte',
            'docstring',
            'body_preview',
            'parent_name',
          ];
        })();
      for (const field of requiredFields) {
        expect(field in fn).toBe(true);
      }
    });
  });

  describe('parse-code: TypeScript', () => {
    it('should extract TS interface and type alias', () => {
      const tmpFile = path.join(os.tmpdir(), 'test-types.ts'),
        symbols = (() => {
          fs.writeFileSync(tmpFile, 'interface User {\n  name: string;\n  age: number;\n}\n\ntype ID = string;');

          return codeParser.parseFile(tmpFile);
        })();
      fs.unlinkSync(tmpFile);

      {
        const iface = symbols.find((s) => s.name === 'User' && s.kind === 'interface'),
          typeAlias = (() => {
            expect(iface).toBeDefined();
            expect(iface.language).toBe('typescript');

            return symbols.find((s) => s.name === 'ID' && s.kind === 'type');
          })();
        expect(typeAlias).toBeDefined();
      }
    });

    it('should extract TSX component', () => {
      const tmpFile = path.join(os.tmpdir(), 'test-comp.tsx'),
        symbols = (() => {
          fs.writeFileSync(
            tmpFile,
            'export function Header({ title }: { title: string }) {\n  return <h1>{title}</h1>;\n}',
          );

          return codeParser.parseFile(tmpFile);
        })(),
        fn = (() => {
          fs.unlinkSync(tmpFile);

          return symbols.find((s) => s.name === 'Header');
        })();
      expect(fn).toBeDefined();
      expect(fn.language).toBe('typescript');
    });
  });

  describe('parse-code: edge cases', () => {
    it('should return diagnostic for unsupported file types', () => {
      const symbols = codeParser.parseFile('/tmp/test.rb');
      expect(symbols.length).toBeGreaterThanOrEqual(1);
      expect(symbols[0].kind).toBe('diagnostic');
    });

    it('should return empty array for nonexistent files', () => {
      const symbols = codeParser.parseFile('/tmp/does_not_exist_abc123.js');
      expect(symbols).toEqual([]);
    });

    it('should return empty array when not initialized', () => {
      const symbols = codeParser.parseFile('/tmp/test.py');
      expect(symbols).toEqual([]);
    });
  });

  describe('parse-code: multi-language support', () => {
    it('should parse Python files (.py) and extract functions', () => {
      const tmpFile = path.join(os.tmpdir(), 'test_py.py'),
        symbols = writeTmpTest(
          tmpFile,
          'def greet(name):\n    """Say hello."""\n    return f"Hello {name}"\n\nclass Animal:\n    def speak(self):\n        return "roar"',
        ),
        greet = (() => {
          fs.unlinkSync(tmpFile);
          expect(symbols.length).toBeGreaterThanOrEqual(2);

          return symbols.find((s) => s.name === 'greet' && s.kind === 'function');
        })();
      expect(greet).toBeDefined();
      expect(greet.language).toBe('python');
      expect(greet.docstring).toBeDefined();
      expect(typeof greet.docstring).toBe('string');
      if (greet.docstring.length > 0) {
        expect(greet.docstring).toContain('Say hello');
      }
    });

    it('should parse Go files (.go) and extract functions', () => {
      const tmpFile = path.join(os.tmpdir(), 'test_go.go');
      fs.writeFileSync(
        tmpFile,
        'package main\n\n// Greet says hello\nfunc Greet(name string) string {\n\treturn "Hello " + name\n}\n\nfunc add(a, b int) int {\n\treturn a + b\n}',
      );
      try {
        const symbols = codeParser.parseFile(tmpFile),
          greet = (() => {
            expect(symbols.length).toBeGreaterThanOrEqual(2);

            return symbols.find((s) => s.name === 'Greet' && s.kind === 'function');
          })();
        expect(greet).toBeDefined();
        expect(greet.language).toBe('go');
      } finally {
        fs.unlinkSync(tmpFile);
      }
    });

    it('should parse Rust files (.rs) and extract functions', () => {
      const tmpFile = path.join(os.tmpdir(), 'test_rs.rs');
      fs.writeFileSync(
        tmpFile,
        '/// Adds two numbers\nfn add(a: i32, b: i32) -> i32 {\n    a + b\n}\n\npub fn greet(name: &str) -> String {\n    format!("Hello, {}", name)\n}',
      );
      try {
        const symbols = codeParser.parseFile(tmpFile),
          add = (() => {
            expect(symbols.length).toBeGreaterThanOrEqual(2);

            return symbols.find((s) => s.name === 'add' && s.kind === 'function');
          })();
        expect(add).toBeDefined();
        expect(add.language).toBe('rust');
      } finally {
        fs.unlinkSync(tmpFile);
      }
    });
  });

  describe('parse-code: declarations that were never symbols', () => {
    const symbolsOf = (file, content) => codeParser.parseContent(file, content),
      brief = (symbols) => symbols.map((s) => `${s.kind} ${s.qualified_name} ${s.start_line}-${s.end_line}`);

    it('finds Go types: single, alias, grouped and generic, and the receiver of a generic method', () => {
      const symbols = symbolsOf(
        'types.go',
        `package shop

// User is a customer.
type User struct {
	Name string
}

type Alias = User

type (
	// Item is sold.
	Item struct {
		ID int
	}
	Code  string // Code is printed on it.
	Store interface{ Get(id int) Item }
)

type Pair[K comparable, V any] struct {
	key K
}

func (u User) Label() string { return u.Name }

func (p *Pair[K, V]) Key() K { return p.key }
`,
      );
      expect(brief(symbols)).toEqual([
        'type User 4-6',
        'type Alias 8-8',
        'type Item 12-14',
        'type Code 15-15',
        'type Store 16-16',
        'type Pair 19-21',
        'function User.Label 23-23',
        'function Pair.Key 25-25',
      ]);
      expect(symbols[0]).toMatchObject({
        signature: 'type User struct {',
        docstring: expect.stringContaining('User is a customer.'),
      });
      expect(symbols[2]).toMatchObject({
        signature: 'type Item struct {',
        docstring: expect.stringContaining('Item is sold.'),
      });
      // A comment behind code describes that code, not the next declaration.
      expect(symbols[4].docstring).toBe('');
    });

    it('finds Rust const and static items and associated constants', () => {
      const symbols = symbolsOf(
        'limits.rs',
        `/// Upper bound.
pub const MAX: usize = 3;
static mut COUNT: u32 = 0;
const _: () = assert!(MAX > 0);
struct Queue;
impl Queue {
    const SLOTS: usize = 4;
    fn len(&self) -> usize { Self::SLOTS }
}
trait Named {
    const NAME: &'static str;
}
`,
      );
      expect(brief(symbols)).toEqual([
        'constant MAX 2-2',
        'constant COUNT 3-3',
        'class Queue 5-5',
        'class Queue 6-9',
        'constant Queue.SLOTS 7-7',
        'function Queue.len 8-8',
        'interface Named 10-12',
        'constant NAME 11-11',
      ]);
      expect(symbols[0]).toMatchObject({ signature: 'pub const MAX: usize = 3;', docstring: 'Upper bound.' });
    });

    it('finds TypeScript abstract classes and files their methods under them', () => {
      const symbols = symbolsOf(
        'shapes.ts',
        `abstract class Shape<T> extends Base<T> {
  abstract area(): number;
  name() { return 'shape'; }
}
export abstract class Round extends Shape<number> {}
export default abstract class Solid {
  volume() { return 0; }
}
`,
      );
      expect(brief(symbols)).toEqual([
        'class Shape 1-4',
        'method Shape.area 2-2',
        'method Shape.name 3-3',
        'class Round 5-5',
        'class Solid 6-8',
        'method Solid.volume 7-7',
      ]);
    });

    it('finds functions assigned to exports, once, but no other assignment', () => {
      const symbols = symbolsOf(
        'api.js',
        `/** Reads one row. */
exports.load = (id) => {
  return id;
};
exports.save = function (row) { return row; };
module.exports.run = async () => 1;
exports.ids = function* () { yield 1; };
var both = (exports.both = 1);
var twice = exports.twice = function () {};
function other() {}
exports.other = other;
exports.LIMIT = 3;
let handler = null;
handler = () => 1;
window.onload = () => 1;
module.exports = { listed: () => 1 };
`,
      );
      expect(brief(symbols)).toEqual([
        'function exports.load 2-4',
        'function exports.save 5-5',
        'function module.exports.run 6-6',
        'function exports.ids 7-7',
        'constant both 8-8',
        'constant twice 9-9',
        'function other 10-10',
        'constant handler 13-13',
        'method module.exports.listed 16-16',
      ]);
      expect(symbols[0]).toMatchObject({
        name: 'load',
        signature: 'exports.load = (id) => {',
        docstring: 'Reads one row.',
      });
    });
  });

  describe('parse-code: AST callee extraction', () => {
    it('should extract callees from call expressions via AST', () => {
      const tmpFile = path.join(os.tmpdir(), 'test-callees.js');
      fs.writeFileSync(tmpFile, 'function foo() {\n  bar();\n  baz(x, y);\n  obj.method();\n  new ClassName();\n}');
      try {
        const callees = codeParser.extractCallees(tmpFile),
          names = callees.map((c) => c.callee);
        expect(names).toContain('bar');
        expect(names).toContain('baz');
        expect(names).toContain('method');
        expect(names).toContain('ClassName');
      } finally {
        fs.unlinkSync(tmpFile);
      }
    });

    it('should not extract keyword-like callees', () => {
      const tmpFile = path.join(os.tmpdir(), 'test-kw-callees.js');
      fs.writeFileSync(
        tmpFile,
        'function foo() {\n  if (x) return;\n  for (let i = 0; i < 10; i++) {}\n  while (true) {}\n  switch (v) { case 1: break; }\n  try {} catch (e) {}\n}',
      );
      try {
        const callees = codeParser.extractCallees(tmpFile),
          names = callees.map((c) => c.callee);
        expect(names).not.toContain('if');
        expect(names).not.toContain('for');
        expect(names).not.toContain('while');
        expect(names).not.toContain('switch');
      } finally {
        fs.unlinkSync(tmpFile);
      }
    });

    it('should deduplicate callee names by line', () => {
      const tmpFile = path.join(os.tmpdir(), 'test-dup-callees.js');
      fs.writeFileSync(tmpFile, 'function foo() {\n  bar();\n}');
      try {
        const callees = codeParser.extractCallees(tmpFile),
          bars = callees.filter((c) => c.callee === 'bar');
        expect(bars.length).toBe(1);
      } finally {
        fs.unlinkSync(tmpFile);
      }
    });
  });
}); // End parse-code
