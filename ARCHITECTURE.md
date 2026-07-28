# Architecture

## The contract (both directions)

```mermaid
sequenceDiagram
    participant Admin
    participant Gateway
    participant Agent as Example Agent

    Note over Admin,Agent: Registration — "A knows B is really B"
    Admin->>Gateway: register agent (https endpoint)
    Gateway->>Agent: GET /.well-known/agent-card.json
    Agent-->>Gateway: signed AgentCard (signatures[])
    Gateway->>Agent: GET card.jku (/.well-known/jwks.json)
    Agent-->>Gateway: card-signing public JWKS
    Gateway->>Gateway: verify card JWS + PIN kid/jku (TOFU)

    Note over Admin,Agent: Each call — "B knows A is really A", then async accept + notify
    Gateway->>Agent: POST /a2a SendMessage (A2A-Version: 1.0, Bearer gateway JWT,<br/>configuration.taskPushNotificationConfig{url,token})
    Agent->>Gateway: GET /.well-known/jwks.json (gateway public JWKS)
    Gateway-->>Agent: gateway public JWKS
    Agent->>Agent: verify JWT (sig + iss + aud + exp)
    Agent->>Agent: record submitted Task (DO) + start NotifyTaskWorkflow
    Agent-->>Gateway: submitted Task (the accept — returns immediately)
    Note over Agent: workflow: converse() over the caller's Session (out of band)
    Agent->>Gateway: POST taskPushNotificationConfig.url (/a2a/notifications)<br/>x-a2a-notification-token + Bearer(card-key JWT), body = StreamResponse{task: terminal Task}<br/>(completed, or failed when the turn broke; no status.message when the agent declines to reply)
    Gateway->>Gateway: verify token row + callback JWT (pinned card key), post reply to Slack (marked when failed; nothing to post when it declined)
```

This agent therefore does three things:

1. **Serves a signed AgentCard** at `/.well-known/agent-card.json`. The card is
   signed with a detached-payload EdDSA flattened JWS over the SDK's **JCS
   (RFC 8785) canonicalization** of the card (see [Card signing](#card-signing)).
   The gateway verifies this and pins the signing key's `kid` + `jku` on first
   registration (Trust-On-First-Use).
2. **Publishes its card-signing public JWKS** at `/.well-known/jwks.json` (the
   card's `jku`), so the gateway can resolve the signing key.
3. **Verifies the gateway identity JWT** on every JSON-RPC call, resolving the
   gateway's public JWKS from the token's own `jku` header (RFC 7515 §4.1.2)
   and enforcing `iss`, `aud`, and `exp` against `GATEWAY_ORIGINS`.
   The verified caller identity is read from the namespaced
   `https://looping.ai/identity` claim and passed to the agent runtime.

> No secret is shared in either direction. The gateway proves it is the gateway
> with a signed JWT; this agent proves it is itself with a signed card. Each side
> only needs the other's **public** JWKS.

## Agent runtime (Durable Object + LLM tool loop)

Once the JWT is verified, [`src/index.ts`](src/index.ts) runs the A2A JSON-RPC
server for the call, and its [`A2AExecutor`](src/a2a/executor.ts) dispatches the
turn into the [`ProactiveAgent`](src/proactive-agent/index.ts) Durable Object with a
single native RPC call, passing the **verified** caller identity as a typed
argument — **one instance per calling gateway-agent**, keyed by the verified
`identity.key`. If the token carries no `key` the Worker refuses the call (400):
there is no shared/default instance to route to.

The DO is the agent runtime. It extends the Agents-SDK `Agent` (itself a genuine
`DurableObject` subclass), so the Worker reaches it with a single **native
Cloudflare RPC** call — `await stub.converse(text, identity)` — with no internal
HTTP or JSON-RPC layer: the DO is never exposed over the network, only reachable
from this Worker's own code. [`src/a2a/executor.ts`](src/a2a/executor.ts) is
the only A2A-protocol-aware piece on the Worker side: it records a `submitted`
Task in the caller's DO, starts the async delivery workflow, and publishes that
Task as the accept (see **Async task delivery** below). The DO backs a
**Session** with `this.sql`:

- **One continuous Session per caller** ([`src/agent/session.ts`](src/agent/session.ts)):
  a read-only `"soul"` identity block + a writable `"memory"` scratchpad the model
  self-edits (via the Session `set_context` tool), plus history. All of a caller's
  turns — across every channel/thread — accumulate into this single conversation.
  The agent is built to be a **long-lived, proactive** partner, not a stateless
  request/reply bot. Replies are already delivered asynchronously (see **Async
  task delivery** below); a future phase may go further and have the agent speak
  _first_ (proactive outreach) rather than only in response to a turn — `this.schedule`
  is the seam for that. It is already used for weekly data retention (see below).
- **Compaction** keeps the context lean: history is automatically compacted once
  it grows past `COMPACT_AFTER_TOKENS` (the Sessions `compactAfter` mechanism).
- **Episodic recall** ([`src/agent/recall.ts`](src/agent/recall.ts)): the raw
  messages each compaction displaces are embedded (Workers AI `@cf/baai/bge-m3`)
  and upserted into **Vectorize** via the Session's `onArchive` seam, namespaced
  per DO instance (the namespace is bound in code from the verified `identity.key`,
  never from model input). A `recall` tool then lets the model semantically search
  that archive for history that has scrolled out of the live context window. The
  tool is gated on "has compacted at least once", so it only appears once there is
  something to recall. Archival is best-effort — a Vectorize failure is swallowed so
  compaction still shortens history.
- **Model pair** ([`src/agent/model.ts`](src/agent/model.ts)): a primary + fallback
  Workers-AI model (via [`workers-ai-provider`](https://www.npmjs.com/package/workers-ai-provider)
  routed through an AI Gateway); also the compaction summarizer. Alongside them a
  third, much smaller model backs triage (below) — it has no fallback, because
  triage fails open. Model ids, gateway slug, and Session tuning are constants in
  [`src/config.ts`](src/config.ts).
- **Triage gate** ([`src/agent/triage.ts`](src/agent/triage.ts)): the agent sees every
  message in its channels and most are not for it, so `runTurn` classifies before it
  generates. A structured-output call (`generateText` + `Output.object`) over the last
  few messages answers one question — should this be replied to? — and a negative
  verdict ends the turn before the chat model is ever reached.

  It sits here rather than in the loop because the judgement is unreliable inside it:
  emitting text is the model's default, so staying quiet means suppressing that default
  _and_ correctly picking `no_reply` out of half a dozen tools, and when it fails it
  fails invisibly (not calling a tool is indistinguishable from deciding not to). A
  schema cannot be skipped, so the question always gets asked. The reasoning booleans
  are declared **before** `should_reply` on purpose: constrained decoding fills fields
  in order, so the model commits to who the message is for before it can name a
  verdict. `reason` comes last so it justifies rather than steers.

  Triage **fails open** — any error answers "reply". The two mistakes are not
  symmetric: a wrong reply is visible noise, a wrong silence is invisible to the person
  waiting on an answer. So an outage degrades to the pre-triage behaviour, never to a
  mute agent.

- **Turn loop** ([`src/agent/loop.ts`](src/agent/loop.ts)): `runTurn` appends the
  user turn to the Session, consults the triage gate, runs a bounded multi-step
  `generateText` loop (`stepCountIs(MAX_STEPS)`) over the Session history + soul +
  memory, persists the assistant reply, and returns a `TurnOutcome` — the final reply
  text, `no_reply`, or `failed`. Two independent routes reach `no_reply`, covering
  different moments: the gate declines up front on the message itself, and past it the
  agent can still call the `no_reply` tool to decline _late_ — having looked something
  up and concluded there is nothing worth adding. Either way the user turn is
  persisted and only the reply withheld, so the agent follows the channel whether or
  not it speaks. The late route is available only until it has streamed any content —
  a single turn-level `repliedAny` flag both offers/withdraws the tool and interprets
  the outcome, so once it has spoken it must finish with a reply.
  Primary→fallback on error; `runTurn` never throws. A **transient**
  (capacity/timeout) failure resolves to a friendly try-again reply — the turn
  genuinely ended by saying that — while an **unexpected** failure returns
  `failed`, which the workflow delivers as a `failed` Task. That split matters
  because A2A v1.0 carries no structured task-level error: the terminal state is
  the only signal the gateway has that a turn broke, and a `completed` Task
  holding an apology is indistinguishable from a real answer.
  [`ProactiveAgent.converse`](src/proactive-agent/index.ts) is the DO's one public
  RPC method — it wraps `runTurn` and returns the `TurnOutcome` whole. The
  workflow projects it onto a plain object literal inside its `generate` step,
  because it is the `step.do(...)` **return** that must be `Rpc.Serializable`, not
  what an RPC hands back inside one.
- **Soul + caller context** ([`src/agent/prompt.ts`](src/agent/prompt.ts)): the frozen
  `"soul"` feeds the Session soul block; the verified caller is appended per turn as
  a system suffix, and `NO_REPLY_GUIDANCE` is appended on every step until the agent
  has spoken. The prompt is aware of the gateway's `<turn>` provenance wrapper
  (parsed, never authored — see [`src/agent/history.ts`](src/agent/history.ts)).
- **Tools** ([`src/agent/tools.ts`](src/agent/tools.ts)): the `browser_*` web-reading
  tools (registered when a Browser Rendering binding is bound), the `recall`
  episodic-memory search (gated on the caller having compacted at least once), and
  an ungated `no_reply` tool the agent calls to end a turn without replying — all
  merged over the Session's own `set_context`. The dependency-bound tools close over
  the verified identity / instance namespace / binding so none can be spoofed from
  model input; `no_reply` gating ("only until the agent has spoken") lives in the
  loop. Real domain tools (with per-call authorization) come in a later phase.

## Async task delivery (accept + notify)

The gateway dispatches remote agents **asynchronously** (A2A push notifications,
spec §13.2): it never blocks on generation. A `SendMessage` carries a
`configuration.taskPushNotificationConfig` (`{ url, token }` — the gateway's
`/a2a/notifications` webhook + a per-task validation token) and
`returnImmediately: true`, the agent must **accept immediately** with a
`submitted`/`working` Task, and the reply is delivered later by POSTing the
terminal Task back to that webhook. A synchronous `Message` reply from a remote
agent is a protocol violation.

This agent implements that contract in three moving parts:

- **Accept (Worker).** [`src/index.ts`](src/index.ts) rejects a `SendMessage`
  without a `taskPushNotificationConfig` (JSON-RPC `-32602` — this agent is
  async-only), then the [`A2AExecutor`](src/a2a/executor.ts) records a `submitted`
  Task via the DO (`beginTask`, idempotent on the gateway's `messageId`), starts a
  [`NotifyTaskWorkflow`](src/workflows/notify-task.ts) whose instance id is derived
  from that `messageId`, and publishes the Task as the accept — all in well under
  the gateway's 30s accept timeout. Task state persists in the DO
  ([`src/a2a/task-store.ts`](src/a2a/task-store.ts) backs the a2a-js `TaskStore`),
  so `GetTask` / `ListTasks` work across the accept→callback gap. Rows are retained for 30 days;
  `ProactiveAgent.cleanupOldTasks` runs as a weekly cron (Sunday 01:00 UTC) via the
  Agents SDK `this.schedule` API, registered idempotently in `onStart`.
- **Generate + deliver (Workflow).**
  [`src/workflows/notify-task.ts`](src/workflows/notify-task.ts) is the durable
  controller. Its `step.do(...)` steps run `converse()` on the caller's DO
  (native RPC — a Workflow can't touch the DO's SQLite directly, so turn inputs
  ride as the workflow payload and task state is mutated only through DO RPC),
  then POST the terminal Task to the gateway webhook. The `TurnOutcome` picks one
  of three shapes: `completed` carrying the reply; `completed` with **no
  `status.message`** when the agent declined to reply (the callback still fires so
  the gateway's pending row resolves, it just has nothing to post); or `failed`
  carrying user-safe text when the turn broke. Steps are durable and retried; a future human-approval
  interrupt slots in as a `step.waitForEvent` between generation and delivery. Idempotency comes from the deterministic
  instance id (a dispatch retry never starts a second run) plus the gateway's
  single-use callback token, giving exactly-once effect.
- **Callback auth (`src/a2a/notify.ts`).** The callback is authenticated exactly
  like the AgentCard: a short-lived EdDSA JWT signed by `A2A_SIGNING_KEY` whose
  protected-header `kid`+`jku` **equal the card's** (the gateway pinned those at
  registration), with `aud` = the webhook URL. The body is the v1.0
  `StreamResponse` envelope (`{ task: … }`, content type `application/a2a+json`)
  built by the SDK's `V1PushNotificationSerializer` — v0.3 POSTed a bare `Task`.
  The completed Task carries the reply in `status.message`, where the gateway
  reads it. Still zero shared secrets — the gateway verifies against this
  agent's public JWKS.

## Card signing

A2A v1.0 standardized agent-card signing, so the canonicalization is no longer a
gateway-mirrored local scheme: it is the SDK's `canonicalizeAgentCard` — a JCS
(RFC 8785) canonicalization of the card's **protobuf-JSON encoding** with
`signatures` removed — under a flattened JWS whose protected header carries
`alg`, `kid`, `typ` and `jku`. [`src/a2a/card.ts`](src/a2a/card.ts) signs with the
SDK's `generateAgentCardSignature`; the gateway verifies with the matching
`verifyAgentCardSignature`. `test/a2a/card.spec.ts` runs that verifier against a
freshly signed card, so the contract is checked here rather than only in
integration.

Two things the signer must get right, both enforced by tests:

- **Sign the wire form, not the in-memory object.** The verifier canonicalizes
  the protobuf-JSON encoding, so `signCard` encodes with `AgentCard.toJSON`
  first. (Never `toJSON(fromJSON(card))` on an in-memory card — `fromJSON` reads
  the _wire_ spelling of a oneof and silently drops `$case`-tagged fields.)
- **The served card carries no `securitySchemes`.** `SecurityScheme` is the
  card's only protobuf oneof, and the SDK's verifier runs `fromJSON` over
  whatever object it is handed — so a verifier that decoded the fetched card
  first (looping-gateway's `card-verify.ts` does) decodes it twice and drops the
  schemes before canonicalizing, and no signature can ever match. Omitting them
  makes the served document a fixed point under repeated decoding, so the
  signature covers all of it regardless of how a verifier normalizes.

## Environment

| Variable          | Where   | Purpose                                                                                              |
| ----------------- | ------- | ---------------------------------------------------------------------------------------------------- |
| `A2A_SIGNING_KEY` | secret  | Ed25519 private JWK (with `kid`) that signs the AgentCard.                                           |
| `GATEWAY_ORIGINS` | secret  | JSON array of trusted gateway origins, e.g. `["https://gw.example.com"]`. Validates `jku` and `iss`. |
| `AI`              | binding | Workers AI binding (routed via AI Gateway) backing the LLM tool loop + recall embeddings.            |
| `ProactiveAgent`  | binding | Durable Object namespace — one instance per caller, holding the durable Session + task state.        |
| `VECTORIZE`       | binding | Vectorize index (`proactive-agent-recall`, 1024-dim/cosine) storing per-instance episodic recall.    |
| `NOTIFY_WORKFLOW` | binding | Cloudflare Workflow (`NotifyTaskWorkflow`) that generates a turn and delivers the push callback.     |

> The recall index is created out of band before deploy (it must match the
> embedding model's output):
> `wrangler vectorize create proactive-agent-recall --dimensions=1024 --metric=cosine`.
> Vectorize has no local-development mode, so `npm run dev` prints a warning and
> the test suite injects a fake index rather than binding a real one.

## Files

| File                                                                 | Role                                                                                                                                                    |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`src/index.ts`](src/index.ts)                                       | Worker entry: card / JWKS; verifies JWT, then runs the A2A JSON-RPC server dispatching into the caller's DO.                                            |
| [`src/a2a/card.ts`](src/a2a/card.ts)                                 | Build + sign the AgentCard; derive public JWKS; parse signing key.                                                                                      |
| [`src/a2a/verify.ts`](src/a2a/verify.ts)                             | Verify the gateway identity JWT.                                                                                                                        |
| [`src/proactive-agent/index.ts`](src/proactive-agent/index.ts)       | `ProactiveAgent` DO — owns the caller's Session (`converse()`) + durable async task state (`beginTask`, …).                                             |
| [`src/a2a/task.ts`](src/a2a/task.ts)                                 | `PlainTask` & co. — the SDK task types narrowed for the DO RPC boundary; `taskStateLabel`.                                                              |
| [`src/agent/session.ts`](src/agent/session.ts)                       | The continuous Session (soul + memory + compaction).                                                                                                    |
| [`src/a2a/executor.ts`](src/a2a/executor.ts)                         | `A2AExecutor` — accepts a turn (submitted Task) and starts the notify workflow.                                                                         |
| [`src/a2a/task-store.ts`](src/a2a/task-store.ts)                     | `DurableTaskStore` — DO-backed a2a-js `TaskStore` (durable task state across accept→callback).                                                          |
| [`src/a2a/notify.ts`](src/a2a/notify.ts)                             | Build the submitted/completed/failed Tasks (including the message-less no-reply-completion shape); sign + POST the gateway push-notification callback.  |
| [`src/workflows/notify-task.ts`](src/workflows/notify-task.ts)       | `NotifyTaskWorkflow` — durable controller: converse → complete → notify the gateway.                                                                    |
| [`src/agent/loop.ts`](src/agent/loop.ts)                             | `runTurn` — Session turn runner, returns a `TurnOutcome` (reply, no_reply, or failed); owns `no_reply` gating (primary → fallback, transient handling). |
| [`src/agent/triage.ts`](src/agent/triage.ts)                         | Pre-turn reply/silence classifier — structured-output verdict over the recent transcript, run before the chat model. Fails open.                        |
| [`src/agent/model.ts`](src/agent/model.ts)                           | Workers-AI primary/fallback/triage models (via AI Gateway).                                                                                             |
| [`src/agent/prompt.ts`](src/agent/prompt.ts)                         | Soul (identity + rules) + per-request caller context + `NO_REPLY_GUIDANCE` (until the agent has spoken).                                                |
| [`src/agent/tools.ts`](src/agent/tools.ts)                           | `browser_*`, the gated `recall` tool, and the ungated `no_reply` tool (pure handlers + AI-SDK wiring).                                                  |
| [`src/agent/recall.ts`](src/agent/recall.ts)                         | Episodic recall: embed + upsert compacted-away messages to Vectorize; semantic search.                                                                  |
| [`src/a2a/parts.ts`](src/a2a/parts.ts)                               | v1.0 part/message constructors + readers (`textPart`, `partsText`, `textOf`) — the one place touching the `@a2a-js/sdk` message shape.                  |
| [`src/a2a/context.ts`](src/a2a/context.ts)                           | `ServerCallContext` bridge for `fetch` (the v1.0 handler requires one) + the verified caller as its `User`.                                             |
| [`src/agent/history.ts`](src/agent/history.ts)                       | `<turn>` provenance parsing + Session-history message glue (no A2A types).                                                                              |
| [`src/config.ts`](src/config.ts)                                     | Model ids, AI Gateway slug, loop bound, Session/compaction tuning.                                                                                      |
| [`src/proactive-agent/manifest.ts`](src/proactive-agent/manifest.ts) | AgentCard identity + advertised skills.                                                                                                                 |
| [`scripts/generate-keys.mjs`](scripts/generate-keys.mjs)             | Ed25519 JWK keypair generator.                                                                                                                          |
