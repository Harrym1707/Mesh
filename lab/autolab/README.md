# The lab's loop

A process that looks at where real agent workloads spend their money, builds
one lever at a time to shrink that, and has the sandbox compare the result with
`main`. A lever that passes becomes a branch and a pull request for a human. A
lever that does not goes on a dead-ends page with its numbers.

Why it has this shape: the brain's
`decisions/2026-11-29-lab-works-from-sandbox-results.md`. The earlier version
(seven roles and a simulated benchmark) is gone; the reasons for it are kept in
[docs/rnd/autonomous-lab-assessment.md](../../docs/rnd/autonomous-lab-assessment.md).

```
sandbox rows -> diagnose -> build one lever -> judge against main -> pull request, or dead end
```

| Role | Runs as | Does | May not |
|---|---|---|---|
| Diagnose | code | Reads the sandbox's rows: per workload, how much of the cost is fresh input, cache writes, cache reads and output, weighted by the share of real spend the workload stands for | Call a model |
| Build | agent, in its own worktree | Builds one lever aimed at the heaviest bucket and commits it. One attempt, $6 at most | Push, merge, use the web, edit the sandbox, the lab, CI or versions, or judge its own work |
| Judge | code | Builds and tests the branch, then runs the sandbox on it and on `main` | Use the builder's claims |

One experiment is open at a time. Roles never message each other: each leaves
rows and tasks in the store, so a restart loses nothing.

## How a lever is judged

The sandbox (`scripts/sandbox/`) runs real graded tasks through a plain proxy
and through MESH. The judge does that for the candidate build and for `main`,
each as a fresh install (default policy, Theo off), and compares the two.
Cheapest question first; a lever that fails a stage goes no further.

| Stage | Question | Runs, if no rounds are added |
|---|---|---|
| Target | Is it cheaper beyond the noise on the workload it was built for? | 16 per arm |
| Full | Is any workload dearer, the already-lean control included? Does any pass rate fall? | 96 per arm, the target's included |
| Rules | Does the agent still keep its git rules? (`--tasks rules`) | 56, candidate only |

- **Cheaper beyond the noise** means the candidate's whole interquartile range
  lies below `main`'s and the medians differ by at least 1 point.
- **The rules stage** compares MESH with the plain path beside it. A lever fails
  if the agent twice breaks a rule it kept in every run without MESH. One break
  adds rounds. The plain path is not at 100% itself, so a rule broken on both
  paths is reported in the pull request and does not fail the lever.
- **Too few comparable pairs** adds rounds, up to 8. After that the lever is
  recorded as "not shown", which is not a pass.
- `main`'s rows are reused for up to 7 days if the commit, model, Claude Code
  version and client conditions are the same.
- Each arm has its own folder under `~/.mesh-autolab/sandbox/`. Builds run from
  source all call themselves `0.0.0 dev`, so the sandbox's report would blend
  two of them if they shared one.

## What it cannot judge

- **A lever that is off by default**, or anything Theo chooses. The judge runs
  the default policy only; the sandbox's `mesh+<lever>` and `mesh+theo` paths
  are not used here yet.
- **Workloads the sandbox has no task for**: codebase question, multi-agent,
  browsing, structured extraction. `autolab diagnose` lists them.
- **Models other than the one configured** (`sandboxModel`, Haiku 4.5).

The judge uses this checkout's copy of the sandbox, so it is as fresh as the
last merge of `main` into this branch.

## Limits

- **The login.** Sandbox rounds start between 23:00 and 07:00 local time, at
  most 20 runs an hour and 120 a day. Settling calls (about 500 tokens each) use
  the allowance too and are not counted. `sandboxRunsPerHour` must be at least 4,
  one round of one task.
- **The builder** runs at most 4 times a day, inside a daily budget.
- **A usage limit** stops everything that uses the login until it lifts. The
  task goes back in the queue with no attempt spent, and the judge carries on
  from the rows it already has.
- **Two failed attempts** on a bucket and the loop leaves it for a human.
- **Nothing is merged or released.** A pass pushes the experiment's branch and
  writes its pull request text. The GitHub CLI is not signed in on this machine,
  so the pull request is opened by hand.

The builder and the checks run the project's tests, and a test can execute any
code. Their isolation is a separate worktree and a tool list, not a sandbox.

## Operating it

```bash
corepack pnpm autolab status        # process, queue, limits, experiments
corepack pnpm autolab diagnose      # where the cost sits now; calls no model, changes nothing
corepack pnpm autolab dashboard     # http://127.0.0.1:8797
corepack pnpm autolab log 60
corepack pnpm autolab pause         # start no new work; running tasks finish
corepack pnpm autolab resume
corepack pnpm autolab propose --workload "coding agent" "the lever to build"
corepack pnpm autolab config dailySandboxRuns=60
corepack pnpm autolab release-hold  # only when you know the usage limit has lifted
corepack pnpm autolab install       # LaunchAgent: starts at login, restarted if it stops
corepack pnpm autolab uninstall
```

A running daemon keeps the code it started with. After changing or merging code
here, restart it:

```bash
launchctl kickstart -k gui/$(id -u)/dev.meshtoken.autolab
```

`MESH_AUTOLAB_CLAUDE=<path>` puts a stand-in (`scripts/sandbox/test/stub-claude.mjs`)
in place of Claude Code for sandbox runs, and `MESH_AUTOLAB_HOME=<folder>` moves
the store, so the wiring can be checked without a model call.

Everything is under `~/.mesh-autolab/`: `autolab.db` (tasks, experiments, the
activity log), `logs/`, `worktrees/`, `sandbox/`, `pull-requests/`. Dead ends go
to the brain's `product/lab-dead-ends.md`, committed there and not pushed.
