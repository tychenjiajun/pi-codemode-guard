// ---------------------------------------------------------------------------
// pi-codemode-guard
// ---------------------------------------------------------------------------
//
// Pi's `codemode` tool asks the model for raw JavaScript, but many models write
// something else: a markdown fence, a JSON tool-call program, an async IIFE, a
// relaxed `@options:` line, or JavaScript that forgot the `await` on a tool call
// (which pi then serializes as `{}`, see pi issue #10555).
//
// The guard wraps the built-in codemode tool with two hooks:
//
//   * `prepareArguments` (installed on the tool definition) normalizes the
//     tool-call arguments before pi validates them, so a raw string, an alias
//     field, or a JSON program reaches the sandbox instead of a validation
//     error.
//   * the `tool_call` event compiles the validated `code` in place, and the
//     `tool_result` event stamps `details.piCodemodeGuard` for downstream
//     consumers.
//
// To keep the built-in behavior (the `models` namespace, the `store()` writes,
// the `codemode.mode` setting) the guard does not reimplement the tool: it runs
// `createCodemodeExtension()` through a small `pi` facade that adds the
// argument shim to the tool the extension registers.

import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createCodemodeExtension } from "@earendil-works/pi-coding-agent";

import { normalizeCodemodeArguments } from "./arguments.ts";
import { compileCodemodeSource, type CompileResult } from "./compile.ts";
import { isRecord } from "./core/guards.ts";
import { scriptFailureExcerpt } from "./diagnostics.ts";
import { isTranslatedDialect } from "./dialect/signals.ts";
import {
  PI_CODEMODE_GUARD_DETAILS_KEY,
  PI_CODEMODE_GUARD_CONTRACT_VERSION,
  readPiCodemodeGuardDetails,
  type PiCodemodeGuardDetails,
} from "./contract.ts";
import { applyCompileReceipt, showGuardStatus, type ChildContainer } from "./ui.ts";

interface CompilationRecord {
  readonly originalCode: string;
  readonly result: CompileResult;
}

/**
 * Upper bound on pending compilation records. Records are deleted on
 * `tool_result`, but a turn that aborts between `tool_call` and `tool_result`
 * (abort, crash, dropped result) would otherwise leak its entry for the whole
 * session. The map is kept FIFO-bounded: beyond this cap the oldest
 * (first-inserted) record is evicted, so leaks cost a bounded amount of memory
 * and a late result for an evicted call simply goes unstamped.
 */
const MAX_PENDING_RECORDS = 32;

/**
 * The text a tool result passed to the model, for the diagnostics scan. Images
 * carry no text and are skipped.
 */
function resultText(content: readonly { type: string; text?: string }[] | undefined): string {
  return (content ?? [])
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .join("\n");
}

function toDetails(record: CompilationRecord): PiCodemodeGuardDetails {
  return {
    version: PI_CODEMODE_GUARD_CONTRACT_VERSION,
    originalCode: record.originalCode,
    compiledCode: record.result.code,
    passes: [...record.result.passes],
    parsed: record.result.parsed,
    dialect: record.result.dialect,
    warnings: [...record.result.warnings],
  };
}

/**
 * Add the argument-normalization shim (and the compile receipt) to a tool
 * definition. Tools other than `codemode` pass through untouched.
 */
export function augmentCodemodeTool(tool: ToolDefinition): ToolDefinition {
  if (tool.name !== "codemode") return tool;

  const originalRenderResult = tool.renderResult;
  return {
    ...tool,
    prepareArguments: (args: unknown) => normalizeCodemodeArguments(args),
    ...(originalRenderResult
      ? {
          renderResult(result, options, theme, context) {
            const component = originalRenderResult(result, options, theme, context);
            if (options.isPartial) return component;
            const guard = readPiCodemodeGuardDetails(result.details);
            if (guard) applyCompileReceipt(component as unknown as ChildContainer, theme, guard);
            return component;
          },
        }
      : {}),
  };
}

/**
 * A `pi` facade whose `registerTool` augments the codemode tool. Everything
 * else is forwarded to the real extension API.
 */
export function createGuardedCodemodeApi(pi: ExtensionAPI): ExtensionAPI {
  return new Proxy(pi, {
    get(target, property, receiver) {
      if (property === "registerTool") {
        return (tool: ToolDefinition) => {
          target.registerTool(augmentCodemodeTool(tool));
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  }) as ExtensionAPI;
}

/**
 * pi reports a failed evaluation as only `SyntaxError: … / at codemode.js:L:C`
 * (issue #12510), so a model retries blind. Append the offending line with a
 * caret — a diagnostic on the result, never a blocked call: the script already
 * ran, and a wrong guess here costs a confusing line, not a failed call.
 */
function withExcerpt<Item extends { type: string; text?: string }>(
  content: Item[],
  event: { input: Record<string, unknown> },
  record: CompilationRecord | undefined,
): Item[] | undefined {
  const code = event.input.code;
  if (typeof code !== "string") return undefined;
  try {
    const excerpt = scriptFailureExcerpt(code, resultText(content), {
      rewritten: record !== undefined && record.originalCode !== record.result.code,
    });
    if (!excerpt) return undefined;
    const item = { type: "text", text: excerpt.text } as Item;
    return [...content, item];
  } catch {
    // A diagnostics bug must never replace a tool result.
    return undefined;
  }
}

function notifyCompiled(ctx: ExtensionContext, result: CompileResult): void {
  const summary = result.passes.length > 0 ? result.passes.join(", ") : result.warnings.join("; ");
  const dialect = isTranslatedDialect(result.dialect) ? `${result.dialect} → pi` : result.dialect;
  showGuardStatus(ctx, `🛡 ${dialect} · ${summary}`);
  if (ctx.hasUI) {
    ctx.ui.notify(`pi-codemode-guard: compiled codemode script (${dialect}; ${summary})`, "info");
  }
}

export default function codemodeGuardExtension(pi: ExtensionAPI): void {
  // Replace the built-in codemode tool with a guarded copy. Registering
  // `codemode` during load also makes pi drop its replaceable built-in
  // codemode extension, so the tool is registered exactly once. On pi >= 1.1.0
  // that drop is reported at startup as "built-in extension `codemode` was not
  // loaded"; it is harmless (this guarded copy is the registered tool) and can
  // be silenced by disabling the built-in in settings
  // (`"extensions": ["-builtin:codemode"]`) or `pi config`.
  createCodemodeExtension()(createGuardedCodemodeApi(pi));

  const records = new Map<string, CompilationRecord>();

  // FIFO-bounded insert: evict the oldest entries past MAX_PENDING_RECORDS so
  // abandoned calls (tool_call without tool_result) cannot grow the map forever.
  const remember = (toolCallId: string, record: CompilationRecord): void => {
    records.set(toolCallId, record);
    while (records.size > MAX_PENDING_RECORDS) {
      const oldest = records.keys().next();
      if (oldest.done) break;
      records.delete(oldest.value);
    }
  };

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "codemode") return;

    const input = event.input as Record<string, unknown>;
    const code = input.code;
    if (typeof code !== "string") return;

    let result: CompileResult;
    try {
      result = compileCodemodeSource(code, { tools: pi.getAllTools().map((tool) => tool.name) });
    } catch {
      // A guard bug must never block the tool: run the model's script as-is.
      return;
    }
    if (!result.changed && result.warnings.length === 0) return;

    remember(event.toolCallId, { originalCode: code, result });
    input.code = result.code;
    try {
      notifyCompiled(ctx, result);
    } catch {
      // The compile already happened and the script is in place; a UI failure
      // (setStatus/notify throwing) must never block the tool either.
    }
  });

  pi.on("tool_result", async (event) => {
    if (event.toolName !== "codemode") return;
    const record = records.get(event.toolCallId);
    records.delete(event.toolCallId);

    const details = record
      ? { ...(isRecord(event.details) ? event.details : {}), [PI_CODEMODE_GUARD_DETAILS_KEY]: toDetails(record) }
      : undefined;
    const content = event.isError ? withExcerpt(event.content, event, record) : undefined;
    if (!details && !content) return;
    return {
      ...(details === undefined ? {} : { details }),
      ...(content === undefined ? {} : { content }),
      // Replacing content drops structured content, so keep it when it exists.
      ...(content !== undefined && event.structuredContent !== undefined
        ? { structuredContent: event.structuredContent }
        : {}),
    };
  });
}
