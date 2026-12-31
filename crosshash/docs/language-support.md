# Language Support Matrix

CrossHash recognises 21 languages by file extension and extracts entities from 16 of them. A file without an extension is recognised by a `python`, `node`, `deno` or `bun` shebang.

| Language | Extensions | Extracted entities | Import edges from |
| --- | --- | --- | --- |
| Rust | `.rs` | Functions, methods, structs, enums, traits, impl blocks, modules, constants | `use` |
| TypeScript | `.ts`, `.tsx` | Functions, methods, variables, classes, interfaces, type aliases | `import … from`, `export … from` |
| JavaScript | `.js`, `.jsx`, `.mjs`, `.cjs` | Functions, methods, variables, classes | `import … from`, `export … from` |
| Python | `.py`, `.pyw` | Functions, methods, classes | `import`, `from … import` |
| Go | `.go` | Functions, interface methods | `import` |
| Java | `.java` | Methods, constructors, classes, interfaces, enums, fields | `import` |
| Ruby | `.rb` | Methods, classes, modules | `require`, `require_relative` |
| C | `.c`, `.h` | Functions, structs, enums, typedefs | None |
| C++ | `.cc`, `.cpp`, `.cxx`, `.hpp` | Functions, classes, structs, enums, type aliases | None |
| C# | `.cs` | Methods, classes, structs, interfaces, enums, namespaces | None |
| PHP | `.php` | Functions, methods, classes, interfaces, traits, enums | None |
| Kotlin | `.kt`, `.kts` | Functions, classes, interfaces, objects, enums | None |
| Scala | `.scala` | Functions, values, classes, traits, objects, enums | None |
| Elixir | `.ex`, `.exs` | Modules, functions | None |
| OCaml | `.ml`, `.mli` | Values, types, modules | None |
| Bash | `.sh`, `.bash`, `.zsh` | Functions | None |
| Swift | `.swift` | Nothing | None |
| Dart | `.dart` | Nothing | None |
| Zig | `.zig` | Nothing | None |
| HTML | `.html`, `.htm` | Nothing | None |
| CSS | `.css` | Nothing | None |

`index` counts files of the last five languages as skipped. Swift, Dart and Zig are off because their grammars need another Tree-sitter version than the 0.22 that CrossHash uses. HTML and CSS have no extractor.

Tests cover extraction for Rust, TypeScript, JavaScript, Python and Go. For the other languages the table shows what the extractor looks for. Check a few names with `crosshash entity lookup` before you rely on it.

Known gaps:

- **Go:** structs, interfaces and methods with a receiver are not extracted.
- **JavaScript and TypeScript:** `require()` gives no import edge. `.tsx` files are parsed with the plain TypeScript grammar, which does not know JSX, so entities next to JSX can be missed.

## Exported entities

Only an exported entity can have an edge from another repository, and only exported entities are sent by the [AI step](../README.md#ai-step).

- **Rust:** `pub` items, not `pub(crate)`.
- **JavaScript and TypeScript:** `export` directly in front of a function, class, interface or type. `export const`, `export { name }` and `module.exports` do not count.
- **Python:** names without a leading `_`.
- **Go:** names that start with a capital letter.
- **Java:** declarations that start with `public` or `protected`.
- **C, C++, OCaml, Bash:** everything.
- **C#, PHP, Kotlin, Scala, Elixir, Ruby:** decided by words such as `public`, `private` or `defp` in the entity's text, or by a leading `_` in its name.

## Edges

Edges inside a repository come from text rules, so expect some that are wrong and some that are missing:

- **Calls** (all languages): an entity whose text contains `name(` gets an edge to every entity with that name in the repository. Calls without parentheses are not seen.
- **Imports** (see the table): every entity in the importing file gets an edge to the imported name. An import that spans several lines is only understood in Go. The confidence is 1.0 if a JavaScript or TypeScript path leads to the right file, and 0.3 otherwise. `impact` ignores edges below 0.5; `graph` follows all of them.
- **Inheritance:** `extends` in every language, `implements` only in JavaScript and TypeScript.
- **Nesting:** in Rust, C++ and PHP, and partly in Ruby.

Edges between repositories work differently, see step 4 in the [architecture](../README.md#architecture).
