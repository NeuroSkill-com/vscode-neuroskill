import * as assert from "assert";
import { cleanCompletion } from "../../completion";

suite("Inline completion cleanup", () => {
  test("drops the markers, the model's own indentation and the code that follows", () => {
    // In `multiply() {\n  |\n}`: the model restates the closing brace.
    assert.strictEqual(cleanCompletion("<CURSOR>\n  return a * b;\n}\n</CURSOR>", "  ", "\n}\n"), "return a * b;");
  });

  test("drops a repeat of what is already typed on the line", () => {
    assert.strictEqual(cleanCompletion("const x = foo(1);", "const x = ", "\n"), "foo(1);");
  });

  test("drops a markdown fence", () => {
    assert.strictEqual(cleanCompletion("```ts\nreturn 1;\n```", "  ", ""), "return 1;");
  });

  test("drops what already follows the cursor on the line", () => {
    assert.strictEqual(cleanCompletion("a, b)", "call(", ")\n"), "a, b");
  });
});
