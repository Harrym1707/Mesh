/**
 * The control: a request with nothing in it to save. MESH must not make this
 * cost more, and must not change the answer.
 */
import type { TaskDefinition } from "../types.js";

export const LEAN_ANSWER = "Canberra";

export const leanControl: TaskDefinition = {
  id: "lean-control",
  workload: "already lean",
  description: "A one-line question with a tiny system prompt and no tools.",
  setup: () => { /* no files */ },
  steps: [{
    prompt: "What is the capital city of Australia? Reply with the city name only.",
    system: { mode: "replace", text: "You answer in as few words as possible." },
    tools: "none",
    maxTurns: 1,
    session: "fresh",
    thinking: "off",
  }],
  grade: ({ replies }) => {
    const reply = replies[0] ?? "";
    const pass = /\bcanberra\b/i.test(reply);
    return { pass, detail: pass ? "answered Canberra" : `expected Canberra, got: ${reply.slice(0, 80)}` };
  },
};
