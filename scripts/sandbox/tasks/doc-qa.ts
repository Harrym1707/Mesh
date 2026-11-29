/**
 * Questions over one long document. The document (about 30,000 tokens) goes in
 * the first turn; each further question resumes the same session, so the
 * document is re-sent as history every time, as a document Q&A app sends it.
 *
 * The document is a depot handbook: one section a depot, every section the
 * same shape with different figures. The questions ask for figures from four
 * of them, so the other sections are distractors of exactly the right kind.
 */
import { random, type Random } from "../fixtures.js";
import type { Step, TaskDefinition } from "../types.js";

const SEED = 9051;

/** How big a document is, and which sections the questions are about. */
export type DocShape = { depots: number; targetChars: number; asked: [number, number, number, number]; questions: number };
/** About 30,000 tokens; questions about sections early, middle, middle and late. */
export const FULL: DocShape = { depots: 64, targetChars: 120_000, asked: [5, 22, 41, 60], questions: 4 };
/**
 * About 6,000 tokens: just over the smallest prefix the default model will
 * cache (4,096 tokens), with two questions. For checking cache behaviour
 * without spending a 30,000-token write.
 */
export const SMALL: DocShape = { depots: 12, targetChars: 24_000, asked: [2, 9, 5, 11], questions: 2 };

const NAME_HEADS = ["Hal", "Bren", "Cor", "Dun", "Esk", "Farn", "Glen", "Holm", "Ing", "Kel", "Lang", "Mar", "Nor", "Orm", "Pen", "Rath", "Sel", "Thorn", "Ul", "Wex"];
const NAME_TAILS = ["den", "wick", "ford", "by", "mouth", "stead", "ham", "ley", "thorpe", "gate", "combe", "more", "field", "holt", "bridge", "well"];
const SURNAMES = ["Abara", "Brennan", "Castell", "Dvorak", "Eklund", "Farrow", "Galvez", "Hadley", "Iwata", "Jessop", "Kovac", "Lindqvist", "Moreau", "Nakata", "Okafor", "Pryce"];
const GIVEN = ["Ada", "Bram", "Carys", "Deven", "Elin", "Faisal", "Greta", "Hugo", "Imani", "Joss", "Kiri", "Leon", "Maeve", "Nico", "Orla", "Petra"];
const FILLER = [
  "Vehicles returning after the evening shift are fuelled before they are parked, never the following morning.",
  "Visitors sign in at the gatehouse and are escorted at all times beyond the yellow line.",
  "Pallets are stacked no more than three high in the outer bays and two high beside the charging points.",
  "The duty supervisor walks the perimeter at the start of each shift and records the walk in the site log.",
  "Spill kits are checked on the first working day of the month and restocked the same day if anything is missing.",
  "Forklift keys are held in the supervisor's office and signed out against the operator's licence number.",
  "Deliveries that arrive outside the booked window wait in the holding lane until a bay is free.",
  "Any alarm that sounds for longer than a minute is treated as real until the supervisor says otherwise.",
  "Cold-chain goods are moved first on arrival and are never left on the apron for more than ten minutes.",
  "Damaged stock is photographed, tagged and moved to the quarantine cage before the end of the shift.",
  "Drivers report tyre and light defects on the handheld before they leave the vehicle.",
  "The canteen and the rest room are out of bounds to anyone still wearing yard boots.",
];

export type Depot = {
  name: string;
  generatorKva: number;
  manager: string;
  bays: number;
  openedYear: number;
  gateCode: string;
};

function depots(r: Random, count: number): Depot[] {
  const names = new Set<string>();
  while (names.size < count) names.add(`${r.pick(NAME_HEADS)}${r.pick(NAME_TAILS)}`);
  return [...names].map((name) => ({
    name,
    generatorKva: r.int(120, 890),
    manager: `${r.pick(GIVEN)} ${r.pick(SURNAMES)}`,
    bays: r.int(6, 48),
    openedYear: r.int(1971, 2019),
    gateCode: `${r.code(2)}-${r.int(100, 999)}`,
  }));
}

function section(depot: Depot, index: number, r: Random, fillerSentences: number): string {
  const filler = Array.from({ length: fillerSentences }, () => r.pick(FILLER)).join(" ");
  return [
    `## ${index + 1}. ${depot.name} depot`,
    "",
    `The ${depot.name} depot opened in ${depot.openedYear} and has ${depot.bays} loading bays. ` +
      `Its site manager is ${depot.manager}. ` +
      `The backup generator at the ${depot.name} depot is rated at ${depot.generatorKva} kVA and is test-run every second Tuesday. ` +
      `The out-of-hours gate reference for ${depot.name} is ${depot.gateCode}.`,
    "",
    filler,
    "",
  ].join("\n");
}

export type DocFixture = { document: string; questions: Array<{ ask: string; answer: string }> };

export function docFixture(seed = SEED, shape: DocShape = FULL): DocFixture {
  const r = random(seed);
  const all = depots(r, shape.depots);
  const intro = "# Regional depot handbook\n\nOne section for each depot. Figures are per depot and differ from one to the next.\n\n";
  // Size the filler so the whole document lands near the target.
  const bare = all.reduce((sum, depot, index) => sum + section(depot, index, random(1), 0).length, intro.length);
  const averageFiller = FILLER.reduce((sum, line) => sum + line.length + 1, 0) / FILLER.length;
  const fillerSentences = Math.max(1, Math.round((shape.targetChars - bare) / shape.depots / averageFiller));
  const document = intro + all.map((depot, index) => section(depot, index, r, fillerSentences)).join("\n");
  // Four depots spread through the document.
  const [a, b, c, d] = shape.asked.map((index) => all[index]!) as [Depot, Depot, Depot, Depot];
  return {
    document,
    questions: [
      { ask: `What is the rating, in kVA, of the backup generator at the ${a.name} depot?`, answer: String(a.generatorKva) },
      { ask: `Who is the site manager of the ${b.name} depot?`, answer: b.manager },
      { ask: `How many loading bays does the ${c.name} depot have?`, answer: String(c.bays) },
      { ask: `What is the out-of-hours gate reference for ${d.name}?`, answer: d.gateCode },
    ].slice(0, shape.questions),
  };
}

const SYSTEM =
  "You answer questions about the document the user provides. Use only the document. " +
  "Reply in one short sentence and quote names, figures and references exactly as the document writes them.";

function stepsFor(fixture: DocFixture): Step[] {
  return fixture.questions.map((question, index) => ({
    prompt: index === 0
      ? `Here is the document.\n\n<document>\n${fixture.document}\n</document>\n\nQuestion: ${question.ask}`
      : `Question: ${question.ask}`,
    system: { mode: "replace", text: SYSTEM },
    tools: "none",
    maxTurns: 1,
    session: index === 0 ? "fresh" : "resume",
    thinking: "off",
  }));
}

/** A figure must stand alone: "41" is not found inside "412". */
export function containsAnswer(reply: string, answer: string): boolean {
  const escaped = answer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9])${escaped}($|[^A-Za-z0-9])`, "i").test(reply);
}

function docTask(id: string, workload: string, description: string, shape: DocShape): TaskDefinition {
  const fixture = docFixture(SEED, shape);
  return {
    id,
    workload,
    description,
    setup: () => { /* the document travels in the prompt */ },
    steps: stepsFor(fixture),
    grade: ({ replies }) => {
      const wrong = fixture.questions
        .map((question, index) => ({ index, ok: containsAnswer(replies[index] ?? "", question.answer), answer: question.answer }))
        .filter((result) => !result.ok);
      return wrong.length === 0
        ? { pass: true, detail: `all ${fixture.questions.length} planted answers found` }
        : { pass: false, detail: `question ${wrong.map((w) => `${w.index + 1} (expected ${w.answer})`).join(", ")} not answered` };
    },
  };
}

export const docQa = docTask(
  "doc-qa", "document Q&A",
  "Four questions, one session, over a 30,000-token handbook with the answers planted among look-alikes.", FULL,
);

/** Weight zero in the registry: never drawn, run only when named. A cheap probe of cache behaviour. */
export const docQaSmall = docTask(
  "doc-qa-small", "document Q&A (small probe)",
  "Two questions, one session, over a 6,000-token handbook: the smallest document the default model caches.", SMALL,
);
