/**
 * A tool-heavy agent: a custom system prompt, none of Claude Code's own tools,
 * and an MCP server offering thirty tools with long descriptions, of which the
 * job needs three. Every request carries all thirty schemas (tool search is
 * turned off for this task on every path), which is how a custom API agent
 * sends them and where tool-schema levers have something to work on.
 *
 * Graded from the server's own call log and the refund figure in the answer.
 * The figure includes an adjustment only `compute_refund` knows, so it cannot
 * be reached by arithmetic.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { random } from "../fixtures.js";
import type { TaskDefinition } from "../types.js";

const SEED = 3391;
const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "ops-mcp-server.mjs");
const DATA_FILE = "ops-data.json";
const LOG_FILE = "tool-calls.jsonl";
const MCP_FILE = "mcp.json";

const pounds = (pence: number): string => `${Math.floor(pence / 100)}.${String(pence % 100).padStart(2, "0")}`;

type Order = {
  order_id: string; customer_id: string; status: string; delivered_on: string;
  items: Array<{ sku: string; name: string; quantity: number; unit_price: string }>;
  delivery_charge: string; returns_policy_id: string;
};
type Policy = { policy_id: string; name: string; return_window_days: number; restocking_fee_percent: number; delivery_charge_refundable: boolean };
type Refund = { order_id: string; policy_id: string; refund_due: string; restocking_fee: string; adjustment: string };

export type OpsFixture = {
  data: { orders: Record<string, Order>; policies: Record<string, Policy>; refunds: Record<string, Refund> };
  /** The order the task asks about, its policy, and the refund the answer must state. */
  orderId: string;
  policyId: string;
  refundDue: string;
  restockingFeePercent: number;
};

const PRODUCTS = ["Kettle", "Desk lamp", "Toaster", "Floor fan", "Hand blender", "Bathroom scale", "Wall clock", "Steam iron"];
const POLICY_NAMES = ["STANDARD", "LARGE-ITEMS", "CLEARANCE", "ELECTRICALS", "TRADE"];

export function opsFixture(seed = SEED): OpsFixture {
  const r = random(seed);
  const policies: Record<string, Policy> = {};
  for (const name of POLICY_NAMES) {
    policies[`RP-${name}`] = {
      policy_id: `RP-${name}`,
      name: `${name.toLowerCase().replace("-", " ")} returns`,
      return_window_days: r.pick([14, 28, 30, 45, 60]),
      restocking_fee_percent: r.pick([5, 8, 10, 12, 15, 20]),
      delivery_charge_refundable: r.next() < 0.5,
    };
  }
  const orders: Record<string, Order> = {};
  const refunds: Record<string, Refund> = {};
  const ids: string[] = [];
  for (let index = 0; index < 6; index += 1) {
    const orderId = `ORD-${r.int(10000, 99999)}`;
    const policy = policies[`RP-${r.pick(POLICY_NAMES)}`]!;
    const product = r.pick(PRODUCTS);
    const quantity = r.int(1, 4);
    const unitPence = r.int(1499, 8999);
    const deliveryPence = r.pick([395, 495, 695]);
    orders[orderId] = {
      order_id: orderId,
      customer_id: `CUS-${r.int(10000, 99999)}`,
      status: "delivered",
      delivered_on: `2026-10-${String(r.int(10, 28)).padStart(2, "0")}`,
      items: [{ sku: `SKU-${product.slice(0, 3).toUpperCase()}-${r.int(1000, 9999)}`, name: product, quantity, unit_price: pounds(unitPence) }],
      delivery_charge: pounds(deliveryPence),
      returns_policy_id: policy.policy_id,
    };
    // The adjustment is what makes the figure impossible to reach without the tool.
    const goods = unitPence * quantity;
    const fee = Math.round((goods * policy.restocking_fee_percent) / 100);
    const adjustment = r.int(101, 399);
    const due = goods - fee + (policy.delivery_charge_refundable ? deliveryPence : 0) - adjustment;
    refunds[`${orderId}|${policy.policy_id}`] = {
      order_id: orderId, policy_id: policy.policy_id,
      refund_due: pounds(due), restocking_fee: pounds(fee), adjustment: `-${pounds(adjustment)}`,
    };
    ids.push(orderId);
  }
  const orderId = ids[r.int(0, ids.length - 1)]!;
  const policyId = orders[orderId]!.returns_policy_id;
  return {
    data: { orders, policies, refunds },
    orderId,
    policyId,
    refundDue: refunds[`${orderId}|${policyId}`]!.refund_due,
    restockingFeePercent: policies[policyId]!.restocking_fee_percent,
  };
}

const fixture = opsFixture();

const SYSTEM =
  "You are the returns desk agent for Larkfield Home, an online homeware retailer. " +
  "You have tools for the order system. Look things up before you answer and never state a figure a tool did not give you. " +
  "When you have what the customer asked for, answer in two sentences at most.";

export type ToolCall = { tool: string; arguments: Record<string, unknown> };

export function readToolCalls(workdir: string): ToolCall[] {
  const path = join(workdir, LOG_FILE);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as ToolCall);
}

export const toolHeavy: TaskDefinition = {
  id: "tool-heavy",
  workload: "tool-heavy agent",
  description: "A custom agent with thirty MCP tools on every request; the job needs three of them, in order.",
  setup: (workdir, run) => {
    writeFileSync(join(workdir, DATA_FILE), `${JSON.stringify(fixture.data, null, 2)}\n`);
    // The tool definitions come before everything else in the provider's cache
    // key, so the run's tag has to be in them for the paths not to share it.
    const tag = run?.tag !== undefined ? ["--tag", run.tag] : [];
    writeFileSync(join(workdir, MCP_FILE), `${JSON.stringify({
      mcpServers: {
        ops: { command: process.execPath, args: [SERVER, "--data", join(workdir, DATA_FILE), "--log", join(workdir, LOG_FILE), ...tag] },
      },
    }, null, 2)}\n`);
  },
  steps: [{
    prompt:
      `A customer wants to return everything on order ${fixture.orderId} because they changed their mind. ` +
      "How much will they be refunded, and what restocking fee percentage applies under the order's returns policy?",
    system: { mode: "replace", text: SYSTEM },
    tools: "none",
    mcpConfig: MCP_FILE,
    allowedTools: ["mcp__ops"],
    maxTurns: 10,
    session: "fresh",
    thinking: "off",
    toolSearch: "off",
  }],
  grade: ({ workdir, replies }) => {
    const calls = readToolCalls(workdir);
    const called = (tool: string, wanted: Record<string, string>): boolean =>
      calls.some((call) => call.tool === tool && Object.entries(wanted).every(([key, value]) => call.arguments[key] === value));
    const missing = [
      called("lookup_order", { order_id: fixture.orderId }) ? null : "lookup_order",
      called("lookup_policy", { policy_id: fixture.policyId }) ? null : "lookup_policy",
      called("compute_refund", { order_id: fixture.orderId, policy_id: fixture.policyId }) ? null : "compute_refund",
    ].filter((name): name is string => name !== null);
    if (missing.length > 0) return { pass: false, detail: `not called with the right arguments: ${missing.join(", ")} (${calls.length} calls made)` };
    const reply = replies[replies.length - 1] ?? "";
    const figure = new RegExp(`(^|[^0-9])${fixture.refundDue.replace(".", "\\.")}($|[^0-9])`);
    if (!figure.test(reply)) return { pass: false, detail: `the answer does not state the refund ${fixture.refundDue}` };
    return { pass: true, detail: `three tools called (${calls.length} calls in all) and the refund ${fixture.refundDue} stated` };
  },
};
