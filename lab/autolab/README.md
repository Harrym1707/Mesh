# Mesh Autonomous Optimisation Lab

A process that keeps looking for ways to lower the cost of successful AI
workloads through Mesh, tests them, and puts the ones that hold up in front of
a human as pull requests. It runs without a coding-agent session open.

The older `lab/` pipeline (a deterministic simulation over a fixed catalogue)
is unchanged. This directory is the working organisation: it can read the
outside world, write code, and measure it. The reasons for its shape are in
[docs/rnd/autonomous-lab-assessment.md](../../docs/rnd/autonomous-lab-assessment.md).

## The loop

```
Scout -> Researcher -> Designer -> Builder -> Evaluator -> Red Team -> pull request -> human merge
   ^                                                                                        |
   +--------------------------------- Maintainer <------------------------------------------+
```

| Role | Runs as | Does | May not |
|---|---|---|---|
| Scout | agent, read-only + web | Finds opportunities; each becomes a stored finding | Repeat what the lab already holds |
| Researcher | agent, read-only + web | Decides whether a finding is credible, with labelled evidence | Call something credible on speculation alone |
| Designer | agent, read-only | Writes hypotheses with a metric, a number and a guardrail | Record a hypothesis that cannot be measured |
| Builder | agent, edits + limited shell, in its own worktree | Implements one experiment and commits it | Push, merge, edit the benchmark or CI, judge its own work |
| Evaluator | code | Builds, tests and benchmarks the branch itself against its baseline | Use the Builder's claims |
| Red Team | agent, read + run, in the experiment's worktree | Tries to show the experiment should not ship | Edit anything; it sees the diff and the Evaluator's numbers only |
| Maintainer | code | Watches the benchmark history, merged work and this machine's content-blind ledger; turns what it sees into Scout tasks | Read a prompt, code or a response |

Agents never message each other. One role's output is rows in the store and
new tasks in the queue; the next role reads those.

## What is stored (`~/.mesh-autolab/autolab.db`, SQLite)

`tasks` and `task_runs` (the queue and every attempt), `findings`,
`hypotheses`, `experiments` (failed ones stay, with a reason and a lesson),
`implementations`, `metrics` (every benchmark run, both arms), `spend`,
`activity` (the log), `settings`. Before any task an agent is told what the
lab already knows on its subject; a finding that restates an earlier one is
recognised and not researched twice.

## Limits that are enforced, not requested

- **Tools.** Each agent runs with exactly the tools its role lists, in
  "dontAsk" mode: anything else is denied. Permission checks are never
  bypassed. Only the Builder can edit, and only inside its experiment's
  worktree. No role can push, merge or open a pull request; the Evaluator's
  code does the push after approval.
- **Money.** A dollar ceiling per job (Scout 1.5, Researcher 2, Designer 1,
  Builder 6, Red Team 2.5), a daily ceiling (default $10) and a daily number of
  agent jobs (default 24). At the ceiling the lab stops starting agent work
  and says so; code roles carry on.
- **The benchmark.** An experiment that touches `lab/autolab/`, the pricer, the
  recorded workloads, CI, a version number or the built site is rejected
  before it is measured. The Evaluator always runs the lab's own copy.
- **Quality.** No model is run by the benchmark. A change to what the model
  reads is held for a quality gate; it cannot be approved offline.
- **Production.** Nothing is merged or deployed by the lab. A validated
  optimisation is counted only after a human has merged it.

An honest limit: the Builder and the Red Team run the project's tests, and a
test can execute any code. Their isolation is a separate git worktree and a
tool allow-list, not a sandbox.

## Operating it

```bash
pnpm autolab status        # orchestrator, queue, spend, knowledge, per-role runs
pnpm autolab dashboard     # http://127.0.0.1:8797
pnpm autolab log 60        # the activity log
pnpm autolab install       # LaunchAgent: starts at login, restarted if it stops
pnpm autolab uninstall
pnpm autolab pause         # start no new work (running jobs finish)
pnpm autolab resume
pnpm autolab config dailyBudgetUsd=5 dailyAgentRuns=10
pnpm autolab scout "a focus area of your choosing"
pnpm autolab bench         # the fixed benchmark against this checkout
```

Logs: `~/.mesh-autolab/logs/daemon.log`, `workers.log`, and one transcript per
agent job. Experiment worktrees: `~/.mesh-autolab/worktrees/`. Pull request
text for approved experiments: `~/.mesh-autolab/pull-requests/`.

## Validated optimisations per week

An optimisation counts when all of these are true, and not before: a baseline
was measured; the Evaluator passed the experiment on its own measurements; the
Red Team did not block it; and the implementation was merged by a human (the
Maintainer notices the merge). Findings, reports, and unmerged branches count
for nothing. Savings shown beside it are per run of the fixed benchmark, in
base-input-token units, labelled SIMULATOR.

## What it cannot do yet

- **Open pull requests by itself.** The GitHub CLI is not signed in on this
  machine. An approved experiment is pushed as a branch, its pull request text
  is written to disk, and it is marked `pr_ready` with the link to open it.
  After `gh auth login` the same step opens the pull request.
- **Measure quality on a real model.** That needs a provider key and Harry's
  go. Until then: tests, cache safety, no rise in calls or errors, and a hold
  on anything that changes what the model reads.
- **Watch production.** Mesh has no customer traffic. The Maintainer reads the
  benchmark history and this machine's own content-blind ledger.
- **Run anywhere but macOS under supervision.** The LaunchAgent is macOS; on
  another system run `pnpm autolab daemon` under its supervisor.
