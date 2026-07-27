import type { JWK } from "jose";
import {
  A2A_PROTOCOL_VERSION,
  AgentCard,
  generateAgentCardSignature
} from "@a2a-js/sdk";
import { manifest } from "@/proactive-agent/manifest";

/** JWS algorithm for the card signature — must match the gateway (`EdDSA`). */
const ALG = "EdDSA";

/** The JSON-RPC path this agent answers on (the card's only interface). */
export const A2A_RPC_PATH = "/a2a";

/**
 * An AgentCard in its **protobuf-JSON** encoding — the form that is served at
 * the well-known path and the exact document a signature is computed over.
 * Distinct from the in-memory `AgentCard`: the wire form omits proto defaults
 * and renders oneofs (`securitySchemes`, `Part.content`) as a single key rather
 * than a `$case` tag.
 */
export type WireAgentCard = Record<string, unknown>;

export interface CardSigningConfig {
  /** Ed25519 private JWK (with `kid`) that signs the card. */
  privateJwk: JWK & { kid: string };
  /** Public URL serving this agent's JWKS — embedded as the JWS `jku`. */
  jku: string;
}

/**
 * Build the (unsigned) AgentCard. `streaming:false` (we don't stream);
 * `pushNotifications:true` — replies are delivered asynchronously to the gateway
 * webhook (see the manifest and `src/a2a/notify.ts`).
 *
 * v1.0 replaced the card's flat `url` / `preferredTransport` / `protocolVersion`
 * fields with an ordered `supportedInterfaces` list, where each entry pins its
 * own protocol binding *and* protocol version. That per-interface
 * `protocolVersion` is what a client's transport factory matches on and what
 * this Worker validates the `A2A-Version` request header against, so it must be
 * the real protocol version rather than the agent's own version string.
 *
 * **No `securitySchemes`.** The gateway's Bearer-JWT scheme would be worth
 * advertising, but `SecurityScheme` is the card's only protobuf *oneof*, and
 * `SecurityScheme.fromJSON` reads only the wire spelling of a oneof
 * (`{ httpAuthSecurityScheme: … }`), not the decoded `$case` form. The SDK's
 * `verifyAgentCardSignature` runs `fromJSON` over whatever object it is handed,
 * so a verifier that decoded the fetched card first — looping-gateway's
 * `card-verify.ts` does — silently drops the schemes before canonicalizing and
 * can never match any signature we produce. Omitting them makes the served
 * document a fixed point under repeated decoding, so the signature covers all
 * of it no matter how many times a verifier normalizes. Restore this once
 * `fromJSON` is idempotent (or the gateway verifies against the raw document),
 * and add a fixed-point assertion to `card.spec.ts` alongside it.
 */
export function buildBaseCard(origin: string): AgentCard {
  return {
    ...manifest,
    supportedInterfaces: [
      {
        url: `${origin}${A2A_RPC_PATH}`,
        protocolBinding: "JSONRPC",
        protocolVersion: A2A_PROTOCOL_VERSION,
        tenant: ""
      }
    ],
    provider: undefined,
    documentationUrl: undefined,
    iconUrl: undefined,
    securitySchemes: {},
    securityRequirements: [],
    signatures: []
  };
}

/**
 * Sign the card with a detached-payload EdDSA flattened JWS, returning the
 * signed **wire** card to serve. v1.0 standardized this (A2A spec §8.4), so the
 * canonicalization and JWS construction are the SDK's rather than a local
 * scheme: a JCS (RFC 8785) canonicalization of the card with `signatures`
 * removed, under a protected header carrying `alg`, `kid` and `typ` (all three
 * are required — the SDK verifier rejects a signature missing any of them).
 *
 * The card is normalized to its wire form *before* signing because that is what
 * the verifier canonicalizes: `verifyAgentCardSignature` re-encodes whatever
 * document it fetched through `AgentCard.toJSON(AgentCard.fromJSON(card))`.
 * Signing the in-memory proto object instead would canonicalize `$case` tags and
 * proto defaults that never appear on the wire, and every signature would fail.
 *
 * The gateway strips the `signatures` array, recomputes the canonical payload,
 * and verifies — pinning this key's `kid`+`jku` on first registration
 * (Trust-On-First-Use).
 */
export async function signCard(
  card: AgentCard,
  cfg: CardSigningConfig
): Promise<WireAgentCard> {
  const sign = generateAgentCardSignature(cfg.privateJwk, {
    alg: ALG,
    kid: cfg.privateJwk.kid,
    typ: "JOSE",
    jku: cfg.jku
  });
  const signed = await sign(wireCard(card));
  return signed as unknown as WireAgentCard;
}

/**
 * The card's protobuf-JSON encoding. Typed back as `AgentCard` for the SDK
 * signer, which is generic over "the document to canonicalize" rather than over
 * the in-memory shape specifically.
 *
 * Encode-only — never `toJSON(fromJSON(card))`. `fromJSON` reads the *wire*
 * spelling of a oneof (`securitySchemes.x.httpAuthSecurityScheme`), so running
 * it over an in-memory card silently drops every `$case`-tagged field. The
 * verifier's round trip is the mirror image and stable: it decodes the document
 * it fetched and re-encodes it to exactly this.
 */
export function wireCard(card: AgentCard): AgentCard {
  return AgentCard.toJSON(card) as AgentCard;
}

/**
 * Parse and validate the `A2A_SIGNING_KEY` env var into the private JWK used to
 * sign the card. Throws if the JWK is missing its `kid` (required for the JWS
 * protected header and gateway key-pinning).
 */
export function parsePrivateJwk(raw: string): CardSigningConfig["privateJwk"] {
  const jwk = JSON.parse(raw) as { kid?: string };
  if (!jwk.kid) throw new Error("A2A_SIGNING_KEY must include a `kid`");
  return jwk as CardSigningConfig["privateJwk"];
}

/** Public card-signing JWKS (served at the `jku`): the private JWK minus `d`. */
export function publicCardJwks(privateJwk: JWK & { kid: string }): {
  keys: JWK[];
} {
  const { d: _d, ...pub } = privateJwk;
  void _d;
  return { keys: [{ ...pub, use: "sig", alg: ALG }] };
}
