/**
 * The task registry. To add a task: write one file in this folder that exports
 * a `TaskDefinition`, then add one line here with its weight.
 *
 * A weight says how much of real spend the task's workload stands for,
 * relative to the others. Unless told otherwise the runner fills each round by
 * drawing tasks in proportion to weight, so the samples pile up where the
 * money is. Weights are relative: they are never assumed to add up to 100.
 */
import type { Task, TaskDefinition } from "../types.js";
import { batchClassify } from "./batch-classify.js";
import { codingFix } from "./coding-fix.js";
import { docQa, docQaSmall } from "./doc-qa.js";
import { helperBuild } from "./helper-build.js";
import { helperTeam } from "./helper-team.js";
import { leanControl } from "./lean-control.js";
import { RULE_TASKS } from "./rules.js";
import { supportChat } from "./support-chat.js";
import { toolHeavy } from "./tool-heavy.js";

const entry = (task: TaskDefinition, weight: number): Task => ({ ...task, weight });

export const TASKS: readonly Task[] = [
  entry(codingFix, 25),
  entry(docQa, 12),
  entry(supportChat, 10),
  entry(toolHeavy, 12),
  entry(batchClassify, 6),
  entry(leanControl, 6),
  // Weight zero: never drawn and not part of --all. Run it by name (--tasks doc-qa-small).
  entry(docQaSmall, 0),
  // Weight zero: they cost many times any other task here, so they run only when asked for by name.
  entry(helperTeam, 0),
  entry(helperBuild, 0),
  // Weight zero: these stand for no share of spend. They ask whether the agent still keeps its
  // working rules, which is what a lossy lever puts at risk. Run them by name, or all with --tasks rules.
  ...RULE_TASKS.map((task) => entry(task, 0)),
];

/** `rules` in a --tasks list stands for every rule-keeping task. */
export const TASK_GROUPS: Record<string, readonly string[]> = { rules: RULE_TASKS.map((task) => task.id) };

/** Every task that stands for a share of spend: what --all runs. */
export const weightedTasks = (all: readonly Task[] = TASKS): Task[] => all.filter((task) => task.weight > 0);

export function selectTasks(ids: readonly string[] | undefined, all: readonly Task[] = TASKS): Task[] {
  if (ids === undefined) return [...all];
  return ids.flatMap((id) => TASK_GROUPS[id] ?? [id]).map((id) => {
    const task = all.find((candidate) => candidate.id === id);
    if (task === undefined) throw new Error(`No task is called ${id}. Tasks: ${all.map((candidate) => candidate.id).join(", ")}.`);
    return task;
  });
}

/**
 * Fill a round: `count` tasks, each drawn in proportion to its weight. The
 * same task can be drawn more than once. A task of weight zero is never drawn.
 * `random` returns a number in [0, 1), as Math.random does.
 */
export function drawTasks(tasks: readonly Task[], count: number, random: () => number): Task[] {
  for (const task of tasks) {
    if (!Number.isFinite(task.weight) || task.weight < 0) throw new Error(`Task ${task.id} has an invalid weight: ${task.weight}.`);
  }
  const total = tasks.reduce((sum, task) => sum + task.weight, 0);
  if (total <= 0) throw new Error("No task has a weight above zero, so none can be drawn.");
  const drawn: Task[] = [];
  for (let index = 0; index < count; index += 1) {
    let mark = random() * total;
    let chosen = tasks.find((task) => task.weight > 0)!;
    for (const task of tasks) {
      if (task.weight <= 0) continue;
      chosen = task;
      if (mark < task.weight) break;
      mark -= task.weight;
    }
    drawn.push(chosen);
  }
  return drawn;
}

/** Each workload's weight (the sum over its tasks) and the total, for the report. */
export function workloadWeights(tasks: readonly Task[] = TASKS): { byWorkload: Record<string, number>; total: number } {
  const byWorkload: Record<string, number> = {};
  for (const task of tasks) byWorkload[task.workload] = (byWorkload[task.workload] ?? 0) + task.weight;
  return { byWorkload, total: tasks.reduce((sum, task) => sum + task.weight, 0) };
}
