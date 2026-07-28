import { describe, it, expect, vi, afterEach } from "vitest";
import { importJWK, jwtVerify, decodeProtectedHeader } from "jose";
import { Role, StreamResponse, TaskState } from "@a2a-js/sdk";
import {
  buildSubmittedTask,
  buildCompletedTask,
  buildFailedTask,
  buildNoReplyCompletedTask,
  buildWorkingTask,
  signCallbackJwt,
  postNotification,
  NOTIFICATION_TOKEN_HEADER
} from "@/a2a/notify";
import { partsText } from "@/a2a/parts";
import { TEST_AGENT_PRIVATE_JWK } from "../fixtures";

const JKU = "https://agent.example.com/.well-known/jwks.json";
const AUD = "https://gateway.test/a2a/notifications";

async function agentPublicKey() {
  const { d: _d, ...pub } = TEST_AGENT_PRIVATE_JWK;
  void _d;
  return importJWK(pub, "EdDSA");
}

describe("buildSubmittedTask", () => {
  it("is a submitted Task with the given id + contextId", () => {
    const task = buildSubmittedTask("task-1", "ctx-1");
    expect(task.id).toBe("task-1");
    expect(task.contextId).toBe("ctx-1");
    expect(task.status.state).toBe(TaskState.TASK_STATE_SUBMITTED);
  });
});

describe("buildCompletedTask", () => {
  it("is a completed Task carrying the reply in status.message (where the gateway reads it)", () => {
    const task = buildCompletedTask("task-1", "ctx-1", "the answer");
    expect(task.status.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(partsText(task.status.message?.parts)).toBe("the answer");
    expect(task.status.message?.role).toBe(Role.ROLE_AGENT);
  });

  it("uses a deterministic ${taskId}:final messageId (stable across notify-step retries)", () => {
    const a = buildCompletedTask("task-1", "ctx-1", "the answer");
    const b = buildCompletedTask("task-1", "ctx-1", "the answer");
    expect(a.status.message?.messageId).toBe("task-1:final");
    expect(b.status.message?.messageId).toBe("task-1:final");
  });
});

describe("buildNoReplyCompletedTask", () => {
  it("is a completed Task with no message at all (nothing for the gateway to post)", () => {
    const task = buildNoReplyCompletedTask("task-1", "ctx-1");
    expect(task.id).toBe("task-1");
    expect(task.contextId).toBe("ctx-1");
    expect(task.status.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(task.status.message).toBeUndefined();
  });

  it("survives the wire encoding to the gateway with no message key", () => {
    const wire = StreamResponse.toJSON({
      payload: { $case: "task", value: buildNoReplyCompletedTask("t-1", "c-1") }
    }) as { task: { status: Record<string, unknown> } };
    expect(wire.task.status.state).toBe("TASK_STATE_COMPLETED");
    expect("message" in wire.task.status).toBe(false);
  });
});

describe("buildFailedTask", () => {
  it("is a failed Task carrying user-safe text in status.message", () => {
    // A2A v1.0 has no structured task error, so the state is the failure signal
    // and status.message is the only place to explain.
    const task = buildFailedTask("task-1", "ctx-1", "Couldn't handle that.");
    expect(task.id).toBe("task-1");
    expect(task.contextId).toBe("ctx-1");
    expect(task.status.state).toBe(TaskState.TASK_STATE_FAILED);
    expect(task.status.message?.role).toBe(Role.ROLE_AGENT);
    expect(partsText(task.status.message?.parts)).toBe("Couldn't handle that.");
  });

  it("shares the deterministic ${taskId}:final messageId with the completed builder", () => {
    // A Task terminates exactly once and the two states are mutually exclusive,
    // so only one is ever built — reusing the key keeps the gateway's dedupe
    // correct across notify retries either way.
    const failed = buildFailedTask("task-1", "ctx-1", "nope");
    expect(failed.status.message?.messageId).toBe("task-1:final");
    expect(failed.status.message?.messageId).toBe(
      buildCompletedTask("task-1", "ctx-1", "yep").status.message?.messageId
    );
  });

  it("survives the wire encoding to the gateway as TASK_STATE_FAILED", () => {
    const wire = StreamResponse.toJSON({
      payload: {
        $case: "task",
        value: buildFailedTask("t-1", "c-1", "Couldn't handle that.")
      }
    }) as { task: { status: Record<string, unknown> } };
    expect(wire.task.status.state).toBe("TASK_STATE_FAILED");
  });
});

describe("buildWorkingTask", () => {
  it("is a working Task carrying the given intermediate text + messageId", () => {
    const task = buildWorkingTask("task-1", "ctx-1", "progress…", 0);
    expect(task.status.state).toBe(TaskState.TASK_STATE_WORKING);
    expect(task.id).toBe("task-1");
    expect(task.contextId).toBe("ctx-1");
    expect(task.status.message?.role).toBe(Role.ROLE_AGENT);
    expect(task.status.message?.messageId).toBe("task-1:0");
    expect(partsText(task.status.message?.parts)).toBe("progress…");
  });
});

describe("signCallbackJwt", () => {
  it("signs an EdDSA JWT whose header pins the card kid+jku and verifies with the public key", async () => {
    const jwt = await signCallbackJwt(TEST_AGENT_PRIVATE_JWK, {
      jku: JKU,
      aud: AUD
    });

    const header = decodeProtectedHeader(jwt);
    expect(header.alg).toBe("EdDSA");
    expect(header.kid).toBe(TEST_AGENT_PRIVATE_JWK.kid);
    expect(header.jku).toBe(JKU);

    const { payload } = await jwtVerify(jwt, await agentPublicKey(), {
      audience: AUD,
      algorithms: ["EdDSA"]
    });
    expect(payload.aud).toBe(AUD);
    expect(payload.iat).toBeTypeOf("number");
    expect(payload.exp).toBeTypeOf("number");
  });

  it("rejects verification against the wrong audience", async () => {
    const jwt = await signCallbackJwt(TEST_AGENT_PRIVATE_JWK, {
      jku: JKU,
      aud: AUD
    });
    await expect(
      jwtVerify(jwt, await agentPublicKey(), {
        audience: "https://evil.test/a2a/notifications",
        algorithms: ["EdDSA"]
      })
    ).rejects.toThrow();
  });
});

describe("postNotification", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("POSTs a StreamResponse envelope with the token header and Bearer JWT", async () => {
    const captured: { url?: string; init?: RequestInit } = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.init = init;
        return new Response("ok", { status: 200 });
      })
    );

    const res = await postNotification(
      AUD,
      "tok-123",
      "jwt-abc",
      buildCompletedTask("task-1", "ctx-1", "hi")
    );

    expect(res.status).toBe(200);
    expect(captured.url).toBe(AUD);
    expect(captured.init?.method).toBe("POST");
    const headers = new Headers(captured.init?.headers);
    expect(headers.get(NOTIFICATION_TOKEN_HEADER)).toBe("tok-123");
    expect(headers.get("authorization")).toBe("Bearer jwt-abc");
    // v1.0 push notifications carry the StreamResponse envelope, not a bare Task.
    expect(headers.get("content-type")).toBe("application/a2a+json");

    // The gateway decodes the body with `StreamResponse.fromJSON`; do the same.
    const envelope = StreamResponse.fromJSON(
      JSON.parse(captured.init?.body as string)
    );
    expect(envelope.payload?.$case).toBe("task");
    const task =
      envelope.payload?.$case === "task" ? envelope.payload.value : undefined;
    expect(task?.id).toBe("task-1");
    expect(task?.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(partsText(task?.status?.message?.parts)).toBe("hi");
  });
});
