import { describe, it, expect } from "vitest";
import { Role, type Message } from "@a2a-js/sdk";
import { agentTextMessage, partsText, textOf, textPart } from "@/a2a/parts";

describe("textPart", () => {
  it("builds a v1.0 text part (content oneof, not v0.3's `kind`)", () => {
    expect(textPart("hello")).toEqual({
      content: { $case: "text", value: "hello" },
      metadata: undefined,
      filename: "",
      mediaType: "text/plain"
    });
  });
});

describe("partsText", () => {
  it("concatenates text parts and trims", () => {
    expect(partsText([textPart(" foo"), textPart("bar ")])).toBe("foobar");
  });

  it("ignores non-text arms of the content oneof", () => {
    const parts = [
      {
        content: { $case: "url" as const, value: "https://example.com/a.pdf" },
        metadata: undefined,
        filename: "a.pdf",
        mediaType: "application/pdf"
      },
      textPart("keep")
    ];
    expect(partsText(parts)).toBe("keep");
  });

  it("returns an empty string for missing parts", () => {
    expect(partsText(undefined)).toBe("");
  });
});

describe("textOf", () => {
  it("reads the text of an inbound message", () => {
    const message = {
      messageId: "m-1",
      role: Role.ROLE_USER,
      parts: [textPart("hi there")]
    } as Message;
    expect(textOf(message)).toBe("hi there");
  });
});

describe("agentTextMessage", () => {
  it("fills in the proto-required fields and the agent role", () => {
    expect(
      agentTextMessage({
        messageId: "task-1:final",
        text: "the answer",
        contextId: "ctx-1",
        taskId: "task-1"
      })
    ).toEqual({
      messageId: "task-1:final",
      role: Role.ROLE_AGENT,
      parts: [textPart("the answer")],
      contextId: "ctx-1",
      taskId: "task-1",
      metadata: undefined,
      extensions: [],
      referenceTaskIds: []
    });
  });
});
