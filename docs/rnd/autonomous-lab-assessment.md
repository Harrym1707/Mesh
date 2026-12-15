# Autonomous Optimisation Lab: architecture assessment

> **Superseded 2026-12-15.** This is the audit behind the first version (seven
> roles, a simulated benchmark). The lab now works from sandbox results with
> three roles; see [lab/autolab/README.md](../../lab/autolab/README.md).

Written 2026-11-24 from an audit of `main` at `4cd219d` and of the machine the
lab runs on. Every claim names where it was read. This is the audit the
directive asks for before building; the build that follows is in
`lab/autolab/`.

## 1. What exists and works

| Capability | Where | State |
|---|---|---|
| A seven-role R&D pipeline with a hash-chained ledger and role permissions | `lab/` (`orchestrator.ts`, `agents/*.ts`, `ledger.ts`, `permissions.ts`, `constraints.ts`) | Works, tested. Deterministic TypeScript, no model calls |
| Content-blind rules, the 2% quality ceiling, the 5% hard cap | `packages/sdk-js/src/blind-features.ts`, `theo-policy.ts:59-73, 359`, `lab/constraints.ts` | Enforced in code |
| A replay gate with graders and a call budget | `packages/sdk-js/src/replay-gate.ts:267`, `graders.ts`, `theo-gate.ts:78` | Works; needs a provider key to run for real |
| Cache-aware pricing of a request stream, and a per-lever cache-safety check | `lab/cache-stream.ts`, `lab/cache-compat.ts` (`pnpm lab:cache`) | Works; SIMULATOR |
| Agent-session workloads built from real recorded tool outputs | `lab/agent-tasks.ts`, `lab/browsing-shape.ts`, `lab/paying-shape.ts`, `evals/agent-fixture.ts` | Works; SIMULATOR |
| Provider-reported usage, a price catalogue, a hash-chained savings ledger | `packages/core/src/provider-usage.ts:73`, `model-prices.ts:195`, `savings-ledger.ts` | Works; this is the only LIVE cost data Mesh holds |
| A supervised background process | `packages/cli/src/daemon.ts:111-133` (a macOS LaunchAgent running `mesh serve` with KeepAlive) | Works, macOS only; it runs the product, not the lab |
| CI, a nightly re-proof of the published numbers, release with provenance | `.github/workflows/ci.yml`, `nightly.yml`, `release.yml` | Works |
| A local dashboard pattern | `packages/cli/src/dashboard.ts:202-220` (an inline page polling `/data`) | Works; reads the product ledger, not the lab |
| Pull requests, worktrees, a human merge gate | by convention: every session in its own worktree, PRs opened by hand, merged on Harry's word | Works; nothing automated |

## 2. Weaknesses

1. **The lab cannot discover anything.** Its Scout reads a fixed catalogue
   (`lab/catalog.ts`); nothing reads a paper, a repository or a provider's
   documentation. No code in the repository calls a model to think or spawns
   a coding agent (`child_process` is used only for `launchctl`, a browser
   and build scripts).
2. **The lab cannot build anything.** Its Builder applies existing reducers to
   fixtures. It writes no code and creates no branch.
3. **The lab does not run by itself.** `lab watch` is a foreground loop
   (`lab/orchestrator.ts:160-185`). Nothing starts, supervises or restarts it.
4. **The nightly R&D routine has no memory.** It lives outside the repository,
   reads only the notes on `main`, and rebuilt the same work repeatedly: 27
   `rnd/*` branches, none merged; the fan-out latch six times
   (`brain/product/nightly-rnd-prs.md`).
5. **Measurement stops at tokens and a simulator.** There is no fixed benchmark
   suite that reports cost per successful task, calls, latency and quality
   together, and no history of results. On 2026-11-24 the lab found a shipped
   lever that removed tokens and raised a caching client's bill
   (`lab/IMPLEMENTATION-LOG.md`, iteration 9).
6. **No budget across runs.** `maxProviderCalls` caps one gate run only.
7. **Work is coordinated by conversation.** Sessions message each other; two
   were once asked for the same fix (`brain/decisions/2026-11-16-two-tracks-product-and-gtm.md`).

## 3. Missing infrastructure

- A durable task queue with claims, heartbeats, retries, timeouts,
  dependencies and duplicate prevention.
- A persistent, searchable knowledge store: findings, hypotheses, experiments
  (failed ones kept), implementations, metric history.
- A process that runs without an interactive session, is restarted when it
  dies, and survives a reboot.
- Workers that can research (web access) and write code (an isolated
  worktree), with tool limits and a spending cap per job and per day.
- An evaluator that measures an experiment itself and does not take the
  builder's word.
- Pull request creation. `gh` is installed but not signed in on this machine,
  so today a session opens PRs by hand in a browser.
- A dashboard over the lab's own persisted state.
- A relational store. No package in the repository depends on a database.
  PostgreSQL, Docker and Redis are not installed on the machine.

## 4. Retain

- The role separation and its two structural rules (the Builder may not
  evaluate or promote; only the Maintainer side promotes) from `lab/permissions.ts`.
- The constraints in `lab/constraints.ts` (content-blind, Mesh-side only, 2%).
- `lab/cache-stream.ts`, `lab/cache-compat.ts`, `lab/agent-tasks.ts` and the
  recorded corpus: they become the first benchmark suite.
- The replay gate and graders: they are the quality measurement the day a
  provider key is allowed.
- The LaunchAgent pattern in `packages/cli/src/daemon.ts`.
- The human merge gate, the two-track rules, the brain as the record of
  decisions.

## 5. Modify

- `lab/` stays as the deterministic pipeline simulation it is. The new system
  does not replace its ledger; it sits beside it in `lab/autolab/` and reuses
  its harnesses.
- The nightly cloud routine should stop opening its own pull requests and
  feed the lab's queue instead. Not changed here: it is configured outside
  the repository.
- `typecheck:lab` is not run by CI; the new code is added to it and should be.

## 6. Build (in `lab/autolab/`)

| Component | Choice | Why |
|---|---|---|
| Store | One SQLite file through Node's built-in `node:sqlite`, write-ahead log | The directive prefers PostgreSQL + pg-boss "where compatible". Neither PostgreSQL nor Docker is on the machine, and Mesh has no database dependency: everything durable is a local file. SQLite gives transactions and multi-process safety with nothing to install or supervise. The schema is plain SQL so a PostgreSQL store can replace `store.ts` later |
| Queue | Tables in the same file: atomic claim, heartbeat, backoff retries, timeouts, dependencies, one live task per dedupe key | pg-boss needs PostgreSQL; the semantics needed are small and testable |
| Orchestrator | A daemon process under a LaunchAgent with KeepAlive | Runs with no session open; restarted on crash and at login |
| Thinking workers (Scout, Researcher, Designer, Builder, Red Team) | The Claude Code command line run headless, one finite job per process, with an allowed-tool list, a JSON schema for its answer, a dollar cap per job and a daily cap | It is the coding-agent runtime already on the machine; it is never run with permission checks bypassed |
| Measuring workers (Evaluator, Maintainer) | Plain code, no model | A measurement must not be an opinion |
| Benchmarks | A fixed, versioned suite over the recorded workloads, baseline against experiment, results stored per run | Cost per successful task under the provider's cache rules, not token counts |
| Knowledge | Rows plus full-text search; recall before every task; duplicate detection on topic fingerprints and keyword overlap | The nightly routine's failure was having none |
| Dashboard | A local page over the store | Shows what is persisted, nothing else |

## What cannot be done from here, and what happens instead

- **Opening pull requests automatically**: needs `gh auth login` (Harry). Until
  then an approved experiment is pushed as a branch with its PR text and
  benchmark evidence stored, and marked `pr_ready`.
- **Measured quality on a real model**: needs a provider key and Harry's go.
  Until then quality is a guardrail (tests, the cache-safety check, and for a
  lossless change byte or parse equality), and anything that changes what the
  model reads is held as `needs_gate`.
- **Production telemetry**: there is none. Mesh has no customer traffic. The
  Maintainer reads the lab's benchmark history and, where it exists, this
  machine's own content-blind ledger.
- **Deploying**: never automatic. A merge is Harry's.
