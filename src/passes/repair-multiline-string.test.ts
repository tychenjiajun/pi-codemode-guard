import { describe, expect, it } from "vitest";

import { parseScript, walk, type AstNode } from "../core/parse.ts";
import { repairMultilineStrings } from "./repair-multiline-string.ts";

/** The value of the first string/template literal in a parsed script. */
function stringValue(code: string): string | undefined {
  const ast = parseScript(code);
  if (ast === undefined) return undefined;
  let value: string | undefined;
  walk(ast, [], (node: AstNode) => {
    if (value !== undefined) return;
    if (node.type === "TemplateLiteral") {
      const quasis = node.quasis as { value: { cooked?: string } }[];
      value = quasis.map((quasi) => quasi.value.cooked ?? "").join("");
    } else if (node.type === "Literal" && typeof node.value === "string") {
      value = node.value;
    }
  });
  return value;
}

/**
 * The shape that broke real sessions: a `node` heredoc written inside a `"`
 * literal, with the raw newlines kept and every inner quote escaped.
 */
const HEREDOC_IN_DOUBLE_QUOTES = [
  'const r = await tools.bash({command:"node --input-type=module <<\'JS\'',
  "import fs from 'node:fs';",
  "console.log(fs.readdirSync('skills').length);",
  'JS",timeout:30});',
  "text(r.output);",
].join("\n");

/** Same mistake with the heredoc inside a `'` literal (`\'` escapes). */
const HEREDOC_IN_SINGLE_QUOTES = [
  "await tools.bash({command:'node --input-type=module <<\\'NODE\\'",
  'const p = JSON.parse(fs.readFileSync("package.json","utf8"));',
  "NODE',timeout:30});",
].join("\n");

describe("repairMultilineStrings", () => {
  it("turns a heredoc in a double-quoted literal into a template literal", () => {
    expect(parseScript(HEREDOC_IN_DOUBLE_QUOTES)).toBeUndefined();

    const repair = repairMultilineStrings(HEREDOC_IN_DOUBLE_QUOTES);

    expect(repair.changed).toBe(true);
    expect(repair.repaired).toBe(1);
    expect(parseScript(repair.code)).toBeDefined();
    expect(repair.code).toContain("command:`node --input-type=module <<'JS'");
    // The string value is unchanged: the repair is a quoting fix, not a rewrite.
    expect(stringValue(repair.code)).toBe(
      [
        "node --input-type=module <<'JS'",
        "import fs from 'node:fs';",
        "console.log(fs.readdirSync('skills').length);",
        "JS",
      ].join("\n"),
    );
    expect(repair.warnings).toEqual([
      "repaired a multi-line string literal by writing it as a template literal; check the nested quoting",
    ]);
  });

  it("turns a heredoc in a single-quoted literal into a template literal", () => {
    const repair = repairMultilineStrings(HEREDOC_IN_SINGLE_QUOTES);

    expect(repair.changed).toBe(true);
    expect(parseScript(repair.code)).toBeDefined();
    // `\'` decoded to `'` and re-encoded bare inside the template.
    expect(repair.code).toContain("command:`node --input-type=module <<'NODE'");
    expect(stringValue(repair.code)).toBe(
      [
        "node --input-type=module <<'NODE'",
        'const p = JSON.parse(fs.readFileSync("package.json","utf8"));',
        "NODE",
      ].join("\n"),
    );
  });

  it("escapes template-literal syntax in the repaired body", () => {
    const broken = ['const r = tools.bash({command:"echo ${HOME} `date`', 'done"});'].join("\n");
    const repair = repairMultilineStrings(broken);

    expect(repair.changed).toBe(true);
    expect(parseScript(repair.code)).toBeDefined();
    // `${` and a backtick would interpolate / terminate a template literal.
    expect(repair.code).toContain("\\${HOME}");
    expect(repair.code).toContain("\\`date\\`");
    expect(stringValue(repair.code)).toBe("echo ${HOME} `date`\ndone");
  });

  it("decodes escapes so the value survives the re-encoding", () => {
    const broken = ['const r = tools.bash({command:"printf \\"a\\\\tb\\" ', 'x\\u0041\\x42"});'].join("\n");
    const repair = repairMultilineStrings(broken);

    expect(repair.changed).toBe(true);
    // `\\t` in the raw literal is an escaped backslash plus `t`, so the value
    // holds the two characters `\t`; `\u0041` / `\x42` decode to `A` / `B`.
    expect(stringValue(repair.code)).toBe('printf "a\\tb" \nxAB');
  });

  it("repairs several literals in one script", () => {
    const broken = ['const a = tools.bash({command:\'one', 'two\'});', 'const b = tools.bash({command:"three', 'four"});'].join(
      "\n",
    );
    const repair = repairMultilineStrings(broken);

    expect(repair.changed).toBe(true);
    expect(repair.repaired).toBe(2);
    expect(parseScript(repair.code)).toBeDefined();
    expect(repair.warnings[0]).toContain("2 multi-line string literals");
  });

  it("leaves a script that already parses alone", () => {
    const good = 'const r = await tools.bash({ command: "echo ok" });\ntext(r);';
    const repair = repairMultilineStrings(good);
    expect(repair).toEqual({ code: good, changed: false, repaired: 0, warnings: [] });
  });

  it("leaves a literal alone when no closing quote exists", () => {
    const broken = ['const x = "unterminated', "still going;"].join("\n");
    const repair = repairMultilineStrings(broken);
    expect(repair.changed).toBe(false);
    expect(repair.code).toBe(broken);
  });

  it("leaves a script alone when another syntax error comes first", () => {
    // Real session shape: shell single quotes close the JS literal early, so
    // acorn's first error is not `Unterminated string constant`.
    const broken =
      'const r = await tools.bash({command:\'ls "$G/scripts" | rg -e \'^mod\' -e \'^version\'; ls\' ,timeout:40});';
    const repair = repairMultilineStrings(broken);
    expect(parseScript(broken)).toBeUndefined();
    expect(repair.changed).toBe(false);
    expect(repair.code).toBe(broken);
  });

  it("leaves a script alone when the rest of it is still broken", () => {
    // The literal is repaired, but a second syntax error remains, so the whole
    // script still cannot run: keeping the change would only hide the real one.
    const broken = ['const a = "x', 'y";', "const b = (1;"].join("\n");
    const repair = repairMultilineStrings(broken);
    expect(repair.changed).toBe(false);
    expect(repair.code).toBe(broken);
  });

  it("leaves a doubly-escaped nested heredoc alone", () => {
    // Real session shape: the inner quotes are escaped twice (`\\"`), so the
    // closing quote the scan finds sits inside the embedded code and the script
    // still does not parse afterwards — the verified repair rejects it.
    const broken = [
      'const r = await tools.bash({command:"node -e \\"const fs=require(\\"fs\\");',
      String.raw`if(x===\\"y\\")console.log(1);`,
      'b",timeout:30});',
    ].join("\n");
    expect(parseScript(broken)).toBeUndefined();
    expect(repairMultilineStrings(broken).changed).toBe(false);
  });

  it("is idempotent", () => {
    const once = repairMultilineStrings(HEREDOC_IN_DOUBLE_QUOTES);
    const twice = repairMultilineStrings(once.code);
    expect(twice.changed).toBe(false);
    expect(twice.code).toBe(once.code);
  });

  it("ignores quotes inside comments", () => {
    // acorn's own error position is the authority, so the apostrophe in the
    // comment is never a repair candidate.
    const broken = ["// don't touch this", 'const x = "a', 'b";'].join("\n");
    const repair = repairMultilineStrings(broken);

    expect(repair.changed).toBe(true);
    expect(repair.code).toContain("// don't touch this");
    expect(stringValue(repair.code)).toBe("a\nb");
  });
});
