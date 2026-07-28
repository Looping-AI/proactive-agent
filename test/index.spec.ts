import { afterEach, describe, it, expect, vi } from "vitest";
import { env } from "cloudflare:workers";
import worker from "@/index";
import { AgentCard, ListTasksResponse, Task, TaskState } from "@a2a-js/sdk";
import type { ProactiveAgent } from "@/proactive-agent";
import { buildSubmittedTask } from "@/a2a/notify";
import type { PlainTask } from "@/a2a/task";
import type { GatewayIdentity } from "@/a2a/verify";
import {
  GATEWAY_ORIGIN,
  AGENT_ORIGIN,
  TEST_AGENT_PRIVATE_JWK
} from "./fixtures";
import { makeGatewayToken } from "./helpers/auth";
import {
  A2A_VERSION_HEADERS,
  cancelBody,
  pushConfig,
  rpc,
  sendBody
} from "./helpers/a2a";

// Stub env for tests that only need config vars (auth/card/jwks paths) and
// do not exercise ProactiveAgent routing — ProactiveAgent is left undefined.
// Tests that go through SendMessage (which enqueues a Workflow and calls
// getAgent) or CancelTask (which spies on env.ProactiveAgent.get) pass
// the real miniflare `env` instead so the DO binding is live.
const TEST_ENV: Env = {
  A2A_SIGNING_KEY: JSON.stringify(TEST_AGENT_PRIVATE_JWK),
  GATEWAY_ORIGINS: JSON.stringify([GATEWAY_ORIGIN]),
  AI: undefined as unknown as Ai,
  BROWSER: undefined as unknown as BrowserRun,
  ProactiveAgent:
    undefined as unknown as DurableObjectNamespace<ProactiveAgent>,
  VECTORIZE: undefined as unknown as VectorizeIndex,
  NOTIFY_WORKFLOW: undefined as unknown as Env["NOTIFY_WORKFLOW"]
};

// The worker's fetch handler only takes (request, env) — it never uses ctx.
async function req(
  method: string,
  path: string,
  init?: RequestInit,
  workerEnv: Env = env
) {
  return worker.fetch(
    new Request(`${AGENT_ORIGIN}${path}`, { method, ...init }),
    workerEnv
  );
}

/** POST a JSON-RPC body with a valid gateway token for `identity`. */
async function postRpc(
  body: unknown,
  identity: Partial<GatewayIdentity>,
  workerEnv: Env = env,
  headers: Record<string, string> = A2A_VERSION_HEADERS
) {
  const token = await makeGatewayToken({ audience: AGENT_ORIGIN, identity });
  return req(
    "POST",
    "/a2a",
    {
      body: JSON.stringify(body),
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        ...headers
      }
    },
    workerEnv
  );
}

/** The `task` payload of a `SendMessage`/`CancelTask` success envelope. */
async function resultTask(res: Response): Promise<Task> {
  const body = await res.json<{ result: unknown }>();
  const result = body.result as { task?: unknown };
  // `SendMessage` wraps its result in the response oneof; `CancelTask` returns
  // the Task directly.
  return Task.fromJSON(result.task ?? result);
}

async function rpcError(res: Response) {
  const body = await res.json<{ error?: { code: number; message: string } }>();
  return body.error;
}

afterEach(() => vi.restoreAllMocks());

describe("GET /.well-known/jwks.json", () => {
  it("returns 200", async () => {
    const res = await req("GET", "/.well-known/jwks.json");
    expect(res.status).toBe(200);
  });

  it("returns a JWKS with exactly one key and no private d param", async () => {
    const res = await req("GET", "/.well-known/jwks.json");
    const body = await res.json<{ keys: Record<string, unknown>[] }>();
    expect(body.keys).toHaveLength(1);
    expect(body.keys[0]).not.toHaveProperty("d");
  });

  it("sets cache-control max-age", async () => {
    const res = await req("GET", "/.well-known/jwks.json");
    expect(res.headers.get("cache-control")).toContain("max-age=3600");
  });
});

describe("GET /.well-known/agent-card.json", () => {
  it("returns 200", async () => {
    const res = await req("GET", "/.well-known/agent-card.json");
    expect(res.status).toBe(200);
  });

  it("returns a signed card with agent name and signatures array", async () => {
    const res = await req("GET", "/.well-known/agent-card.json");
    const body = await res.json<{ name: string; signatures: unknown[] }>();
    expect(body.name).toBeTruthy();
    expect(Array.isArray(body.signatures)).toBe(true);
    expect(body.signatures.length).toBeGreaterThan(0);
  });

  it("serves a card a v1.0 client can decode, advertising the JSONRPC interface", async () => {
    const res = await req("GET", "/.well-known/agent-card.json");
    // Decode the way a client's card resolver does, not by casting.
    const card = AgentCard.fromJSON(await res.json());
    expect(card.supportedInterfaces[0]).toMatchObject({
      url: `${AGENT_ORIGIN}/a2a`,
      protocolBinding: "JSONRPC",
      protocolVersion: "1.0"
    });
  });
});

describe("POST /a2a", () => {
  it("returns 401 when Authorization header is missing", async () => {
    const res = await req("POST", "/a2a", {
      body: "{}",
      headers: { "content-type": "application/json" }
    });
    expect(res.status).toBe(401);
  });

  it("returns 401 for a malformed Bearer token", async () => {
    const res = await req("POST", "/a2a", {
      body: "{}",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer not.a.real.jwt"
      }
    });
    expect(res.status).toBe(401);
  });

  it("returns 401 when jku origin is not in GATEWAY_ORIGINS", async () => {
    const token = await makeGatewayToken({ audience: AGENT_ORIGIN });
    const res = await req(
      "POST",
      "/a2a",
      {
        body: "{}",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`
        }
      },
      { ...env, GATEWAY_ORIGINS: "[]" }
    );
    expect(res.status).toBe(401);
  });

  it("returns 400 when the verified identity has no key (no DO to route to)", async () => {
    const res = await postRpc(
      {},
      { name: "NoKey", kind: "custom", workspaceId: 1 },
      TEST_ENV
    );
    expect(res.status).toBe(400);
  });

  it("rejects a caller that does not send the A2A-Version header (v1.0-only card)", async () => {
    // The SDK reads an absent header as `0.3`, which this card doesn't
    // advertise — a legacy caller must be told so, not silently mis-served.
    const res = await postRpc(
      sendBody("hi"),
      { key: "custom:1:ada" },
      TEST_ENV,
      {}
    );
    expect(res.status).toBe(200);
    expect((await rpcError(res))?.code).toBe(-32009);
  });

  it("accepts a SendMessage with a push config: records a submitted Task and starts the notify workflow", async () => {
    const identity = {
      key: "custom:1:ada",
      name: "Ada",
      kind: "custom",
      workspaceId: 1
    };
    // Executor uses global env for routing; miniflare DO handles beginTask and
    // NOTIFY_WORKFLOW.create. We assert on the observable HTTP contract only.
    const res = await postRpc(sendBody("Hello from test!"), identity);

    expect(res.status).toBe(200);
    // The accept ack is a *submitted Task*, not a Message.
    const task = await resultTask(res);
    expect(task.status?.state).toBe(TaskState.TASK_STATE_SUBMITTED);
    expect(task.id.length).toBeGreaterThan(0);
  });

  it("rejects a SendMessage without a push config (async-only)", async () => {
    const res = await postRpc(
      sendBody("hi", { push: null }),
      { key: "custom:1:ada" },
      TEST_ENV
    );
    expect(res.status).toBe(200);
    expect((await rpcError(res))?.code).toBe(-32602);
  });

  it("rejects a SendMessage with a push config missing the token", async () => {
    const res = await postRpc(
      sendBody("hi", { push: pushConfig({ token: "" }) }),
      { key: "custom:1:ada" },
      TEST_ENV
    );
    expect(res.status).toBe(200);
    const error = await rpcError(res);
    expect(error?.code).toBe(-32602);
    expect(error?.message).toMatch(/token/);
  });

  it("rejects a SendMessage with a malformed push config url", async () => {
    const res = await postRpc(
      sendBody("hi", { push: pushConfig({ url: "not-a-url" }) }),
      { key: "custom:1:ada" },
      TEST_ENV
    );
    expect(res.status).toBe(200);
    const error = await rpcError(res);
    expect(error?.code).toBe(-32602);
    expect(error?.message).toMatch(/not a valid URL/);
  });

  it("answers a literal-null body with a JSON-RPC error, not a crash", async () => {
    // `null` is valid JSON and `typeof null === "object"`, so the pre-handler
    // contract check used to read `.method` off null and throw a TypeError —
    // a runtime 500 instead of the envelope every other malformed body gets.
    const res = await postRpc(null, { key: "custom:1:ada" }, TEST_ENV);
    expect(res.status).toBe(200);
    expect((await rpcError(res))?.code).toBe(-32602);
  });

  it("rejects a streaming method with an unsupported-operation JSON-RPC error", async () => {
    // The card advertises `streaming: false`, so the a2a-js handler rejects
    // `SendStreamingMessage` up front with a JSON-RPC error (HTTP 200, -32004).
    const res = await postRpc(
      sendBody("hi", { method: "SendStreamingMessage" }),
      { key: "custom:1:ada" },
      TEST_ENV
    );
    expect(res.status).toBe(200);
    expect((await rpcError(res))?.code).toBe(-32004);
  });

  it("ListTasks — pages this caller's tasks through the durable store (new in v1.0)", async () => {
    const identity = { key: "custom:1:lister", name: "Ada", kind: "custom" };
    const contextId = "ctx-list-1";

    // Two accepted turns in the same context, then list them back.
    for (const n of [1, 2]) {
      const accept = await postRpc(
        sendBody(`turn ${n}`, { messageId: `msg-list-${n}`, contextId }),
        identity
      );
      expect(accept.status).toBe(200);
    }

    const res = await postRpc(
      rpc("ListTasks", { contextId, pageSize: 1 }),
      identity
    );
    expect(res.status).toBe(200);
    const page = ListTasksResponse.fromJSON(
      (await res.json<{ result: unknown }>()).result
    );
    expect(page.totalSize).toBe(2);
    expect(page.tasks).toHaveLength(1);
    expect(page.pageSize).toBe(1);
    // A second page exists, so the cursor is handed back.
    expect(page.nextPageToken).not.toBe("");

    const next = await postRpc(
      rpc("ListTasks", {
        contextId,
        pageSize: 1,
        pageToken: page.nextPageToken
      }),
      identity
    );
    const secondPage = ListTasksResponse.fromJSON(
      (await next.json<{ result: unknown }>()).result
    );
    expect(secondPage.tasks).toHaveLength(1);
    expect(secondPage.tasks[0].id).not.toBe(page.tasks[0].id);
    // Last page — no cursor.
    expect(secondPage.nextPageToken).toBe("");
  });

  it("CancelTask — publishes a canceled Task for a known taskId", async () => {
    const taskId = "task-cancel-test-1";
    const contextId = "ctx-cancel-1";
    const tasks = new Map<string, PlainTask>([
      [taskId, buildSubmittedTask(taskId, contextId)]
    ]);
    const identity = {
      key: "custom:1:ada",
      name: "Ada",
      kind: "custom",
      workspaceId: 1
    };

    vi.spyOn(env.ProactiveAgent, "get").mockReturnValue({
      getTask: vi.fn(async (id: string) => tasks.get(id) ?? null),
      saveTask: vi.fn(async (task: PlainTask) => {
        tasks.set(task.id, task);
      }),
      cancelTask: vi.fn(async (id: string) => {
        const task = tasks.get(id);
        if (!task) return null;
        const canceled: PlainTask = {
          ...task,
          status: {
            ...task.status,
            state: TaskState.TASK_STATE_CANCELED,
            timestamp: new Date().toISOString()
          }
        };
        tasks.set(id, canceled);
        return canceled;
      })
    } as unknown as DurableObjectStub<ProactiveAgent>);

    const res = await postRpc(cancelBody(taskId), identity);

    expect(res.status).toBe(200);
    const task = await resultTask(res);
    expect(task.id).toBe(taskId);
    // Cancel must flip the state — the notify workflow skips canceled tasks.
    expect(task.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
  });

  it("CancelTask — returns taskNotFound error for an unknown taskId", async () => {
    const res = await postRpc(cancelBody("no-such-task"), {
      key: "custom:1:ada"
    });
    expect(res.status).toBe(200);
    // A2A error code -32001 = TaskNotFound
    expect((await rpcError(res))?.code).toBe(-32001);
  });
});

describe("unknown routes", () => {
  it("returns 404 for GET /unknown", async () => {
    const res = await req("GET", "/unknown");
    expect(res.status).toBe(404);
  });

  it("returns 404 for GET /", async () => {
    const res = await req("GET", "/");
    expect(res.status).toBe(404);
  });
});
