import {
  A2A_PROTOCOL_VERSION,
  A2A_VERSION_HEADER,
  Role,
  SendMessageRequest,
  type TaskPushNotificationConfig
} from "@a2a-js/sdk";

/**
 * Builders for the A2A **v1.0 wire form** used by the Worker-level specs.
 *
 * Requests are built as typed protobuf messages and encoded with the generated
 * `toJSON`, so the bodies under test are byte-identical to what an SDK client
 * puts on the wire — including the renamed methods (`SendMessage`, not
 * `message/send`), the `configuration.taskPushNotificationConfig` nesting, and
 * the `A2A-Version` header the server validates against the card.
 */

/** The version header every v1.0 SDK client sends; absent means `0.3` server-side. */
export const A2A_VERSION_HEADERS = {
  [A2A_VERSION_HEADER]: A2A_PROTOCOL_VERSION
};

/** A push config with the fields the gateway always sets. */
export function pushConfig(
  overrides: Partial<TaskPushNotificationConfig> = {}
): TaskPushNotificationConfig {
  return {
    tenant: "",
    id: "",
    taskId: "",
    url: "https://gateway.test/a2a/notifications",
    token: "push-token-abc",
    authentication: undefined,
    ...overrides
  };
}

/** A JSON-RPC envelope around already-encoded params. */
export function rpc(method: string, params: unknown) {
  return { jsonrpc: "2.0", id: "1", method, params };
}

/** A `SendMessage` body carrying `text`, with or without a push config. */
export function sendBody(
  text: string,
  opts: {
    method?: string;
    push?: TaskPushNotificationConfig | null;
    messageId?: string;
    contextId?: string;
  } = {}
) {
  const { method = "SendMessage", push = pushConfig() } = opts;
  const request: SendMessageRequest = {
    tenant: "",
    message: {
      messageId: opts.messageId ?? "msg-test-1",
      role: Role.ROLE_USER,
      parts: [
        {
          content: { $case: "text", value: text },
          metadata: undefined,
          filename: "",
          mediaType: "text/plain"
        }
      ],
      contextId: opts.contextId ?? "ctx-1",
      taskId: "",
      metadata: undefined,
      extensions: [],
      referenceTaskIds: []
    },
    configuration: {
      acceptedOutputModes: ["text/plain"],
      taskPushNotificationConfig: push ?? undefined,
      historyLength: undefined,
      // The gateway never blocks on generation; it wants the accept ack.
      returnImmediately: true
    },
    metadata: undefined
  };
  return rpc(method, SendMessageRequest.toJSON(request));
}

/** A `CancelTask` body for `taskId`. */
export function cancelBody(taskId: string) {
  return rpc("CancelTask", { id: taskId });
}
