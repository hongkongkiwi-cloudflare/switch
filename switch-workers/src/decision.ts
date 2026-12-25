// Decision routing: when a room's routing mode is `auto_route` and a message
// names no agent, a Workers AI model picks which teammate answers. This is
// the server's own decision backend (`backend: "server_default"`); bringing
// an external decision endpoint is refused, disclosed, not faked.

export interface DecisionCandidate {
  id: string;
  name: string;
  description: string;
}

/** Ask the model which candidate should take the message; null = nobody. */
export async function decideAgent(
  ai: Ai,
  model: string,
  candidates: DecisionCandidate[],
  text: string,
): Promise<{ agentId: string | null; error: string | null }> {
  if (candidates.length === 0) return { agentId: null, error: null };
  const roster = candidates
    .map((c) => `- ${c.name}: ${c.description || "(no description)"}`)
    .join("\n");
  const prompt =
    "You route messages in a shared room. Pick the ONE teammate best suited to handle " +
    "the message, or NOBODY if none fits.\n\n" +
    `Teammates:\n${roster}\n\n` +
    'Answer with exactly one teammate\'s name, or the word NOBODY. No other words.';
  try {
    const result = (await ai.run(model, {
      messages: [
        { role: "system", content: prompt },
        { role: "user", content: text.slice(0, 4000) },
      ],
    })) as { response?: string };
    const answer = (result.response ?? "").trim();
    if (!answer) return { agentId: null, error: "decision model returned nothing" };
    if (/^nobody$/i.test(answer)) return { agentId: null, error: null };
    const match = candidates.find((c) => answer.toLowerCase().includes(c.name.toLowerCase()));
    if (!match) return { agentId: null, error: `decision model answered unreadably: ${answer.slice(0, 60)}` };
    return { agentId: match.id, error: null };
  } catch (error) {
    return { agentId: null, error: error instanceof Error ? error.message : String(error) };
  }
}
