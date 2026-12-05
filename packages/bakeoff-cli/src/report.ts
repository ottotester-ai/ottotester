/**
 * Bake-off report. Aggregates `results.csv` into per-(agent,
 * model) stats and emits a self-contained, date-stamped
 * `report-<date>-<time>.html` (see `reportFileName` / `uniqueReportFileName`).
 *
 * The report recommends a model PER worker agent on a quality↔cost
 * trade-off, each agent judged by its own metric (planner → PQI,
 * generator → TQI, healer → HQI). The auditor never appears: it's the
 * fixed scorer.
 *
 * `aggregate` is pure (unit-tested). `buildReportHtml` returns the full
 * HTML string; its client-side JS reads the injected `REPORT` object and
 * is written with string concatenation (no backticks / template literals)
 * so it sits cleanly inside this module's outer template literal.
 */
import { AGENT_METRIC, WORKER_AGENTS, type BakeoffWorkerAgent } from './types.js'

export interface ReportModelStat {
  name: string
  q: number
  /** Mean quality spread over the repeats: q ± `qSpread`. */
  qSpread: number
  /** Mean pass-rate (0–1) across this model's runs. */
  passRate: number
  cost: number
  dur: number
  runs: number
  qMin: number
  qMax: number
}
export interface ReportAgent {
  key: BakeoffWorkerAgent
  label: string
  metric: string
  defaultW: number
  note: string
  models: ReportModelStat[]
  /** True when two models' quality spreads overlap — the ranking isn't
   * decisive at the K repeats run. */
  inconclusive: boolean
}
export interface ReportData {
  summary: { runs: number; totalSpend: string; agents: number; models: number; date: string }
  agents: ReportAgent[]
}

const AGENT_LABEL: Record<BakeoffWorkerAgent, string> = {
  planner: 'Planner',
  generator: 'Generator',
  healer: 'Healer',
}
const AGENT_DEFAULT_W: Record<BakeoffWorkerAgent, number> = {
  planner: 0.75, // quality-critical
  generator: 0.5,
  healer: 0.35, // low sensitivity — cheap is usually fine
}
const AGENT_NOTE: Record<BakeoffWorkerAgent, string> = {
  planner: 'Plans the test. Quality-critical — a cheap model here cascades into worse generation.',
  generator: 'Writes the test code. A balanced pick usually wins.',
  healer: 'Repairs failing tests. Often low sensitivity — the cheap model loses little quality.',
}
const METRIC_DISPLAY: Record<'pqi' | 'tqi' | 'hqi', string> = { pqi: 'PQI', tqi: 'TQI', hqi: 'HQI' }

const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
const r1 = (n: number): number => Math.round(n * 10) / 10
const r2 = (n: number): number => Math.round(n * 100) / 100

/** Aggregate raw results.csv rows into the per-agent report data. */
export function aggregate(rows: Array<Record<string, string>>): ReportData {
  const agents: ReportAgent[] = []
  let totalCents = 0
  let latest = ''
  for (const row of rows) {
    totalCents += Number(row.costCents) || 0
    if (row.startedAt && row.startedAt > latest) latest = row.startedAt
  }

  for (const agent of WORKER_AGENTS) {
    const metricCol = AGENT_METRIC[agent]
    const agentRows = rows.filter((r) => r.agent === agent && r[metricCol] !== '' && !Number.isNaN(Number(r[metricCol])))
    if (agentRows.length === 0) continue

    const byModel = new Map<string, Record<string, string>[]>()
    for (const r of agentRows) {
      const list = byModel.get(r.model) ?? []
      list.push(r)
      byModel.set(r.model, list)
    }
    const models: ReportModelStat[] = [...byModel.entries()].map(([name, rs]) => {
      const qs = rs.map((r) => Number(r[metricCol]))
      const meanQ = mean(qs)
      return {
        name,
        q: Math.round(meanQ),
        // Half the min–max range — shown as q ± qSpread.
        qSpread: Math.round((Math.max(...qs) - Math.min(...qs)) / 2),
        passRate: r2(mean(rs.map((r) => Number(r.passRate) || 0))),
        cost: r2(mean(rs.map((r) => (Number(r.costCents) || 0) / 100))),
        dur: r1(mean(rs.map((r) => (Number(r.durationMs) || 0) / 1000))),
        runs: rs.length,
        qMin: Math.min(...qs),
        qMax: Math.max(...qs),
      }
    })
    models.sort((a, b) => b.q - a.q)
    // Inconclusive if any two models' quality spreads overlap.
    let inconclusive = false
    for (let i = 0; i < models.length - 1; i++) {
      if (models[i]!.qMin <= models[i + 1]!.qMax) {
        inconclusive = true
        break
      }
    }
    agents.push({
      key: agent,
      label: AGENT_LABEL[agent],
      metric: METRIC_DISPLAY[metricCol],
      defaultW: AGENT_DEFAULT_W[agent],
      note: AGENT_NOTE[agent],
      models,
      inconclusive,
    })
  }

  return {
    summary: {
      runs: rows.length,
      totalSpend: '$' + (totalCents / 100).toFixed(2),
      agents: agents.length,
      models: new Set(agents.flatMap((a) => a.models.map((m) => m.name))).size,
      date: latest ? latest.slice(0, 10) : '—',
    },
    agents,
  }
}

/** Build the self-contained report HTML (returned as a string; the caller
 * writes it under a date-stamped name — see `uniqueReportFileName`). */
export function buildReportHtml(data: ReportData): string {
  // Escaped so a model name or note containing `</script>` or a raw line
  // separator can't break out of the <script> tag or the JS string literal.
  const LS = String.fromCharCode(0x2028), PS = String.fromCharCode(0x2029)
  const json = JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(new RegExp(LS, 'g'), '\\u2028')
    .replace(new RegExp(PS, 'g'), '\\u2029')
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>OttoTester model bake-off</title>
<style>
:root{--bg:#0f1115;--surface:#171a21;--surface-2:#1e222b;--border:#2a2f3a;--border-strong:#3a4150;--text:#e6e9ef;--text-muted:#9aa3b2;--text-faint:#6b7280;--accent:#38bdf8;--good:#34d399;--warn:#fbbf24;--mono:ui-monospace,Menlo,Consolas,monospace}
*{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--text)}
.wrap{max-width:1040px;margin:0 auto;padding:28px 26px 80px}.mono{font-family:var(--mono)}
h1{font-size:21px;margin:0 0 2px;font-weight:650}.sub{font-size:12.5px;color:var(--text-muted);margin:0 0 18px}
.summary{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:20px}
.sc{background:var(--surface);border:1px solid var(--border);border-radius:9px;padding:11px 13px}.sc .k{font-size:10.5px;text-transform:uppercase;letter-spacing:.04em;color:var(--text-faint)}.sc .v{font-size:15px;font-weight:650;margin-top:3px}
.reco{background:var(--surface);border:1px solid var(--border-strong);border-radius:10px;padding:16px 18px;margin-bottom:14px}
.reco h2{font-size:13px;font-weight:700;letter-spacing:.03em;text-transform:uppercase;color:var(--text-faint);margin:0 0 3px}.reco .hint{font-size:11.5px;color:var(--text-muted);margin:0 0 14px}
.cfg{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
.cfgcard{background:var(--surface-2);border:1px solid var(--border);border-radius:9px;padding:11px 12px;cursor:pointer}.cfgcard.active{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent) inset}
.cfgcard .ag{font-size:11px;font-weight:700}.cfgcard .mdl{font-family:var(--mono);font-size:12px;font-weight:600;color:var(--accent);margin:6px 0 3px}.cfgcard .det{font-size:10.5px;color:var(--text-muted)}.cfgcard .lean{font-size:9.5px;margin-top:6px;color:var(--text-faint)}
.snippet{margin-top:12px;background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:10px 12px;font-family:var(--mono);font-size:11px;color:var(--text-muted);white-space:pre;overflow-x:auto}.snippet .key{color:var(--accent)}
.tabs{display:flex;gap:6px;border-bottom:1px solid var(--border);padding-bottom:10px;margin:22px 0 0}
.tab{font-size:12.5px;padding:7px 14px;border-radius:8px 8px 0 0;color:var(--text-muted);cursor:pointer;border:1px solid transparent;border-bottom:none}.tab.active{color:var(--text);background:var(--surface);border-color:var(--border)}
.tab .dot{display:inline-block;width:6px;height:6px;border-radius:50%;margin-left:6px}
.panel{background:var(--surface);border:1px solid var(--border);border-top:none;border-radius:0 0 10px 10px;padding:18px 20px}
.ahead{display:flex;align-items:baseline;gap:10px;margin-bottom:4px}.ahead .name{font-size:15px;font-weight:650}.ahead .metric{font-size:11px;color:var(--text-faint)}
.sens{font-size:12px;margin:6px 0 16px;padding:8px 11px;border-radius:7px}.sens.high{background:rgba(248,113,113,.08);border:1px solid rgba(248,113,113,.3);color:#fca5a5}.sens.low{background:rgba(52,211,153,.08);border:1px solid rgba(52,211,153,.3);color:#86efac}.sens.med{background:rgba(251,191,36,.08);border:1px solid rgba(251,191,36,.3);color:#fcd34d}
.flag{font-size:11px;color:var(--warn);margin:0 0 12px}
.split{display:grid;grid-template-columns:1.15fr 1fr;gap:18px;align-items:start}
.sliderrow{display:flex;align-items:center;gap:11px;margin-bottom:4px}.endlbl{font-size:11px;color:var(--text-muted);text-align:center}.endlbl b{display:block;color:var(--text);font-size:12px}
input[type=range]{flex:1;accent-color:var(--accent);height:6px}.wval{font-size:11px;color:var(--text-muted);text-align:center;margin:6px 0 12px}.wval b{color:var(--accent)}
svg{width:100%;height:auto;display:block}.axlbl{fill:var(--text-faint);font-size:10px}.gl{stroke:var(--border);stroke-width:.6}.dot{fill:var(--surface-2);stroke:var(--text-muted);stroke-width:1.5}.dot.win{fill:var(--accent);stroke:#fff;stroke-width:2}.dlabel{fill:var(--text-muted);font-size:9.5px;font-family:var(--mono)}.dlabel.win{fill:var(--text);font-weight:700}.frontier{fill:none;stroke:var(--border-strong);stroke-width:1;stroke-dasharray:3 3}
table{width:100%;border-collapse:collapse}th{text-align:left;font-size:10px;text-transform:uppercase;letter-spacing:.04em;color:var(--text-faint);font-weight:700;padding:0 9px 8px}th.num,td.num{text-align:right}td{padding:9px 9px;border-top:1px solid var(--border);font-size:12px}tr.win td{background:rgba(56,189,248,.06)}.rank{font-weight:700;color:var(--text-muted);width:20px}tr.win .rank{color:var(--accent)}
.scorebar{height:6px;border-radius:4px;background:var(--surface-2);overflow:hidden;min-width:64px}.scorebar>i{display:block;height:100%;background:var(--accent)}
.empty{color:var(--text-muted);font-size:13px;padding:30px 0}
</style></head><body><div class="wrap">
<h1>Model bake-off</h1><p class="sub" id="sub"></p>
<div class="summary" id="summary"></div>
<div class="reco"><h2>Recommended configuration</h2><p class="hint">One model per agent, at each agent's quality↔cost weighting below. Click a card or tab to tune it. The auditor isn't swept — it's the fixed scorer.</p><div class="cfg" id="cfg"></div><div class="snippet" id="snippet"></div></div>
<div class="tabs" id="tabs"></div><div class="panel" id="panel"></div>
</div>
<script>
var REPORT = ${json};
var AGENTS = REPORT.agents;
var active = AGENTS.length ? AGENTS[0].key : null;
var W = {}; AGENTS.forEach(function(a){ W[a.key] = a.defaultW; });
function shortName(n){ return n.split(':').pop().replace('google/',''); }
function agentByKey(k){ return AGENTS.filter(function(a){return a.key===k;})[0]; }
function norms(a){
  var qs=a.models.map(function(m){return m.q;}), cs=a.models.map(function(m){return m.cost;});
  var qlo=Math.min.apply(null,qs),qhi=Math.max.apply(null,qs),clo=Math.min.apply(null,cs),chi=Math.max.apply(null,cs);
  return { qN:function(m){return qhi===qlo?1:(m.q-qlo)/(qhi-qlo);}, cN:function(m){return chi===clo?1:(chi-m.cost)/(chi-clo);} };
}
function winnerFor(a){ var n=norms(a),w=W[a.key];
  return a.models.map(function(m){return {m:m,s:w*n.qN(m)+(1-w)*n.cN(m)};}).sort(function(x,y){return y.s-x.s;})[0].m; }
function dollars(c){ return '$'+c.toFixed(2); }
function renderConfig(){
  document.getElementById('cfg').innerHTML = AGENTS.map(function(a){
    var win=winnerFor(a), lean = W[a.key]>=0.6?'quality-leaning':(W[a.key]<=0.4?'cost-leaning':'balanced');
    return '<div class="cfgcard'+(a.key===active?' active':'')+'" data-k="'+a.key+'">'
      +'<div class="ag">'+a.label+'</div><div class="mdl">'+shortName(win.name)+'</div>'
      +'<div class="det">'+a.metric+' '+win.q+' · '+dollars(win.cost)+'/run</div>'
      +'<div class="lean">'+lean+' ('+Math.round(W[a.key]*100)+'% quality)</div></div>';
  }).join('');
  Array.prototype.forEach.call(document.querySelectorAll('.cfgcard'), function(c){ c.onclick=function(){ active=c.getAttribute('data-k'); renderAll(); }; });
  var lines = AGENTS.map(function(a){ return '  <span class="key">"'+a.key+'"</span>: "'+winnerFor(a).name+'"'; }).join(',\\n');
  document.getElementById('snippet').innerHTML = 'agentModels: {\\n'+lines+'\\n}';
}
function renderTabs(){
  document.getElementById('tabs').innerHTML = AGENTS.map(function(a){
    var s=shortName(winnerFor(a).name), c = s.indexOf('opus')===0?'#38bdf8':(s.indexOf('gpt')===0?'#34d399':'#fbbf24');
    return '<div class="tab'+(a.key===active?' active':'')+'" data-k="'+a.key+'">'+a.label+'<span class="dot" style="background:'+c+'"></span></div>';
  }).join('');
  Array.prototype.forEach.call(document.querySelectorAll('.tab'), function(t){ t.onclick=function(){ active=t.getAttribute('data-k'); renderAll(); }; });
}
function scatterSvg(a, winName){
  var cs=a.models.map(function(m){return m.cost;}), qs=a.models.map(function(m){return m.q;});
  var CMAX=Math.max.apply(null,cs)*1.15||1, QLO=Math.min.apply(null,qs)-6, QHI=Math.max.apply(null,qs)+4;
  var X0=52,X1=300,Y0=180,Y1=24;
  function px(c){return X0+(c/CMAX)*(X1-X0);} function py(q){return Y0-((q-QLO)/(QHI-QLO||1))*(Y0-Y1);}
  var sorted=a.models.slice().sort(function(x,y){return x.cost-y.cost;});
  var path='M '+sorted.map(function(m){return px(m.cost).toFixed(0)+' '+py(m.q).toFixed(0);}).join(' L ');
  var dots=a.models.map(function(m){ var win=m.name===winName,x=px(m.cost),y=py(m.q);
    return '<circle class="dot'+(win?' win':'')+'" cx="'+x+'" cy="'+y+'" r="'+(win?8:5.5)+'"/><text class="dlabel'+(win?' win':'')+'" x="'+x+'" y="'+(y-11)+'" text-anchor="middle">'+shortName(m.name)+'</text>';
  }).join('');
  return '<svg viewBox="0 0 320 200"><line class="gl" x1="'+X0+'" y1="'+Y0+'" x2="'+X1+'" y2="'+Y0+'"/><line class="gl" x1="'+X0+'" y1="'+Y1+'" x2="'+X0+'" y2="'+Y0+'"/><path class="frontier" d="'+path+'"/>'+dots
    +'<text class="axlbl" x="'+((X0+X1)/2)+'" y="196" text-anchor="middle">cost / run →</text>'
    +'<text class="axlbl" x="13" y="'+((Y0+Y1)/2)+'" text-anchor="middle" transform="rotate(-90 13 '+((Y0+Y1)/2)+')">'+a.metric+' →</text></svg>';
}
function leaderboard(a, winName){ var n=norms(a),w=W[a.key];
  var scored=a.models.map(function(m){return {m:m,s:w*n.qN(m)+(1-w)*n.cN(m)};}).sort(function(x,y){return y.s-x.s;});
  return '<table><thead><tr><th class="rank"></th><th>Model</th><th>Score</th><th class="num">'+a.metric+'</th><th class="num">Pass</th><th class="num">Cost</th><th class="num">Speed</th><th class="num">Runs</th></tr></thead><tbody>'
    +scored.map(function(r,i){ return '<tr class="'+(r.m.name===winName?'win':'')+'"><td class="rank">'+(i+1)+'</td><td class="mono">'+shortName(r.m.name)+'</td><td><div class="scorebar"><i style="width:'+Math.round(r.s*100)+'%"></i></div></td><td class="num">'+r.m.q+(r.m.qSpread?' <span style="color:var(--text-faint)">\\u00b1'+r.m.qSpread+'</span>':'')+'</td><td class="num">'+Math.round(r.m.passRate*100)+'%</td><td class="num">'+dollars(r.m.cost)+'</td><td class="num">'+r.m.dur+'s</td><td class="num">'+r.m.runs+'</td></tr>'; }).join('')
    +'</tbody></table>';
}
function renderPanel(){
  var a=agentByKey(active); if(!a){ document.getElementById('panel').innerHTML='<div class="empty">No data for any swept agent.</div>'; return; }
  var win=winnerFor(a), w=W[a.key];
  var byQ=a.models.slice().sort(function(x,y){return y.q-x.q;}), byC=a.models.slice().sort(function(x,y){return x.cost-y.cost;});
  var drop=byQ[0].q-byC[0].q, cls=drop>=20?'high':(drop<=6?'low':'med');
  var sensMsg='Quality sensitivity: dropping from <b>'+shortName(byQ[0].name)+'</b> to the cheapest <b>'+shortName(byC[0].name)+'</b> costs <b>'+drop+' '+a.metric+'</b> '
    +(drop>=20?'— this agent really wants the strong model.':(drop<=6?'— a cheap model is fine here.':'— a middling trade-off.'));
  var flag = a.inconclusive ? '<div class="flag">⚠ Inconclusive — some models\\u2019 quality spreads overlap at the repeats run; treat the ranking as soft.</div>' : '';
  document.getElementById('panel').innerHTML =
    '<div class="ahead"><span class="name">'+a.label+'</span><span class="metric">'+a.metric+'</span></div>'
    +'<div style="font-size:12px;color:var(--text-muted);margin-bottom:4px">'+a.note+'</div>'
    +'<div class="sens '+cls+'">'+sensMsg+'</div>'+flag
    +'<div class="split"><div><div class="sliderrow"><div class="endlbl"><b>Cheapest</b>cost</div><input type="range" id="sl" min="0" max="100" value="'+Math.round(w*100)+'"><div class="endlbl"><b>Best</b>quality</div></div>'
    +'<div class="wval"><b>'+Math.round(w*100)+'%</b> quality · '+Math.round((1-w)*100)+'% cost — recommends <b class="mono" style="color:var(--accent)">'+shortName(win.name)+'</b></div>'
    +scatterSvg(a,win.name)+'</div><div>'+leaderboard(a,win.name)+'</div></div>';
  var sl=document.getElementById('sl'); if(sl){ sl.oninput=function(){ W[active]=sl.value/100; renderAll(); }; }
}
function renderSummary(){
  document.getElementById('sub').textContent = REPORT.summary.agents+' worker agent(s) · '+REPORT.summary.models+' model(s) · '+REPORT.summary.runs+' runs · auditor fixed · '+REPORT.summary.date;
  var s=REPORT.summary;
  document.getElementById('summary').innerHTML =
    '<div class="sc"><div class="k">Runs</div><div class="v">'+s.runs+'</div></div>'
    +'<div class="sc"><div class="k">Total spend</div><div class="v">'+s.totalSpend+'</div></div>'
    +'<div class="sc"><div class="k">Agents swept</div><div class="v">'+s.agents+'</div></div>'
    +'<div class="sc"><div class="k">Models</div><div class="v">'+s.models+'</div></div>';
}
function renderAll(){ renderSummary(); renderConfig(); renderTabs(); renderPanel(); }
renderAll();
</script></body></html>`
}

/**
 * The base file name for a built report, stamped with the date and time it was
 * built — e.g. `report-2026-10-13-142305.html`. Running the report again gets a
 * new name instead of overwriting the earlier one. The time of day is in the
 * stamp too, so two reports built on the same day don't collide.
 *
 * `results.csv` is deliberately NOT stamped this way — it's the resume
 * journal, and a re-run has to find the rows an earlier run recorded, so its
 * name stays fixed.
 */
export function reportFileName(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  const date = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
  const time = `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  return `report-${date}-${time}.html`
}

/**
 * Pick a report name that is not already taken, so a build never overwrites an
 * earlier report — even two started within the same second, which share a
 * `reportFileName` stamp (seconds is the finest the stamp goes). Starts from
 * the stamped name and adds `-2`, `-3`, … only if needed.
 *
 * `taken` is injected (not a direct `fs` call) so this stays pure and
 * unit-testable; the command passes an `existsSync` probe. The caller still
 * writes with an exclusive-create flag, so a lost race between the probe and
 * the write fails loudly instead of clobbering.
 */
export function uniqueReportFileName(now: Date, taken: (name: string) => boolean): string {
  const base = reportFileName(now)
  if (!taken(base)) return base
  const stem = base.slice(0, -'.html'.length)
  for (let n = 2; ; n++) {
    const candidate = `${stem}-${n}.html`
    if (!taken(candidate)) return candidate
  }
}
