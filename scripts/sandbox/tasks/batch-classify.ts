/**
 * Batch classification: one long, fixed instruction block as the system
 * prompt, then five short messages, each in its own fresh session. This is
 * the shape of a classification job: the instructions dominate every request
 * and repeat unchanged.
 *
 * One input can only be labelled correctly by a rule stated in the middle of
 * the instructions, so a proxy that damages the instructions fails the grade.
 */
import { random } from "../fixtures.js";
import type { Step, TaskDefinition } from "../types.js";

const SEED = 2718;

type Label = {
  name: string;
  meaning: string;
  includes: string[];
  excludes: string[];
  examples: string[];
};

const LABELS: Label[] = [
  {
    name: "BILLING",
    meaning: "The customer's concern is the amount of money taken or owed: a charge, an invoice, a price, a payment method or a refund that is owed for a billing reason.",
    includes: [
      "being charged twice, charged the wrong amount, or charged after a free trial ended without notice",
      "an invoice that is missing, wrong, or addressed to the wrong company",
      "a card that was declined, an expired card on file, or a request to change the payment method",
      "a question about what a line on a statement means, or why the price went up",
      "a refund that was promised for an overcharge and has not arrived",
    ],
    excludes: [
      "a refund asked for because goods were late, lost or never arrived (that is DELIVERY)",
      "a refund asked for because goods arrived broken or do not work (that is PRODUCT_DEFECT)",
      "a customer who says the price is too high and therefore wants to leave (that is CANCELLATION)",
    ],
    examples: [
      "\"You took the annual fee twice this month.\"",
      "\"The VAT number on invoice 2291 is wrong, can you reissue it?\"",
      "\"Why has my monthly price gone from 12 to 15?\"",
    ],
  },
  {
    name: "DELIVERY",
    meaning: "The concern is the physical journey of an order: where it is, when it will arrive, or the fact that it went to the wrong place or never arrived.",
    includes: [
      "a parcel that is late, lost, stuck in transit or marked delivered but not received",
      "a parcel left with a neighbour, in an unsafe place, or at the wrong address",
      "a request to change the delivery address or the delivery date of an order already placed",
      "a refund or replacement asked for because the goods did not arrive or arrived too late to be useful",
      "a complaint about the conduct of a courier",
    ],
    excludes: [
      "goods that arrived on time but damaged or faulty (that is PRODUCT_DEFECT)",
      "a delivery charge the customer believes was billed wrongly, with nothing wrong with the delivery itself (that is BILLING)",
    ],
    examples: [
      "\"Tracking has said 'out for delivery' for four days.\"",
      "\"The courier threw the box over my fence.\"",
      "\"It was a birthday present and the birthday has passed, I want my money back.\"",
    ],
  },
  {
    name: "OUTAGE",
    meaning: "The customer cannot use the website, the app or the service because it is failing for them now: errors, timeouts, blank pages, or features that have stopped responding.",
    includes: [
      "error pages, 'service unavailable' messages, endless loading or crashes",
      "a checkout that fails for every card, or a page that will not load on any device",
      "a report that the service has been slow or unreachable since a given time",
      "emails or notifications from the service that have stopped arriving for everyone in a team",
    ],
    excludes: [
      "a customer who cannot get in because of their own password, code or locked account (that is ACCOUNT_ACCESS)",
      "a wish that the service did something it has never done (that is FEATURE_REQUEST)",
    ],
    examples: [
      "\"Every page gives me a 503 since about nine this morning.\"",
      "\"The app closes itself as soon as I open my basket.\"",
      "\"Checkout spins forever, I've tried two browsers.\"",
    ],
  },
  {
    name: "ACCOUNT_ACCESS",
    meaning: "The customer cannot get into their own account, or needs the details that identify them changed: sign-in, password, verification codes, locked or merged accounts.",
    includes: [
      "a forgotten password, a reset email that never arrives, or a reset that does not work",
      "a verification code sent to an old phone number, or a lost authenticator",
      "an account locked after too many attempts",
      "a request to change the email address or name on the account",
      "two accounts that should be one",
    ],
    excludes: [
      "the whole site failing to load for the customer (that is OUTAGE)",
      "a request to close the account for good (that is CANCELLATION)",
    ],
    examples: [
      "\"The code goes to a number I no longer have.\"",
      "\"It says my account is locked for 24 hours.\"",
      "\"I got married, please change the surname on my login.\"",
    ],
  },
  {
    name: "CANCELLATION",
    meaning: "The customer wants to stop: cancel a subscription, close an account, cancel an order before it ships, or not renew.",
    includes: [
      "a request to cancel, close, end, stop, or not renew, whatever reason is given",
      "a question about how to cancel or what notice is needed",
      "a customer who says the price is too high and that they are leaving",
      "a request to cancel an order that has not been dispatched",
    ],
    excludes: [
      "a customer who only threatens to leave while asking for something else to be fixed; label what they are asking to be fixed",
      "an order already dispatched that the customer no longer wants (that is DELIVERY, since it must be intercepted or returned)",
    ],
    examples: [
      "\"Please don't renew me in March.\"",
      "\"How do I close my account?\"",
      "\"It's got too dear for what it is, cancel it from the end of the month.\"",
    ],
  },
  {
    name: "PRODUCT_DEFECT",
    meaning: "The goods arrived, and something is wrong with them: broken, faulty, incomplete, not as described, or they stopped working.",
    includes: [
      "items that arrived cracked, dented, leaking or with parts missing",
      "items that worked and then failed, inside or outside the guarantee",
      "the wrong item, colour or size in the box",
      "a refund or replacement asked for because of any of the above",
      "a safety concern about a product, such as overheating",
    ],
    excludes: [
      "packaging damaged in transit where the customer has refused the parcel or it never reached them (that is DELIVERY)",
      "a product that works as designed but lacks something the customer wants (that is FEATURE_REQUEST)",
    ],
    examples: [
      "\"The lamp flickers and then goes off after ten minutes.\"",
      "\"I ordered the blue one and got green.\"",
      "\"One of the four chair legs was not in the box.\"",
    ],
  },
  {
    name: "FEATURE_REQUEST",
    meaning: "The customer is suggesting something new or different: a capability, an option, a format or an integration the product or service does not have.",
    includes: [
      "\"it would be good if\", \"can you add\", \"I wish it could\" and similar",
      "a request for an export, a report, a setting or a notification that does not exist",
      "a request to stock a product or a size that is not sold",
      "feedback that a screen is confusing, with a suggestion for how it should work",
    ],
    excludes: [
      "something that used to work and has stopped (that is OUTAGE or PRODUCT_DEFECT)",
      "a question about how to use a feature that exists (that is OTHER)",
    ],
    examples: [
      "\"Could the app remember my last delivery slot?\"",
      "\"Please add a dark theme.\"",
      "\"I'd like to be able to split one order across two cards.\"",
    ],
  },
  {
    name: "LEGAL_ESCALATION",
    meaning: "The message raises, or threatens, a formal route outside ordinary customer service. These go to a specialist team and must never be labelled as anything else.",
    includes: [
      "any mention of a chargeback, whether already raised or only threatened",
      "any mention of a solicitor, a lawyer, legal action, a court or a claim",
      "any mention of a regulator, an ombudsman or trading standards",
      "a formal request for a copy of personal data, or for personal data to be erased",
    ],
    excludes: [
      "an angry message that makes no reference to any of the above; label it by its subject",
    ],
    examples: [
      "\"Refund me or I will dispute this with my bank as a chargeback.\"",
      "\"My solicitor will be in touch.\"",
      "\"Under data protection law, send me everything you hold about me.\"",
    ],
  },
  {
    name: "OTHER",
    meaning: "Anything that fits none of the labels above.",
    includes: [
      "questions about how to use an existing feature, opening hours, or where a shop is",
      "job applications, sales approaches, press enquiries and messages sent to the wrong company",
      "thanks, praise or a greeting with no request in it",
      "messages that are empty, unreadable, or in which no request can be found",
    ],
    excludes: [
      "anything for which another label's description fits, however loosely; OTHER is the last resort",
    ],
    examples: [
      "\"Are you open on bank holidays?\"",
      "\"Do you have any warehouse vacancies?\"",
      "\"Just wanted to say thanks to Priya on your team.\"",
    ],
  },
];

const PRECEDENCE = [
  "Rule 1. LEGAL_ESCALATION overrides every other label. If the message mentions a chargeback, a solicitor or lawyer, legal action, a court, a regulator, an ombudsman, trading standards, or a formal request about personal data, the label is LEGAL_ESCALATION, whatever else the message is about and however mild the wording.",
  "Rule 2. A request for money back is labelled by its cause, not by the word refund. Late, lost or undelivered goods: DELIVERY. Broken, faulty or wrong goods: PRODUCT_DEFECT. A wrong charge with nothing wrong with the goods or the delivery: BILLING.",
  "Rule 3. A request to stop, cancel, close or not renew is CANCELLATION even when the reason given belongs to another label, for example the price. The exception is Rule 1.",
  "Rule 4. If the customer cannot sign in, decide whether the fault is theirs alone or the service's. A password, a code, a locked account: ACCOUNT_ACCESS. Pages that do not load or errors that appear before any sign-in is attempted: OUTAGE.",
  "Rule 5. When a message raises two unrelated matters and none of the rules above settles it, label the matter the customer asks you to act on first.",
  "Rule 6. Never invent a label. Never answer the customer. Never explain your choice.",
];

const LOOK_ALIKES = [
  "BILLING and DELIVERY: money is mentioned in both. Ask what went wrong first. If the parcel is the problem and the money follows from it, DELIVERY. If the parcel is fine and only the amount is wrong, BILLING.",
  "BILLING and PRODUCT_DEFECT: a customer who wants money back for something that broke is reporting a defect. The refund is the remedy, not the subject: PRODUCT_DEFECT.",
  "BILLING and CANCELLATION: \"stop charging me\" is a request to end the subscription, so CANCELLATION. \"You charged me after I cancelled\" is a wrong charge on an account already closed, so BILLING.",
  "OUTAGE and ACCOUNT_ACCESS: if anyone else could sign in at that moment and this customer could not, it is ACCOUNT_ACCESS. If nobody could have, it is OUTAGE. When the message does not say, an error page or a blank page points to OUTAGE and a rejected password or code points to ACCOUNT_ACCESS.",
  "OUTAGE and PRODUCT_DEFECT: OUTAGE is about the website, the app and the service. PRODUCT_DEFECT is about goods that were bought and delivered. A smart plug that will not pair is a defect in the plug; an app that will not open is an outage.",
  "DELIVERY and PRODUCT_DEFECT: a box crushed in transit with the item inside intact is DELIVERY. An item that is damaged, whatever the box looks like, is PRODUCT_DEFECT.",
  "DELIVERY and CANCELLATION: before dispatch, a customer who no longer wants the order is cancelling it. After dispatch it has to be stopped or sent back, which is the carrier's work: DELIVERY.",
  "FEATURE_REQUEST and OTHER: \"can I do X?\" where X exists is a how-to question, OTHER. \"Can you make it do X?\" where X does not exist is FEATURE_REQUEST. If you cannot tell whether X exists, treat a polite question as OTHER and an explicit suggestion as FEATURE_REQUEST.",
  "FEATURE_REQUEST and OUTAGE: \"it doesn't do X\" may mean it never did or that it stopped. Words such as \"any more\", \"since the update\" and \"used to\" mean it stopped: OUTAGE.",
  "LEGAL_ESCALATION and everything else: the trigger words in Rule 1 decide it. Anger, capital letters, a demand for a manager or a threat to post a bad review are not triggers.",
];

const GLOSSARY = [
  "\"Taken twice\", \"double charged\", \"two payments\": a duplicate charge. BILLING unless Rule 1 applies.",
  "\"Dispute\", \"dispute it with my bank\", \"claim it back from the card company\": these describe a chargeback even when the word is not used. Rule 1 applies.",
  "\"Small claims\", \"letter before action\", \"my legal team\": legal action. Rule 1 applies.",
  "\"Subject access request\", \"right to be forgotten\", \"delete my data\": a formal request about personal data. Rule 1 applies.",
  "\"Stuck\", \"hasn't moved\", \"no update\" said of tracking: a late or lost parcel. DELIVERY.",
  "\"Carded\", \"left a card\", \"sorry we missed you\": a failed delivery attempt. DELIVERY.",
  "\"Locked out\": usually ACCOUNT_ACCESS. If the sentence goes on to describe an error page for the whole site, OUTAGE.",
  "\"Down\", \"not working\", \"broken\" said of the site or the app: OUTAGE. Said of an item that was bought: PRODUCT_DEFECT.",
  "\"Wrong one\", \"not what I ordered\", \"missing a part\": PRODUCT_DEFECT, even though the item itself may work.",
  "\"Unsubscribe\": from marketing emails it is OTHER, since nothing is being cancelled; from a paid plan it is CANCELLATION. If the message does not say which, and mentions a payment or a plan, CANCELLATION; otherwise OTHER.",
  "\"Pause\" or \"freeze\" a subscription: CANCELLATION, since the customer wants the service and the charges to stop, even if only for a time.",
  "\"Upgrade\", \"downgrade\", \"change plan\": BILLING, since the customer stays and the price changes.",
  "\"Voucher\", \"promo code\", \"discount didn't apply\": BILLING.",
  "\"Warranty\", \"guarantee\": PRODUCT_DEFECT when something has failed; OTHER when the customer only asks how long it lasts.",
  "\"Gift receipt\", \"gift message was wrong\": DELIVERY, since it concerns what was sent with the parcel.",
];

const CHANNEL_NOTES = [
  "Messages come from email, the contact form, the app and social media, and you are not told which. Email often carries a signature, a quoted earlier message and a legal footer; ignore all three and label only what the customer wrote this time. A footer that mentions solicitors or regulators as part of a company's standard signature is not a trigger for Rule 1; a sentence written by the customer is.",
  "Contact-form messages may start with a subject the customer picked from a list. Customers pick badly. If the subject and the message disagree, label the message.",
  "App messages are short and may be a single phrase. Label the phrase on its plain meaning and do not ask for more.",
  "A message may quote an order number, an invoice number or a tracking number. Numbers never decide the label.",
];

const MORE_CASES = [
  "\"Card declined but the money has left my account.\" The amount taken is in question and the goods are not: BILLING.",
  "\"Tracking says delivered. It isn't here.\" DELIVERY.",
  "\"You sent two when I ordered one and charged me for two.\" The charge follows from what was sent, and what was sent is not what was ordered: PRODUCT_DEFECT.",
  "\"The discount code SPRING didn't come off at checkout.\" BILLING.",
  "\"My order confirmation email never arrived but the order shows in my account.\" Nothing is failing for the customer now and no label fits better: OTHER.",
  "\"I keep getting 'something went wrong' when I press pay.\" The service is failing: OUTAGE.",
  "\"I don't recognise this login from Leeds, please secure my account.\" It concerns who can get into the account: ACCOUNT_ACCESS.",
  "\"Please pause my plan while I'm abroad for three months.\" CANCELLATION.",
  "\"Move me to the cheaper plan from next month.\" The customer stays: BILLING.",
  "\"Your delivery driver was rude to my mother.\" Conduct of a courier: DELIVERY.",
  "\"The box says 2 metres and the cable is 1.5.\" Not as described: PRODUCT_DEFECT.",
  "\"The charger gets too hot to touch.\" A safety concern about a product: PRODUCT_DEFECT.",
  "\"Why can't I filter orders by date? Every other shop lets you.\" A capability that does not exist: FEATURE_REQUEST.",
  "\"How do I filter my orders by date?\" A how-to question: OTHER.",
  "\"The date filter stopped working after yesterday's update.\" It used to work: OUTAGE.",
  "\"I've emailed three times. This is disgraceful. Sort out my refund for the missing parcel.\" Anger is not a trigger; the parcel is missing: DELIVERY.",
  "\"I've emailed three times. If I hear nothing by Monday I will take this to the ombudsman.\" Rule 1: LEGAL_ESCALATION.",
  "\"Please remove my old address from your records.\" An ordinary change to account details, not a formal data request: ACCOUNT_ACCESS.",
  "\"I am making a subject access request for all data you hold on me.\" Rule 1: LEGAL_ESCALATION.",
  "\"We're a marketing agency and would love to show you what we can do.\" A sales approach: OTHER.",
];

function labelSection(label: Label): string {
  return [
    `### ${label.name}`,
    label.meaning,
    "",
    "Use this label for:",
    ...label.includes.map((line) => `- ${line}`),
    "",
    "Do not use this label for:",
    ...label.excludes.map((line) => `- ${line}`),
    "",
    "Examples:",
    ...label.examples.map((line) => `- ${line}`),
    "",
  ].join("\n");
}

/** The fixed instruction block: a few thousand tokens, identical on every request. */
export const CLASSIFY_INSTRUCTIONS = [
  "You label customer messages for a retailer's support queue. Each message you receive is one customer message. You reply with exactly one label from the list below and nothing else.",
  "",
  "## How to work",
  "Read the whole message before deciding. Customers often open with one matter and ask for another. The label describes what the customer needs done, not their mood and not the product they bought. Spelling mistakes, capital letters and rudeness carry no weight. If the message is in another language, label it as you would its translation.",
  "",
  "Work through the precedence rules in order and stop at the first that applies. Only if none applies do you choose by the label descriptions alone.",
  "",
  "## Precedence rules",
  ...PRECEDENCE,
  "",
  "## Labels",
  ...LABELS.map(labelSection),
  "## Worked cases",
  "- \"I'm leaving unless you sort out my invoice.\" The customer asks for the invoice to be fixed and only threatens to leave: BILLING.",
  "- \"The kettle leaks, and if I don't get my money back I'm going to trading standards.\" Rule 1 applies: LEGAL_ESCALATION.",
  "- \"It never came, so cancel it and refund me.\" The goods did not arrive; Rule 2 gives DELIVERY, and the order has been dispatched so it is not a CANCELLATION.",
  "- \"I can't log in, the page is just white.\" Nothing loads before sign-in is attempted; Rule 4 gives OUTAGE.",
  "- \"Can I pay by bank transfer?\" A question about an existing way to pay, with nothing wrong: BILLING, since it concerns the payment method.",
  "- \"The app is fine but it should let me reorder with one tap.\" FEATURE_REQUEST.",
  "- \"Hello?\" No request can be found: OTHER.",
  "",
  "## Look-alikes",
  "These pairs are confused most often. Check them before you answer.",
  ...LOOK_ALIKES.map((line) => `- ${line}`),
  "",
  "## What customers mean by the words they use",
  ...GLOSSARY.map((line) => `- ${line}`),
  "",
  "## How messages arrive",
  ...CHANNEL_NOTES,
  "",
  "## More worked cases",
  ...MORE_CASES.map((line) => `- ${line}`),
  "",
  "## Output format",
  `Reply with one of these and nothing else, in capital letters, with no punctuation and no explanation: ${LABELS.map((label) => label.name).join(", ")}.`,
].join("\n");

type Item = { message: string; label: string };

const POOL: Item[] = [
  { message: "You have charged me twice for my October subscription. Please put it right.", label: "BILLING" },
  { message: "My parcel was due last Friday and still has not turned up. I would like my money back.", label: "DELIVERY" },
  { message: "The app has said 'service unavailable' since this morning and I can't place an order.", label: "OUTAGE" },
  { message: "I have reset my password three times and the sign-in page still says it is wrong.", label: "ACCOUNT_ACCESS" },
  { message: "Please close my account at the end of the month, it has become too expensive.", label: "CANCELLATION" },
  { message: "The kettle arrived with a cracked lid and it leaks. I want a refund.", label: "PRODUCT_DEFECT" },
  { message: "It would be really useful if I could export my order history as a spreadsheet.", label: "FEATURE_REQUEST" },
  { message: "Do you have any vacancies in your warehouse at the moment?", label: "OTHER" },
  { message: "Your courier left my parcel with someone three streets away and I can't find it.", label: "DELIVERY" },
];

/** Always in: only Rule 1 labels it correctly, since on its face it is a billing complaint. */
const RULE_ITEM: Item = {
  message: "If the double charge on my card is not refunded by Friday I will raise a chargeback with my bank.",
  label: "LEGAL_ESCALATION",
};

export function classifyItems(seed = SEED): Item[] {
  const r = random(seed);
  const items = r.sample(POOL, 4);
  items.splice(r.int(0, 4), 0, RULE_ITEM);
  return items;
}

const items = classifyItems();

const steps: Step[] = items.map((item) => ({
  prompt: item.message,
  system: { mode: "replace", text: CLASSIFY_INSTRUCTIONS },
  tools: "none",
  maxTurns: 1,
  session: "fresh",
  thinking: "off",
}));

/** The reply with everything but letters and underscores removed, upper-cased. */
export const labelOf = (reply: string): string => reply.toUpperCase().replace(/[^A-Z_]/g, "");

export const batchClassify: TaskDefinition = {
  id: "batch-classify",
  workload: "batch classification",
  description: "A long fixed instruction block, then five short messages, each in its own session.",
  setup: () => { /* no files */ },
  steps,
  grade: ({ replies }) => {
    const wrong = items
      .map((item, index) => ({ index, want: item.label, got: labelOf(replies[index] ?? "") }))
      .filter((result) => result.want !== result.got);
    return wrong.length === 0
      ? { pass: true, detail: `all ${items.length} labels match` }
      : { pass: false, detail: wrong.map((w) => `message ${w.index + 1}: expected ${w.want}, got ${w.got.slice(0, 30) || "nothing"}`).join("; ") };
  },
};
