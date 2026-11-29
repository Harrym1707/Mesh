# The sandbox loop

`real-bill` measures one request once. One comparison is noise: Claude Code
behaves differently behind any proxy, and an agent takes a different number of
turns each run. The sandbox runs varied, graded tasks over and over on three
paths (`direct`, a plain `passthrough`, and `mesh`) and keeps every result, so
a real saving, or a regression, shows up as the samples accumulate.

## Run it

```sh
corepack pnpm sandbox                    # one round: 6 tasks drawn by weight, 3 paths, 2 phases = 36 runs
corepack pnpm sandbox --all              # one round of every task once
corepack pnpm sandbox --tasks lean-control,tool-heavy
corepack pnpm sandbox --loop             # rounds for ever; Ctrl+C stops cleanly
corepack pnpm sandbox:report             # print the report again
corepack pnpm sandbox --dry-run          # show what would run; calls nothing
```

Options: `--paths direct,mesh` · `--rounds N` · `--per-round N` · `--seed N` ·
`--max-runs-per-hour N` (default 40) · `--model <id>` (default
`claude-haiku-4-5`) · `--claude <path>` · `--installed` (test `~/.mesh/bin/mesh`)
· `--mesh-bin <path>` (another build, to compare two) · `--out <dir>` (default
`~/.mesh-sandbox`) · `--json`. Report filters: `--mesh-build <id>`, `--since <date>`.

Each run appends one line to `<out>/runs.jsonl`: time, round, task, path, phase,
model, Claude Code and MESH versions, tokens per model by class, cost, turns,
duration, grade. Nothing else about the machine is recorded and nothing is sent
anywhere. `~/.claude/settings.json` is never written (its hash is checked); the
proxy address goes only into the child's environment.

## Read the report

- Costs are **API-rate equivalents**: the runs use a Claude subscription login,
  priced at MESH's published price list. Nothing was invoiced.
- Read the **REPEAT** phase (second of two back-to-back runs, cache warm). FIRST
  depends on what happened to be cached before it.
- `mesh against pass-through` is MESH's own effect; `mesh against direct` also
  includes what Claude Code does differently behind a proxy.
- Each figure is the median of paired differences within a round, with its
  interquartile range. **"noise"** means the range straddles zero: no claim.
  Under four pairs it says so.
- **QUALITY REGRESSION** means MESH passed less often than direct. That is a
  failure whatever was saved.

## Add a task

Write `tasks/<name>.ts` exporting a `TaskDefinition` (`id`, `workload`,
`description`, `setup`, `steps`, `grade`), then add one line to
`tasks/index.ts`: `entry(myTask, weight)`. Fixtures come from a seed
(`fixtures.ts`); graders are plain code, never a model. Weights are relative
shares of real spend, not percentages: a default round draws tasks in
proportion to them.

## Rules

- **Allowance.** Every call spends the owner's Claude subscription allowance,
  shared with his other work. The default model is Haiku 4.5 and runs are capped
  per hour. When the login reports its usage limit the run is recorded as a
  `limit` row, not a failure; `--loop` then sleeps until the stated reset (30
  minutes if none is given), and without `--loop` the runner stops (exit 2).
- **Theo.** MESH is always started with `--no-theo`, and nothing here runs
  `optimise`. Theo's auto-apply is forbidden on real traffic until its quality
  graders are validated.
- **Policy.** A checkout or `--mesh-bin` build is started in an empty home, so
  it runs MESH's default policy: the report shows what a fresh install does.
  `--installed` uses this machine's `~/.mesh` policy. The report's "MESH
  policy" line says which, and the two are never mixed in one block.
