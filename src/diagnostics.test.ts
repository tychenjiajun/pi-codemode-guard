import { describe, expect, it } from "vitest";

import { scriptFailureExcerpt } from "./diagnostics.ts";

/**
 * The text pi composes for a failed codemode script
 * (`extensions/codemode/execute.js`), with a QuickJS compile error in it.
 */
function compileError(message: string, line: number, column: number): string {
  return [
    "Script failed",
    "Wall time 0.1 seconds",
    "Output:",
    "Script error:",
    `SyntaxError: ${message}`,
    `    at codemode.js:${line}:${column}`,
    "",
    "No tool calls were made.",
    "",
  ].join("\n");
}

/** The same failure, but thrown by the script once it was running. */
function runtimeError(message: string, line: number, column: number): string {
  return [
    "Script failed",
    "Wall time 0.2 seconds",
    "Output:",
    "Script error:",
    message,
    `    at <anonymous> (codemode.js:${line}:${column})`,
    "",
    "Tool calls made before the failure (they are not undone): read (ok)",
    "",
  ].join("\n");
}

/** Rows of an excerpt: header, context/caret rows in order. */
function rows(text: string): string[] {
  return text.split("\n");
}

describe("scriptFailureExcerpt", () => {
  it("quotes the failing line with one line of context and a caret", () => {
    const code = "const x = 1;\nconst y = (2;\n";
    const excerpt = scriptFailureExcerpt(code, compileError("Unexpected token ';'", 2, 13));

    expect(excerpt).toBeDefined();
    expect(excerpt?.line).toBe(2);
    expect(excerpt?.column).toBe(13);
    expect(rows(excerpt!.text)).toEqual([
      "at line 2, column 13:",
      "  1 | const x = 1;",
      "> 2 | const y = (2;",
      `${" ".repeat(6 + 12)}^`,
    ]);
  });

  it("subtracts the async-wrapper prefix from a line-1 column", () => {
    // pi evaluates `(async () => {${code}\n})` as codemode.js, so a line-1
    // column counts the 14-character prefix: 25 - 14 = 11 (the quote).
    const code = 'const a = "abc;';
    const excerpt = scriptFailureExcerpt(code, compileError("unexpected end of string", 1, 25));

    expect(excerpt?.line).toBe(1);
    expect(excerpt?.column).toBe(11);
    expect(rows(excerpt!.text)).toEqual([
      "at line 1, column 11:",
      '> 1 | const a = "abc;',
      `${' '.repeat(6 + 10)}^`,
    ]);
  });

  it("does not subtract the prefix from a later line", () => {
    const code = "const x = 1;\nconst y = (2;\n";
    const excerpt = scriptFailureExcerpt(code, compileError("Unexpected token ';'", 2, 13));
    expect(excerpt?.column).toBe(13);
  });

  it("counts columns in UTF-8 bytes and pads wide characters by two columns", () => {
    // `const s = "中文"; const y = (2;` — the `;` is 33 bytes in (1-based), so
    // a byte column of 47 minus the 14-byte prefix is 33, character column 29.
    const code = 'const s = "中文"; const y = (2;';
    const excerpt = scriptFailureExcerpt(code, compileError("Unexpected token ';'", 1, 47));

    expect(excerpt?.column).toBe(29);
    const caretRow = rows(excerpt!.text).at(-1)!;
    // 28 characters before the caret, two of them wide: 30 padding spaces.
    expect(caretRow).toBe(`${" ".repeat(6 + 30)}^`);
  });

  it("keeps tabs in the caret padding so the caret lines up in a terminal", () => {
    const code = "\tconst y = (2;";
    const excerpt = scriptFailureExcerpt(code, compileError("Unexpected token ';'", 1, 28));

    expect(excerpt?.column).toBe(14);
    expect(rows(excerpt!.text)).toEqual([
      "at line 1, column 14:",
      `> 1 | ${code}`,
      `${" ".repeat(6)}\t${" ".repeat(12)}^`,
    ]);
  });

  it("hints at template-literal interpolation when the failing line has one", () => {
    const code = "const pct = 1;\nconst t = `echo ${pct} `date``;\n";
    const excerpt = scriptFailureExcerpt(code, compileError("expecting ';'", 2, 25));

    expect(excerpt?.text).toContain("hint: a JavaScript template literal interpolates ${...}");
    expect(excerpt?.line).toBe(2);
  });

  it("does not hint when the line has no interpolation", () => {
    const code = "const x = 1;\nconst y = (2;\n";
    const excerpt = scriptFailureExcerpt(code, compileError("Unexpected token ';'", 2, 13));
    expect(excerpt?.text).not.toContain("hint:");
  });

  it("does not hint on a runtime failure of a template-literal line", () => {
    // The hint explains a parse failure (a shell command interpolated by `${`);
    // a runtime throw on a line that merely uses a template is not a quoting bug.
    const code = "const t = `echo ${n}`;\nthrow Error(`missing ${t}`);\n";
    const excerpt = scriptFailureExcerpt(code, runtimeError("Error: missing", 2, 7));
    expect(excerpt?.line).toBe(2);
    expect(excerpt?.text).not.toContain("hint:");
  });

  it("labels the position as the compiled script when the guard rewrote it", () => {
    const code = "const y = (2;";
    const excerpt = scriptFailureExcerpt(code, compileError("Unexpected token ';'", 1, 28), {
      rewritten: true,
    });
    expect(rows(excerpt!.text)[0]).toBe("at line 1, column 14 of the compiled script:");
  });

  it("clips a long line around the caret", () => {
    const line = `${'x'.repeat(200)}const y = (2;${'z'.repeat(200)}`;
    const caretIndex = line.indexOf(";");
    // 1-based character column, plus the 14-byte line-1 wrapper prefix.
    const excerpt = scriptFailureExcerpt(line, compileError("Unexpected token ';'", 1, caretIndex + 15));

    expect(excerpt).toBeDefined();
    const [, errorRow, caretRow] = rows(excerpt!.text);
    expect(errorRow!.startsWith("> 1 | …")).toBe(true);
    expect(errorRow!.endsWith("…")).toBe(true);
    // The displayed line is bounded and the caret still sits under the `;`.
    expect(errorRow!.length).toBeLessThan(180);
    expect(caretRow!.endsWith("^")).toBe(true);
    const gutter = "> 1 | ".length;
    const displayChars = Array.from(errorRow!.slice(gutter));
    expect(displayChars[caretRow!.indexOf("^") - gutter]).toBe(";");
  });

  it("clips a long context line", () => {
    const code = `const a = "${"x".repeat(200)}";\nconst y = (2;\n`;
    const excerpt = scriptFailureExcerpt(code, compileError("Unexpected token ';'", 2, 13));
    const contextRow = rows(excerpt!.text)[1]!;
    expect(contextRow.startsWith("  1 | ")).toBe(true);
    expect(contextRow.endsWith("…")).toBe(true);
    expect(contextRow.length).toBeLessThan(180);
  });

  it("tolerates CRLF source and error text", () => {
    const code = "const x = 1;\r\nconst y = (2;\r\n";
    const error = `SyntaxError: Unexpected token ';'\r\n    at codemode.js:2:13\r\n`;
    const excerpt = scriptFailureExcerpt(code, error);
    expect(excerpt?.line).toBe(2);
    expect(rows(excerpt!.text)[2]).toBe("> 2 | const y = (2;");
  });

  it("leaves a result alone when it already carries an excerpt", () => {
    // pi fixed this upstream (#12510), or another extension annotated it.
    const annotated = [
      compileError("Unexpected token ';'", 2, 13),
      "  1 | const x = 1;",
      "> 2 | const y = (2;",
      "        ^",
    ].join("\n");
    expect(scriptFailureExcerpt("const x = 1;\nconst y = (2;\n", annotated)).toBeUndefined();
  });

  it("quotes a runtime failure at its innermost codemode.js frame", () => {
    // A ReferenceError/TypeError gives only `at <anonymous> (codemode.js:L:C)`;
    // the model still cannot find column 65 of a 78-line script without this.
    const code = "const value = 1;\nconst other = value.missing();\n";
    const excerpt = scriptFailureExcerpt(code, runtimeError("TypeError: not a function", 2, 27));

    expect(excerpt?.line).toBe(2);
    expect(excerpt?.column).toBe(27);
    expect(rows(excerpt!.text)).toEqual([
      "at line 2, column 27:",
      "  1 | const value = 1;",
      "> 2 | const other = value.missing();",
      `${" ".repeat(6 + 26)}^`,
    ]);
  });

  it("quotes the outer call site of a nested eval failure", () => {
    // f40 from a real session: an inner eval fails at compile time, and the
    // outer script's frame is the call that ran it. The outer line is the one
    // the excerpt can quote.
    const code = "const a = 1;\nstore('patch', `oops`);\n";
    const text = [
      "Script failed",
      "Output:",
      "Script error:",
      "SyntaxError: unexpected end of string",
      "    at <input>:3:23",
      "    at <anonymous> (codemode.js:2:7)",
      "",
    ].join("\n");
    const excerpt = scriptFailureExcerpt(code, text);
    expect(excerpt?.line).toBe(2);
  });

  it("still ignores a stack whose frames are not the evaluated script", () => {
    // A nested eval (an MCP browser tab, `execute.js`) or a tool result that
    // merely mentions an error: no `codemode.js` frame, so nothing to quote.
    const nested = [
      "Script completed",
      "Output:",
      'ReferenceError: tools is not defined\n    at <anonymous> (execute.js:1:278)',
    ].join("\n");
    expect(scriptFailureExcerpt("tools.x();", nested)).toBeUndefined();
  });

  it("ignores results that are not codemode compile errors", () => {
    expect(scriptFailureExcerpt("const x = 1;", "Script completed\nOutput:\n1\n")).toBeUndefined();
    expect(scriptFailureExcerpt("const x = 1;", "")).toBeUndefined();
    expect(
      scriptFailureExcerpt("const x = 1;", "Error: SyntaxError: nope\n    at codemode.js:1:1\n"),
    ).toBeUndefined();
  });

  it("quotes the tail when the script ends too early", () => {
    // An unclosed brace is reported one line past the code, in the wrapper's
    // `\n})` line, so there is no column in the quoted line.
    const code = "const a = 1;\nconst b = {\n";
    const excerpt = scriptFailureExcerpt(code, compileError("unexpected end of input", 3, 2));

    expect(excerpt?.line).toBe(2);
    expect(excerpt?.column).toBeUndefined();
    expect(rows(excerpt!.text)).toEqual([
      "at the end of the script (reported at line 3, column 2):",
      "  1 | const a = 1;",
      "> 2 | const b = {",
    ]);
  });

  it("clamps an out-of-range column to the line", () => {
    const code = "const x = 1;";
    // 1:99 is beyond both the prefix and the line; the caret lands at the end.
    const excerpt = scriptFailureExcerpt(code, compileError("unexpected end of string", 1, 99));
    expect(excerpt?.column).toBe(code.length + 1);
    expect(rows(excerpt!.text).at(-1)).toBe(`${" ".repeat(6 + code.length)}^`);
  });

  it("is idempotent: the same failure reported against an excerpted result", () => {
    const code = "const x = 1;\nconst y = (2;\n";
    const once = scriptFailureExcerpt(code, compileError("Unexpected token ';'", 2, 13))!;
    const twice = scriptFailureExcerpt(code, compileError("Unexpected token ';'", 2, 13) + once.text);
    expect(twice).toBeUndefined();
  });
});