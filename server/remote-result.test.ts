import { describe, expect, it } from "vitest";
import { finalAssistantText, parseRemoteResult } from "./remote-result";

const user = (text: string) => ({ item: { type: "user_message", text } });
const assistant = (text: string) => ({ item: { type: "assistant_message", text } });
const tool = { item: { type: "tool_call" } };
const block = (value: unknown) => "```json\n" + JSON.stringify(value, null, 2) + "\n```";

describe("finalAssistantText", () => {
  it("joins the streamed entries of the last message and leaves out earlier ones", () => {
    expect(finalAssistantText([user("go"), assistant("first"), tool, assistant("la"), assistant("st")])).toBe("last");
    expect(finalAssistantText([user("go"), assistant("last"), tool])).toBe("last");
  });

  it("never reads an answer from before the last user message", () => {
    expect(finalAssistantText([user("go"), assistant("old"), user("again"), tool])).toBeNull();
    expect(finalAssistantText([])).toBeNull();
  });
});

describe("parseRemoteResult", () => {
  it("reads the last json block, with fences and other blocks inside and before it", () => {
    const text = `Example:\n${block({ outcome: "failure" })}\n\`\`\`sh\nls\n\`\`\`\nDone.\n${block({ outcome: "success", summary: "see ```json\n{}\n``` above", outputs: { pr: "1", n: 2 } })}\n`;
    expect(parseRemoteResult(text)).toEqual({ ok: true, report: { outcome: "success", summary: "see ```json\n{}\n``` above", outputs: { pr: "1", n: 2 } }, branch: undefined });
  });

  it("falls back on the message for a missing summary, and on no outputs", () => {
    expect(parseRemoteResult(`Pushed feat/x.\n${block({ outcome: "success" })}`)).toEqual({ ok: true, report: { outcome: "success", summary: "Pushed feat/x.", outputs: {} }, branch: undefined });
    expect(parseRemoteResult(block({ outcome: "success" }))).toMatchObject({ report: { summary: "success" } });
  });

  it("reads the branch: a name, null, or nothing said", () => {
    expect(parseRemoteResult(block({ outcome: "success", branch: "feat/x" }))).toMatchObject({ ok: true, branch: "feat/x" });
    expect(parseRemoteResult(block({ outcome: "success", branch: null }))).toMatchObject({ ok: true, branch: null });
    expect(parseRemoteResult(block({ outcome: "success", branch: 3 }))).toEqual({ ok: false, error: expect.stringMatching(/branch/) });
  });

  it("says what is wrong", () => {
    expect(parseRemoteResult(null)).toEqual({ ok: false, error: expect.stringMatching(/no fenced `json` block/) });
    expect(parseRemoteResult('{"outcome":"success"}')).toEqual({ ok: false, error: expect.stringMatching(/no fenced/) });
    expect(parseRemoteResult("```json\n{outcome: success}\n```")).toEqual({ ok: false, error: expect.stringMatching(/not valid JSON/) });
    expect(parseRemoteResult(block({ summary: "x" }))).toEqual({ ok: false, error: expect.stringMatching(/not a step result \(outcome/) });
  });
});
