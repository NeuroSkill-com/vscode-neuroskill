import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { ChangeTracker, diffLines } from "../../chat/edits";

suite("Chat edits (kept or undone in the editor)", () => {
  test("a line diff finds each change", () => {
    assert.deepStrictEqual(diffLines(["a", "b", "c"], ["a", "b", "c"]), []);
    assert.deepStrictEqual(diffLines(["a", "b", "c"], ["a", "x", "c"]), [{ baseStart: 1, baseEnd: 2, nowStart: 1, nowEnd: 2 }]);
    assert.deepStrictEqual(diffLines(["a", "c"], ["a", "b", "c"]), [{ baseStart: 1, baseEnd: 1, nowStart: 1, nowEnd: 2 }]);
    assert.deepStrictEqual(
      diffLines(["1", "2", "3", "4", "5"], ["1", "two", "3", "4", "five"]),
      [
        { baseStart: 1, baseEnd: 2, nowStart: 1, nowEnd: 2 },
        { baseStart: 4, baseEnd: 5, nowStart: 4, nowEnd: 5 },
      ],
    );
  });

  test("an edit goes in the editor; one change kept, another undone", async function () {
    this.timeout(20_000);
    const folder = { uri: vscode.Uri.file(fs.mkdtempSync(path.join(os.tmpdir(), "ns-edits-"))) };
    const uri = vscode.Uri.joinPath(folder.uri, "edits-fixture.ts");
    await vscode.workspace.fs.writeFile(uri, Buffer.from("one\ntwo\nthree\nfour\nfive\n"));
    const t = new ChangeTracker();
    try {
      const said = await t.apply(uri, "edits-fixture.ts", "one\nTWO\nthree\nfour\nFIVE\n", false);
      assert.match(said, /\+2 −2/);
      const doc = await vscode.workspace.openTextDocument(uri);
      assert.ok(doc.isDirty, "in the editor, not yet saved");
      assert.deepStrictEqual(t.pending().map((p) => p.changes), [2]);
      await t.keepHunk(uri.toString(), 0); // TWO stays
      assert.deepStrictEqual(t.pending().map((p) => p.changes), [1]);
      await t.undoHunk(uri.toString(), 0); // FIVE goes back
      assert.strictEqual(doc.getText(), "one\nTWO\nthree\nfour\nfive\n");
      assert.deepStrictEqual(t.pending(), [], "all settled");
      assert.ok(!doc.isDirty, "settled: saved");
      // A new file the chat made: Undo takes it away.
      const made = vscode.Uri.joinPath(folder.uri, "made-by-chat.ts");
      await t.apply(made, "made-by-chat.ts", "export const x = 1;\n", true);
      await t.undoAll();
      await assert.rejects(Promise.resolve(vscode.workspace.fs.stat(made)));
    } finally {
      t.dispose();
      await vscode.workspace.fs.delete(uri).then(undefined, () => {});
    }
  });
});
