#!/usr/bin/env node
/**
 * A stand-in for a third-party body transformer, and the reference for the
 * protocol one must speak. It changes nothing: a run through it should cost
 * what the plain pass-through costs, which checks the plumbing adds nothing.
 *
 * Protocol: one JSON object a line on stdin, `{ "id": n, "body": <request body> }`;
 * one a line on stdout, `{ "id": n, "body": <transformed body> }` or
 * `{ "id": n, "error": "why" }`. The body is the Messages API request with its
 * `metadata` removed. No headers are ever sent to a transformer.
 */
import { createInterface } from "node:readline";

if (process.argv.includes("--version")) {
  console.log("1.0.0");
} else {
  createInterface({ input: process.stdin }).on("line", (line) => {
    if (line.trim() === "") return;
    try {
      const { id, body } = JSON.parse(line);
      process.stdout.write(`${JSON.stringify({ id, body })}\n`);
    } catch (error) {
      process.stdout.write(`${JSON.stringify({ id: null, error: String(error) })}\n`);
    }
  });
}
