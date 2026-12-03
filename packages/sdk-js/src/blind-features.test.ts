import { describe, expect, it } from "vitest";
import { blindToolId, extractBlindFeatures } from "./blind-features.js";

const KEY = "deployment-secret-key-never-leaves-the-enclave";

const SECRET = "PATIENT JANE DOE DIAGNOSED WITH acute lymphoblastic leukaemia on 2026-03-14";
const DUP = "You are a careful clinical assistant. Cite sources. Escalate anything risky.";

function clinicalRequest() {
  return {
    model: "claude-sonnet-5-5",
    system: DUP,
    tools: [{ name: "lookup_record", description: "Look up a patient record.", input_schema: { type: "object" } }],
    messages: [
      { role: "user", content: SECRET },
      { role: "assistant", content: DUP },
      { role: "user", content: `${SECRET} — summarise the treatment plan.` },
    ],
  };
}

describe("blind feature extraction", () => {
  it("NEVER lets prompt content into the features (the whole point)", () => {
    const features = extractBlindFeatures(clinicalRequest(), { hmacKey: KEY });
    const serialised = JSON.stringify(features);
    // No fragment of the sensitive prompt may appear anywhere in what we keep.
    expect(serialised).not.toContain("JANE DOE");
    expect(serialised).not.toContain("leukaemia");
    expect(serialised).not.toContain("treatment plan");
    expect(serialised).not.toContain("careful clinical assistant");
    // Not even a distinctive long token should survive.
    expect(serialised.toLowerCase()).not.toContain("lymphoblastic");
  });

  it("still learns the STRUCTURE needed to calibrate levers", () => {
    const features = extractBlindFeatures(clinicalRequest(), { hmacKey: KEY });
    expect(features.provider).toBe("anthropic");
    expect(features.model).toBe("claude-sonnet-5-5");
    expect(features.messageCount).toBe(3);
    expect(features.toolCount).toBe(1);
    expect(features.inputTokensApprox).toBeGreaterThan(0);
    expect(features.toolSchemaTokensApprox).toBeGreaterThan(0);
    // The user role appears twice, assistant + system once each.
    expect(features.roleTokensApprox.user).toBeGreaterThan(0);
    expect(features.roleTokensApprox.assistant).toBeGreaterThan(0);
    expect(features.roleTokensApprox.system).toBeGreaterThan(0);
  });

  it("detects duplication/reuse from keyed hashes without seeing the text", () => {
    const features = extractBlindFeatures(clinicalRequest(), { hmacKey: KEY });
    // The system line is repeated as an assistant turn: identical text -> identical
    // keyed hash -> a measurable duplicate fraction, learned with zero content.
    expect(features.duplicateBlockFraction).toBeGreaterThan(0);
    const counts = new Map<string, number>();
    for (const h of features.blockHashes) counts.set(h, (counts.get(h) ?? 0) + 1);
    expect(Math.max(...counts.values())).toBeGreaterThanOrEqual(2);
  });

  it("is keyed: the SAME prompt under a DIFFERENT key yields different hashes (unguessable)", () => {
    const a = extractBlindFeatures(clinicalRequest(), { hmacKey: KEY });
    const b = extractBlindFeatures(clinicalRequest(), { hmacKey: "a-different-deployment-key" });
    // Same structure...
    expect(a.messageCount).toBe(b.messageCount);
    // ...but no hash matches across keys, so a hash cannot be guess-and-checked
    // against candidate strings by anyone who lacks the key.
    expect(a.stablePrefixHash).not.toBe(b.stablePrefixHash);
    expect(a.blockHashes.some((h) => b.blockHashes.includes(h))).toBe(false);
  });

  it("is deterministic under the same key, so cross-turn reuse is detectable", () => {
    const first = extractBlindFeatures(clinicalRequest(), { hmacKey: KEY });
    const second = extractBlindFeatures(clinicalRequest(), { hmacKey: KEY });
    expect(first.stablePrefixHash).toBe(second.stablePrefixHash);
  });

  it("requires a key — it will not run blind-less", () => {
    expect(() => extractBlindFeatures(clinicalRequest(), { hmacKey: "" })).toThrow(/hmacKey/);
  });

  it("records each tool as a keyed hash with its size and whether the history calls it, never its name", () => {
    const request = {
      model: "claude-haiku-4-5",
      tools: [
        { name: "run_shell", description: "Run a command. Never force a push. ".repeat(20), input_schema: { type: "object", properties: { command: { type: "string", description: "The command." } } } },
        { name: "schedule_wakeup", description: "Wake later.", input_schema: { type: "object" } },
      ],
      messages: [
        { role: "user", content: "Fix the test." },
        { role: "assistant", content: [{ type: "text", text: "Looking." }, { type: "tool_use", id: "t1", name: "run_shell", input: { command: "npm test" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "1 failing" }] },
      ],
    };
    const features = extractBlindFeatures(request, { hmacKey: KEY });
    expect(features.tools).toHaveLength(2);
    const [shell, wake] = features.tools!;
    expect(shell).toMatchObject({ id: blindToolId("run_shell", KEY), called: true });
    expect(wake).toMatchObject({ id: blindToolId("schedule_wakeup", KEY), called: false });
    expect(shell!.descriptionTokensApprox).toBeGreaterThan(wake!.descriptionTokensApprox);
    expect(shell!.tokensApprox).toBeGreaterThan(shell!.descriptionTokensApprox);
    const serialised = JSON.stringify(features);
    expect(serialised).not.toContain("run_shell");
    expect(serialised).not.toContain("schedule_wakeup");
    expect(serialised).not.toContain("force a push");
    // The same name under another deployment's key is a different id: not guessable without the key.
    expect(blindToolId("run_shell", "another-key")).not.toBe(shell!.id);
  });

  it("reads calls in the OpenAI shapes too, and leaves the field out when no tools are sent", () => {
    const chat = extractBlindFeatures({
      model: "gpt-5",
      tools: [{ type: "function", function: { name: "lookup", description: "Look something up." } }, { type: "function", function: { name: "refund", description: "Refund." } }],
      messages: [
        { role: "user", content: "Where is my order?" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "shipped" },
      ],
    }, { hmacKey: KEY });
    expect(chat.tools!.map((tool) => tool.called)).toEqual([true, false]);
    const responses = extractBlindFeatures({
      model: "gpt-5",
      tools: [{ type: "function", name: "lookup", description: "Look something up." }],
      input: [{ role: "user", content: "Where is my order?" }, { type: "function_call", call_id: "c1", name: "lookup", arguments: "{}" }, { type: "function_call_output", call_id: "c1", output: "shipped" }],
    }, { hmacKey: KEY });
    expect(responses.tools).toEqual([expect.objectContaining({ id: blindToolId("lookup", KEY), called: true })]);
    expect(extractBlindFeatures({ model: "gpt-5", messages: [{ role: "user", content: "Hello" }] }, { hmacKey: KEY }).tools).toBeUndefined();
  });
});
