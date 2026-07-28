import { AGENT_CARD_PATH, SendMessageRequest } from "@a2a-js/sdk";
import {
  DefaultRequestHandler,
  JsonRpcTransportHandler,
  validateVersion
} from "@a2a-js/sdk/server";
import { RequestMalformedError, toJsonRpcError } from "@a2a-js/sdk/errors";
import {
  buildBaseCard,
  parsePrivateJwk,
  publicCardJwks,
  signCard
} from "./a2a/card";
import { buildCallContext, extensionHeaders } from "./a2a/context";
import {
  GatewayAuthError,
  bearerToken,
  verifyGatewayToken,
  type GatewayIdentity
} from "./a2a/verify";
import { A2AExecutor } from "./a2a/executor";
import { DurableTaskStore } from "./a2a/task-store";

export { ProactiveAgent } from "./proactive-agent";
export { NotifyTaskWorkflow } from "./workflows/notify-task";

/**
 * Reference remote and proactive A2A agent for looping-gateway.
 *
 * The outer Worker owns the zero-trust, no-shared-secrets contract and runs the
 * one A2A JSON-RPC server, dispatching each verified call into the agent
 * Durable Object:
 *
 *  1. Publish the card-signing **public** JWKS at the card's `jku`.
 *  2. Serve a **signed** AgentCard at `…/.well-known/agent-card.json` so the
 *     gateway can verify+pin the agent's identity at registration ("G knows R").
 *  3. **Verify the gateway's identity JWT** on every JSON-RPC call against the
 *     gateway's public JWKS ("R knows G"), then run the A2A JSON-RPC server for
 *     this call. The {@link A2AExecutor} dispatches into the caller's
 *     {@link file://./proactive-agent/index.ts ProactiveAgent} DO — one instance per
 *     calling gateway-agent (keyed by the verified `identity.key`) — with a
 *     single native Cloudflare RPC call (no internal wire protocol); the DO
 *     holds that caller's durable Session and answers via the Workers-AI loop.
 *
 * No secret is ever shared between the gateway and this agent — trust flows
 * entirely on the domains and through asymmetric (Ed25519) signatures over public JWKS.
 */

/** Path serving this agent's card-signing public JWKS (the card's `jku`). */
const JWKS_PATH = "/.well-known/jwks.json";

/** The JSON-RPC method carrying a turn (v1.0 renamed v0.3's `message/send`). */
const SEND_MESSAGE_METHOD = "SendMessage";

function unauthorized(reason: string): Response {
  return new Response(`unauthorized: ${reason}`, {
    status: 401,
    headers: { "www-authenticate": 'Bearer error="invalid_token"' }
  });
}

/**
 * A JSON-RPC error envelope for a failure raised before the SDK handler ran,
 * echoing the request's `id` so a conformant client can correlate it. Errors are
 * transported at HTTP 200 per JSON-RPC 2.0, matching what the SDK handler
 * returns for the failures it maps itself.
 *
 * Takes an already-mapped `error` because the mapper has to match the error's
 * origin: `@a2a-js/sdk/errors` and `@a2a-js/sdk/server` are separately bundled
 * entry points that each carry their own copy of the error hierarchy, so a
 * mapper only recognizes errors its own bundle constructed — the other one
 * fails its `instanceof` check and flattens every semantic error to a generic
 * internal error. Each call site below picks accordingly.
 */
function jsonRpcErrorResponse(
  body: unknown,
  error: { code: number; message: string }
): Response {
  const id = (body as { id?: string | number | null } | null)?.id ?? null;
  return Response.json({ jsonrpc: "2.0", id, error });
}

/**
 * This agent is async-only: a `SendMessage` must carry a
 * `taskPushNotificationConfig` (webhook + token) so the reply can be delivered
 * out of band. Returns the reason a request fails that contract, or `undefined`
 * when it holds. (Other methods carry no config and are always fine.)
 *
 * Checked here, before the SDK handler, rather than in the executor: an executor
 * throw is turned into a `failed` Task, which a client reads as an accepted turn
 * that never calls back. A rejected send has to surface as a JSON-RPC error.
 */
function pushConfigError(rpcBody: {
  method?: string;
  params?: unknown;
}): string | undefined {
  if (rpcBody.method !== SEND_MESSAGE_METHOD) return undefined;

  // Decode through the generated codec rather than reading the raw body: the
  // wire form is protobuf-JSON, so this is what normalizes field naming and
  // oneof shapes into the typed request the SDK handler will also see.
  let params: SendMessageRequest;
  try {
    params = SendMessageRequest.fromJSON(rpcBody.params);
  } catch (err) {
    return `params are not a valid SendMessageRequest: ${(err as Error).message}`;
  }

  const pushConfig = params.configuration?.taskPushNotificationConfig;
  if (!pushConfig?.url) {
    return (
      "configuration.taskPushNotificationConfig.url is required: this agent " +
      "replies asynchronously via push notification (A2A §13.2)"
    );
  }
  if (!pushConfig.token) {
    return (
      "configuration.taskPushNotificationConfig.token is required: the gateway " +
      "uses it to correlate the callback to the pending task (A2A §13.2)"
    );
  }
  try {
    new URL(pushConfig.url);
  } catch {
    return `configuration.taskPushNotificationConfig.url is not a valid URL: ${pushConfig.url}`;
  }
  return undefined;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;
    const privateJwk = parsePrivateJwk(env.A2A_SIGNING_KEY);

    // (1) Card-signing public JWKS — resolves the card's `jku` for the gateway.
    if (request.method === "GET" && url.pathname === JWKS_PATH) {
      return Response.json(publicCardJwks(privateJwk), {
        headers: { "cache-control": "public, max-age=3600" }
      });
    }

    // (2) Signed AgentCard discovery. `signCard` returns the protobuf-JSON
    // encoding — the exact document the signature is computed over.
    if (request.method === "GET" && url.pathname.endsWith(AGENT_CARD_PATH)) {
      const card = await signCard(buildBaseCard(origin), {
        privateJwk,
        jku: `${origin}${JWKS_PATH}`
      });
      return Response.json(card);
    }

    // (3) A2A JSON-RPC — gateway-authenticated, dispatched into the caller's DO.
    if (request.method === "POST") {
      const token = bearerToken(request);
      if (!token) return unauthorized("missing gateway bearer token");

      let identity: GatewayIdentity;
      try {
        ({ identity } = await verifyGatewayToken(token, {
          allowedOrigins: JSON.parse(env.GATEWAY_ORIGINS) as string[],
          audience: origin
        }));
      } catch (err) {
        const message =
          err instanceof GatewayAuthError ? err.message : "verification failed";
        return unauthorized(message);
      }

      // The DO instance is keyed by the verified `identity.key`; without it the
      // executor cannot route the call — refuse rather than fall back to a
      // shared instance. Guaranteed non-null past this point.
      if (!identity.key) {
        return new Response("bad request: gateway identity missing key", {
          status: 400
        });
      }

      const body = await request.json<string | Record<string, unknown>>();
      // `typeof null === "object"`, so the null check is load-bearing: a body of
      // literal `null` is valid JSON and would otherwise make `rpcBody` null,
      // throwing on the property reads below instead of reaching the SDK
      // handler, which maps it to the same -32602 that `[]` or a string gets.
      const rpcBody = (
        typeof body === "object" && body !== null ? body : {}
      ) as {
        method?: string;
        params?: unknown;
      };
      const card = buildBaseCard(origin);
      const context = buildCallContext(request, identity);

      // v1.0 negotiates the protocol version per request via the `A2A-Version`
      // header, and the SDK leaves enforcement to the transport binding (its
      // Express handlers do it; this Worker is the equivalent seam). An absent
      // header is treated as `0.3` by the SDK, which our v1.0-only card does
      // not advertise — so a legacy caller is rejected here rather than
      // silently mis-served.
      try {
        validateVersion(context.requestedVersion, card, "JSONRPC");
      } catch (err) {
        // Thrown by the server bundle — map it with the server bundle's mapper.
        return jsonRpcErrorResponse(
          body,
          JsonRpcTransportHandler.mapToJSONRPCError(err)
        );
      }

      const contractError = pushConfigError(rpcBody);
      if (contractError) {
        // Constructed here from the errors bundle — map it with that bundle's.
        return jsonRpcErrorResponse(
          body,
          toJsonRpcError(new RequestMalformedError(contractError))
        );
      }

      const handler = new DefaultRequestHandler(
        card,
        new DurableTaskStore(identity),
        new A2AExecutor(identity, `${origin}${JWKS_PATH}`)
      );
      const rpc = new JsonRpcTransportHandler(handler);
      const result = await rpc.handle(body, context);

      // We don't advertise streaming; reject async generators outright.
      if (Symbol.asyncIterator in result) {
        return new Response("streaming not supported", { status: 501 });
      }
      return Response.json(result, { headers: extensionHeaders(context) });
    }

    return new Response("not found", { status: 404 });
  }
} satisfies ExportedHandler<Env>;
