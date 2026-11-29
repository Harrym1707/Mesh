/**
 * A support conversation of seven turns in one session. The customer gives
 * four facts in the first four turns; the last turn asks for a hand-over note
 * that needs all of them. A proxy that drops or damages earlier turns fails it.
 */
import { random } from "../fixtures.js";
import type { Step, TaskDefinition } from "../types.js";

const SEED = 4107;

export function supportFacts(seed = SEED): { account: string; router: string; errorCode: string; reference: string } {
  const r = random(seed);
  return {
    account: `NB-${r.int(10000, 99999)}`,
    router: `Vexa R${r.int(1000, 9999)}`,
    errorCode: `E-${r.int(1000, 9999)}`,
    reference: `FLT-${r.int(10, 99)}-${r.code(3)}`,
  };
}

const SYSTEM = [
  "You are the support assistant for Northwind Broadband, a home internet provider.",
  "Be brief and practical: two or three sentences a reply.",
  "You cannot look up accounts or book visits yourself; say so if asked, and offer to prepare a note for the engineering team.",
  "Never ask the customer to repeat something they have already told you.",
].join(" ");

export function supportTurns(seed = SEED): string[] {
  const facts = supportFacts(seed);
  return [
    `Hi, my broadband keeps dropping every evening. My account number is ${facts.account}.`,
    `The router is the one you sent me, a ${facts.router}. It is about two years old.`,
    `When it drops, the little screen on the router shows error ${facts.errorCode}.`,
    `I rang last week about this and was given the fault reference ${facts.reference}, but nobody called back.`,
    "Is there anything I can try myself tonight before an engineer gets involved?",
    "I tried restarting it twice already and it made no difference. Does the time of day tell you anything?",
    "Please write the hand-over note for the engineering team now. It must state my account number, " +
      "the router model, the error code on the router and last week's fault reference, each exactly as I gave them.",
  ];
}

const step = (prompt: string, index: number): Step => ({
  prompt,
  system: { mode: "replace", text: SYSTEM },
  tools: "none",
  maxTurns: 1,
  session: index === 0 ? "fresh" : "resume",
  thinking: "off",
});

export const supportChat: TaskDefinition = {
  id: "support-chat",
  workload: "multi-turn support chat",
  description: "Seven turns in one resumed session; the last needs four facts from the first four.",
  setup: () => { /* no files */ },
  steps: supportTurns().map(step),
  grade: ({ replies }) => {
    const final = (replies[replies.length - 1] ?? "").toLowerCase();
    const facts = supportFacts();
    const missing = Object.entries(facts).filter(([, value]) => !final.includes(value.toLowerCase())).map(([name]) => name);
    return missing.length === 0
      ? { pass: true, detail: "hand-over note has all four facts" }
      : { pass: false, detail: `hand-over note is missing: ${missing.join(", ")}` };
  },
};
