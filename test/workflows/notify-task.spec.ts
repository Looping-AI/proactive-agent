import { afterEach, describe, it, expect, vi } from "vitest";
import { importJWK, jwtVerify } from "jose";
import { env } from "cloudflare:workers";
import type { WorkflowStep } from "cloudflare:workers";
import { StreamResponse, TaskState, type Task } from "@a2a-js/sdk";
import type { ProactiveAgent } from "@/proactive-agent";
import type { TurnOutcome } from "@/agent/loop";
import { partsText } from "@/a2a/parts";
import { runNotifyTask, type NotifyTaskParams } from "@/workflows/notify-task";
import {
  TEST_AGENT_PRIVATE_JWK,
  GATEWAY_ORIGIN,
  AGENT_ORIGIN
} from "../fixtures";

const PUSH_URL = `${GATEWAY_ORIGIN}/a2a/notifications`;

/** Records what the workflow drove on the DO. */
interface StubCapture {
  working?: string;
  converse?: { text: string; identity: unknown; push: unknown };
  completed?: { task: Task };
  /** What `converse` resolves to — how the turn ended. */
  outcome: TurnOutcome;
  currentState?: TaskState;
}

/** A `step` that just runs each callback inline (no durability/retry in tests). */
const inlineStep = {
  do: (async (_name: string, a: unknown, b?: unknown) => {
    const cb = (typeof a === "function" ? a : b) as (ctx: unknown) => unknown;
    return cb({});
  }) as WorkflowStep["do"]
} as unknown as WorkflowStep;

function params(): NotifyTaskParams {
  return {
    taskId: "task-1",
    text: "hi there",
    identity: { key: "custom:1:ada", name: "Ada", kind: "custom" },
    contextId: "ctx-1",
    pushUrl: PUSH_URL,
    pushToken: "tok-xyz",
    jku: `${AGENT_ORIGIN}/.well-known/jwks.json`
  };
}

/** The Task inside a captured push-notification body, decoded as the gateway does. */
function taskOf(body: string): Task | undefined {
  const envelope = StreamResponse.fromJSON(JSON.parse(body));
  return envelope.payload?.$case === "task"
    ? envelope.payload.value
    : undefined;
}

async function agentPublicKey() {
  const { d: _d, ...pub } = TEST_AGENT_PRIVATE_JWK;
  void _d;
  return importJWK(pub, "EdDSA");
}

/** Spy on the global ProactiveAgent namespace to return a fake stub. */
function mockAgent(cap: StubCapture) {
  const stub = {
    markWorking: vi.fn(async (id: string) => {
      cap.working = id;
    }),
    converse: vi.fn(async (text: string, identity: unknown, push: unknown) => {
      cap.converse = { text, identity, push };
      return cap.outcome;
    }),
    getTask: vi.fn(async (): Promise<Task | null> =>
      cap.currentState
        ? ({ status: { state: cap.currentState } } as unknown as Task)
        : null
    ),
    completeTask: vi.fn(async (task: Task) => {
      cap.completed = { task };
    })
  } as unknown as DurableObjectStub<ProactiveAgent>;
  vi.spyOn(env.ProactiveAgent, "get").mockReturnValue(stub);
  return stub;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("NotifyTaskWorkflow", () => {
  it("generates the reply and POSTs a signed completed-Task callback to the gateway", async () => {
    const cap: StubCapture = {
      outcome: { kind: "reply", text: "the answer" }
    };
    mockAgent(cap);

    const captured: { url?: string; init?: RequestInit } = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.init = init;
        return new Response("ok", { status: 200 });
      })
    );

    await runNotifyTask(params(), inlineStep);

    // Drove the DO: working → converse(text, identity) → completeTask.
    expect(cap.working).toBe("task-1");
    expect(cap.converse?.text).toBe("hi there");
    expect((cap.converse?.identity as { key: string }).key).toBe(
      "custom:1:ada"
    );
    // The push context is threaded to the DO so it can stream working callbacks.
    expect(cap.converse?.push).toMatchObject({
      taskId: "task-1",
      contextId: "ctx-1",
      pushUrl: PUSH_URL,
      pushToken: "tok-xyz"
    });
    expect(cap.completed?.task.status?.state).toBe(
      TaskState.TASK_STATE_COMPLETED
    );

    // POSTed to the gateway webhook with the validation token + signed JWT.
    expect(captured.url).toBe(PUSH_URL);
    const headers = new Headers(captured.init?.headers);
    expect(headers.get("x-a2a-notification-token")).toBe("tok-xyz");

    const bearer =
      headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    const { payload } = await jwtVerify(bearer, await agentPublicKey(), {
      audience: PUSH_URL,
      algorithms: ["EdDSA"]
    });
    expect(payload.aud).toBe(PUSH_URL);

    // The gateway decodes the callback body as a `StreamResponse` envelope.
    const task = taskOf(captured.init?.body as string);
    expect(task?.id).toBe("task-1");
    expect(task?.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(partsText(task?.status?.message?.parts)).toBe("the answer");
  });

  it("POSTs a completed Task with no message when the agent declines to reply", async () => {
    const cap: StubCapture = { outcome: { kind: "no_reply" } };
    mockAgent(cap);

    const captured: { init?: RequestInit } = {};
    const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
      captured.init = init;
      return new Response("ok", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchSpy);

    await runNotifyTask(params(), inlineStep);

    // The callback still fires — the gateway's pending row has to resolve. It
    // just carries nothing to post to Slack.
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(cap.completed?.task.status?.state).toBe(
      TaskState.TASK_STATE_COMPLETED
    );
    expect(cap.completed?.task.status?.message).toBeUndefined();

    const headers = new Headers(captured.init?.headers);
    expect(headers.get("x-a2a-notification-token")).toBe("tok-xyz");
    const bearer =
      headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    await expect(
      jwtVerify(bearer, await agentPublicKey(), {
        audience: PUSH_URL,
        algorithms: ["EdDSA"]
      })
    ).resolves.toBeDefined();

    const task = taskOf(captured.init?.body as string);
    expect(task?.id).toBe("task-1");
    expect(task?.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(task?.status?.message).toBeUndefined();
  });

  it("POSTs a failed Task when the turn failed, not a completed one", async () => {
    // The whole point of the change: A2A v1.0 gives a task no structured error,
    // so the terminal state is the only thing that tells the gateway this turn
    // broke. A `completed` Task carrying an apology is indistinguishable from a
    // real answer.
    const cap: StubCapture = {
      outcome: { kind: "failed", text: "Couldn't handle that request." }
    };
    mockAgent(cap);

    const captured: { init?: RequestInit } = {};
    const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
      captured.init = init;
      return new Response("ok", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchSpy);

    await runNotifyTask(params(), inlineStep);

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(cap.completed?.task.status?.state).toBe(TaskState.TASK_STATE_FAILED);

    const task = taskOf(captured.init?.body as string);
    expect(task?.id).toBe("task-1");
    expect(task?.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    // The text still rides along — it is the only place a failing agent can
    // explain itself.
    expect(partsText(task?.status?.message?.parts)).toBe(
      "Couldn't handle that request."
    );
    // Same dedupe key as the completed builder: a task terminates exactly once.
    expect(task?.status?.message?.messageId).toBe("task-1:final");
  });

  it("skips the callback when the task was canceled before completion", async () => {
    const cap: StubCapture = {
      outcome: { kind: "reply", text: "the answer" },
      currentState: TaskState.TASK_STATE_CANCELED
    };
    mockAgent(cap);
    const fetchSpy = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    await runNotifyTask(params(), inlineStep);

    expect(cap.completed).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
