/**
 * Syntax highlighting for code in the chat — the model's code blocks and the
 * files its tools read — with no library: one pass of a regular expression
 * per language family, each token escaped and wrapped in a `tok-*` span the
 * page colours like VS Code's own Dark+ / Light+ themes.
 *
 * Classes: `tok-c` comment, `tok-s` string, `tok-n` number, `tok-k` control
 * keyword (if, return…), `tok-kw` other keyword (fn, let, class…), `tok-t`
 * type, `tok-f` function, `tok-m` macro / decorator / attribute, `tok-cn`
 * constant, `tok-p` property / key, `tok-tag` markup tag, `tok-attr` markup
 * attribute, `tok-v` shell variable, `tok-add` / `tok-del` diff lines.
 */

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const words = (s: string) => new Set(s.split(/\s+/).filter(Boolean));

/** Control flow, in every language (coloured apart, as Dark+ does). */
const CONTROL = words(`
  if else elif for while loop do match switch case default break continue return yield await try catch except finally
  throw throws raise goto when then fi done esac with in of unless until select defer go`);

/** The rest of each family's keywords, its primitive types, and its constants. */
interface Family {
  keywords: Set<string>;
  types: Set<string>;
  constants: Set<string>;
  line: string; // line comment, as a regex
  block?: boolean; // C-style block comments
  /** Rust: `'a` is a lifetime, `name!` a macro, `#[...]` an attribute. */
  rust?: boolean;
  /** Python: `"""…"""`, `@decorator`. */
  python?: boolean;
  /** `$VAR`, `${VAR}`. */
  shell?: boolean;
  /** Keys before `:` (JSON, YAML, TOML, CSS). */
  keys?: boolean;
  /** Keywords match whatever the case (SQL). */
  anyCase?: boolean;
}

const RUST: Family = {
  keywords: words(`as async const crate dyn enum extern fn impl let mod move mut pub ref self Self static struct super trait type unsafe use where union`),
  types: words(`u8 u16 u32 u64 u128 usize i8 i16 i32 i64 i128 isize f32 f64 bool char str String Vec Option Result Box Rc Arc HashMap HashSet BTreeMap`),
  constants: words(`true false None Some Ok Err`),
  line: "\\/\\/[^\\n]*",
  block: true,
  rust: true,
};
const JS: Family = {
  keywords: words(`abstract as async class const declare delete enum export extends from function get implements import instanceof interface
    keyof let module namespace new private protected public readonly satisfies set static super this type typeof var void`),
  types: words(`string number boolean bigint symbol object any unknown never undefined Array Promise Record Map Set Partial Readonly`),
  constants: words(`true false null undefined NaN Infinity`),
  line: "\\/\\/[^\\n]*",
  block: true,
};
const PYTHON: Family = {
  keywords: words(`and as assert async class def del from global import is lambda nonlocal not or pass print self cls`),
  types: words(`int float str bool bytes list dict set tuple object type Any Optional List Dict`),
  constants: words(`True False None`),
  line: "#[^\\n]*",
  python: true,
};
const GO: Family = {
  keywords: words(`chan const fallthrough func import interface map package range struct type var`),
  types: words(`int int8 int16 int32 int64 uint uint8 uint16 uint32 uint64 float32 float64 string bool byte rune error any`),
  constants: words(`true false nil iota`),
  line: "\\/\\/[^\\n]*",
  block: true,
};
const C_LIKE: Family = {
  keywords: words(`abstract auto class const constexpr delete enum explicit export extends extern final friend fun func import inline interface
    internal let namespace new object open operator override package private protected public sealed static struct template this
    typedef typename union using val var virtual volatile override protocol extension guard init deinit lazy weak`),
  types: words(`void int long short char float double bool boolean byte unsigned signed size_t string String Int Long Double Float Bool
    Unit Any var auto`),
  constants: words(`true false null nullptr nil NULL`),
  line: "\\/\\/[^\\n]*",
  block: true,
};
const SHELL: Family = {
  keywords: words(`function local export readonly declare source alias set unset shift exit echo cd`),
  types: words(``),
  constants: words(`true false`),
  line: "(?<![\\w$])#[^\\n]*",
  shell: true,
};
const SQL: Family = {
  keywords: words(`select from where insert into update delete create table drop alter join left right inner outer on group by order
    having limit offset as and or not null is in like values set primary key foreign references index view distinct union all
    exists between asc desc default returning with`),
  types: words(`int integer bigint text varchar char boolean real double float date timestamp blob json`),
  constants: words(`true false null`),
  line: "--[^\\n]*",
  block: true,
  anyCase: true,
};
const DATA: Family = {
  keywords: words(``),
  types: words(``),
  constants: words(`true false null yes no on off`),
  line: "(?<![\\w\"'])#[^\\n]*",
  keys: true,
};
const JSON_: Family = { ...DATA, line: "\\/\\/[^\\n]*", block: true };
const CSS: Family = {
  keywords: words(`important`),
  types: words(``),
  constants: words(``),
  line: "\\/\\/[^\\n]*",
  block: true,
  keys: true,
};
/** A language not known: every family's keywords, `//` and `#` comments. */
const ANY: Family = {
  keywords: new Set([...RUST.keywords, ...JS.keywords, ...PYTHON.keywords, ...GO.keywords, ...C_LIKE.keywords]),
  types: new Set([...RUST.types, ...JS.types, ...C_LIKE.types]),
  constants: new Set([...RUST.constants, ...JS.constants, ...PYTHON.constants]),
  line: "\\/\\/[^\\n]*|(?<![\\w$])#(?![\\[!])[^\\n]*",
  block: true,
};

const ALIASES: Record<string, Family | "markup" | "diff" | "plain"> = {
  rust: RUST, rs: RUST,
  ts: JS, tsx: JS, typescript: JS, js: JS, jsx: JS, javascript: JS, mjs: JS, cjs: JS,
  py: PYTHON, python: PYTHON, python3: PYTHON,
  go: GO, golang: GO,
  c: C_LIKE, h: C_LIKE, cpp: C_LIKE, "c++": C_LIKE, cc: C_LIKE, hpp: C_LIKE, cs: C_LIKE, csharp: C_LIKE, java: C_LIKE, kt: C_LIKE,
  kotlin: C_LIKE, swift: C_LIKE, scala: C_LIKE, dart: C_LIKE, objc: C_LIKE, m: C_LIKE, php: C_LIKE, zig: C_LIKE,
  sh: SHELL, bash: SHELL, zsh: SHELL, shell: SHELL, console: SHELL, fish: SHELL, ps1: SHELL, powershell: SHELL,
  sql: SQL, psql: SQL, sqlite: SQL,
  json: JSON_, jsonc: JSON_, json5: JSON_,
  yaml: DATA, yml: DATA, toml: DATA, ini: DATA, conf: DATA, env: DATA, properties: DATA,
  css: CSS, scss: CSS, less: CSS,
  html: "markup", htm: "markup", xml: "markup", svg: "markup", vue: "markup", svelte: "markup", plist: "markup",
  diff: "diff", patch: "diff",
  text: "plain", txt: "plain", plain: "plain", plaintext: "plain", md: "plain", markdown: "plain", log: "plain", csv: "plain", output: "plain",
};

/** A file's language, from its name (`src/main.rs` → `rust`); `""` if unknown. */
export function languageOf(path: string): string {
  const name = path.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (name === "dockerfile" || name === "makefile") return "sh";
  if (name === "cargo.lock") return "toml";
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  return ALIASES[ext] ? ext : "";
}

/** A guess at code with no language given, from how it reads. */
function guess(code: string): Family | "markup" {
  if (/^\s*</.test(code) && /<\/?[A-Za-z][\w-]*[\s>]/.test(code)) return "markup";
  if (/^\s*[{[]/.test(code) && /"[^"\n]*"\s*:/.test(code)) return JSON_;
  if (/\bfn\s+\w|\blet\s+mut\b|\bimpl\b|::\w|&str\b|#\[/.test(code)) return RUST;
  if (/^\s*(def|class)\s+\w.*:\s*$|^\s*(import|from)\s+\w+.*$/m.test(code) && !/[;{}]\s*$/m.test(code)) return PYTHON;
  if (/\bfunc\s+\w|\bpackage\s+\w/.test(code)) return GO;
  if (/^\s*(\$ |#!\/)|\b(sudo|npm|cargo|git|brew|pip|cd|echo|export)\s/m.test(code) && !/[{};]\s*$/m.test(code)) return SHELL;
  if (/\b(const|let|function|=>|import .* from|export )\b/.test(code)) return JS;
  return ANY;
}

const span = (cls: string, tok: string) => `<span class="${cls}">${esc(tok)}</span>`;

/** `code` as HTML: escaped, its tokens coloured for `lang` (guessed if empty). */
export function highlight(code: string, lang: string): string {
  const named = ALIASES[lang.toLowerCase()];
  if (named === "plain") return esc(code);
  if (named === "diff") return diffLines(code);
  const family = named ?? guess(code);
  if (family === "markup") return markup(code);
  return tokens(code, family);
}

function tokens(code: string, f: Family): string {
  const parts: [string, string][] = [];
  if (f.block) parts.push(["c", "\\/\\*[\\s\\S]*?(?:\\*\\/|$)"]);
  if (f.rust) parts.push(["m", "#!?\\[[^\\]\\n]*\\]?"]);
  // A TOML / INI section: `[package]`, `[[bin]]`.
  if (f === DATA) parts.push(["t", "^[ \\t]*\\[\\[?[^\\]\\n]+\\]\\]?(?=[ \\t]*(?:#|$))"]);
  parts.push(["c", f.line]);
  if (f.python) parts.push(["s", `[rRbBfFuU]{0,2}(?:"""[\\s\\S]*?(?:"""|$)|'''[\\s\\S]*?(?:'''|$))`], ["m", "@[\\w.]+"]);
  if (f.rust) {
    parts.push(
      ["s", `b?r#+"[\\s\\S]*?(?:"#+|$)|b?r"[^"]*"?`], // raw strings
      ["s", `b?'(?:[^'\\\\\\n]|\\\\[^\\n]{1,10}?)'`], // a char
      ["lt", "'[A-Za-z_]\\w*\\b"], // a lifetime
    );
  }
  const prefix = f.rust ? "b?" : f.python ? "(?:[rRbBfFuU]{1,2}(?=[\"']))?" : "";
  parts.push(["s", `${prefix}"(?:[^"\\\\\\n]|\\\\.)*"?`]);
  if (!f.rust) parts.push(["s", `${prefix}'(?:[^'\\\\\\n]|\\\\.)*'?`]);
  if (f === JS || f === ANY || f === GO || f === SHELL) parts.push(["s", "`(?:[^`\\\\]|\\\\.)*`?"]);
  if (f.shell) parts.push(["v", "\\$(?:\\{[^}\\n]*\\}?|[A-Za-z_]\\w*|[0-9@#?$!*-])"]);
  if (f === CSS) parts.push(["cn", "#[0-9a-fA-F]{3,8}\\b"]);
  parts.push(["n", "\\b(?:0[xX][\\da-fA-F_]+|0[bB][01_]+|\\d[\\d_]*(?:\\.\\d[\\d_]*)?(?:[eE][+-]?\\d+)?)(?:[a-zA-Z%]{1,4}\\d{0,3})?\\b"]);
  parts.push(["w", f.keys ? "-{0,2}[A-Za-z_][\\w-]*" : "[A-Za-z_$][\\w$]*"]);
  // (each part one group: inside them, only `(?:…)`)
  const re = new RegExp(parts.map(([, p]) => `(${p})`).join("|"), "gm");
  const kinds = parts.map(([kind]) => kind);

  let out = "";
  let last = 0;
  for (const m of code.matchAll(re)) {
    const at = m.index!;
    const tok = m[0];
    out += esc(code.slice(last, at));
    last = at + tok.length;
    const kind = kinds[m.slice(1).findIndex((g) => g !== undefined)];
    if (kind === "w") out += word(tok, code, at, last, f);
    else if (kind === "lt") out += span("tok-kw", tok);
    else if (kind === "s" && f.keys && /^\s*:/.test(code.slice(last)) && !/\?\s*$/.test(code.slice(0, at))) out += span("tok-p", tok);
    else out += span(`tok-${kind}`, tok);
  }
  return out + esc(code.slice(last));
}

/** A word: a keyword, type, constant, function, macro, key — or plain. */
function word(tok: string, code: string, at: number, end: number, f: Family): string {
  const key = f.anyCase ? tok.toLowerCase() : tok;
  const before = code.slice(Math.max(0, at - 2), at);
  const after = code.slice(end, end + 2);
  const member = before.endsWith(".") && !before.endsWith("..");
  if (f.keys) {
    // `key:` / `key =` at the start of a line (YAML, TOML), or a CSS property.
    const lineStart = code.lastIndexOf("\n", at - 1) + 1;
    const lead = code.slice(lineStart, at);
    if (/^\s*(-\s+)?$/.test(lead) && /^\s*[:=]/.test(code.slice(end))) return span("tok-p", tok);
    if (f === CSS && /^\s*:/.test(code.slice(end)) && /(^|[{;])\s*$/.test(code.slice(0, at))) return span("tok-p", tok);
    if (f.constants.has(key)) return span("tok-cn", tok);
    return esc(tok);
  }
  if (!member && CONTROL.has(key)) return span("tok-k", tok);
  if (!member && f.keywords.has(key)) return span("tok-kw", tok);
  if (f.constants.has(key)) return span("tok-cn", tok);
  if (f.rust && after.startsWith("!") && !after.startsWith("!=")) return span("tok-m", tok);
  // Defined (`fn name`, `def name`…), or called (`name(`, `name::<T>(`, `name<T>(`).
  const defined = /\b(fn|def|func|function|fun)\s+$/.test(code.slice(Math.max(0, at - 12), at));
  if (defined || (/^\s*(\(|::<|<[\w', &]*>\s*\()/.test(code.slice(end, end + 40)) && !f.types.has(key))) return span("tok-f", tok);
  if (f.types.has(key)) return span("tok-t", tok);
  if (/^[A-Z][A-Z0-9_]+$/.test(tok) && tok.length > 1) return span("tok-cn", tok);
  if (/^[A-Z]/.test(tok) && /[a-z]/.test(tok)) return span("tok-t", tok);
  if (member && f !== SHELL) return span("tok-p", tok);
  return esc(tok);
}

/** HTML / XML: tags, attributes and their values, comments, entities. */
function markup(code: string): string {
  const re = /(<!--[\s\S]*?(?:-->|$))|(<\/?)([A-Za-z][\w:.-]*)|(\s)([A-Za-z_:@][\w:.-]*)(?==)|("[^"]*"?|'[^']*'?)|(&[#\w]+;)/g;
  let out = "";
  let last = 0;
  let inTag = false;
  for (const m of code.matchAll(re)) {
    const at = m.index!;
    const between = code.slice(last, at);
    // A tag ends at its `>`.
    if (inTag && between.includes(">")) inTag = false;
    out += esc(between);
    last = at + m[0].length;
    const [, comment, open, tag, space, attr, str, entity] = m;
    if (comment) out += span("tok-c", comment);
    else if (tag) {
      out += esc(open) + span("tok-tag", tag);
      inTag = true;
    } else if (attr && inTag) out += esc(space) + span("tok-attr", attr);
    else if (str && inTag) out += span("tok-s", str);
    else if (entity) out += span("tok-cn", entity);
    else out += esc(m[0]);
  }
  return out + esc(code.slice(last));
}

function diffLines(code: string): string {
  return code
    .split("\n")
    .map((l) =>
      l.startsWith("+") && !l.startsWith("+++")
        ? span("tok-add", l)
        : l.startsWith("-") && !l.startsWith("---")
          ? span("tok-del", l)
          : l.startsWith("@@")
            ? span("tok-m", l)
            : esc(l),
    )
    .join("\n");
}
