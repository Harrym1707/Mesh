/**
 * The lab dashboard: what is persisted, and nothing else.
 *
 * `dashboardData` reads the store; the page shows it. There are no example
 * figures: an empty lab shows zeros and an empty log.
 */

import { createServer, type Server } from "node:http";
import { listExperiments, listFindings, listHypotheses } from "./knowledge.js";
import { orchestratorState } from "./orchestrator.js";
import { latestDiagnosis } from "./pipeline.js";
import { listTasks } from "./queue.js";
import { ROLES, ROLE_IDS, type RoleId } from "./roles.js";
import { CLASS_LABEL, renderDiagnosis } from "./sandbox-read.js";
import { getSetting, nowIso, parse, type Database } from "./store.js";

/** The Monday (UTC) that starts the ISO week containing `iso`. */
export function weekOf(iso: string): string {
  const date = new Date(iso);
  const day = (date.getUTCDay() + 6) % 7;
  const monday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - day));
  return monday.toISOString().slice(0, 10);
}

export type ValidatedOptimisation = {
  experimentId: string;
  title: string;
  mergedAt: string;
  workload: string;
  /** Points of the pass-through cost saved on the targeted workload (repeat phase), against main. */
  savedPoints: number;
  /** The same over every weighted workload measured, when the full round gave one. */
  weightedSavedPoints: number | null;
  basis: string;
  prUrl?: string;
};

/**
 * Validated optimisations: an experiment counts only when the sandbox passed
 * it against main on every weighted workload and a human merged it. A pass on
 * a simulated or replayed bench, a report, a finding and an unmerged branch
 * never count.
 */
export function validatedOptimisations(db: Database): ValidatedOptimisation[] {
  const rows = db.prepare(`SELECT i.experiment_id, i.merged_at, i.pr_url, e.title, e.evaluation
    FROM implementations i JOIN experiments e ON e.id = i.experiment_id
    WHERE i.status IN ('merged', 'deployed') AND i.merged_at IS NOT NULL ORDER BY i.merged_at`).all();
  const out: ValidatedOptimisation[] = [];
  for (const row of rows) {
    const evaluation = parse<{ verdict?: string; basis?: string; scope?: string; workload?: string; measuredImprovement?: number; weightedDifferencePoints?: number | null } | undefined>(row.evaluation, undefined);
    if (evaluation?.verdict !== "pass" || evaluation.basis !== "SANDBOX" || evaluation.scope !== "full") continue;
    out.push({
      experimentId: row.experiment_id as string,
      title: row.title as string,
      mergedAt: row.merged_at as string,
      workload: evaluation.workload ?? "",
      savedPoints: evaluation.measuredImprovement ?? 0,
      weightedSavedPoints: typeof evaluation.weightedDifferencePoints === "number" ? -evaluation.weightedDifferencePoints : null,
      basis: "SANDBOX",
      ...(row.pr_url ? { prUrl: row.pr_url as string } : {}),
    });
  }
  return out;
}

export function dashboardData(db: Database, at: string = nowIso()): Record<string, unknown> {
  const state = orchestratorState(db, at);
  const running = listTasks(db, { status: "running" });
  const workforce = ROLE_IDS.map((id: RoleId) => {
    const current = running.find((task) => task.role === id);
    const last = db.prepare(`SELECT r.outcome, r.finished_at, r.cost_usd, t.title FROM task_runs r JOIN tasks t ON t.id = r.task_id
      WHERE t.role = ? AND r.finished_at IS NOT NULL ORDER BY r.id DESC LIMIT 1`).get(id);
    const totals = db.prepare(`SELECT COUNT(*) AS runs, SUM(CASE WHEN r.outcome IN ('succeeded', 'deferred') THEN 1 ELSE 0 END) AS ok, SUM(r.cost_usd) AS usd
      FROM task_runs r JOIN tasks t ON t.id = r.task_id WHERE t.role = ? AND r.finished_at IS NOT NULL`).get(id)!;
    const lastFailed = last !== undefined && last.outcome !== "succeeded" && last.outcome !== "deferred";
    return {
      role: id, title: ROLES[id].title, runtime: ROLES[id].runtime,
      state: current ? "active" : lastFailed ? "failed" : "idle",
      assignment: current ? current.title : null,
      lastRun: last ? { outcome: last.outcome, at: last.finished_at, title: last.title } : null,
      runs: Number(totals.runs ?? 0), succeeded: Number(totals.ok ?? 0), spentUsd: Number(totals.usd ?? 0),
    };
  });

  const count = <T extends { status: string }>(items: T[]): Record<string, number> =>
    items.reduce<Record<string, number>>((acc, item) => ({ ...acc, [item.status]: (acc[item.status] ?? 0) + 1 }), {});
  const hypotheses = listHypotheses(db);
  const experiments = listExperiments(db);
  const implementations = db.prepare("SELECT i.*, e.title FROM implementations i JOIN experiments e ON e.id = i.experiment_id ORDER BY i.created_at DESC").all();
  const diagnosis = latestDiagnosis(db);

  const validated = validatedOptimisations(db);
  const perWeek: Record<string, number> = {};
  for (const entry of validated) perWeek[weekOf(entry.mergedAt)] = (perWeek[weekOf(entry.mergedAt)] ?? 0) + 1;
  const thisWeek = weekOf(at);

  return {
    generatedAt: at,
    orchestrator: state,
    workforce,
    diagnosis: diagnosis === undefined ? null : {
      at: diagnosis.at, runs: diagnosis.runs, from: diagnosis.from, to: diagnosis.to,
      sources: parse<string[]>(getSetting(db, "diagnosis.sources"), []),
      targets: diagnosis.targets.slice(0, 8).map((target) => ({ ...target, bucket: CLASS_LABEL[target.costClass] })),
      unmeasured: diagnosis.unmeasured,
      text: renderDiagnosis(diagnosis),
    },
    // Research the seven-role loop recorded before 2026-11-29. Kept as history; nothing here drives work now.
    earlier: { findings: count(listFindings(db)) },
    hypotheses: { byStatus: count(hypotheses), recent: hypotheses.slice(0, 10).map((entry) => ({ id: entry.id, statement: entry.statement, status: entry.status, metric: entry.metric, threshold: entry.threshold })) },
    experiments: {
      byStatus: count(experiments),
      recent: experiments.slice(0, 12).map((entry) => {
        const evaluation = entry.evaluation as { verdict?: string; basis?: string; scope?: string; measuredImprovement?: number } | undefined;
        return {
          id: entry.id, title: entry.title, status: entry.status, branch: entry.branch ?? null,
          verdict: evaluation?.verdict ?? null, basis: evaluation?.basis ?? null, scope: evaluation?.scope ?? null,
          savedPoints: evaluation?.basis === "SANDBOX" ? evaluation.measuredImprovement ?? null : null,
          reason: entry.failureReason ?? null,
        };
      }),
    },
    engineering: {
      byStatus: implementations.reduce<Record<string, number>>((acc, row) => ({ ...acc, [row.status as string]: (acc[row.status as string] ?? 0) + 1 }), {}),
      items: implementations.slice(0, 12).map((row) => ({ experiment: row.experiment_id, title: row.title, branch: row.branch, status: row.status, url: row.pr_url, mergedAt: row.merged_at })),
    },
    performance: {
      validatedThisWeek: perWeek[thisWeek] ?? 0,
      validatedPerWeek: perWeek,
      validatedTotal: validated.length,
      awaitingApproval: implementations.filter((row) => row.status === "pr_ready" || row.status === "pr_open").length,
      note: "A validated optimisation passed the sandbox against main on every weighted workload and was merged by a human. Savings are points of the pass-through cost in sandbox runs (API-rate equivalents), not anyone's invoice.",
      validated,
    },
    activity: db.prepare("SELECT at, actor, kind, subject, message FROM activity ORDER BY id DESC LIMIT 120").all(),
  };
}

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Mesh Lab</title><style>
:root{--bg:#f7f7f5;--card:#fff;--ink:#1c1c1a;--muted:#6b6b66;--line:#e4e4df;--ok:#1f7a4d;--bad:#b3261e;--warn:#9a6700;--accent:#3b4ccf}
@media(prefers-color-scheme:dark){:root{--bg:#141413;--card:#1e1e1c;--ink:#ecece6;--muted:#9a9a92;--line:#2e2e2b;--ok:#5fcf97;--bad:#ff8a80;--warn:#e3b341;--accent:#9aa5ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
main{max-width:1180px;margin:0 auto;padding:20px 16px 48px}h1{font-size:20px;margin:0 0 4px}h2{font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:26px 0 8px}
.sub{color:var(--muted)}.grid{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(200px,1fr))}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px}.big{font-size:26px;font-weight:650}
.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:6px 8px;border-top:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:500;font-size:12px}.scroll{overflow-x:auto}.log td{font-size:13px}.mono{font-family:ui-monospace,Menlo,monospace;font-size:12px}
pre{margin:0;white-space:pre;overflow-x:auto;font:12px/1.5 ui-monospace,Menlo,monospace}
</style></head><body><main>
<h1>Mesh Lab: working from sandbox results</h1><div class="sub" id="head">loading…</div>
<h2>Performance</h2><div class="grid" id="perf"></div><div class="sub" id="perfnote" style="margin-top:6px"></div>
<h2>Roles</h2><div class="scroll"><table id="work"></table></div>
<h2>Diagnosis: where the cost sits</h2><div class="card"><pre id="diag"></pre></div>
<h2>Experiments</h2><div class="grid" id="exps"></div><div class="scroll"><table id="exptable"></table></div>
<h2>Pull requests</h2><div class="scroll"><table id="eng"></table></div>
<h2>Activity</h2><div class="scroll"><table class="log" id="log"></table></div>
</main><script>
const esc=s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const cards=(o)=>Object.keys(o).length?Object.entries(o).map(([k,v])=>'<div class="card"><div class="sub">'+esc(k)+'</div><div class="big">'+esc(v)+'</div></div>').join(""):'<div class="card sub">nothing yet</div>';
const cls=s=>/succeed|pass|merged|approved|supported|active|pr_/.test(s)?"ok":/fail|dead|reject|refuted/.test(s)?"bad":"";
async function load(){
  const d=await (await fetch("/data")).json();const o=d.orchestrator;
  document.getElementById("head").innerHTML='Orchestrator <b class="'+(o.alive?"ok":"bad")+'">'+(o.alive?"running":"NOT running")+'</b>'+(o.lastTick?' · last tick '+esc(o.lastTick):'')+
    ' · queue '+o.queue.queued+' queued, '+o.queue.running+' running, '+o.queue.dead+' dead · agent spend today $'+o.spend.usd.toFixed(2)+' of $'+o.config.dailyBudgetUsd.toFixed(2)+
    ' · sandbox runs '+o.sandbox.usedHour+' this hour of '+o.config.sandboxRunsPerHour+', '+o.sandbox.usedDay+' today of '+o.config.dailySandboxRuns+
    (o.config.paused?' · <b class="warn">PAUSED</b>':'')+(o.hold?' · <b class="warn">holding until '+esc(o.hold.until)+'</b>: '+esc(o.hold.reason):'')+
    (o.heldBack&&!o.hold?' · <span class="warn">'+esc(o.heldBack)+'</span>':'')+(o.idle?' · idle: '+esc(o.idle):'');
  const p=d.performance;
  document.getElementById("perf").innerHTML=cards({"Validated optimisations this week":p.validatedThisWeek,"Validated in total":p.validatedTotal,"Awaiting the Command Center":p.awaitingApproval});
  document.getElementById("perfnote").textContent=p.note;
  document.getElementById("work").innerHTML='<tr><th>Role</th><th>State</th><th>Current assignment</th><th>Last run</th><th>Runs</th><th>Spent</th></tr>'+d.workforce.map(w=>
    '<tr><td>'+esc(w.title)+'<div class="sub">'+esc(w.runtime)+'</div></td><td class="'+cls(w.state)+'">'+esc(w.state)+'</td><td>'+esc(w.assignment??"—")+'</td><td>'+(w.lastRun?'<span class="'+cls(w.lastRun.outcome)+'">'+esc(w.lastRun.outcome)+'</span> '+esc(w.lastRun.title):'—')+
    '</td><td>'+w.succeeded+' / '+w.runs+'</td><td>$'+w.spentUsd.toFixed(2)+'</td></tr>').join("");
  document.getElementById("diag").textContent=d.diagnosis?d.diagnosis.text+'\\n\\nRead '+d.diagnosis.at+' from: '+d.diagnosis.sources.join(", "):"No diagnosis yet.";
  document.getElementById("exps").innerHTML=cards(d.experiments.byStatus);
  document.getElementById("exptable").innerHTML=d.experiments.recent.length?'<tr><th>Experiment</th><th>Status</th><th>Judge</th><th>Why</th></tr>'+d.experiments.recent.map(e=>'<tr><td>'+esc(e.title)+'<div class="sub mono">'+esc(e.branch??"")+'</div></td><td class="'+cls(e.status)+'">'+esc(e.status)+'</td><td>'+(e.verdict?'<span class="'+cls(e.verdict)+'">'+esc(e.verdict)+'</span> '+esc(e.basis??"")+(e.savedPoints!=null?' '+e.savedPoints.toFixed(1)+' pts':''):'—')+'</td><td>'+esc(e.reason??"")+'</td></tr>').join(""):'<tr><td class="sub">no experiments yet</td></tr>';
  document.getElementById("eng").innerHTML=d.engineering.items.length?'<tr><th>Lever</th><th>Status</th><th>Where</th></tr>'+d.engineering.items.map(i=>'<tr><td>'+esc(i.title)+'<div class="sub mono">'+esc(i.branch)+'</div></td><td class="'+cls(i.status)+'">'+esc(i.status)+'</td><td class="mono">'+esc(i.url??"")+'</td></tr>').join(""):'<tr><td class="sub">nothing has passed the sandbox yet</td></tr>';
  document.getElementById("log").innerHTML=d.activity.length?d.activity.map(a=>'<tr><td class="mono">'+esc(a.at.slice(0,19).replace("T"," "))+'</td><td>'+esc(a.actor)+'</td><td class="mono">'+esc(a.kind)+'</td><td>'+esc(a.message)+'</td></tr>').join(""):'<tr><td class="sub">no activity yet</td></tr>';
}
load();setInterval(load,5000);
</script></body></html>`;

/** Serve the dashboard on the loopback interface only. */
export function serveDashboard(db: Database, port = 8797): Promise<{ server: Server; url: string }> {
  const server = createServer((request, response) => {
    if (request.url === "/data") {
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify(dashboardData(db)));
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(PAGE);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` }));
  });
}
