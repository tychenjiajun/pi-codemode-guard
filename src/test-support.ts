// ---------------------------------------------------------------------------
// Shared test fixtures
// ---------------------------------------------------------------------------
//
// Source snippets that several test files need verbatim. Keeping them here
// means a scope-analysis fixture is written once, so the dialect tests cannot
// drift into testing subtly different scripts.

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * A script that binds its own `tools` object and calls a method on it. The
 * guard must treat it as ordinary user code: no namespace flattening, no
 * dialect detection.
 */
export const LOCAL_TOOLS_SCRIPT =
  "const tools = { orders: { lookup: (id) => ({ id }) } };\nconst r = tools.orders.lookup(1);";

/** A script that binds its own `tools` and enumerates it — the shared
 * `Object.keys(tools)` shape that OpenCode and PTC both use. */
export const LOCAL_EMPTY_TOOLS_KEYS_SCRIPT = "const tools = {};\nconst names = Object.keys(tools);";

// ---------------------------------------------------------------------------
// Live pi sandbox probes
// ---------------------------------------------------------------------------
//
// A few tests must run against Pi's *real* QuickJS sandbox rather than a mock:
// the global vocabulary (`core/pi-globals.test.ts`) and the script-failure
// positions the diagnostics excerpt maps (`diagnostics.live.test.ts`). Both go
// through `executeCodemode`, the same executor the codemode tool uses. The deep
// import bypasses Pi's package `exports` map (only `.` is exported) by locating
// the package on disk and importing the file URL directly.
/** Locate Pi's package root: the resolved entry is `<root>/dist/index.js`. */
export function piPackageRoot(): string {
  const candidates: string[] = [];
  try {
    const resolved: unknown = import.meta.resolve("@earendil-works/pi-coding-agent");
    if (typeof resolved === "string" && resolved.startsWith("file:")) {
      candidates.push(dirname(dirname(fileURLToPath(resolved))));
    }
  } catch {
    // No `import.meta.resolve` in this runner — fall through to disk.
  }
  // The package is a direct devDependency, so the symlink exists under
  // `node_modules` of the repository (the vitest working directory).
  candidates.push(join(process.cwd(), "node_modules", "@earendil-works", "pi-coding-agent"));

  const root = candidates.find((candidate) => existsSync(join(candidate, "dist")));
  if (!root) {
    throw new Error(
      `Could not locate the @earendil-works/pi-coding-agent package (tried: ${candidates.join(", ")}). ` +
        "The live sandbox probe needs the installed Pi package on disk.",
    );
  }
  return root;
}

export interface SandboxResult {
  /** The text the model would see, exactly as pi composes it. */
  readonly text: string;
  readonly isError: boolean;
  readonly details: unknown;
}

/** Run `code` in Pi's real QuickJS sandbox and return the tool result. */
export async function executeInSandbox(code: string, toolCallId = "probe"): Promise<SandboxResult> {
  const executeJs = join(piPackageRoot(), "dist", "extensions", "codemode", "execute.js");
  if (!existsSync(executeJs)) {
    throw new Error(
      `Pi's codemode sandbox module moved: ${executeJs} does not exist. ` +
        "Update the live probes (src/test-support.ts) against the new layout.",
    );
  }
  const module = (await import(pathToFileURL(executeJs).href)) as {
    executeCodemode: (
      toolCallId: string,
      input: { code: string },
      signal: undefined,
      onUpdate: undefined,
      ctx: null,
      options: Record<string, never>,
    ) => Promise<{
      content?: Array<{ type?: string; text?: string }>;
      details?: unknown;
      isError?: boolean;
    }>;
  };
  const result = await module.executeCodemode(toolCallId, { code }, undefined, undefined, null, {});
  return {
    text: (result.content ?? [])
      .filter((item) => item.type !== "image")
      .map((item) => item.text ?? "")
      .join(""),
    isError: result.isError === true,
    details: result.details,
  };
}
