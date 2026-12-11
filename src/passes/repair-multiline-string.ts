// ---------------------------------------------------------------------------
// Multi-line string literal repair
// ---------------------------------------------------------------------------
//
// Models embed a shell command or a node program in a `tools.bash({ command })`
// argument all the time, and often put it in a quoted JavaScript string with
// real newlines inside:
//
//   await tools.bash({ command: "node --input-type=module <<'JS'
//   import fs from 'node:fs';
//   JS" })
//
// A raw line terminator is illegal in a `'` / `"` literal, so the script does
// not parse at all: pi reports a bare `SyntaxError: unexpected end of string`
// and the sandbox never runs a single statement. Nothing in the rest of the
// pipeline can help — every later pass needs a parse.
//
// The intended literal is unambiguous here: a multi-line *template* literal
// (`\`…\``) has exactly those semantics, and the string's value is preserved
// byte for byte (escapes are decoded, then re-encoded for a template). The
// repair is therefore a quoting fix, not a rewrite: `"a\nb"` and `` `a\nb` ``
// are the same value.
//
// Best-effort and verified, like every other pass:
//
//   * it only acts on acorn's own `Unterminated string constant` error, and
//     only takes the span acorn pointed at, so a quote inside a comment or a
//     regex is never touched;
//   * a candidate repair is kept only when the whole script parses afterwards,
//     so an ambiguous input (shell single-quotes ending the literal early, or a
//     doubly-escaped `\\"` from a nested heredoc) is returned unchanged;
//   * the pass is idempotent: a repaired script parses, so a second run is a
//     no-op.

import { parseError, parseScript } from "../core/parse.ts";

/** acorn's message for a literal that runs past the end of its line. */
const UNTERMINATED_STRING = /^Unterminated string constant/;

/**
 * Upper bound on the literals repaired in one script. A script with more is not
 * a quoting slip but a broken program; the pass bails out and leaves it alone.
 */
const MAX_REPAIRS = 8;

export interface MultilineStringRepair {
  readonly code: string;
  readonly changed: boolean;
  /** Number of quoted literals converted to template literals. */
  readonly repaired: number;
  readonly warnings: readonly string[];
}

const UNCHANGED: MultilineStringRepair = { code: "", changed: false, repaired: 0, warnings: [] };

/**
 * Convert quoted string literals that contain raw line terminators into
 * template literals, or return the script unchanged.
 */
export function repairMultilineStrings(code: string): MultilineStringRepair {
  // Fast path, and the idempotency guarantee: a script that parses is never a
  // candidate. (`parseError` agrees with `parseScript` by construction.)
  if (parseScript(code) !== undefined) return { ...UNCHANGED, code };

  let current = code;
  let repaired = 0;
  for (let attempt = 0; attempt < MAX_REPAIRS; attempt += 1) {
    const failure = parseError(current);
    if (failure === undefined || failure.pos === undefined) break;
    if (!UNTERMINATED_STRING.test(failure.message)) break;

    const open = failure.pos;
    const quote = current[open];
    if (quote !== '"' && quote !== "'") break;
    const close = closingQuote(current, open + 1, quote);
    if (close < 0) break;

    const value = decodeStringLiteral(current.slice(open + 1, close));
    current = [
      current.slice(0, open),
      "`",
      encodeTemplateLiteral(value),
      "`",
      current.slice(close + 1),
    ].join("");
    repaired += 1;
  }

  if (repaired === 0 || parseScript(current) === undefined) return { ...UNCHANGED, code };
  return {
    code: current,
    changed: true,
    repaired,
    warnings: [
      `repaired ${repaired === 1 ? "a multi-line string literal" : `${repaired} multi-line string literals`} by writing ${
        repaired === 1 ? "it" : "them"
      } as a template literal; check the nested quoting`,
    ],
  };
}

/** Index of the quote that ends the literal, or `-1` when the script has none. */
function closingQuote(code: string, from: number, quote: string): number {
  for (let index = from; index < code.length; index += 1) {
    if (code[index] === "\\") {
      index += 1;
      continue;
    }
    if (code[index] === quote) return index;
  }
  return -1;
}

/**
 * The value of a quoted literal's raw body: JavaScript escape sequences are
 * resolved, so the result can be re-encoded for a template literal without
 * changing what the string holds.
 */
function decodeStringLiteral(raw: string): string {
  let value = "";
  let index = 0;
  while (index < raw.length) {
    const char = raw[index];
    if (char !== "\\") {
      value += char;
      index += 1;
      continue;
    }
    const escape = raw[index + 1];
    if (escape === undefined) {
      value += "\\";
      break;
    }
    index += 2;
    switch (escape) {
      case "n":
        value += "\n";
        break;
      case "r":
        value += "\r";
        break;
      case "t":
        value += "\t";
        break;
      case "b":
        value += "\b";
        break;
      case "f":
        value += "\f";
        break;
      case "v":
        value += "\v";
        break;
      case "0":
        // `\0` is NUL only when no further digit follows (legacy octal else).
        if (raw[index] !== undefined && /[0-9]/.test(raw[index])) value += "0";
        else value += "\0";
        break;
      case "x": {
        const hex = raw.slice(index, index + 2);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          value += String.fromCharCode(Number.parseInt(hex, 16));
          index += 2;
        } else {
          value += "x";
        }
        break;
      }
      case "u": {
        if (raw[index] === "{") {
          const end = raw.indexOf("}", index);
          const hex = end < 0 ? "" : raw.slice(index + 1, end);
          if (end > 0 && /^[0-9a-fA-F]+$/.test(hex)) {
            value += String.fromCodePoint(Number.parseInt(hex, 16));
            index = end + 1;
          } else {
            value += "u";
          }
        } else {
          const hex = raw.slice(index, index + 4);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            value += String.fromCharCode(Number.parseInt(hex, 16));
            index += 4;
          } else {
            value += "u";
          }
        }
        break;
      }
      // Line continuation: the physical break is not part of the value.
      case "\n":
        break;
      case "\r":
        if (raw[index] === "\n") index += 1;
        break;
      default:
        // `\"`, `\'`, `` \` ``, `\\`, `\$`, and any other single-character
        // escape (JavaScript drops the backslash for an unknown one).
        value += escape;
        break;
    }
  }
  return value;
}

/** Re-encode a value as template-literal body text. */
function encodeTemplateLiteral(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
}
