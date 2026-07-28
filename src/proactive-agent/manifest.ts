import type { AgentCapabilities, AgentSkill } from "@a2a-js/sdk";

/**
 * The descriptive half of this agent's AgentCard — everything that is a property
 * of the agent itself rather than of where it is deployed. {@link file://../a2a/card.ts}
 * adds the deployment-dependent half (endpoint, security schemes, signature).
 *
 * Fields are spelled out in full (empty arrays included) because the v1.0 types
 * are protobuf-generated: their "unset" form is the proto default, not an
 * omitted key.
 */
interface AgentManifest {
  name: string;
  description: string;
  version: string;
  capabilities: AgentCapabilities;
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: AgentSkill[];
}

export const manifest: AgentManifest = {
  name: "Proactive Agent",
  description:
    "Reference remote and proactive A2A agent for looping-gateway. Verifies the gateway " +
    "identity JWT, then answers the caller via a Workers-AI tool loop with a " +
    "durable per-caller memory (one continuous, self-compacting conversation).",
  version: "1.0.0",
  capabilities: {
    streaming: false,
    pushNotifications: true,
    extendedAgentCard: false,
    extensions: []
  },
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  skills: [
    {
      id: "chat",
      name: "Chat",
      description:
        "Chat with the caller using a Workers-AI model, calling tools when useful.",
      tags: ["chat", "assistant"],
      examples: [],
      inputModes: [],
      outputModes: [],
      securityRequirements: []
    },
    {
      id: "browse",
      name: "Browse the web",
      description:
        "Read and scrape live web pages — render a page as Markdown, extract structured data, or list its links.",
      tags: ["web", "browser"],
      examples: [],
      inputModes: [],
      outputModes: [],
      securityRequirements: []
    }
  ]
};
