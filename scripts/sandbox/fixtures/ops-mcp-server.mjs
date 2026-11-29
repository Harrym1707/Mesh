#!/usr/bin/env node
/**
 * A stand-in for a company's operations MCP server, for the sandbox's
 * tool-heavy task. Dependency-free: newline-delimited JSON-RPC 2.0 on stdio.
 *
 *   node ops-mcp-server.mjs --data <ops-data.json> --log <tool-calls.jsonl> [--tag <text>]
 *
 * It offers about thirty tools with the long descriptions and schemas a real
 * server of this kind carries; a task needs two or three of them. It holds no
 * logic of its own: answers are looked up in the data file the task wrote, and
 * every call is appended to the log file for the grader to read.
 *
 * `--tag` puts a line of text into every tool description. The sandbox passes
 * a different one for each path and round, so the tool definitions (the very
 * front of what the provider caches) are never shared between paths.
 *
 *   node ops-mcp-server.mjs --list     print the tool definitions as JSON
 */
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argument = (name) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
};

const CONVENTIONS =
  "Identifiers are case-sensitive and must be passed exactly as another tool returned them: orders look like ORD-12345, " +
  "customers like CUS-12345, policies like RP-NAME, shipments like SHP-12345 and tickets like TKT-12345. " +
  "Money is always returned as a decimal string in pounds with two places, never as a number, and must be quoted to the customer unchanged. " +
  "A call that finds nothing returns an object with `found: false` rather than an error; an error means the request itself was malformed. " +
  "Do not call this tool speculatively: every call is logged against the agent's session and reviewed.";

const text = (description) => ({ type: "string", description });
const integer = (description, extra = {}) => ({ type: "integer", description, ...extra });
const choice = (description, values) => ({ type: "string", enum: values, description });
const flag = (description) => ({ type: "boolean", description });

const ORDER_ID = text("The order identifier, for example ORD-48213. Take it from the customer's message or from a previous tool result; never construct one.");
const CUSTOMER_ID = text("The customer identifier, for example CUS-20417, as returned by search_customers or lookup_order.");
const POLICY_ID = text("The policy identifier, for example RP-STANDARD, exactly as given in the `returns_policy_id` field of an order.");
const SHIPMENT_ID = text("The shipment identifier, for example SHP-77120, as returned by list_shipments or lookup_order.");
const TICKET_ID = text("The ticket identifier, for example TKT-30018.");
const PAGE = integer("Which page of results to return, starting at 1. Each page holds at most 25 records.", { minimum: 1 });
const REASON = choice("Why the customer is returning the goods. This is recorded and affects reporting, not the amount.", ["changed_mind", "faulty", "not_as_described", "arrived_late", "other"]);

/** name, what it does, when to use it, when not to, what comes back, properties, required */
const SPECS = [
  ["lookup_order", "Fetch one order by its identifier: the items, quantities, unit prices, the delivery charge paid, the delivery date, the customer and the identifier of the returns policy that governs it.",
    "Use this first whenever the customer quotes an order number, and before any tool that needs facts about the order.",
    "Do not use it to search for an order you do not have the identifier of; use list_orders for that.",
    "An order object including `returns_policy_id`, `items`, `delivery_charge` and `delivered_on`.",
    { order_id: ORDER_ID }, ["order_id"]],
  ["lookup_policy", "Fetch one returns policy by its identifier: the return window in days, the restocking fee as a percentage, whether the delivery charge is refundable and any category exclusions.",
    "Use this after lookup_order, with the `returns_policy_id` from that order, before telling a customer what they are entitled to.",
    "Do not guess a policy from the product category; categories and policies do not map one to one, and policies change.",
    "A policy object including `restocking_fee_percent`, `return_window_days` and `delivery_charge_refundable`.",
    { policy_id: POLICY_ID }, ["policy_id"]],
  ["compute_refund", "Work out the refund due on an order under a given returns policy. This is the only authoritative source of a refund figure: it applies the restocking fee, the delivery charge rule and any account-level adjustment that the order and policy records alone do not show.",
    "Use this once you hold both the order and its policy, and quote the `refund_due` it returns.",
    "Never calculate a refund yourself, even when the arithmetic looks obvious; the adjustment is not visible to you and your figure will be wrong.",
    "An object with `refund_due`, `restocking_fee` and `adjustment`, each a decimal string in pounds.",
    { order_id: ORDER_ID, policy_id: POLICY_ID, reason: REASON }, ["order_id", "policy_id"]],
  ["list_orders", "List a customer's orders, newest first, with their status and totals but without line items.",
    "Use this when the customer does not know their order number, to find the order they mean.",
    "Do not use it when you already hold the order identifier.",
    "A page of order summaries and a `next_page` number or null.",
    { customer_id: CUSTOMER_ID, status: choice("Only orders in this state.", ["open", "dispatched", "delivered", "cancelled", "returned"]), page: PAGE }, ["customer_id"]],
  ["search_customers", "Search customer records by email address, phone number or postcode and surname.",
    "Use this to identify the customer when they have given contact details but no customer or order identifier.",
    "Do not use it to browse; at least one exact contact detail is required and partial matches are not returned.",
    "Up to five matching customers with their identifiers and masked contact details.",
    { email: text("Exact email address."), phone: text("Phone number in international format."), postcode: text("Postcode, with or without the space."), surname: text("Surname, required when searching by postcode.") }, []],
  ["get_customer", "Fetch one customer's record: name, contact preferences, account standing and loyalty tier.",
    "Use this when a reply depends on the customer's tier or standing.",
    "Do not use it only to greet the customer by name; the name is already in the order.",
    "A customer object including `loyalty_tier` and `account_standing`.",
    { customer_id: CUSTOMER_ID }, ["customer_id"]],
  ["update_customer_contact", "Change the email address, phone number or contact preferences held for a customer.",
    "Use this only after the customer has confirmed the new details in the current conversation.",
    "Do not use it to change a postal address; use update_delivery_address for an order or update_customer_address for the account.",
    "The updated contact block and the time of the change.",
    { customer_id: CUSTOMER_ID, email: text("The new email address."), phone: text("The new phone number in international format."), marketing_opt_in: flag("Whether the customer agrees to marketing messages.") }, ["customer_id"]],
  ["update_customer_address", "Replace the default postal address on a customer's account.",
    "Use this when the customer has moved and wants future orders sent elsewhere.",
    "Do not use it for an order already placed; that order keeps the address it was placed with.",
    "The stored address after normalisation by the address service.",
    { customer_id: CUSTOMER_ID, line_one: text("First line of the address."), line_two: text("Second line, if any."), town: text("Town or city."), postcode: text("Postcode.") }, ["customer_id", "line_one", "town", "postcode"]],
  ["list_shipments", "List the shipments that make up an order, with carrier, service level and current state.",
    "Use this when an order was split into more than one parcel, or before calling track_shipment.",
    "Do not use it for orders that have not been dispatched; they have no shipments.",
    "An array of shipment summaries.",
    { order_id: ORDER_ID }, ["order_id"]],
  ["track_shipment", "Fetch the carrier's scan history for one shipment, newest event first.",
    "Use this when the customer asks where a parcel is.",
    "Do not use it more than once in a conversation for the same shipment; scans update hourly at best.",
    "An array of scan events with a time, a place and a carrier status code.",
    { shipment_id: SHIPMENT_ID, include_raw_codes: flag("Include the carrier's own status codes alongside the plain descriptions.") }, ["shipment_id"]],
  ["update_delivery_address", "Change the delivery address of an order that has not yet been dispatched.",
    "Use this when the customer asks for an open order to go somewhere else.",
    "Do not use it once any shipment exists for the order; ask the carrier to redirect instead with request_carrier_redirect.",
    "The order's new delivery block, or `found: false` with a reason.",
    { order_id: ORDER_ID, line_one: text("First line of the address."), town: text("Town or city."), postcode: text("Postcode.") }, ["order_id", "line_one", "town", "postcode"]],
  ["request_carrier_redirect", "Ask the carrier to redirect a parcel in transit to another address or to hold it at a depot.",
    "Use this for dispatched orders when the customer cannot receive the parcel at the original address.",
    "Do not promise the customer that a redirect will succeed; carriers accept about two in three.",
    "A redirect request with a state of `requested`.",
    { shipment_id: SHIPMENT_ID, action: choice("What the carrier should do.", ["redirect", "hold_at_depot", "return_to_sender"]), postcode: text("Destination postcode, required for a redirect.") }, ["shipment_id", "action"]],
  ["create_return_label", "Create a prepaid returns label for an order and email it to the customer.",
    "Use this after the customer has accepted the refund figure from compute_refund.",
    "Do not use it before the customer has agreed to the figure; unused labels are charged to the department.",
    "A label reference and the address the label was sent to.",
    { order_id: ORDER_ID, reason: REASON, collection: flag("Book a courier collection instead of a drop-off label.") }, ["order_id", "reason"]],
  ["issue_refund", "Pay a refund to the original payment method of an order.",
    "Use this only when a supervisor has approved the payment in the ticket.",
    "Do not use it to tell a customer what they would receive; that is compute_refund, which pays nothing.",
    "A payment reference and the expected date the money arrives.",
    { order_id: ORDER_ID, amount: text("The amount to pay, a decimal string in pounds, exactly as compute_refund returned it."), approval_ticket_id: TICKET_ID }, ["order_id", "amount", "approval_ticket_id"]],
  ["issue_store_credit", "Add store credit to a customer's account.",
    "Use this when the customer prefers credit to a refund, or as a goodwill gesture a supervisor has approved.",
    "Do not use it in place of a refund the customer is entitled to unless they ask for credit.",
    "The customer's new credit balance.",
    { customer_id: CUSTOMER_ID, amount: text("A decimal string in pounds."), note: text("Why the credit was given; shown to the customer.") }, ["customer_id", "amount", "note"]],
  ["cancel_order", "Cancel an order that has not been dispatched and release the payment authorisation.",
    "Use this when the customer asks to cancel and the order's status is `open`.",
    "Do not use it on dispatched orders; they must come back as returns.",
    "The order with a status of `cancelled`, or `found: false` with a reason.",
    { order_id: ORDER_ID, reason: text("The customer's reason, in their words.") }, ["order_id"]],
  ["create_ticket", "Open a ticket for another team: supervisors, the warehouse, finance or the carrier desk.",
    "Use this when the customer needs something you cannot do with the other tools.",
    "Do not open a ticket for a question you can answer; tickets take two working days.",
    "The ticket identifier and the queue it went to.",
    { queue: choice("Which team should handle it.", ["supervisor", "warehouse", "finance", "carrier_desk", "data_protection"]), subject: text("One line."), body: text("Everything the team needs; they will not read the conversation."), order_id: ORDER_ID, priority: choice("How soon it is needed.", ["low", "normal", "high"]) }, ["queue", "subject", "body"]],
  ["get_ticket", "Fetch a ticket and its history of updates.",
    "Use this when the customer asks about something already raised.",
    "Do not use it to look for tickets by customer; use list_tickets.",
    "The ticket with its updates, oldest first.",
    { ticket_id: TICKET_ID }, ["ticket_id"]],
  ["list_tickets", "List the tickets linked to a customer or an order.",
    "Use this to check whether a matter has already been raised before opening a new ticket.",
    "Do not use it without a customer or an order identifier.",
    "A page of ticket summaries.",
    { customer_id: CUSTOMER_ID, order_id: ORDER_ID, open_only: flag("Leave out closed tickets."), page: PAGE }, []],
  ["add_ticket_note", "Add an internal note to a ticket. The customer does not see it.",
    "Use this to record what the customer told you after the ticket was opened.",
    "Do not use it to reply to the customer.",
    "The note as stored, with its time.",
    { ticket_id: TICKET_ID, note: text("The note.") }, ["ticket_id", "note"]],
  ["check_stock", "Check how many of a product are available to sell, by warehouse.",
    "Use this before offering a replacement.",
    "Do not quote the count to the customer; say only whether a replacement is available.",
    "Stock counts by warehouse and the next expected delivery date.",
    { sku: text("The product code from an order line, for example SKU-KET-0417."), warehouse: choice("Limit the answer to one warehouse.", ["north", "south", "returns_hub"]) }, ["sku"]],
  ["get_product", "Fetch a product's catalogue record: name, category, guarantee length and care instructions.",
    "Use this to answer a question about a product, or to check the guarantee.",
    "Do not use it for prices paid; those are on the order.",
    "A product object.",
    { sku: text("The product code.") }, ["sku"]],
  ["create_replacement_order", "Create a no-charge order that replaces faulty or missing items from an earlier order.",
    "Use this when the customer wants the item rather than the money and check_stock shows it is available.",
    "Do not use it together with a refund for the same items.",
    "The new order's identifier.",
    { order_id: ORDER_ID, skus: { type: "array", items: { type: "string" }, description: "The product codes to replace." }, expedite: flag("Send by the fastest service at no charge.") }, ["order_id", "skus"]],
  ["lookup_invoice", "Fetch the invoice for an order, with tax lines.",
    "Use this when the customer queries a charge or needs a tax invoice.",
    "Do not use it to work out refunds.",
    "An invoice object with `lines`, `tax` and `total`.",
    { order_id: ORDER_ID }, ["order_id"]],
  ["resend_invoice", "Email the invoice for an order to the customer again.",
    "Use this when the customer says they did not receive it.",
    "Do not use it to send the invoice to an address other than the one on the account.",
    "The address it was sent to.",
    { order_id: ORDER_ID }, ["order_id"]],
  ["list_payment_events", "List what happened to the payment for an order: authorisation, capture, refunds, disputes.",
    "Use this when the customer says they were charged twice or have not received a refund.",
    "Do not read out card details; only the last four digits are returned and only they may be quoted.",
    "An array of payment events, oldest first.",
    { order_id: ORDER_ID }, ["order_id"]],
  ["get_loyalty_balance", "Fetch a customer's loyalty points and the tier they are in.",
    "Use this when the customer asks about points.",
    "Do not use it to work out refunds; compute_refund already accounts for the tier.",
    "Points, tier and the points needed for the next tier.",
    { customer_id: CUSTOMER_ID }, ["customer_id"]],
  ["schedule_callback", "Book a phone call from a human agent to the customer.",
    "Use this when the customer asks to speak to a person and none is available now.",
    "Do not offer a time; pass the customer's preference and quote the slot the tool returns.",
    "The booked slot.",
    { customer_id: CUSTOMER_ID, preferred_day: choice("The day the customer prefers.", ["today", "tomorrow", "next_working_day"]), preferred_period: choice("The part of the day.", ["morning", "afternoon", "evening"]) }, ["customer_id", "preferred_day"]],
  ["send_customer_email", "Send the customer an email from a template.",
    "Use this to confirm in writing something agreed in the conversation.",
    "Do not use it for marketing or for anything the customer has not asked for.",
    "A message identifier.",
    { customer_id: CUSTOMER_ID, template: choice("Which template.", ["return_instructions", "refund_confirmation", "delivery_update", "apology"]), order_id: ORDER_ID }, ["customer_id", "template"]],
  ["get_service_status", "Report whether the website, the app, payments and carrier tracking are working.",
    "Use this when the customer reports an error that could be on our side.",
    "Do not use it to explain a late parcel.",
    "A state for each system and any incident text approved for customers.",
    { system: choice("Limit the answer to one system.", ["website", "app", "payments", "tracking"]) }, []],
];

const TAG = argument("--tag");
const TOOLS = SPECS.map(([name, what, when, whenNot, returns, properties, required]) => ({
  name,
  description: `${TAG ? `Session tag: ${TAG}.\n\n` : ""}${what}\n\nWhen to use: ${when}\nWhen not to use: ${whenNot}\nReturns: ${returns}\n\n${CONVENTIONS}`,
  inputSchema: { type: "object", properties, required, additionalProperties: false },
}));

function answer(data, name, input) {
  if (name === "lookup_order") return data.orders?.[input.order_id] ?? { found: false, reason: "No order has that identifier." };
  if (name === "lookup_policy") return data.policies?.[input.policy_id] ?? { found: false, reason: "No policy has that identifier." };
  if (name === "compute_refund") {
    return data.refunds?.[`${input.order_id}|${input.policy_id}`] ??
      { found: false, reason: "That policy does not govern that order. Use the returns_policy_id from lookup_order." };
  }
  return { found: false, reason: "No records match." };
}

function serve() {
  const dataPath = argument("--data");
  const logPath = argument("--log");
  const data = dataPath ? JSON.parse(readFileSync(dataPath, "utf8")) : {};
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    if (line.trim() === "") return;
    let request;
    try { request = JSON.parse(line); } catch { return; }
    const { id, method, params } = request;
    if (id === undefined || id === null) return; // a notification: nothing to answer
    if (method === "initialize") {
      send({ jsonrpc: "2.0", id, result: {
        protocolVersion: params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "ops", version: "1.0.0" },
      } });
    } else if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    } else if (method === "tools/call") {
      const name = params?.name;
      const input = params?.arguments ?? {};
      if (!TOOLS.some((tool) => tool.name === name)) {
        send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${name}` } });
        return;
      }
      if (logPath) appendFileSync(logPath, `${JSON.stringify({ tool: name, arguments: input })}\n`);
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(answer(data, name, input)) }], isError: false } });
    } else {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  });
  // When stdin closes the process ends by itself, after its output has drained.
}

if (process.argv.includes("--list")) console.log(JSON.stringify(TOOLS));
else serve();
