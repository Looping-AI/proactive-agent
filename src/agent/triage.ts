import { generateText, Output } from "ai";
import type { LanguageModel } from "ai";
import { z } from "zod";
import type { SessionMessage } from "agents/experimental/memory/session";
import { TRIAGE_HISTORY_MESSAGES, TRIAGE_MESSAGE_MAX_CHARS } from "@/config";
import { parseTurn, sessionText } from "./history";

/**
 * Pre-turn triage: decide whether an inbound message deserves a reply *before*
 * the tool loop runs.
 *
 * The agent sees every message in its channels, and most are not for it. Left to
 * the main loop, that judgement is made by a model that is simultaneously trying
 * to be helpful, with memory, history and half a dozen tools in view — and
 * staying quiet there means suppressing its default (emit text) *and* correctly
 * selecting `no_reply` from among those tools. It degrades exactly there, and it
 * degrades invisibly: failing to call a tool looks identical to deciding not to.
 *
 * Triage moves the decision somewhere it cannot be skipped. A structured-output
 * call has no "just answer instead" escape hatch — the schema must be filled — so
 * the question is always actually asked. The prompt-building is split from the
 * model call so it unit-tests without an LLM, mirroring
 * {@link file://./tools.ts}.
 */

/**
 * The classifier's output. The booleans are **not** metadata for the caller —
 * only `should_reply` is ever read (see {@link shouldReply}). They exist to shape
 * the generation itself: constrained decoding fills properties in schema order,
 * so declaring them ahead of `should_reply` forces the model to commit to the
 * sub-judgements that determine the answer — *who is this for*, and *do I have
 * something worth adding* — before it can name a verdict. Reordering these
 * fields, or dropping one, changes what the model reasons about; it is not
 * cosmetic.
 *
 * `reason` comes last, after the verdict, on purpose: generated afterwards it
 * justifies the decision rather than steering it, so a logged reason can never
 * contradict the `should_reply` it explains. That is what makes it worth reading
 * when a misclassification needs debugging.
 */
export const triageSchema = z.object({
  for_other_people: z
    .boolean()
    .describe(
      "Is this message aimed at other people in the channel rather than at you?"
    ),
  for_another_agent: z
    .boolean()
    .describe("Is this message aimed at a different bot or agent, not at you?"),
  can_contribute: z
    .boolean()
    .describe(
      "Is there something this conversation clearly needs right now that you can add?"
    ),
  should_reply: z
    .boolean()
    .describe("Given all of the above, should you reply at all?"),
  reason: z.string().describe("One short sentence justifying the verdict.")
});

export type TriageVerdict = z.infer<typeof triageSchema>;

/**
 * The classifier's instructions. Aimed squarely at the failure this exists to
 * fix: the agent joins a conversation legitimately, then keeps answering
 * afterwards as unrelated messages go by. Every rule here is about *audience* and
 * *value* — the hard, per-message calls — rather than about obeying instructions,
 * which was never the part that broke.
 */
const TRIAGE_RULES = [
  "You are the assistant in a shared Slack channel, and you see every message — including the many that are not for you.",
  "Decide one thing only: should you reply to the LAST message?",
  "",
  "Rules:",
  "- People talking to each other, chatter, and acknowledgements need no reply from you. In a busy channel this is the common case.",
  "- Having replied recently does not entitle you to reply now. Judge the last message on its own audience; being part of the conversation a moment ago is not a licence to answer whatever follows.",
  "- Being mentioned is not the same as being addressed. People discuss you in the third person without wanting you to speak.",
  "- Reply when you are directly asked something, addressed by name or @mention, or when the previous message was your own and this one answers or follows up on it.",
  "- `can_contribute` is a high bar: something the conversation clearly needs, not merely something true you could say. Restating, agreeing, praising, or acknowledging is not contributing.",
  "- These rules apply in every language, including when the channel is not in English.",
  "- When you are genuinely unsure, reply. A wrong silence is invisible to the person who needed you; a wrong reply is only noise."
].join("\n");

/** Trim a message body to the triage char cap, marking it when cut. */
function truncate(text: string): string {
  const flat = text.trim();
  return flat.length > TRIAGE_MESSAGE_MAX_CHARS
    ? `${flat.slice(0, TRIAGE_MESSAGE_MAX_CHARS)}…`
    : flat;
}

/**
 * Render one stored message as a transcript line. User turns carry the gateway's
 * `<turn from="…">` provenance, so the speaker's name is surfaced rather than a
 * flat "user" — without it the classifier cannot tell one participant from
 * another, which is most of what it has to reason about. Assistant turns are
 * labelled "you" so "the previous message was your own" is legible.
 */
function transcriptLine(message: SessionMessage): string {
  const text = sessionText(message);
  if (message.role === "assistant") return `you: ${truncate(text)}`;
  const turn = parseTurn(text);
  const speaker = turn ? turn.from : "someone";
  return `${speaker}: ${truncate(turn ? turn.body : text)}`;
}

/**
 * Build the classifier prompt from the tail of the conversation. A bare message
 * is frequently unclassifiable — "yes", "thanks", "and the second one?" only
 * resolve against what came before — and the drift being fixed is *only* visible
 * in context, where the classifier can see the agent has been talking and that
 * the speaker has since turned to someone else.
 *
 * Exported for its own tests: it is pure, so the prompt can be asserted without
 * an LLM.
 */
export function buildTriagePrompt(history: SessionMessage[]): string {
  const recent = history
    .filter((m) => m.role === "user" || m.role === "assistant")
    .slice(-TRIAGE_HISTORY_MESSAGES);
  const transcript = recent.map(transcriptLine).join("\n");
  return [
    TRIAGE_RULES,
    "",
    "Recent messages, oldest first. The last line is the message you are judging:",
    transcript
  ].join("\n");
}

/**
 * Classify whether the agent should reply to the newest message in `history`.
 *
 * **Fails open.** Every error is caught here and answered `true`, because the two
 * mistakes are not symmetric: a wrong reply is noise the user can see and ignore,
 * while a wrong silence is invisible — the person who needed the agent simply
 * never hears back and has no way to tell that anything happened. A triage
 * outage must therefore degrade to the previous behaviour (let the loop decide),
 * never to a silent agent. Catching here is also what keeps the failure out of
 * `runTurn`'s outer catch, which would otherwise report a broken turn.
 *
 * Only `should_reply` is read; the other fields exist to steer the generation
 * (see {@link triageSchema}) and are logged, not re-derived in code.
 */
export async function shouldReply(
  model: LanguageModel,
  history: SessionMessage[]
): Promise<boolean> {
  try {
    // `generateText` + `Output.object` rather than `generateObject`, which is
    // deprecated in AI SDK 7. Same effect: the provider is sent a json_schema
    // response format, so the model cannot answer with anything but the schema.
    const { output } = await generateText({
      model,
      output: Output.object({ schema: triageSchema }),
      prompt: buildTriagePrompt(history),
      // Consistent with the rest of the runtime: we handle failure ourselves
      // (here, by failing open), so SDK backoff would only delay the turn.
      maxRetries: 0
    });
    // Log the whole verdict, not just the outcome. The booleans are the reasoning
    // — a correct verdict reached through wrong booleans means the decomposition
    // is not carrying the decision, and will drift again on untested cases.
    console.debug("[agent-triage] verdict", output);
    return output.should_reply;
  } catch (err) {
    console.warn("[agent-triage] classify failed, replying by default", {
      error: String(err)
    });
    return true;
  }
}
