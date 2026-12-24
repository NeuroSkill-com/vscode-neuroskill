import * as vscode from "vscode";
import * as assert from "assert";
import { highlight, renderMarkdown } from "../../chat/markdown";

const L = { copy: "Copy", insert: "Insert", insertTitle: "t" };
const md = (s: string) => renderMarkdown(s, L).html;

suite("Chat markdown", () => {
  test("escapes HTML everywhere", () => {
    const html = md('<img src=x onerror=alert(1)> **<b>x</b>** `<i>` [a](javascript:alert(1))');
    assert.ok(!/<img|<b>|<i>|javascript:|onerror=alert/.test(html.replace(/&lt;[^&]*&gt;/g, "")), html);
    assert.ok(html.includes("&lt;img"), html);
  });

  test("headings, rules and paragraphs", () => {
    assert.strictEqual(md("# Title\n\ntext\n---"), "<h3>Title</h3><p>text</p><hr>");
  });

  test("bold, italic, strikethrough and inline code", () => {
    assert.strictEqual(md("**b** *i* _j_ ~~s~~ `c` a*b*c snake_case_name"), "<p><strong>b</strong> <em>i</em> <em>j</em> <del>s</del> <code>c</code> a*b*c snake_case_name</p>");
  });

  test("nested, numbered and task lists", () => {
    assert.strictEqual(
      md("- one\n  - inner\n- two\n\n3. c\n4. d\n\n- [x] done\n- [ ] todo"),
      "<ul><li>one<ul><li>inner</li></ul></li><li>two</li></ul>" +
        '<ol start="3"><li>c</li><li>d</li></ol>' +
        '<ul><li class="task"><input type="checkbox" disabled checked> done</li><li class="task"><input type="checkbox" disabled> todo</li></ul>',
    );
  });

  test("tables with alignment", () => {
    const html = md("| a | b |\n|:--|--:|\n| 1 | 2 |");
    assert.ok(html.includes('<th style="text-align:left">a</th><th style="text-align:right">b</th>'), html);
    assert.ok(html.includes('<td style="text-align:left">1</td><td style="text-align:right">2</td>'), html);
  });

  test("quotes hold blocks", () => {
    assert.strictEqual(md("> **note**\n> - a"), "<blockquote><p><strong>note</strong></p><ul><li>a</li></ul></blockquote>");
  });

  test("code blocks: language, buttons once closed, none while streaming", () => {
    const done = renderMarkdown("```ts\nconst a = 1;\n```", L);
    assert.deepStrictEqual(done.codes, ["const a = 1;"]);
    assert.ok(done.html.includes('<span class="lang">ts</span>') && done.html.includes('data-act="insert"'), done.html);
    const open = renderMarkdown("```ts\nconst a", L);
    assert.deepStrictEqual(open.codes, []);
    assert.ok(!open.html.includes("data-act") && open.html.includes("const"), open.html);
  });

  test("code in a list item", () => {
    const r = renderMarkdown("1. run:\n   ```sh\n   npm test\n   ```\n2. done", L);
    assert.deepStrictEqual(r.codes, ["npm test"]);
    assert.ok(r.html.startsWith("<ol><li>"), r.html);
  });

  test("links: web ones go to the browser, paths open files", () => {
    const html = md("[docs](https://example.com/a?b=1&c=2) see https://x.dev/p. and [main](src/main.ts#L12) and `src/a.ts:3`");
    assert.ok(html.includes('<a class="url" data-href="https://example.com/a?b=1&amp;c=2"'), html);
    assert.ok(html.includes('data-href="https://x.dev/p"'), html);
    assert.ok(html.includes('<a class="file" data-path="src/main.ts" data-line="12">main</a>'), html);
    assert.ok(html.includes('<a class="file" data-path="src/a.ts" data-line="3"><code>src/a.ts:3</code></a>'), html);
  });

  test("highlighting colours keywords, strings, numbers and comments", () => {
    assert.strictEqual(
      highlight('const s = "x"; // hi\nreturn 42', "ts"),
      '<span class="tok-kw">const</span> s = <span class="tok-s">&quot;x&quot;</span>; <span class="tok-c">// hi</span>\n<span class="tok-k">return</span> <span class="tok-n">42</span>',
    );
    assert.ok(highlight("# c\nx = 1", "py").startsWith('<span class="tok-c"># c</span>'));
    assert.strictEqual(highlight("a < b", "text"), "a &lt; b");
  });
});

suite("Chat small talk", () => {
  test("greetings go without the editor; questions keep it", async () => {
    const { isSmallTalk } = await import("../../chat/view");
    for (const t of ["hey", "Hey!", "hi there", "thanks", "Thank you.", "ok", "привіт", "こんにちは"]) assert.ok(isSmallTalk(t), t);
    for (const t of ["hey what does this do?", "fix this", "why", "explain the selected code", "hello world function"]) assert.ok(!isSmallTalk(t), t);
  });
});

suite("Chat page script", () => {
  test("parses (a stray escape in the template breaks the whole panel)", async () => {
    const { CHAT_SCRIPT } = await import("../../chat/view");
    assert.doesNotThrow(() => new Function("acquireVsCodeApi", "T", CHAT_SCRIPT));
  });
});

suite("Syntax highlighting", () => {
  const toks = (code: string, lang: string) =>
    highlight(code, lang).replace(/<span class="tok-(\w+)">(.*?)<\/span>/gs, "{$1:$2}");

  test("Rust: types, functions, macros, lifetimes, attributes, constants", () => {
    assert.strictEqual(
      toks("#[inline] fn f<'a>(s: &'a str) -> Vec<u8> { println!(\"{s}\"); MAX_N }", "rust"),
      "{m:#[inline]} {kw:fn} {f:f}&lt;{kw:'a}&gt;(s: &amp;{kw:'a} {t:str}) -&gt; {t:Vec}&lt;{t:u8}&gt; { {m:println}!({s:&quot;{s}&quot;}); {cn:MAX_N} }",
    );
    // A lifetime is not a string running to the end of the line.
    assert.ok(toks("x: &'static str, c = 'y'", "rs").includes("{s:'y'}"));
  });

  test("TypeScript: control keywords apart, members, calls", () => {
    assert.strictEqual(
      toks("if (a.b) return await c.d(1);", "ts"),
      "{k:if} (a.{p:b}) {k:return} {k:await} c.{f:d}({n:1});",
    );
  });

  test("Python: decorators, docstrings, prefixed strings", () => {
    assert.strictEqual(toks('@cache\ndef f():\n    """D."""\n    return f"{x}"', "py"),
      '{m:@cache}\n{kw:def} {f:f}():\n    {s:&quot;&quot;&quot;D.&quot;&quot;&quot;}\n    {k:return} {s:f&quot;{x}&quot;}');
  });

  test("JSON keys, YAML keys, shell variables, markup", () => {
    assert.strictEqual(toks('{"a": 1, "b": null}', "json"), "{{p:&quot;a&quot;}: {n:1}, {p:&quot;b&quot;}: {cn:null}}");
    assert.strictEqual(toks("name: x\n  ok: true # c", "yaml"), "{p:name}: x\n  {p:ok}: {cn:true} {c:# c}");
    assert.ok(toks("echo $HOME ${X}", "sh").includes("{v:$HOME} {v:${X}}"));
    assert.strictEqual(toks("[package]\ndefault-features = false", "toml"), "{t:[package]}\n{p:default-features} = {cn:false}");
    assert.strictEqual(toks('<a href="x">t</a>', "html"), "&lt;{tag:a} {attr:href}={s:&quot;x&quot;}&gt;t&lt;/{tag:a}&gt;");
  });

  test("no language: guessed from the code", () => {
    assert.ok(toks("fn main() { let mut x = 1; }", "").startsWith("{kw:fn} {f:main}"));
    assert.ok(toks('{"k": 1}', "").startsWith("{{p:&quot;k&quot;}"));
  });

  test("everything is escaped", () => {
    for (const lang of ["rust", "ts", "py", "json", "html", "sh", "", "nope"]) {
      const out = highlight('<script>alert("x")</script> & \'a\' `b` /* c', lang);
      assert.ok(!/<(?!\/?span)/.test(out), `${lang}: ${out}`);
    }
  });

  test("a file's language from its name", async () => {
    const { languageOf } = await import("../../chat/highlight");
    assert.strictEqual(languageOf("crates/x/src/main.rs"), "rs");
    assert.strictEqual(languageOf("a/Cargo.toml"), "toml");
    assert.strictEqual(languageOf("README"), "");
  });
});

suite("Chat tools: paths and errors", () => {
  test("a placeholder path is refused with advice", async () => {
    const { inWorkspace } = await import("../../chat/tools");
    const root = vscode.Uri.file("/w");
    for (const p of ["<path_to_totp_rs>", "path/to/file.rs", "{file}"]) {
      assert.throws(() => inWorkspace(root, p), /placeholder/);
    }
    assert.strictEqual(inWorkspace(root, "src/main.rs").fsPath, "/w/src/main.rs");
  });

  test("errors read once, with workspace-relative paths", async () => {
    const { readableError } = await import("../../chat/tools");
    const root = vscode.Uri.file("/w");
    assert.strictEqual(
      readableError(new Error("Error: ENOENT: no such file or directory, open '/w/src/totp.rs'"), root),
      "no file src/totp.rs — find real paths with search_text or list_files",
    );
    assert.strictEqual(readableError(new Error("Error: bad thing in /w/a.rs"), root), "bad thing in a.rs");
  });
});
