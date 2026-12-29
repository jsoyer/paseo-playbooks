import { z } from "zod";
import { DEFAULT_PERMISSION_POLICY, type PermissionPolicy, type PermissionRule, type PlaybookPermissions } from "../shared/types";
import { GATE_SUMMARY_MAX } from "../shared/gates";

/** The part of an agent's permission request the plugin reads. */
export interface PermissionRequestLike {
  id: string;
  name: string;
  kind: string;
  title?: string | undefined;
  description?: string | undefined;
  provider?: string | undefined;
  actions?: unknown;
  metadata?: unknown;
  input?: unknown;
  detail?: unknown;
}

/** The command or target of a tool permission request, as one line when the provider says it. */
function target(request: PermissionRequestLike): string {
  const detail = request.detail as { command?: unknown; filePath?: unknown; path?: unknown } | undefined;
  const input = request.input as { command?: unknown; file_path?: unknown; path?: unknown } | undefined;
  for (const value of [detail?.command, input?.command, detail?.filePath, input?.file_path, detail?.path, input?.path, request.title, request.description]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/** What the run history and the gate say about a request: the tool, the command, and who asked. */
export function describePermission(request: PermissionRequestLike, who: string): { tool: string; summary: string; details: string } {
  const what = target(request);
  const summary = `${who} asks to use ${request.name}${what ? `: ${what.split("\n")[0]}` : ""}`;
  return {
    tool: request.name,
    summary: summary.length > GATE_SUMMARY_MAX ? `${summary.slice(0, GATE_SUMMARY_MAX - 1)}…` : summary,
    details: [`Agent: ${who}.`, `Tool: ${request.name}.`, what ? `Command or target:\n${what}` : "", request.description && request.description !== what ? request.description : ""].filter(Boolean).join("\n\n"),
  };
}

/** What a denied agent reads. */
export const DENY_MESSAGE =
  "The plugin refused this request (permissions.on_request: deny). Do not retry it as it is: pick another way, with simple separate commands (no `cd && sed -i && rm -rf` chains, no `rm -rf` globs) and the file tools for edits.";

export function policyText(policy: PermissionPolicy): string {
  return `permissions.on_request: ${policy}`;
}

/** The policy a request of an agent on another host falls under, with the names the history and the agent read it by. */
export interface AppliedPolicy {
  policy: PermissionPolicy;
  allow: PermissionRule[] | undefined;
  /** The setting and its value: `permissions.remote.on_request: deny`. */
  text: string;
  /** Who answered, as the history says it. */
  by: string;
  /** The setting that holds `allow`. */
  allowText: string;
  /** Exceptions that must allow the request too: those of another policy that also asks a human. */
  also?: PermissionRule[];
}

/**
 * The policy for a request of an agent on another host (ADR 2026-12-28-remote-permission-policy): only `permissions.remote`, never the
 * local exceptions, and never `authorize` unless `remote` says so. The default is worked out here, so a run saved before `remote`
 * existed gets it.
 */
export function appliedRemotePolicy(permissions: PlaybookPermissions | undefined): AppliedPolicy {
  const written = permissions?.remote?.onRequest;
  const policy = written ?? ((permissions?.onRequest ?? DEFAULT_PERMISSION_POLICY) === "deny" ? "deny" : "escalate");
  const text = `permissions.remote.on_request: ${policy}${written ? "" : ", the default"}`;
  return { policy, allow: permissions?.remote?.allow, text, by: `plugin policy (${text})`, allowText: "permissions.remote.allow" };
}

const STRICTNESS: Record<PermissionPolicy, number> = { authorize: 0, escalate: 1, deny: 2 };

/**
 * The policy for an agent of the plugin's own daemon that names an agent on another host as its parent: the stricter of the local and the
 * remote one. Its parent is only a label it carries, so that label must not get it more than an agent here has.
 */
export function strictestPolicy(permissions: PlaybookPermissions | undefined): AppliedPolicy {
  const remote = appliedRemotePolicy(permissions);
  const policy = permissions?.onRequest ?? DEFAULT_PERMISSION_POLICY;
  if (STRICTNESS[policy] < STRICTNESS[remote.policy]) return remote;
  if (policy === remote.policy) return policy === "escalate" ? { ...remote, also: permissions?.allow ?? [] } : remote;
  return { policy, allow: permissions?.allow, text: policyText(policy), by: `plugin policy (${policyText(policy)})`, allowText: "permissions.allow" };
}

/** The exception (its place in `allow`, from 1) that lets a request through without a human. */
export function appliedRule(request: PermissionRequestLike, applied: AppliedPolicy): number | undefined {
  if (applied.policy !== "escalate" || (applied.also && oneTimeRule(request, applied.also) === undefined)) return undefined;
  return oneTimeRule(request, applied.allow);
}

/** What an agent on another host reads when the policy denied its request. */
export const remoteDenyMessage = (setting: string) => DENY_MESSAGE.replace("permissions.on_request: deny", setting);

/** The answer a decided permission gate gives its agent. */
export function permissionResponse(gate: { status: string; comment: string | null }): { behavior: "allow" } | { behavior: "deny"; message: string } {
  if (gate.status === "allow") return { behavior: "allow" };
  return { behavior: "deny", message: gate.comment?.trim() ? `The human denied this request: ${gate.comment.trim()}. Pick another way.` : "The human denied this request. Pick another way, with simple separate commands and the file tools for edits." };
}

/** What the plugin reads of an AskUserQuestion-style request: its questions, each with its options. */
function questionsOf(request: PermissionRequestLike): Array<{ text: string; options: Array<{ label: string; description: string }>; multi: boolean }> {
  const list = (request.input as { questions?: unknown } | undefined)?.questions;
  if (!Array.isArray(list)) return [];
  const out: Array<{ text: string; options: Array<{ label: string; description: string }>; multi: boolean }> = [];
  for (const item of list) {
    const raw = item as { question?: unknown; options?: unknown; multiSelect?: unknown } | null;
    const text = typeof raw?.question === "string" ? raw.question.trim() : "";
    if (!text) continue;
    const options = (Array.isArray(raw?.options) ? raw.options : []).flatMap((option: unknown) => {
      const o = option as { label?: unknown; description?: unknown } | string | null;
      const label = (typeof o === "string" ? o : typeof o?.label === "string" ? o.label : "").trim();
      return label ? [{ label, description: typeof o === "object" && o && typeof o.description === "string" ? o.description.trim() : "" }] : [];
    });
    out.push({ text, options, multi: raw?.multiSelect === true });
  }
  return out;
}

/**
 * What a `manager_question` gate shows for the manager's open question: the question as the summary, its options in the
 * details, and the data the panel answers from. Null when the request has no readable question.
 */
export function describeQuestion(request: PermissionRequestLike, who: string): { tool: string; summary: string; details: string; question: { text: string; options: Array<{ label: string; description: string }>; answerable: boolean } } | null {
  const questions = questionsOf(request);
  const first = questions[0];
  if (!first) return null;
  const answerable = questions.length === 1 && !first.multi;
  const summary = first.text.length > GATE_SUMMARY_MAX ? `${first.text.slice(0, GATE_SUMMARY_MAX - 1)}…` : first.text;
  const shown = questions
    .map((q) => [questions.length > 1 || q.text.length > GATE_SUMMARY_MAX ? q.text : "", q.multi ? "(several answers allowed)" : "", ...q.options.map((o) => `- ${o.label}${o.description ? `: ${o.description}` : ""}`)].filter(Boolean).join("\n"))
    .join("\n\n");
  const details = [
    `Asked by ${who}, in its own conversation too: answering here or there answers it once.`,
    shown,
    answerable ? "" : "Several questions, or several answers allowed: answer in the manager's conversation (the manager button on the run).",
  ].filter(Boolean).join("\n\n");
  return { tool: request.name, summary, details, question: { text: first.text, options: first.options, answerable } };
}

// Copilot CLI 1.0.20 ACP shell permission and Paseo 0.18 ACP mapPermissionRequest.
// Shell detail alone can be synthesized from a title. Require the original request too.
const option = z.object({
  optionId: z.enum(["allow_once", "allow_always", "reject_once", "reject_always"]),
  kind: z.enum(["allow_once", "allow_always", "reject_once", "reject_always"]),
  name: z.string(),
}).strict().refine((o) => o.optionId === o.kind);
const options = z.array(option);
const copilotShell = z.object({
  provider: z.literal("copilot"),
  name: z.literal("execute"),
  kind: z.literal("tool"),
  input: z.undefined().optional(),
  detail: z.object({ type: z.literal("shell"), command: z.string(), cwd: z.string().optional(), output: z.string().optional(), exitCode: z.number().optional() }).strict(),
  actions: z.array(z.object({ id: z.string(), behavior: z.enum(["allow", "deny"]), label: z.string() }).strict()),
  metadata: z.object({
    toolCallId: z.string().min(1),
    options,
    rawRequest: z.object({
      sessionId: z.string().min(1),
      options,
      toolCall: z.object({
        toolCallId: z.string(),
        kind: z.literal("execute"),
        title: z.string(),
        status: z.literal("pending"),
        rawInput: z.object({ command: z.string(), commands: z.array(z.string().min(1)).length(1) }).strict(),
      }).strict(),
    }).strict(),
  }).strict(),
});

export function oneTimeRule(request: PermissionRequestLike, rules?: PermissionRule[]): number | undefined {
  if (!rules?.length) return;
  const parsed = copilotShell.safeParse(request);
  if (!parsed.success) return;
  const { metadata, actions, detail, name, provider } = parsed.data;
  const { toolCall, options: raw } = metadata.rawRequest;
  const { command, commands } = toolCall.rawInput;
  if (metadata.toolCallId !== toolCall.toolCallId || command !== detail.command) return;
  if (command !== commands[0] && !command.startsWith(commands[0] + " ")) return;
  if (raw.length !== actions.length || raw.length !== metadata.options.length ||
      new Set(raw.map((o) => o.kind)).size !== raw.length || !raw.some((o) => o.kind === "allow_once")) return;
  for (const [i, o] of raw.entries()) {
    const action = actions[i]!;
    if (metadata.options[i]!.kind !== o.kind || action.id !== o.optionId ||
        action.behavior !== (o.kind.startsWith("allow_") ? "allow" : "deny")) return;
  }
  const index = rules.findIndex((rule) => rule.provider === provider && rule.tool === name && rule.command === command);
  return index < 0 ? undefined : index + 1;
}
