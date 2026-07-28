import { describe, it, expect } from "vitest";
import {
  A2A_PROTOCOL_VERSION,
  AgentCard,
  verifyAgentCardSignature
} from "@a2a-js/sdk";
import { decodeProtectedHeader } from "jose";
import {
  buildBaseCard,
  parsePrivateJwk,
  publicCardJwks,
  signCard,
  A2A_RPC_PATH
} from "@/a2a/card";
import { TEST_AGENT_PRIVATE_JWK } from "../fixtures";

const ORIGIN = "https://agent.example.com";
const JKU = `${ORIGIN}/.well-known/jwks.json`;

const CARD_CFG = { privateJwk: TEST_AGENT_PRIVATE_JWK, jku: JKU };

/** The public half of the agent's signing key, as a JWKS lookup would return it. */
function agentPublicJwk() {
  const { d: _d, ...pub } = TEST_AGENT_PRIVATE_JWK;
  void _d;
  return pub;
}

describe("parsePrivateJwk", () => {
  it("returns the parsed JWK when kid is present", () => {
    const result = parsePrivateJwk(JSON.stringify(TEST_AGENT_PRIVATE_JWK));
    expect(result.kid).toBe(TEST_AGENT_PRIVATE_JWK.kid);
    expect(result.kty).toBe(TEST_AGENT_PRIVATE_JWK.kty);
  });

  it("throws when kid is missing", () => {
    const { kid: _kid, ...jwkWithoutKid } = TEST_AGENT_PRIVATE_JWK;
    void _kid;
    expect(() => parsePrivateJwk(JSON.stringify(jwkWithoutKid))).toThrow(
      "A2A_SIGNING_KEY must include a `kid`"
    );
  });

  it("throws on invalid JSON", () => {
    expect(() => parsePrivateJwk("not-json")).toThrow();
  });
});

describe("buildBaseCard", () => {
  it("advertises one JSONRPC interface at origin + A2A_RPC_PATH", () => {
    const [iface] = buildBaseCard(ORIGIN).supportedInterfaces;
    expect(iface.url).toBe(`${ORIGIN}${A2A_RPC_PATH}`);
    expect(iface.protocolBinding).toBe("JSONRPC");
  });

  it("pins the interface to the real protocol version (what A2A-Version is checked against)", () => {
    const [iface] = buildBaseCard(ORIGIN).supportedInterfaces;
    expect(iface.protocolVersion).toBe(A2A_PROTOCOL_VERSION);
  });

  it("disables streaming and advertises push notifications (async accept + notify)", () => {
    const card = buildBaseCard(ORIGIN);
    expect(card.capabilities?.streaming).toBe(false);
    expect(card.capabilities?.pushNotifications).toBe(true);
  });

  it("includes required A2A fields", () => {
    const card = buildBaseCard(ORIGIN);
    expect(card.name).toBeTruthy();
    expect(card.skills.length).toBeGreaterThan(0);
  });

  it("round-trips through the generated codec (it is a valid v1.0 card)", () => {
    const card = buildBaseCard(ORIGIN);
    expect(AgentCard.fromJSON(AgentCard.toJSON(card))).toEqual(card);
  });
});

describe("publicCardJwks", () => {
  it("strips the private key parameter d", () => {
    expect(publicCardJwks(TEST_AGENT_PRIVATE_JWK).keys[0]).not.toHaveProperty(
      "d"
    );
  });

  it("preserves kid, kty, crv, and x", () => {
    const key = publicCardJwks(TEST_AGENT_PRIVATE_JWK).keys[0];
    expect(key.kid).toBe(TEST_AGENT_PRIVATE_JWK.kid);
    expect(key.kty).toBe("OKP");
    expect(key.crv).toBe("Ed25519");
    expect(key.x).toBe(TEST_AGENT_PRIVATE_JWK.x);
  });

  it("adds use sig and alg EdDSA", () => {
    const key = publicCardJwks(TEST_AGENT_PRIVATE_JWK).keys[0];
    expect(key.use).toBe("sig");
    expect(key.alg).toBe("EdDSA");
  });
});

describe("signCard", () => {
  it("returns a card with a signatures array", async () => {
    const signed = await signCard(buildBaseCard(ORIGIN), CARD_CFG);
    const signatures = signed.signatures as { protected: string }[];
    expect(signatures).toHaveLength(1);
    expect(signatures[0]).toHaveProperty("protected");
    expect(signatures[0]).toHaveProperty("signature");
  });

  it("pins alg, kid, typ and jku in the protected header (the verifier requires the first three)", async () => {
    const signed = await signCard(buildBaseCard(ORIGIN), CARD_CFG);
    const [signature] = signed.signatures as { protected: string }[];
    expect(decodeProtectedHeader(signature)).toMatchObject({
      alg: "EdDSA",
      kid: TEST_AGENT_PRIVATE_JWK.kid,
      typ: "JOSE",
      jku: JKU
    });
  });

  it("serves the protobuf-JSON encoding, not the in-memory proto object", async () => {
    const signed = await signCard(buildBaseCard(ORIGIN), CARD_CFG);
    // The wire form omits proto defaults; `$case` tags never appear on it.
    expect(JSON.stringify(signed)).not.toContain("$case");
    expect(signed.supportedInterfaces).toEqual([
      {
        url: `${ORIGIN}${A2A_RPC_PATH}`,
        protocolBinding: "JSONRPC",
        protocolVersion: A2A_PROTOCOL_VERSION
      }
    ]);
  });

  it("is a fixed point under repeated decoding, so any verifier canonicalizes the same bytes", async () => {
    // `verifyAgentCardSignature` runs `fromJSON` over whatever it is handed, so
    // a verifier that already decoded the fetched card decodes it twice. That
    // is only lossless while the card carries no protobuf oneof — see
    // `buildBaseCard`. This guards the property the signature depends on.
    const { signatures: _signatures, ...served } = await signCard(
      buildBaseCard(ORIGIN),
      CARD_CFG
    );
    void _signatures;
    const once = AgentCard.toJSON(AgentCard.fromJSON(served));
    const twice = AgentCard.toJSON(
      AgentCard.fromJSON(AgentCard.fromJSON(served))
    );
    expect(once).toEqual(served);
    expect(twice).toEqual(served);
  });

  it("verifies with the SDK verifier — the exact check looping-gateway runs at registration", async () => {
    const signed = await signCard(buildBaseCard(ORIGIN), CARD_CFG);

    const seen: { kid?: string; jku?: string } = {};
    const verify = verifyAgentCardSignature(async (kid, jku) => {
      Object.assign(seen, { kid, jku });
      return agentPublicJwk();
    });

    // The gateway parses the fetched document through `AgentCard.fromJSON`
    // before verifying, so verify against exactly that.
    await expect(verify(AgentCard.fromJSON(signed))).resolves.toBeUndefined();
    // The identity it pins is this key's kid + jku.
    expect(seen).toEqual({ kid: TEST_AGENT_PRIVATE_JWK.kid, jku: JKU });
  });

  it("fails verification when the served card was tampered with", async () => {
    const signed = await signCard(buildBaseCard(ORIGIN), CARD_CFG);
    const verify = verifyAgentCardSignature(async () => agentPublicJwk());

    const tampered = AgentCard.fromJSON({ ...signed, name: "Impostor" });
    await expect(verify(tampered)).rejects.toThrow();
  });
});
