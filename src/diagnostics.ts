// ---------------------------------------------------------------------------
// Script-failure source excerpts
// ---------------------------------------------------------------------------
//
// pi evaluates the script as
//
//   vm.evalCode(`(async () => {${code}\n})`, "codemode.js")
//
// (`@earendil-works/pi-codemode` `dist/runtime/vm.js`) and reports a failed
// evaluation as only `SyntaxError: … / at codemode.js:L:C` — no source line
// (pi issue #12510). The model then has to find column C of line L in a script
// it wrote as one JSON string, and commonly retries blind on shell-heavy code
// (a nested backtick, an unescaped `${PCT}`).
//
// `scriptFailureExcerpt` turns that message into the offending line with a
// caret. It is a pure string function, not a compile pass: the positions refer
// to the code pi actually ran, so it belongs to the `tool_result` hook (where
// `event.input.code` still holds that source), never to `compile.ts`.//
// Facts the mapping relies on, each verified against the live sandbox:
//
//   * the wrapper prefix shares line 1, so reported line numbers already match
//     the script — only a line-1 column needs `WRAPPER_PREFIX` subtracted;
//   * columns are 1-based UTF-8 *byte* offsets into the line, not characters;
//   * the error text carries exactly one `at codemode.js:L:C` frame for a
//     compile error (bare), and an `at <anonymous> (codemode.js:L:C)` frame for
//     the innermost frame of a runtime failure. Both point into the script, so
//     both are expanded: a 78-line script that throws at `codemode.js:78:65`
//     leaves a model with nothing to search for.

/** Shared with line 1 by `evalCode`; reported line-1 columns count it. */
const WRAPPER_PREFIX = "(async () => {";

/**
 * A QuickJS compile error: `SyntaxError: …` with a bare `at codemode.js:L:C`
 * frame. A `SyntaxError` thrown *by* the script is a runtime failure and has
 * the `<anonymous>` frame below instead.
 */
const COMPILE_ERROR_FRAME = /^SyntaxError: [^\n]*\r?\n[ \t]*at codemode\.js:(\d+):(\d+)[ \t]*$/m;

/**
 * A runtime failure: the failing expression, or the tool call that rejected.
 * QuickJS prints it as the innermost frame of the stack the script threw.
 */
const RUNTIME_ERROR_FRAME = /^[ \t]*at <anonymous> \(codemode\.js:(\d+):(\d+)\)[ \t]*$/m;

/**
 * The result already carries an excerpt: a caret row under a quoted line (pi's
 * fix for #12510, or another extension's), or this module's own header.
 */
const ALREADY_ANNOTATED = /^[ \t]*\^+[ \t]*$|^[^\n]*\|[ \t]*\^+[ \t]*$|\bat line \d+, column \d+/m;

/** Source lines in an excerpt are clipped to this many characters. */
const MAX_EXCERPT_WIDTH = 160;

/** Lines of context before the failing line. */
const CONTEXT_LINES = 1;

export interface ScriptFailureExcerpt {
  /** 1-based line quoted from the evaluated source. */
  readonly line: number;
  /**
   * 1-based character column in that line, wrapper prefix removed. Absent when
   * the failure is at the end of the script: QuickJS then points into the
   * wrapper's closing line, so there is no column in the quoted line.
   */
  readonly column?: number;
  /** The rendered block, without a trailing newline. */
  readonly text: string;
}

export interface ScriptFailureExcerptOptions {
  /** The guard rewrote the source, so line numbers describe the compiled script. */
  readonly rewritten?: boolean;
}

/**
 * Render the failing line of `code` (the source pi evaluated) as an excerpt
 * with a caret, from the `codemode.js` frame in `resultText` (the tool result's
 * text content) — a compile error or a runtime failure. Returns `undefined`
 * when the result reports no position in the script, or when it already carries
 * an excerpt (pi fixed this upstream in #12510, or another extension did). A
 * failure reported past the last line quotes the tail, with no `column`.
 */
export function scriptFailureExcerpt(
  code: string,
  resultText: string,
  options: ScriptFailureExcerptOptions = {},
): ScriptFailureExcerpt | undefined {
  if (ALREADY_ANNOTATED.test(resultText)) return undefined;
  // A compile error names the position in a bare frame; a runtime failure names
  // it inside `<anonymous>`. Same mapping, so only the source of the frame is
  // remembered (the shell-in-template hint below explains a *parse* failure).
  const compileFrame = COMPILE_ERROR_FRAME.exec(resultText);
  const frame = compileFrame ?? RUNTIME_ERROR_FRAME.exec(resultText);
  if (!frame) return undefined;

  const lineNumber = Number(frame[1]);
  if (!Number.isSafeInteger(lineNumber) || lineNumber < 1) return undefined;

  const lines = code.split(/\r?\n/);

  // An incomplete script (unclosed brace, paren, string) is reported past the
  // last line with content — pi's wrapper owns the `\n})` tail — so quote the
  // tail instead of a position that does not exist in the script.
  const lastLine = lastContentLine(lines);
  if (lineNumber > lastLine) {
    const width = String(lastLine).length;
    const tail: string[] = [];
    for (let name = Math.max(1, lastLine - CONTEXT_LINES); name <= lastLine; name += 1) {
      const text = clipLine(Array.from(lines[name - 1] ?? ""), 0).chars.join("");
      tail.push(sourceRow(name === lastLine ? ">" : " ", name, width, text));
    }
    const header = `at the end of the script (reported at line ${lineNumber}, column ${frame[2]}):`;
    return { line: lastLine, text: [header, ...tail].join("\n") };
  }

  const rawLine = lines[lineNumber - 1] ?? "";

  // Line 1 starts after the wrapper prefix; the reported column counts it.
  const byteColumn =
    lineNumber === 1 ? Number(frame[2]) - WRAPPER_PREFIX.length : Number(frame[2]);
  const caretIndex = charIndexFromByteColumn(rawLine, byteColumn);
  const column = caretIndex + 1;

  const { chars, caret } = clipLine(Array.from(rawLine), caretIndex);
  const width = String(lineNumber).length;
  const rows: string[] = [];
  for (let name = Math.max(1, lineNumber - CONTEXT_LINES); name <= lineNumber; name += 1) {
    const isErrorLine = name === lineNumber;
    const text = isErrorLine ? chars.join("") : clipLine(Array.from(lines[name - 1] ?? ""), 0).chars.join("");
    rows.push(sourceRow(isErrorLine ? ">" : " ", name, width, text));
  }
  const gutter = `> ${String(lineNumber).padStart(width)} | `;
  // The caret row blanks the gutter, so it cannot be mistaken for a code line.
  rows.push(`${" ".repeat(gutter.length)}${caretPadding(chars.slice(0, caret))}^`);

  const header = options.rewritten
    ? `at line ${lineNumber}, column ${column} of the compiled script:`
    : `at line ${lineNumber}, column ${column}:`;
  // The upstream failure mode this issue reports: shell code in a template
  // literal, where `${...}` interpolates and an inner backtick ends the string.
  // Only a *compile* failure is explained by it — a runtime error on a line that
  // merely uses a template literal is not a quoting problem.
  if (compileFrame !== null && rawLine.includes("`") && rawLine.includes("${")) {
    rows.push(
      "hint: a JavaScript template literal interpolates ${...}; use a quoted string or escape the $ in shell code",
    );
  }

  return { line: lineNumber, column, text: [header, ...rows].join("\n") };
}

/** A numbered source row: `> 3 | const y = (2;` / `  2 | const x = 1;`. */
function sourceRow(marker: string, name: number, width: number, text: string): string {
  return `${marker} ${String(name).padStart(width)} | ${text}`;
}

/** The last line with content: a trailing newline leaves an empty element. */
function lastContentLine(lines: readonly string[]): number {
  for (let index = lines.length - 1; index > 0; index -= 1) {
    if ((lines[index] ?? "").trim() !== "") return index + 1;
  }
  return 1;
}
/** Byte length of one code point in UTF-8, matching QuickJS's column unit. */
function utf8ByteLength(codePoint: number): number {
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  if (codePoint < 0x10000) return 3;
  return 4;
}

/**
 * 0-based character index of a 1-based UTF-8 byte column. An offset that lands
 * inside a multi-byte character points at that character.
 */
function charIndexFromByteColumn(line: string, byteColumn: number): number {
  const target = byteColumn - 1;
  if (!Number.isFinite(target) || target <= 0) return 0;
  const chars = Array.from(line);
  let bytes = 0;
  for (let index = 0; index < chars.length; index += 1) {
    const length = utf8ByteLength(chars[index]!.codePointAt(0) ?? 0);
    if (bytes + length > target) return index;
    bytes += length;
  }
  return chars.length;
}

/** Clip a long line around the caret, keeping `caret` aligned with `…` markers. */
function clipLine(chars: string[], caret: number): { chars: string[]; caret: number } {
  if (chars.length <= MAX_EXCERPT_WIDTH) return { chars, caret };
  const start = Math.max(0, Math.min(caret - Math.floor(MAX_EXCERPT_WIDTH / 2), chars.length - MAX_EXCERPT_WIDTH));
  const clipped = chars.slice(start, start + MAX_EXCERPT_WIDTH);
  const leading = start > 0;
  const trailing = start + MAX_EXCERPT_WIDTH < chars.length;
  if (leading) clipped.unshift("…");
  if (trailing) clipped.push("…");
  return { chars: clipped, caret: caret - start + (leading ? 1 : 0) };
}

/** Caret padding: tabs stay tabs, wide characters keep their two columns. */
function caretPadding(chars: readonly string[]): string {
  let pad = "";
  for (const char of chars) {
    if (char === "\t") pad += "\t";
    else pad += " ".repeat(isWideCharacter(char) ? 2 : 1);
  }
  return pad;
}

/** East Asian wide / fullwidth and emoji blocks: two terminal columns. */
function isWideCharacter(char: string): boolean {
  const codePoint = char.codePointAt(0) ?? 0;
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1f64f) ||
    (codePoint >= 0x1f900 && codePoint <= 0x1f9ff)
  );
}