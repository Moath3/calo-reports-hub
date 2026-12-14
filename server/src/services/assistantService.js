// Read-only natural-language data assistant over the live Zelt datasets.
// The AI only PLANS (which dataset + which filters); the server executes the plan
// deterministically, so every number comes from Zelt, never the model. Salary stays
// admin-only because the plan runs through runReport's own role scrub.
import { runReport, runHeadcount, getDimensions, resolveManager } from './zeltReport.js';
import { getMobility } from './zeltMobility.js';
import { callAI, extractJSON, getAvailableProviders, anthropicMessages, getModelIds } from './aiService.js';

const DATASETS = {
  roster: 'People roster — any list/count of staff, with filters, grouping, leave balances, and (admin only) salary. Use for "who / how many" people questions.',
  headcount: 'Official headcount (clean roster, test/ghost accounts removed). Supports a point-in-time month via asOf "2026-MM". Ignores filters.',
  turnover: 'Mobility / turnover over the rolling 12 months: leavers, turnover %, and breakdowns by org / business line / department.',
};

const FILTER_KEYS = ['entities', 'departments', 'businessLines', 'orgs', 'jobFamilies', 'workCountries', 'sites'];
const GROUP_FIELDS = ['businessLine', 'department', 'entity', 'org'];
const ROSTER_DEFAULT_FIELDS = ['employeeId', 'name', 'jobTitle', 'department', 'entity', 'businessLine', 'org', 'accountStatus'];
const ROW_CAP = 500;

const cap = (arr) => (arr.length > ROW_CAP ? { rows: arr.slice(0, ROW_CAP), capped: true } : { rows: arr, capped: false });
const aggKey = (g) => 'by' + g.charAt(0).toUpperCase() + g.slice(1); // businessLine -> byBusinessLine
const cols = (keys) => keys.map((k) => ({ key: k, label: k }));
const fmt = (v) => (typeof v === 'number' ? v.toLocaleString() : String(v ?? ''));

async function dimensions() {
  const d = await getDimensions();
  if (!d.ready) { const e = new Error('People index is still building — try again in a moment.'); e.code = 'INDEX_BUILDING'; throw e; }
  return d.dimensions;
}

// Map the model's filter values onto the exact dimension strings (case-insensitive),
// dropping anything that doesn't exist so a mis-read filter can't silently skew a count.
function normalizeFilters(filters = {}, dims = {}) {
  const out = {}; const dropped = [];
  for (const key of FILTER_KEYS) {
    const vals = Array.isArray(filters[key]) ? filters[key] : [];
    if (!vals.length) continue;
    const canon = new Map((dims[key] || []).map((d) => [String(d).toLowerCase(), d]));
    const keep = [];
    for (const v of vals) {
      const hit = canon.get(String(v).toLowerCase());
      if (hit) keep.push(hit); else dropped.push(`${key}:${v}`);
    }
    if (keep.length) out[key] = keep;
  }
  return { filters: out, dropped };
}

function plannerPrompt(dims, isAdmin) {
  const list = (a = []) => (a.length ? a.slice(0, 60).join(', ') + (a.length > 60 ? `, …(+${a.length - 60})` : '') : '(none)');
  return `You translate an HR data question into a JSON query plan. You NEVER answer with numbers — a separate system runs the query and returns the real data. Pick ONE dataset and the filters/options that best fit the question.

DATASETS:
${Object.entries(DATASETS).map(([k, v]) => `- ${k}: ${v}`).join('\n')}

FILTER VALUES (use the EXACT strings below; each filter is an array; omit a filter that wasn't asked for):
- entities: ${list(dims.entities)}
- departments: ${list(dims.departments)}
- businessLines: ${list(dims.businessLines)}
- orgs: ${list(dims.orgs)}
- jobFamilies: ${list(dims.jobFamilies)}
- workCountries: ${list(dims.workCountries)}
- sites: ${list(dims.sites)}

Return STRICT JSON only, no prose, no code fences:
{"dataset":"roster|headcount|turnover|null",
 "filters":{"entities":[],"departments":[],"businessLines":[],"orgs":[],"jobFamilies":[],"workCountries":[],"sites":[]},
 "fields":["name","jobTitle","department","entity","businessLine","org","accountStatus","startDate","email","annualBalance","compensatoryBalance"${isAdmin ? ',"salaryMonthly","currency"' : ''}],
 "groupBy":"businessLine|department|entity|org|null",
 "view":"summary|leavers|byOrg|byBusinessLine|byDept|null",
 "asOf":"2026-MM|null",
 "note":"one short line on how you read the question",
 "reply":"only when dataset is null: a short reply saying what you CAN pull"}

RULES:
- Use the FEWEST filters that answer the question. Map each distinct concept to exactly ONE filter, and never add a filter the user did not name (above all org or businessLine). All filters are ANDed, so an extra one silently zeroes the count.
- A country or city is ONE location filter — pick workCountries, else sites, else entities — never org/businessLine, and never two location filters at once. e.g. "CX in Bahrain" = departments:["Customer Experience"], workCountries:["Bahrain"], nothing else.
- roster: set "fields" (default ${JSON.stringify(ROSTER_DEFAULT_FIELDS)}). For "by X" / "breakdown" / "per X" / "how many in each", set "groupBy" (only the group + count is returned).
- turnover: set "view" (default "summary"); use "leavers" for "who left".
- headcount: set "asOf" for a past month ("2026-MM"), else null for current.
${isAdmin ? '- Salary fields allowed (this user is an admin).' : '- NEVER include salary/pay fields; this user is not an admin.'}
- If the question is not about people data, set dataset to null and fill "reply".`;
}

export async function planQuery(question, history = [], isAdmin = false) {
  if (!getAvailableProviders().length) { const e = new Error('AI provider not configured (set CLAUDE_API_KEY).'); e.code = 'NO_AI'; throw e; }
  const dims = await dimensions();
  const convo = (history || []).slice(-6).map((m) => `${m.role === 'assistant' ? 'A' : 'Q'}: ${m.content}`).join('\n');
  const user = (convo ? convo + '\n' : '') + 'Q: ' + String(question || '').slice(0, 1000);
  const r = await callAI(undefined, plannerPrompt(dims, isAdmin), user, { requestType: 'assistant-plan', maxTokens: 700 });
  const plan = extractJSON(r.text);
  if (!plan || typeof plan !== 'object') { const e = new Error('Could not understand the question — try rephrasing.'); e.code = 'NO_PLAN'; throw e; }
  return plan;
}

export async function runPlan(plan, isAdmin = false) {
  const dims = await dimensions();
  const { filters, dropped } = normalizeFilters(plan.filters, dims);
  if (plan.dataset === 'roster') return rosterResult(plan, filters, dropped, isAdmin);
  if (plan.dataset === 'headcount') return headcountResult(plan, dropped);
  if (plan.dataset === 'turnover') return turnoverResult(plan, filters, dropped);
  const e = new Error('No dataset selected.'); e.code = 'NO_DATASET'; throw e;
}

function summaryFromAgg(agg) {
  const s = [{ label: 'Headcount', value: agg.headcount }];
  if (agg.annualBalance) s.push({ label: 'Avg annual leave', value: `${agg.annualBalance.avgDays}d` });
  if (agg.compensatoryBalance) s.push({ label: 'Avg comp', value: `${agg.compensatoryBalance.avgDays}d` });
  for (const x of agg.salary || []) s.push({ label: `Payroll ${x.currency}/mo`, value: x.totalMonthly.toLocaleString() });
  return s;
}

async function rosterResult(plan, filters, dropped, isAdmin) {
  const fields = Array.isArray(plan.fields) && plan.fields.length ? plan.fields : ROSTER_DEFAULT_FIELDS;
  let reportsToNote = null;
  if (plan.reportsTo) {
    const mgr = resolveManager(plan.reportsTo);
    filters = { ...filters, managerIds: [mgr ? mgr.userId : '__none__'] };
    reportsToNote = mgr ? `Direct reports of ${mgr.name}.` : `Manager "${plan.reportsTo}" not found — check the email or name.`;
  }
  const res = await runReport({ filters, fields, isAdmin });
  const notes = [];
  if (reportsToNote) notes.push(reportsToNote);
  if (dropped.length) notes.push(`Ignored unknown filters: ${dropped.join(', ')}`);
  if (res.sensitiveDenied) notes.push('Salary columns hidden (admin only).');
  if (res.count === 0) {
    const n = Object.keys(filters).length;
    notes.push(n > 1
      ? `0 people match all ${n} filters at once — the combination is likely too narrow (filters are ANDed). Try removing one.`
      : '0 people match that filter — check the spelling or value.');
  }
  const source = `Zelt live roster index · index ${res.indexAgeMinutes}m old`;

  if (plan.groupBy && GROUP_FIELDS.includes(plan.groupBy)) {
    const groups = res.aggregates[aggKey(plan.groupBy)] || [];
    const { rows, capped } = cap(groups.map((g) => ({ [plan.groupBy]: g.key, count: g.count })));
    return { columns: cols([plan.groupBy, 'count']), rows, total: groups.length, capped,
      summary: [{ label: 'Total', value: res.count }], source, asOf: res.generatedAt, notes };
  }
  let listed = res.rows;
  if (plan.sort && plan.sort.field) {
    const f = plan.sort.field, dir = plan.sort.dir === 'asc' ? 1 : -1;
    listed = [...listed].sort((a, b) => {
      const av = a[f], bv = b[f];
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
      return String(av ?? '').localeCompare(String(bv ?? '')) * dir;
    });
  }
  if (Number.isFinite(plan.limit) && plan.limit > 0) {
    listed = listed.slice(0, plan.limit);
    notes.push(`Top ${plan.limit}${plan.sort?.field ? ` by ${plan.sort.field}` : ''} of ${res.count}.`);
  }
  const { rows, capped } = cap(listed);
  return { columns: cols(res.fields), rows, total: res.count, capped,
    summary: summaryFromAgg(res.aggregates), source, asOf: res.generatedAt, notes };
}

async function headcountResult(plan, dropped) {
  const asOf = /^2026-(0[1-9]|1[0-2])$/.test(plan.asOf || '') ? plan.asOf : null;
  const res = await runHeadcount(asOf);
  const { rows, capped } = cap(res.rows);
  const notes = dropped.length ? [`Ignored unknown filters: ${dropped.join(', ')}. Headcount ignores filters — use the roster dataset to filter.`] : [];
  return {
    columns: cols(['employeeId', 'name', 'position', 'department', 'businessLine', 'org', 'startDate']),
    rows, total: res.count, capped,
    summary: [{ label: asOf ? `Headcount ${asOf}` : 'Headcount now', value: res.count }],
    source: `Zelt headcount roster${asOf ? ` · as of ${asOf}` : ''} · index ${res.indexAgeMinutes}m old`,
    asOf: res.generatedAt, notes,
  };
}

async function turnoverResult(plan, filters, dropped) {
  const m = await getMobility(false, filters);
  const notes = dropped.length ? [`Ignored unknown filters: ${dropped.join(', ')}`] : [];
  const asOf = m.asOf || new Date().toISOString();
  const source = 'Zelt mobility · rolling 12 months';
  const summary = Object.entries(m.totals || {}).slice(0, 4).map(([k, v]) => ({ label: k, value: fmt(v) }));

  if (plan.view === 'leavers') {
    const leavers = Array.isArray(m.leavers) ? m.leavers : [];
    const keys = leavers.length ? Object.keys(leavers[0]).filter((k) => !k.startsWith('_')) : ['name', 'date'];
    const { rows, capped } = cap(leavers);
    return { columns: cols(keys), rows, total: leavers.length, capped,
      summary: [{ label: 'Leavers (12m)', value: leavers.length }], source, asOf, notes };
  }
  const byView = { byOrg: 'byOrg', byBusinessLine: 'byBusinessLine', byDept: 'byDept' };
  if (byView[plan.view] && Array.isArray(m[byView[plan.view]])) {
    const groups = m[byView[plan.view]].map((g) => (g && g.key != null ? { group: g.key, count: g.count ?? g.leavers ?? 0 } : g));
    const { rows, capped } = cap(groups);
    return { columns: cols(rows.length ? Object.keys(rows[0]) : ['group', 'count']), rows, total: groups.length, capped,
      summary, source, asOf, notes };
  }
  // summary view: the totals object as metric/value rows
  const rows = Object.entries(m.totals || {}).map(([metric, value]) => ({ metric, value: fmt(value) }));
  return { columns: cols(['metric', 'value']), rows, total: rows.length, capped: false, summary, source, asOf, notes };
}

// ---- Conversational agent (tool-calling) ----------------------------------
// The model converses and calls query_people when it needs figures; runPlan
// executes deterministically so every number comes from Zelt, not the model.
const AGENT_MAX_TURNS = 5;
const TOOL_ROWS_TO_MODEL = 40;

function agentTool(isAdmin) {
  return {
    name: 'query_people',
    description:
      'Query LIVE CALO people data from Zelt and get exact rows back. '
      + 'datasets: "roster" (list or count staff; filter, groupBy, leave balances'
      + (isAdmin ? ', salary' : '') + '); "headcount" (clean official count, optional past month via asOf); '
      + '"turnover" (leavers / turnover % / breakdowns, rolling 12 months). '
      + 'All filters are ANDed — use the fewest that capture the question. Every figure you report must come from a result of this tool.',
    input_schema: {
      type: 'object',
      properties: {
        dataset: { type: 'string', enum: ['roster', 'headcount', 'turnover'] },
        filters: { type: 'object', description: 'Arrays of EXACT dimension values. Keys: entities, departments, businessLines, orgs, jobFamilies, workCountries, sites. A location is ONE of these, never two at once.' },
        fields: { type: 'array', items: { type: 'string' }, description: 'roster columns, e.g. employeeId, name, email, jobTitle, department, entity, businessLine, org, manager, managerEmail, accountStatus, startDate, annualBalance, compensatoryBalance' + (isAdmin ? ', salaryMonthly, currency' : '') + '. Include employeeId/email/manager when the user wants a people list.' },
        reportsTo: { type: 'string', description: "roster: a manager's work email, employee ID, or full name — returns their DIRECT reports (people whose manager is that person)" },
        groupBy: { type: 'string', enum: GROUP_FIELDS, description: 'roster: return only each group + its count' },
        view: { type: 'string', enum: ['summary', 'leavers', 'byOrg', 'byBusinessLine', 'byDept'], description: 'turnover view' },
        asOf: { type: 'string', description: 'headcount: a 2026 month "2026-MM"' },
        sort: { type: 'object', properties: { field: { type: 'string' }, dir: { type: 'string', enum: ['asc', 'desc'] } }, description: 'roster: sort the FULL matched set, e.g. {field:"annualBalance",dir:"desc"}' },
        limit: { type: 'number', description: 'roster: keep only the top N after sorting (for "who has the most ...")' },
      },
      required: ['dataset'],
    },
  };
}

function agentSystem(dims, isAdmin) {
  const list = (a = []) => (a && a.length ? a.slice(0, 60).join(', ') + (a.length > 60 ? `, …(+${a.length - 60})` : '') : '(none)');
  return `You are the CALO People Data Assistant. Answer HR questions about staff using LIVE Zelt data by calling the query_people tool, then reply in plain language.

HARD RULES:
- Every number, name, or figure you state MUST come from a query_people result in THIS conversation. Never estimate, recall, or infer a figure — if you haven't queried it, query it first.
- Filters are ANDed. Use the FEWEST filters that fit; map each concept to ONE filter; a country or city is ONE location filter (workCountries, else sites, else entities), never also an org/businessLine and never two location filters together. Don't add filters the user didn't ask for.
- Compare groups by calling the tool once per group. For "who/which has the most/least X", query the field with sort (desc/asc) and a small limit.
- For "who reports to <person>" / "<person>'s team", query roster with reportsTo set to their work email or full name (returns their direct reports). employeeId, email, manager and managerEmail are roster fields — include them when the user wants a list of people with contact/ID details.
- ${isAdmin ? 'You MAY request salary fields.' : 'This user is NOT an admin — never request or mention salary or pay.'}
- Lead with the answer in one or two sentences. The data table is shown to the user separately, so summarise and highlight — do not relist every row.
- If a query returns 0, say so and either suggest which filter to drop or try one sensible alternative (e.g. site/entity instead of workCountry).

VALID FILTER VALUES (use these EXACT strings):
- entities: ${list(dims.entities)}
- departments: ${list(dims.departments)}
- businessLines: ${list(dims.businessLines)}
- orgs: ${list(dims.orgs)}
- jobFamilies: ${list(dims.jobFamilies)}
- workCountries: ${list(dims.workCountries)}
- sites: ${list(dims.sites)}`;
}

function compactForModel(data) {
  return {
    total: data.total,
    shown: Math.min(data.rows.length, TOOL_ROWS_TO_MODEL),
    columns: data.columns.map((c) => c.label),
    rows: data.rows.slice(0, TOOL_ROWS_TO_MODEL).map((r) => data.columns.map((c) => r[c.key] ?? null)),
    summary: data.summary,
    notes: data.notes,
    source: data.source,
  };
}

export async function runAgent({ question, history = [], isAdmin = false }) {
  if (!getAvailableProviders().length) { const e = new Error('AI provider not configured (set CLAUDE_API_KEY).'); e.code = 'NO_AI'; throw e; }
  const dims = await dimensions(); // throws INDEX_BUILDING until the roster is warm
  const system = agentSystem(dims, isAdmin);
  const tools = [agentTool(isAdmin)];
  const model = getModelIds().sonnet;
  const messages = [
    ...(history || []).slice(-10).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '').slice(0, 4000) })),
    { role: 'user', content: String(question || '').slice(0, 1000) },
  ];
  const results = [];

  for (let turn = 0; turn < AGENT_MAX_TURNS; turn++) {
    const data = await anthropicMessages({ model, max_tokens: 2000, system, messages, tools, output_config: { effort: 'low' } });
    const content = data?.content || [];
    const toolUses = content.filter((b) => b.type === 'tool_use');
    if (!toolUses.length) {
      const text = content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      return { message: text || 'I could not find an answer.', results };
    }
    messages.push({ role: 'assistant', content });
    const toolResults = [];
    for (const tu of toolUses) {
      try {
        const out = await runPlan({ ...(tu.input || {}), filters: tu.input?.filters || {} }, isAdmin);
        results.push({ interpreted: { dataset: tu.input.dataset, filters: tu.input.filters || {}, groupBy: tu.input.groupBy, view: tu.input.view }, ...out });
        toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: JSON.stringify(compactForModel(out)) });
      } catch (e) {
        if (e.code === 'INDEX_BUILDING') throw e;
        toolResults.push({ type: 'tool_result', tool_use_id: tu.id, is_error: true, content: e.message || 'query failed' });
      }
    }
    messages.push({ role: 'user', content: toolResults });
  }
  return { message: 'That took too many steps — try asking a narrower question.', results };
}
