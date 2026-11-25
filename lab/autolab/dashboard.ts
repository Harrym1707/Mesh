/**
 * The lab dashboard: what is persisted, and nothing else.
 *
 * `dashboardData` reads the store; the page shows it. There are no example
 * figures: an empty lab shows zeros and an empty log.
 */

import { createServer, type Server } from "node:http";
import { listExperiments, listFindings, listHypotheses } from "./knowledge.js";
import { orchestratorState } from "./orchestrator.js";
import { listTasks } from "./queue.js";
import { ROLES, ROLE_IDS, type RoleId } from "./roles.js";
import { nowIso, parse, type Database } from "./store.js";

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
  metric: string;
  workload: string;
  measuredImprovement: number;
  basis: string;
  costUnitsSaved: number;
  inputTokensSaved: number;
  prUrl?: string;
};

/**
 * Validated optimisations: an experiment counts only when its baseline was
 * measured, the Evaluator passed it on its own measurements, the Red Team did
 * not block it, and its implementation was merged. Reports, findings and
 * unmerged branches never count.
 */
export function validatedOptimisations(db: Database): ValidatedOptimisation[] {
  const rows = db.prepare(`SELECT i.experiment_id, i.merged_at, i.pr_url, e.title, e.evaluation, e.red_team, e.results
    FROM implementations i JOIN experiments e ON e.id = i.experiment_id
    WHERE i.status IN ('merged', 'deployed') AND i.merged_at IS NOT NULL ORDER BY i.merged_at`).all();
  const out: ValidatedOptimisation[] = [];
  for (const row of rows) {
    const evaluation = parse<{ verdict?: string; metric?: string; workload?: string; measuredImprovement?: number; basis?: string } | undefined>(row.evaluation, undefined);
    const redTeam = parse<{ verdict?: string } | undefined>(row.red_team, undefined);
    const results = parse<{ baseline?: { workloads: { costUnits: number; inputTokens: number }[] }; experiment?: { workloads: { costUnits: number; inputTokens: number }[] } } | undefined>(row.results, undefined);
    if (evaluation?.verdict !== "pass" || redTeam === undefined || results?.baseline === undefined || results.experiment === undefined) continue;
    const total = (side: { workloads: { costUnits: number; inputTokens: number }[] }, key: "costUnits" | "inputTokens"): number =>
      side.workloads.reduce((sum, entry) => sum + entry[key], 0);
    out.push({
      experimentId: row.experiment_id as string,
      title: row.title as string,
      mergedAt: row.merged_at as string,
      metric: evaluation.metric ?? "",
      workload: evaluation.workload ?? "",
      measuredImprovement: evaluation.measuredImprovement ?? 0,
      basis: evaluation.basis ?? "SIMULATOR",
      costUnitsSaved: total(results.baseline, "costUnits") - total(results.experiment, "costUnits"),
      inputTokensSaved: total(results.baseline, "inputTokens") - total(results.experiment, "inputTokens"),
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
    const totals = db.prepare(`SELECT COUNT(*) AS runs, SUM(CASE WHEN r.outcome = 'succeeded' THEN 1 ELSE 0 END) AS ok, SUM(r.cost_usd) AS usd
      FROM task_runs r JOIN tasks t ON t.id = r.task_id WHERE t.role = ? AND r.finished_at IS NOT NULL`).get(id)!;
    const lastFailed = last !== undefined && last.outcome !== "succeeded";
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
  const findings = listFindings(db);
  const hypotheses = listHypotheses(db);
  const experiments = listExperiments(db);
  const implementations = db.prepare("SELECT i.*, e.title FROM implementations i JOIN experiments e ON e.id = i.experiment_id ORDER BY i.created_at DESC").all();

  const validated = validatedOptimisations(db);
  const perWeek: Record<string, number> = {};
  for (const entry of validated) perWeek[weekOf(entry.mergedAt)] = (perWeek[weekOf(entry.mergedAt)] ?? 0) + 1;
  const thisWeek = weekOf(at);

  return {
    generatedAt: at,
    orchestrator: state,
    workforce,
    research: {
      byStatus: count(findings),
      activeInvestigations: listTasks(db, { status: "running", role: "researcher" }).length + listTasks(db, { status: "queued", role: "researcher" }).length,
      awaitingValidation: findings.filter((finding) => finding.status === "discovered").length,
      recent: findings.slice(0, 12).map((finding) => ({ id: finding.id, topic: finding.topic, status: finding.status, impact: finding.expectedImpact ?? null, at: finding.discoveredAt })),
    },
    hypotheses: { byStatus: count(hypotheses), recent: hypotheses.slice(0, 10).map((entry) => ({ id: entry.id, statement: entry.statement, status: entry.status, metric: entry.metric, threshold: entry.threshold })) },
    experiments: {
      byStatus: count(experiments),
      recent: experiments.slice(0, 12).map((entry) => ({
        id: entry.id, title: entry.title, status: entry.status, branch: entry.branch ?? null,
        verdict: (entry.evaluation as { verdict?: string } | undefined)?.verdict ?? null,
        improvement: (entry.evaluation as { measuredImprovement?: number } | undefined)?.measuredImprovement ?? null,
        reason: entry.failureReason ?? null,
      })),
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
      cumulativeCostUnitsSaved: validated.reduce((sum, entry) => sum + entry.costUnitsSaved, 0),
      cumulativeInputTokensSaved: validated.reduce((sum, entry) => sum + entry.inputTokensSaved, 0),
      note: "Savings are per run of the lab's fixed benchmark, in base-input-token units, SIMULATOR. No live customer traffic has been measured.",
      validated,
    },
    activity: db.prepare("SELECT at, actor, kind, subject, message FROM activity ORDER BY id DESC LIMIT 120").all(),
  };
}

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Mesh Autonomous Lab</title><style>
:root{--bg:#f7f7f5;--card:#fff;--ink:#1c1c1a;--muted:#6b6b66;--line:#e4e4df;--ok:#1f7a4d;--bad:#b3261e;--warn:#9a6700;--accent:#3b4ccf}
@media(prefers-color-scheme:dark){:root{--bg:#141413;--card:#1e1e1c;--ink:#ecece6;--muted:#9a9a92;--line:#2e2e2b;--ok:#5fcf97;--bad:#ff8a80;--warn:#e3b341;--accent:#9aa5ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
main{max-width:1180px;margin:0 auto;padding:20px 16px 48px}h1{font-size:20px;margin:0 0 4px}h2{font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:26px 0 8px}
.sub{color:var(--muted)}.grid{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(200px,1fr))}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px}.big{font-size:26px;font-weight:650}
.pill{display:inline-block;border-radius:999px;padding:1px 8px;font-size:12px;border:1px solid var(--line)}
.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:6px 8px;border-top:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:500;font-size:12px}.scroll{overflow-x:auto}.log td{font-size:13px}.mono{font-family:ui-monospace,Menlo,monospace;font-size:12px}
</style></head><body><main>
<h1>Mesh Autonomous Optimisation Lab</h1><div class="sub" id="head">loading…</div>
<h2>Performance</h2><div class="grid" id="perf"></div><div class="sub" id="perfnote" style="margin-top:6px"></div>
<h2>Workforce</h2><div class="scroll"><table id="work"></table></div>
<h2>Research</h2><div class="grid" id="research"></div><div class="scroll"><table id="findings"></table></div>
<h2>Experiments</h2><div class="grid" id="exps"></div><div class="scroll"><table id="exptable"></table></div>
<h2>Engineering</h2><div class="scroll"><table id="eng"></table></div>
<h2>Activity</h2><div class="scroll"><table class="log" id="log"></table></div>
</main><script>
const esc=s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const cards=(o)=>Object.keys(o).length?Object.entries(o).map(([k,v])=>'<div class="card"><div class="sub">'+esc(k)+'</div><div class="big">'+esc(v)+'</div></div>').join(""):'<div class="card sub">nothing yet</div>';
const cls=s=>/succeed|pass|merged|approved|credible|supported|active|pr_/.test(s)?"ok":/fail|dead|reject|block|not_credible|refuted/.test(s)?"bad":"";
async function load(){
  const d=await (await fetch("/data")).json();const o=d.orchestrator;
  document.getElementById("head").innerHTML='Orchestrator <b class="'+(o.alive?"ok":"bad")+'">'+(o.alive?"running":"NOT running")+'</b>'+(o.lastTick?' · last tick '+esc(o.lastTick):'')+
    ' · queue '+o.queue.queued+' queued, '+o.queue.running+' running, '+o.queue.dead+' dead · spent today $'+o.spend.usd.toFixed(2)+' of $'+o.config.dailyBudgetUsd.toFixed(2)+
    (o.config.paused?' · <b class="warn">PAUSED</b>':'')+(o.heldBack?' · <span class="warn">'+esc(o.heldBack)+'</span>':'');
  const p=d.performance;
  document.getElementById("perf").innerHTML=cards({"Validated optimisations this week":p.validatedThisWeek,"Validated in total":p.validatedTotal,"Awaiting approval":p.awaitingApproval,
    "Benchmark cost units saved":Math.round(p.cumulativeCostUnitsSaved).toLocaleString(),"Benchmark input tokens saved":Math.round(p.cumulativeInputTokensSaved).toLocaleString()});
  document.getElementById("perfnote").textContent=p.note;
  document.getElementById("work").innerHTML='<tr><th>Agent</th><th>State</th><th>Current assignment</th><th>Last run</th><th>Runs</th><th>Spent</th></tr>'+d.workforce.map(w=>
    '<tr><td>'+esc(w.title)+'<div class="sub">'+esc(w.runtime)+'</div></td><td class="'+cls(w.state)+'">'+esc(w.state)+'</td><td>'+esc(w.assignment??"—")+'</td><td>'+(w.lastRun?'<span class="'+cls(w.lastRun.outcome)+'">'+esc(w.lastRun.outcome)+'</span> '+esc(w.lastRun.at)+'<div class="sub">'+esc(w.lastRun.title)+'</div>':'—')+
    '</td><td>'+w.succeeded+' / '+w.runs+'</td><td>$'+w.spentUsd.toFixed(2)+'</td></tr>').join("");
  document.getElementById("research").innerHTML=cards(Object.assign({"active investigations":d.research.activeInvestigations,"awaiting validation":d.research.awaitingValidation},d.research.byStatus));
  document.getElementById("findings").innerHTML=d.research.recent.length?'<tr><th>Finding</th><th>Status</th><th>Impact</th><th>Discovered</th></tr>'+d.research.recent.map(f=>'<tr><td>'+esc(f.topic)+'</td><td class="'+cls(f.status)+'">'+esc(f.status)+'</td><td>'+esc(f.impact??"")+'</td><td class="mono">'+esc(f.at)+'</td></tr>').join(""):"";
  document.getElementById("exps").innerHTML=cards(d.experiments.byStatus);
  document.getElementById("exptable").innerHTML=d.experiments.recent.length?'<tr><th>Experiment</th><th>Status</th><th>Evaluator</th><th>Why</th></tr>'+d.experiments.recent.map(e=>'<tr><td>'+esc(e.title)+'<div class="sub mono">'+esc(e.branch??"")+'</div></td><td class="'+cls(e.status)+'">'+esc(e.status)+'</td><td>'+(e.verdict?esc(e.verdict)+' '+(e.improvement==null?'':Number(e.improvement).toFixed(2)):'—')+'</td><td>'+esc(e.reason??"")+'</td></tr>').join(""):"";
  document.getElementById("eng").innerHTML=d.engineering.items.length?'<tr><th>Implementation</th><th>Status</th><th>Where</th></tr>'+d.engineering.items.map(i=>'<tr><td>'+esc(i.title)+'<div class="sub mono">'+esc(i.branch)+'</div></td><td class="'+cls(i.status)+'">'+esc(i.status)+'</td><td>'+(i.url?'<a href="'+esc(i.url)+'">'+esc(i.url)+'</a>':'—')+'</td></tr>').join(""):'<tr><td class="sub">No pull requests yet.</td></tr>';
  document.getElementById("log").innerHTML=d.activity.length?d.activity.map(a=>'<tr><td class="mono">'+esc(a.at.slice(0,19).replace("T"," "))+'</td><td>'+esc(a.actor)+'</td><td class="mono">'+esc(a.kind)+'</td><td>'+esc(a.message)+'</td></tr>').join(""):'<tr><td class="sub">Nothing has happened yet.</td></tr>';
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
