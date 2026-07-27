import {
  AgentEvent,
  type AgentExecutor,
  type ExecutionEventBus,
  type RequestContext
} from "@a2a-js/sdk/server";
import { env } from "cloudflare:workers";
import type { Task } from "@a2a-js/sdk";
import type { GatewayIdentity } from "./verify";
import type { NotifyTaskParams } from "@/workflows/notify-task";
import { getAgent } from "@/proactive-agent";
import { textOf } from "./parts";

/**
 * Derive the deterministic {@link NotifyTaskWorkflow} instance id for a turn. Keyed
 * on the gateway's `messageId` (stable across dispatch retries), so re-creating it
 * is a no-op — the turn runs exactly once. Sanitized to the id charset.
 */
export function workflowIdForMessage(messageId: string): string {
  return `notify-${messageId.replace(/[^A-Za-z0-9_-]/g, "-")}`;
}

/**
 * A2A executor for the **async accept + notify** contract. On `SendMessage` it
 * does not block on generation: it records a `submitted` Task in the caller's DO
 * (idempotent on `messageId`), hands the turn to a durable
 * {@link file://../workflows/notify-task.ts NotifyTaskWorkflow}, and publishes the
 * accepted Task immediately as the response. The workflow generates the reply and
 * POSTs it to the gateway's push-notification webhook out of band.
 *
 * The verified caller identity comes from the constructor — the outer Worker
 * builds one executor per verified request. The push config comes from the
 * request itself: v1.0 hands the executor the whole `SendMessageRequest` via
 * {@link RequestContext.request}, so nothing has to be threaded around it.
 */
export class A2AExecutor implements AgentExecutor {
  constructor(
    private readonly identity: GatewayIdentity,
    /** This agent's card-signing JWKS URL — the callback JWT `jku`. */
    private readonly jku: string
  ) {}

  execute = async (
    requestContext: RequestContext,
    eventBus: ExecutionEventBus
  ): Promise<void> => {
    const pushConfig =
      requestContext.request.configuration?.taskPushNotificationConfig;
    // Defensive: the Worker validates url + token before the executor runs, and
    // must keep doing so — a throw here is turned into a `failed` Task by the
    // request handler, not into the JSON-RPC error the caller needs to see.
    if (!pushConfig?.url || !pushConfig.token) {
      throw new Error("taskPushNotificationConfig url and token are required");
    }

    const text = textOf(requestContext.userMessage);
    const messageId = requestContext.userMessage.messageId;
    const contextId = requestContext.contextId;

    // `identity.key` is guaranteed non-null: the Worker rejects a keyless identity
    // (400) before constructing this executor.
    const stub = getAgent(this.identity);

    // Record (or reuse) the submitted Task, then start the durable workflow. Both
    // are idempotent, so a dispatch retry heals a crash between the two.
    const accepted = await stub.beginTask({
      messageId,
      taskId: requestContext.taskId,
      contextId
    });
    // Widened in one explicit step: DO-stub returns come back through
    // Cloudflare's RPC type mapping, and letting that mapped type flow into a
    // generic SDK call site instead exceeds TypeScript's instantiation depth on
    // the v1.0 (proto-generated) model.
    const task: Task = accepted;

    await this.startWorkflow(messageId, {
      taskId: accepted.id,
      text,
      identity: this.identity,
      contextId,
      pushUrl: pushConfig.url,
      pushToken: pushConfig.token,
      jku: this.jku
    });

    // The accept ack: a `submitted` Task, not a Message. Returned synchronously.
    eventBus.publish(AgentEvent.task(task));
    eventBus.finished();
  };

  /** Start the turn workflow; swallow the "instance already exists" retry race. */
  private async startWorkflow(
    messageId: string,
    params: NotifyTaskParams
  ): Promise<void> {
    try {
      await env.NOTIFY_WORKFLOW.create({
        id: workflowIdForMessage(messageId),
        params
      });
    } catch (err) {
      if (err instanceof Error && /exist/i.test(err.message)) return;
      throw err;
    }
  }

  /**
   * `CancelTask`: best-effort mark the task canceled in the DO and publish the
   * canceled Task. The in-flight workflow's `notify` step skips a canceled task.
   */
  cancelTask = async (
    taskId: string,
    eventBus: ExecutionEventBus
  ): Promise<void> => {
    const task = await getAgent(this.identity).cancelTask(taskId);
    if (task) eventBus.publish(AgentEvent.task(task));
    eventBus.finished();
  };
}
