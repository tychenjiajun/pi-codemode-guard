// ---------------------------------------------------------------------------
// Script-failure excerpts vs the live QuickJS sandbox
// ---------------------------------------------------------------------------
//
// `diagnostics.ts` hard-codes three facts about pi's sandbox: the async wrapper
// prefix `(async () => {` that shares line 1, that reported columns are 1-based
// UTF-8 byte offsets, and that a compile error's frame is `codemode.js:L:C`
// while a runtime failure's innermost frame is `<anonymous> (codemode.js:L:C)`.
// This test runs the real `executeCodemode` (the same executor the codemode tool
// uses), feeds the result to `scriptFailureExcerpt`, and checks that the caret
// lands on the character QuickJS complained about — so a pi change that moves
// the prefix or the column unit fails here instead of silently mis-pointing
// every excerpt.

import { describe, expect, it } from "vitest";

import { scriptFailureExcerpt } from "./diagnostics.ts";
import { executeInSandbox } from "./test-support.ts";

/** The caret row of an excerpt, as display padding before the `^`. */
function caretPadding(text: string): string {
  const row = text.split("\n").at(-1) ?? "";
  return row.slice(0, row.indexOf("^"));
}

describe("scriptFailureExcerpt against the live sandbox", () => {
  it(
    "quotes the line QuickJS rejects",
    async () => {
      const code = "const x = 1;\nconst y = (2;\n";
      const result = await executeInSandbox(code);
      expect(result.isError).toBe(true);

      const excerpt = scriptFailureExcerpt(code, result.text);
      expect(excerpt, result.text).toBeDefined();
      expect(excerpt?.line).toBe(2);
      expect(excerpt?.text).toContain("> 2 | const y = (2;");
      // The caret sits under the `;` QuickJS named.
      expect(caretPadding(excerpt!.text).endsWith(" ".repeat(12))).toBe(true);
    },
    60_000,
  );

  it(
    "maps a line-1 column through the wrapper prefix",
    async () => {
      // An unterminated string: QuickJS points at the quote, 14 bytes into the
      // evaluated line because of the shared prefix.
      const code = 'const a = "abc;';
      const result = await executeInSandbox(code);

      const excerpt = scriptFailureExcerpt(code, result.text);
      expect(excerpt, result.text).toBeDefined();
      expect(excerpt?.line).toBe(1);
      expect(excerpt?.column).toBe(code.indexOf('"') + 1);
    },
    60_000,
  );

  it(
    "counts columns in bytes, not characters",
    async () => {
      // `中文` is six bytes and two characters before the offending `;`.
      const code = 'const s = "中文"; const y = (2;';
      const result = await executeInSandbox(code);

      const excerpt = scriptFailureExcerpt(code, result.text);
      expect(excerpt, result.text).toBeDefined();
      expect(excerpt?.column).toBe(code.lastIndexOf(";") + 1);
      expect(excerpt?.text).toContain("> 1 | ");
    },
    60_000,
  );

  it(
    "adds the template-literal hint for shell-heavy code",
    async () => {
      // The shell command is inside a template literal whose `${...}` and inner
      // backticks end the template early — the failure mode in pi issue #12510.
      const code = 'const pct = 1;\nconst t = `echo ${pct} `date``;\n';
      const result = await executeInSandbox(code);
      expect(result.isError).toBe(true);

      const excerpt = scriptFailureExcerpt(code, result.text);
      expect(excerpt, result.text).toBeDefined();
      expect(excerpt?.line).toBe(2);
      expect(excerpt?.text).toContain("hint: a JavaScript template literal interpolates ${...}");
    },
    60_000,
  );

  it(
    "quotes the tail of an incomplete script",
    async () => {
      // An unclosed brace: QuickJS points at the wrapper's closing line.
      const code = "const a = 1;\nconst b = {";
      const result = await executeInSandbox(code);
      expect(result.isError).toBe(true);

      const excerpt = scriptFailureExcerpt(code, result.text);
      expect(excerpt, result.text).toBeDefined();
      expect(excerpt?.line).toBe(2);
      expect(excerpt?.column).toBeUndefined();
      expect(excerpt?.text).toContain("> 2 | const b = {");
    },
    60_000,
  );

  it(
    "quotes a runtime failure's line and column",
    async () => {
      // A ReferenceError is thrown while running, so its frame is
      // `<anonymous> (codemode.js:L:C)` — same mapping, same line.
      const code = "const x = 1;\nmissingValue;\n";
      const result = await executeInSandbox(code);
      expect(result.isError).toBe(true);
      expect(result.text).toContain("ReferenceError");

      const excerpt = scriptFailureExcerpt(code, result.text);
      expect(excerpt, result.text).toBeDefined();
      expect(excerpt?.line).toBe(2);
      expect(excerpt?.column).toBe(code.split("\n")[1]!.indexOf("missingValue") + 1);
      expect(excerpt?.text).toContain("> 2 | missingValue;");
    },
    60_000,
  );

  it(
    "still quotes the outer line for a nested eval failure",
    async () => {
      // `store`'s value is a string, so this is not an eval; the point is that a
      // failure reported deep in a stack still maps to the outermost script
      // line that QuickJS names (`at <input>` frames are not ours).
      const code = "const a = 1;\nJSON.parse('{');\n";
      const result = await executeInSandbox(code);
      expect(result.isError).toBe(true);

      const excerpt = scriptFailureExcerpt(code, result.text);
      expect(excerpt, result.text).toBeDefined();
      expect(excerpt?.line).toBe(2);
    },
    60_000,
  );
});