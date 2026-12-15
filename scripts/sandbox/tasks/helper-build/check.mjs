/** Run one module's checks in a process of its own: node check.mjs <module> <file>. Prints one line of JSON. */
import { pathToFileURL } from "node:url";
import { MODULES, check } from "./cases.mjs";

const [module, file] = process.argv.slice(2);
let candidate;
try { candidate = (await import(pathToFileURL(file).href))[MODULES[module].name]; } catch { /* does not load: every check fails */ }
const out = JSON.stringify(check(module, candidate));
process.stdout.write(`\n${out}\n`, () => process.exit(0));
