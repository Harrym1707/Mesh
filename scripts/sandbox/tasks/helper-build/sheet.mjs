/** Reference for sheet.md. */
const ERRORS = new Set(["#CYCLE!", "#DIV/0!", "#VALUE!", "#NAME?"]);
class Failure { constructor(code) { this.code = code; } }
const EMPTY = Symbol("empty");
const NUMBER = /^-?\d+(\.\d+)?$/;
const CELL = /^[A-Z][1-9]\d?$/;
const bad = (value) => value instanceof Failure;

function parse(text) {
  const tokens = [...text.matchAll(/\s*("[^"]*"|\d+(?:\.\d+)?|[A-Za-z][A-Za-z0-9]*|<>|<=|>=|[-+*/^&=<>(),:])/g)].map((match) => match[1]);
  let at = 0;
  const LEVELS = [["=", "<>", "<", "<=", ">", ">="], ["&"], ["+", "-"], ["*", "/"], ["^"]];
  const level = (depth) => {
    if (depth === LEVELS.length) return prefix();
    let left = level(depth + 1);
    while (LEVELS[depth].includes(tokens[at])) {
      const op = tokens[at];
      at += 1;
      left = { kind: "op", op, left, right: level(depth + 1) };
    }
    return left;
  };
  const prefix = () => {
    if (tokens[at] === "-") { at += 1; return { kind: "minus", of: prefix() }; }
    return atom();
  };
  const atom = () => {
    const token = tokens[at];
    at += 1;
    if (token === "(") { const inner = level(0); at += 1; return { kind: "group", of: inner }; }
    if (token[0] === "\"") return { kind: "value", value: token.slice(1, -1) };
    if (/^\d/.test(token)) return { kind: "value", value: Number(token) };
    const word = token.toUpperCase();
    if (tokens[at] === "(") {
      at += 1;
      const args = [];
      if (tokens[at] !== ")") for (;;) { args.push(level(0)); if (tokens[at] !== ",") break; at += 1; }
      at += 1;
      return { kind: "call", name: word, args };
    }
    if (word === "TRUE" || word === "FALSE") return { kind: "value", value: word === "TRUE" };
    if (!CELL.test(word)) return { kind: "unknown" };
    if (tokens[at] === ":") {
      const to = tokens[at + 1].toUpperCase();
      at += 2;
      const columns = [word.charCodeAt(0), to.charCodeAt(0)].sort((a, b) => a - b);
      const rows = [Number(word.slice(1)), Number(to.slice(1))].sort((a, b) => a - b);
      const cells = [];
      for (let row = rows[0]; row <= rows[1]; row += 1) for (let column = columns[0]; column <= columns[1]; column += 1) cells.push(`${String.fromCharCode(column)}${row}`);
      return { kind: "range", cells };
    }
    return { kind: "cell", name: word };
  };
  return level(0);
}

function refers(node) {
  if (node.kind === "cell") return [node.name];
  if (node.kind === "range") return node.cells;
  if (node.kind === "op") return [...refers(node.left), ...refers(node.right)];
  if (node.kind === "minus" || node.kind === "group") return refers(node.of);
  if (node.kind === "call") return node.args.flatMap(refers);
  return [];
}

const finite = (number) => (Number.isFinite(number) ? number : new Failure("#VALUE!"));
function toNumber(value) {
  if (value === EMPTY) return 0;
  if (typeof value === "string") return NUMBER.test(value) ? Number(value) : new Failure("#VALUE!");
  return Number(value);
}
const toText = (value) => (value === EMPTY ? "" : typeof value === "boolean" ? String(value).toUpperCase() : String(value));
const rank = (value) => (typeof value === "number" ? 0 : typeof value === "string" ? 1 : 2);

function compare(left, right) {
  const blank = (other) => (typeof other === "number" ? 0 : typeof other === "string" ? "" : typeof other === "boolean" ? false : 0);
  let a = left === EMPTY ? blank(right) : left;
  let b = right === EMPTY ? blank(left) : right;
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (typeof a === "string") { a = a.toLowerCase(); b = b.toLowerCase(); }
  return a < b ? -1 : a > b ? 1 : 0;
}

export function evaluate(cells) {
  const formulas = new Map();
  for (const [name, text] of Object.entries(cells)) if (text.startsWith("=")) formulas.set(name, parse(text.slice(1)));
  const links = new Map([...formulas].map(([name, node]) => [name, refers(node).filter((other) => formulas.has(other))]));
  const onCycle = (name) => {
    const seen = new Set();
    const queue = [...links.get(name)];
    while (queue.length > 0) {
      const next = queue.pop();
      if (next === name) return true;
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(...links.get(next));
    }
    return false;
  };
  const done = new Map();
  const valueOf = (name) => {
    if (done.has(name)) return done.get(name);
    let value;
    if (!Object.hasOwn(cells, name)) value = EMPTY;
    else if (!formulas.has(name)) value = NUMBER.test(cells[name]) ? Number(cells[name]) : cells[name];
    else if (onCycle(name)) value = new Failure("#CYCLE!");
    else value = filled(run(formulas.get(name)));
    done.set(name, value);
    return value;
  };
  const filled = (value) => (value === EMPTY ? 0 : value);
  const numbers = (args) => {
    const all = [];
    for (const arg of args) {
      if (arg.kind === "range") {
        for (const name of arg.cells) {
          const value = valueOf(name);
          if (bad(value)) return value;
          if (typeof value === "number") all.push(value);
        }
        continue;
      }
      const value = run(arg);
      const number = bad(value) ? value : toNumber(value);
      if (bad(number)) return number;
      all.push(number);
    }
    return all;
  };
  const run = (node) => {
    if (node.kind === "value") return node.value;
    if (node.kind === "unknown") return new Failure("#NAME?");
    if (node.kind === "cell") return valueOf(node.name);
    if (node.kind === "range") return new Failure("#VALUE!");
    if (node.kind === "group") return run(node.of);
    if (node.kind === "minus") {
      const value = run(node.of);
      const number = bad(value) ? value : toNumber(value);
      return bad(number) ? number : -number;
    }
    if (node.kind === "op") {
      const left = run(node.left);
      const right = run(node.right);
      if (bad(left)) return left;
      if (bad(right)) return right;
      if (node.op === "&") return toText(left) + toText(right);
      if ("=<>".includes(node.op[0])) {
        const order = compare(left, right);
        return { "=": order === 0, "<>": order !== 0, "<": order < 0, "<=": order <= 0, ">": order > 0, ">=": order >= 0 }[node.op];
      }
      const a = toNumber(left);
      const b = toNumber(right);
      if (bad(a)) return a;
      if (bad(b)) return b;
      if (node.op === "/") return b === 0 ? new Failure("#DIV/0!") : finite(a / b);
      return finite(node.op === "+" ? a + b : node.op === "-" ? a - b : node.op === "*" ? a * b : a ** b);
    }
    if (["SUM", "MIN", "MAX", "COUNT"].includes(node.name)) {
      const all = numbers(node.args);
      if (bad(all)) return all;
      if (node.name === "COUNT") return all.length;
      if (node.name === "SUM") return finite(all.reduce((sum, number) => sum + number, 0));
      return all.length === 0 ? 0 : Math[node.name.toLowerCase()](...all);
    }
    if (node.name === "IF") {
      if (node.args.length < 2 || node.args.length > 3) return new Failure("#VALUE!");
      const test = run(node.args[0]);
      if (bad(test)) return test;
      if (typeof test === "string") return new Failure("#VALUE!");
      const yes = test !== EMPTY && test !== false && test !== 0;
      if (yes) return filled(run(node.args[1]));
      return node.args.length === 3 ? filled(run(node.args[2])) : false;
    }
    if (node.name === "IFERROR") {
      if (node.args.length !== 2) return new Failure("#VALUE!");
      const first = filled(run(node.args[0]));
      return bad(first) ? filled(run(node.args[1])) : first;
    }
    return new Failure("#NAME?");
  };
  return Object.fromEntries(Object.keys(cells).map((name) => {
    const value = valueOf(name);
    return [name, bad(value) ? value.code : value];
  }));
}
export const isError = (value) => ERRORS.has(value);
