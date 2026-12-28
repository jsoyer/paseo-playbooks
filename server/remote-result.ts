import { z } from "zod";

/** The result a step agent on another host writes at the end of its last message: it has no report_step_result tool. */
const RemoteResultSchema = z.object({
  outcome: z.string().min(1),
  summary: z.string().optional(),
  outputs: z.record(z.string(), z.unknown()).default({}),
  branch: z.string().max(255).nullable().optional(),
});

export type RemoteResult = { ok: true; report: { outcome: string; summary: string; outputs: Record<string, unknown> }; /** The pushed branch, null when nothing changed, undefined when the block does not say. */ branch: string | null | undefined } | { ok: false; error: string };

/** Fences at the start of a line: a JSON string cannot hold a raw line break, so a fence quoted in one never ends the block. */
const JSON_BLOCK = /^ {0,3}```json[ \t]*\r?\n([\s\S]*?)^ {0,3}```[ \t]*$/gm;
const SUMMARY_MAX = 2000;

/**
 * The last assistant message of the latest turn, or null when that turn has none. A streamed message arrives as several
 * entries, which are joined; an answer older than the last user message belongs to an earlier turn and is not read.
 */
export function finalAssistantText(entries: ReadonlyArray<{ item?: { type?: string; text?: string } }>): string | null {
  const parts: string[] = [];
  for (let index = entries.length - 1; index >= 0; index--) {
    const item = entries[index]!.item;
    if (item?.type === "user_message") break;
    if (item?.type === "assistant_message") parts.unshift(item.text ?? "");
    else if (parts.length > 0) break;
  }
  const text = parts.join("");
  return text.trim() ? text : null;
}

/** Reads the last fenced `json` block of a message as a step result. Whether the step accepts it is checked by the engine. */
export function parseRemoteResult(text: string | null): RemoteResult {
  const block = [...(text ?? "").matchAll(JSON_BLOCK)].at(-1);
  if (!text || !block) return { ok: false, error: "your last message has no fenced `json` block" };
  let value: unknown;
  try {
    value = JSON.parse(block[1]!);
  } catch (error) {
    return { ok: false, error: `the \`json\` block is not valid JSON (${error instanceof Error ? error.message : String(error)})` };
  }
  const parsed = RemoteResultSchema.safeParse(value);
  if (!parsed.success) return { ok: false, error: `the \`json\` block is not a step result (${parsed.error.issues.map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`).join("; ")})` };
  const { outcome, outputs } = parsed.data;
  const summary = parsed.data.summary?.trim() || text.replace(JSON_BLOCK, "").trim().slice(0, SUMMARY_MAX) || outcome;
  return { ok: true, report: { outcome, summary, outputs }, branch: parsed.data.branch };
}
