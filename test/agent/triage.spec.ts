import { describe, it, expect } from "vitest";
import type { SessionMessage } from "agents/experimental/memory/session";
import { buildTriagePrompt, shouldReply, triageSchema } from "@/agent/triage";
import { TRIAGE_HISTORY_MESSAGES, TRIAGE_MESSAGE_MAX_CHARS } from "@/config";
import { mockObjectModel } from "./mock-model";

/** A stored message, shaped just enough for the prompt builder. */
function msg(role: "user" | "assistant", text: string): SessionMessage {
  return {
    id: crypto.randomUUID(),
    role,
    createdAt: new Date(),
    parts: [{ type: "text", text }]
  };
}

/** A user turn wrapped in the gateway's provenance tag, as production stores it. */
function turn(from: string, body: string): SessionMessage {
  return msg(
    "user",
    `<turn from="${from}" id="U1" channel="C1" at="2026-07-28T10:00:00Z">${body}</turn>`
  );
}

/** A verdict object with every field present; override the ones under test. */
function verdict(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    for_other_people: false,
    for_another_agent: false,
    can_contribute: true,
    should_reply: true,
    reason: "asked you directly",
    ...overrides
  };
}

describe("triageSchema", () => {
  it("orders the reasoning fields ahead of the verdict", () => {
    // Load-bearing, not cosmetic: constrained decoding fills properties in schema
    // order, so these keys are what the model commits to *before* it can name a
    // verdict. Reordering them changes what it reasons about.
    expect(Object.keys(triageSchema.shape)).toEqual([
      "for_other_people",
      "for_another_agent",
      "can_contribute",
      "should_reply",
      "reason"
    ]);
  });
});

describe("buildTriagePrompt", () => {
  it("names the speaker from the <turn> wrapper and unwraps the body", () => {
    const prompt = buildTriagePrompt([
      turn("Bruno", "did you see the deploy?")
    ]);
    expect(prompt).toContain("Bruno: did you see the deploy?");
    // The provenance tag itself is noise for a classifier — only who and what.
    expect(prompt).not.toContain("<turn");
  });

  it("labels assistant turns as the agent's own", () => {
    const prompt = buildTriagePrompt([
      turn("Bruno", "what's the staging URL?"),
      msg("assistant", "It's staging.example.com"),
      turn("Bruno", "thanks")
    ]);
    expect(prompt).toContain("you: It's staging.example.com");
  });

  it("handles un-wrapped user text", () => {
    const prompt = buildTriagePrompt([msg("user", "plain message")]);
    expect(prompt).toContain("someone: plain message");
  });

  it("keeps only the last TRIAGE_HISTORY_MESSAGES messages", () => {
    const history = Array.from(
      { length: TRIAGE_HISTORY_MESSAGES + 4 },
      (_, i) => turn("Bruno", `message ${i}`)
    );
    const prompt = buildTriagePrompt(history);
    expect(prompt).not.toContain("message 0");
    expect(prompt).toContain(`message ${TRIAGE_HISTORY_MESSAGES + 3}`);
  });

  it("truncates long messages", () => {
    const long = "x".repeat(TRIAGE_MESSAGE_MAX_CHARS + 50);
    const prompt = buildTriagePrompt([turn("Bruno", long)]);
    expect(prompt).toContain(`${"x".repeat(TRIAGE_MESSAGE_MAX_CHARS)}…`);
    expect(prompt).not.toContain(long);
  });

  it("states that the last line is the message being judged", () => {
    // Without this the classifier has no anchor and may judge the wrong turn.
    const prompt = buildTriagePrompt([turn("Bruno", "hi")]);
    expect(prompt).toContain("The last line is the message you are judging");
  });
});

describe("shouldReply", () => {
  const history = [turn("Bruno", "hey Ana, lunch?")];

  it("returns the model's verdict", async () => {
    await expect(
      shouldReply(mockObjectModel(verdict({ should_reply: true })), history)
    ).resolves.toBe(true);
    await expect(
      shouldReply(mockObjectModel(verdict({ should_reply: false })), history)
    ).resolves.toBe(false);
  });

  it("reads should_reply alone, not the reasoning booleans", async () => {
    // The booleans steer generation; they are not re-derived in code. A verdict
    // that disagrees with them is still the verdict.
    const contradictory = verdict({
      for_other_people: true,
      can_contribute: false,
      should_reply: true
    });
    await expect(
      shouldReply(mockObjectModel(contradictory), history)
    ).resolves.toBe(true);
  });

  it("fails open when the model's output does not parse", async () => {
    await expect(
      shouldReply(mockObjectModel("¯\\_(ツ)_/¯"), history)
    ).resolves.toBe(true);
  });

  it("fails open when the object is missing the verdict", async () => {
    const { should_reply: _omitted, ...partial } = verdict();
    await expect(shouldReply(mockObjectModel(partial), history)).resolves.toBe(
      true
    );
  });

  it("fails open when the model throws", async () => {
    const broken = mockObjectModel(verdict());
    broken.doGenerate = async () => {
      throw new Error("capacity temporarily exceeded");
    };
    await expect(shouldReply(broken, history)).resolves.toBe(true);
  });
});
