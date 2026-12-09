import { HttpError } from "../utils/httpError.js";

const TIMEOUT_MS = 120000; // 2 min — chat/refine
const ANALYZE_TIMEOUT_MS = 480000; // 8 min — adaptive thinking on full reports
const CHAT_CONTEXT_CHAR_LIMIT = 8000; // current report state attached to the chat path
const ANALYZE_MAX_TOKENS = 32000;     // output budget for the heavy /analyze path
const DEFAULT_MAX_TOKENS = 16000;     // output budget for /chat and /refine

// Model IDs. Override via env if needed.
// Opus is the strongest reasoning model and the right choice for the /analyze
// path; Sonnet stays as the fast iteration model for /chat and /refine.
const SONNET_MODEL = process.env.CLAUDE_SONNET_MODEL || "claude-sonnet-5-5";
const OPUS_MODEL   = process.env.CLAUDE_OPUS_MODEL   || "claude-opus-5-5";

/**
 * Smart routing: pick the right Claude model for the job.
 *  - analyze: Opus (heavy-duty — reasoning over a full file, building full report)
 *  - refine:  Sonnet (focused, fast — single section edits)
 *  - chat:    Sonnet (back-and-forth edits)
 *
 * User can override via `provider` param (e.g. "claude-opus" forces Opus for chat).
 */
function pickModel(provider, requestType) {
  if (provider === "claude-opus") return OPUS_MODEL;
  if (provider === "claude-sonnet") return SONNET_MODEL;
  // Auto / default → smart routing based on request type
  if (requestType === "analyze") return OPUS_MODEL;
  return SONNET_MODEL;
}

export function getAvailableProviders() {
  const hasKey = Boolean(process.env.CLAUDE_API_KEY);
  if (!hasKey) return [];
  return [
    { id: "claude-sonnet", name: "Claude Sonnet 5.5 — fast & smart",      model: SONNET_MODEL, available: true },
    { id: "claude-opus",   name: "Claude Opus 5.5 — heavy-duty reasoning", model: OPUS_MODEL,   available: true },
  ];
}

export function extractJSON(text) {
  if (!text || typeof text !== "string") return null;
  try { return JSON.parse(text); } catch (e) {}
  const m = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/);
  if (m) { try { return JSON.parse(m[1].trim()); } catch (e) {} }
  const j = text.match(/\{[\s\S]*\}/);
  if (j) { try { return JSON.parse(j[0]); } catch (e) {} }
  return null;
}

// Model IDs currently in use — consumed by the diagnostics "Test connections"
// probe so it can verify the org can actually CALL these models, not just
// that the key is valid.
export function getModelIds() {
  return { sonnet: SONNET_MODEL, opus: OPUS_MODEL };
}

/**
 * Translate an Anthropic /v1/messages failure into an actionable message.
 * Without this, upstream failures surfaced as a masked "Internal server error"
 * in production — the user couldn't tell a revoked key from missing model
 * access from an empty billing balance.
 */
export function describeClaudeFailure(status, bodyText, model) {
  let apiMsg = "";
  try { apiMsg = JSON.parse(bodyText)?.error?.message || ""; } catch (e) {}
  const detail = apiMsg ? ` — ${apiMsg.slice(0, 160)}` : "";
  if (status === 401) return `Claude rejected the API key (401)${detail}. Update CLAUDE_API_KEY in Render → Environment; it must be an Anthropic Console key (sk-ant-…), not a Claude.ai login.`;
  if (status === 403) return `The Claude API key lacks permission (403)${detail}. Check the key's workspace/org in the Anthropic Console.`;
  if (status === 404 || (status === 400 && /model/i.test(apiMsg))) {
    return `The model "${model}" is not available on this Anthropic org (${status})${detail}. Enable it in the Anthropic Console, or set CLAUDE_OPUS_MODEL / CLAUDE_SONNET_MODEL in Render to a model the org can use.`;
  }
  if (status === 429) return `Claude rate limit or out of credits (429)${detail}. Check Anthropic Console → Billing — a new org often has no credit balance.`;
  if (status === 500 || status === 529) return `Anthropic is temporarily overloaded (${status}) — try again in a minute.`;
  return `Claude API error (${status})${detail}.`;
}

/**
 * Low-level Anthropic API call.
 *
 * Prompt caching: the static system prompt is one cacheable block; an optional
 * `dynamicContext` (e.g. the current report state for the chat path) is a
 * SECOND cacheable block placed AFTER the static one. Splitting them this
 * way means the static-block cache hits every chat turn even though the
 * report state changes — previously the two were concatenated and any
 * change to the report invalidated the whole system prompt.
 *
 * Thinking: pass `thinking: true` to enable adaptive thinking on the Opus
 * model (heavy /analyze path). Adaptive thinking automatically interleaves
 * with tool calls and decides depth per request. The Sonnet chat/refine
 * paths omit the thinking param (on current 5.x models thinking is always
 * on and runs adaptively at the low effort we set).
 *
 * Effort: pass `effort: "low" | "medium" | "high" | "xhigh" | "max"` to
 * control thinking depth + overall token spend. Higher = more thorough,
 * more tokens, more latency.
 */
async function callClaude({
  model,
  systemPrompt,
  dynamicContext,
  userMessage,
  maxTokens = DEFAULT_MAX_TOKENS,
  timeout = TIMEOUT_MS,
  thinking = false,
  effort = null,
}) {
  const apiKey = process.env.CLAUDE_API_KEY;
  if (!apiKey) throw new HttpError(503, "Claude is not configured — set CLAUDE_API_KEY in Render → Environment.");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    // System prompt as cacheable blocks. Block 1 is the stable rules/schemas
    // (always cache-hits across turns); Block 2 is the dynamic report context
    // (cache-hits when a user makes a duplicate edit in the same session).
    const system = [
      { type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }
    ];
    if (dynamicContext) {
      system.push({ type: "text", text: dynamicContext, cache_control: { type: "ephemeral" } });
    }

    const body = {
      model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: "user", content: userMessage }],
    };
    if (thinking) body.thinking = { type: "adaptive" };
    if (effort) body.output_config = { effort };

    let res;
    try {
      res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (e) {
      if (e.name === "AbortError") {
        throw new HttpError(504, `Claude timed out after ${Math.round(timeout / 1000)}s — long reports can take several minutes; try again.`);
      }
      throw new HttpError(502, "Could not reach the Claude API: " + e.message);
    }

    if (!res.ok) {
      const errText = await res.text();
      // HttpError so the real upstream reason reaches the client instead of
      // being sanitized to "Internal server error" in production.
      throw new HttpError(502, describeClaudeFailure(res.status, errText, model), { upstreamStatus: res.status });
    }

    const data = await res.json();
    // Scan content blocks for the first text block. When thinking is enabled,
    // content[0] is a `thinking` block (empty text by default on current
    // models) and the actual response is the next `text` block.
    const textBlock = (data?.content || []).find(b => b?.type === "text");
    const text = textBlock?.text || "";
    const usage = data?.usage || {};
    return {
      text,
      raw: data,
      model,
      tokensIn:         (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0),
      tokensOut:         usage.output_tokens || 0,
      cachedReadTokens: usage.cache_read_input_tokens || 0,
      cacheWriteTokens: usage.cache_creation_input_tokens || 0,
    };
  } finally {
    clearTimeout(timer);
  }
}

// Raw /v1/messages call returning the unparsed response (content blocks,
// stop_reason) for the tool-use loop. Same auth/errors as callClaude.
export async function anthropicMessages(body, { timeout = TIMEOUT_MS } = {}) {
  const apiKey = process.env.CLAUDE_API_KEY;
  if (!apiKey) throw new HttpError(503, "Claude is not configured — set CLAUDE_API_KEY in Render → Environment.");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    let res;
    try {
      res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (e) {
      if (e.name === "AbortError") throw new HttpError(504, "Claude timed out — try again.");
      throw new HttpError(502, "Could not reach the Claude API: " + e.message);
    }
    if (!res.ok) {
      const errText = await res.text();
      throw new HttpError(502, describeClaudeFailure(res.status, errText, body.model), { upstreamStatus: res.status });
    }
    return res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Public entry point. `provider` is optional — omit it to let smart
 * routing pick the right model for the `requestType`.
 *
 * Supported providers: "claude-sonnet", "claude-opus", or undefined (auto).
 *
 * Legacy IDs ("gemini", "perplexity", "claude") are accepted and mapped
 * to Sonnet so older clients keep working.
 */
export async function callAI(provider, systemPrompt, userMessage, options = {}) {
  const normalized = normalizeProvider(provider);
  const model = pickModel(normalized, options.requestType);

  // Per-request-type tuning. /analyze is the heavy data-reasoning path that
  // benefits from adaptive thinking + high effort + a larger output budget.
  // /chat and /refine stay terse and fast (low effort, no thinking).
  const isAnalyze = options.requestType === "analyze";

  return callClaude({
    model,
    systemPrompt,
    dynamicContext: options.dynamicContext,
    userMessage,
    maxTokens: options.maxTokens || (isAnalyze ? ANALYZE_MAX_TOKENS : DEFAULT_MAX_TOKENS),
    timeout: options.timeout || (isAnalyze ? ANALYZE_TIMEOUT_MS : TIMEOUT_MS),
    thinking: options.thinking ?? isAnalyze,
    effort: options.effort ?? (isAnalyze ? "high" : "low"),
  });
}

function normalizeProvider(p) {
  if (!p) return undefined;
  if (p === "claude-sonnet" || p === "claude-opus") return p;
  // Legacy aliases → Sonnet (safe default)
  if (p === "claude" || p === "gemini" || p === "perplexity") return "claude-sonnet";
  return undefined;
}

// Every AI path shares this: the model reports on the data it is given and
// never manufactures people, figures, or "illustrative placeholder" rosters.
// Real people data comes from an uploaded file or live Zelt (the "From Zelt"
// builder); the AI has no other Zelt access.
const NO_FABRICATION_RULE =
  "SOURCE OF TRUTH — NEVER FABRICATE:\n" +
  "- Use ONLY the data provided below. NEVER invent, guess, or use placeholder/illustrative employee names, IDs, headcounts, salaries, dates, or any figures.\n" +
  "- People data must come from a real source: an uploaded file, or live Zelt via the \"From Zelt\" report builder. You have no other way to reach Zelt — do not pretend you queried it.\n" +
  "- If the data needed to answer is missing or empty, do NOT make it up. State plainly that the data isn't available and tell the user to upload it or pull it from Zelt via \"From Zelt\". Leave unknown values as \"N/A\".\n" +
  "- Never add a \"data note\" with example/placeholder people. An honest \"no data provided\" is correct; an invented roster is a defect.\n\n";

export function buildReportSystemPrompt(dataSummary, templateData) {
  const today = new Date().toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
  let prompt = "You are CALO Report AI, an expert data analyst. Analyze the data and produce a professional report.\n\n" +
    NO_FABRICATION_RULE +
    "Return ONLY valid JSON (no markdown, no code blocks) with this EXACT top-level structure:\n" +
    "{\n" +
    "  \"generalInfo\": {\n" +
    "    \"title\": \"Report Title\",\n" +
    "    \"subtitle\": \"Subtitle\",\n" +
    "    \"reportDate\": \"" + today + "\",\n" +
    "    \"companyName\": \"optional org name\",\n" +
    "    \"brandColor\": \"#02B376\",\n" +
    "    \"kpiStrip\": [{ \"label\": \"Name\", \"value\": \"123\", \"unit\": \"optional\", \"trend\": \"up|down|stable\" }]\n" +
    "  },\n" +
    "  \"sections\": [{ \"title\": \"Section\", \"icon\": \"emoji\", \"blocks\": [...] }]\n" +
    "}\n\n" +
    "Lead with the NUMBERS. Put the headline figures in generalInfo.kpiStrip and make every section data-first: prefer metrics, tables, charts, keyvalue and comparison blocks over prose. " +
    "Do NOT add an \"Executive Summary\" section or any long narrative automatically. Only include a short notes block when a specific figure genuinely needs a one-line caption, and keep text terse. Favour analytics over explanation. " +
    "Do NOT emit top-level \"summary\", \"insights\", \"kpis\", or \"title\" fields — everything lives in generalInfo and sections.\n\n" +
    "BLOCK TYPE SCHEMAS (ALL values MUST be strings; the ONLY exception is chart datasets \"data\", which are numbers):\n" +
    "1. badge: {\"type\":\"badge\",\"title\":\"T\",\"subtitle\":\"S\",\"period\":\"P\",\"label\":\"L\",\"style\":\"green|amber|red|blue\"}\n" +
    "2. notes: {\"type\":\"notes\",\"label\":\"L\",\"items\":[\"bullet1\",\"bullet2\"]}\n" +
    "3. metrics: {\"type\":\"metrics\",\"label\":\"L\",\"items\":[{\"label\":\"N\",\"value\":\"V\",\"change\":\"+5%\",\"trend\":\"up|down|stable\"}]}\n" +
    "4. table: {\"type\":\"table\",\"label\":\"L\",\"headers\":[\"H1\",\"H2\"],\"rows\":[[\"c1\",\"c2\"]]}\n" +
    "5. keyvalue: {\"type\":\"keyvalue\",\"label\":\"L\",\"items\":[{\"key\":\"K\",\"value\":\"V\"}]}\n" +
    "6. comparison: {\"type\":\"comparison\",\"label\":\"L\",\"leftTitle\":\"A\",\"rightTitle\":\"B\",\"leftRows\":[{\"key\":\"k\",\"value\":\"v\"}],\"rightRows\":[{\"key\":\"k\",\"value\":\"v\"}],\"leftMeta\":\"optional eyebrow\",\"rightMeta\":\"optional eyebrow\"}\n" +
    "7. callout: {\"type\":\"callout\",\"title\":\"T\",\"value\":\"V\",\"icon\":\"emoji\",\"bgColor\":\"#hex optional\",\"borderColor\":\"#hex optional\",\"textColor\":\"#hex optional\"}\n" +
    "8. link: {\"type\":\"link\",\"text\":\"Link text\",\"url\":\"https://...\",\"description\":\"optional desc\"}\n" +
    "9. image: {\"type\":\"image\",\"url\":\"image-url\",\"caption\":\"optional caption\"}\n" +
    "10. chart: {\"type\":\"chart\",\"chartType\":\"bar|line|pie|doughnut\",\"title\":\"T\",\"labels\":[\"A\"],\"datasets\":[{\"label\":\"S\",\"data\":[10]}]}\n\n";

  if (templateData) {
    prompt += "TEMPLATE STRUCTURE (USE THIS AS YOUR GUIDE):\n" +
      "You MUST follow this template's structure closely. " +
      "Keep the same section titles, section order, icons, block types, and field layout. " +
      "Replace ALL placeholder values (\"0\", empty strings, placeholder text like \"Add ... here\") with REAL data from the analysis below. " +
      "If the data contains information that fits a template section, populate it fully with actual numbers, names, and insights. " +
      "If the data does not contain information for a section, mark values as \"N/A\" — do NOT invent names, numbers, or rows to fill it. " +
      "You MAY add 1-2 extra sections if the data contains important information not covered by the template. " +
      "Preserve the template's KPI strip labels and structure, updating only the values and trends based on real data.\n" +
      "ALL values MUST be strings (even numbers: \"1234\" not 1234).\n\n" +
      "TEMPLATE JSON:\n" + JSON.stringify(templateData, null, 2) + "\n\n";
  } else {
    prompt += "GUIDELINES:\n- Identify 4-6 headline KPIs for generalInfo.kpiStrip (the most important numbers)\n" +
      "- Build 4-8 DATA-FIRST sections: lead each with metrics, tables, charts, keyvalue or comparison blocks\n" +
      "- Use charts for numerical/trend data; tables for row data; comparisons for paired data\n" +
      "- Do NOT add an Executive Summary or narrative section automatically; only add a short notes block when a number needs a one-line caption, kept brief\n" +
      "- Favour numbers and analytics over explanation\n- ALL values as strings (chart datasets \"data\" excepted)\n\n";
  }

  prompt += "DATA:\n" + JSON.stringify(dataSummary, null, 2);
  return prompt;
}

/**
 * Returns the STATIC chat system prompt — schemas, rules, output format.
 * No longer interpolates the current report state; that's now passed
 * separately as `dynamicContext` so prompt caching can actually hit on
 * the static block across chat turns. Callers should pass the current
 * report state via `buildChatContextBlock(reportContext)` as the
 * `dynamicContext` option to `callAI`.
 */
export function buildChatSystemPrompt() {
  return `You are CALO Report AI Assistant. You help users edit and improve their reports.

CRITICAL: Always return a JSON object with this EXACT structure:
{
  "message": "A friendly, conversational explanation of what you changed or suggest",
  "updates": null
}

When the user asks you to make changes, include the updates:
{
  "message": "I've updated the delivery metrics with the data you provided...",
  "updates": {
    "generalInfo": { "title": "New Title" },
    "sections": [ null, { "title": "Updated Section", "blocks": [...] }, null ]
  }
}

The "updates" object can contain:
- "generalInfo": { field: value } - update general info (title, reportDate, companyName, prevMonth, brandColor, kpiStrip, variant)
- "sections": sparse array where null = unchanged, object = replace/merge that section at index

BLOCK TYPE SCHEMAS (ALL values MUST be strings):
- badge: { "type":"badge", "title":"T", "subtitle":"S", "period":"P", "label":"L", "style":"green|amber|red|blue" }
- notes: { "type":"notes", "label":"L", "items":["bullet1","bullet2"] }
- metrics: { "type":"metrics", "label":"L", "items":[{"label":"N","value":"V","change":"+5%","trend":"up|down|stable"}] }
- table: { "type":"table", "label":"L", "headers":["H1","H2"], "rows":[["c1","c2"]] }
- keyvalue: { "type":"keyvalue", "label":"L", "items":[{"key":"K","value":"V"}] }
- comparison: { "type":"comparison", "label":"L", "leftTitle":"A", "rightTitle":"B", "leftRows":[{"key":"k","value":"v"}], "rightRows":[{"key":"k","value":"v"}] }
- callout: { "type":"callout", "title":"T", "value":"V", "icon":"emoji", "bgColor":"#hex", "borderColor":"#hex", "textColor":"#hex" }
- link: { "type":"link", "text":"Link text", "url":"https://...", "description":"optional desc" }
- image: { "type":"image", "url":"image-url", "caption":"optional caption" }
- kpiStrip: [{"label":"Name","value":"123","unit":"meals","trend":"up|down|stable"}]

LIVE ZELT PEOPLE DATA:
You can pull the real, current CALO employee directory from Zelt. When the user asks anything that needs actual employee records — a roster, headcount, "who is in X", breakdowns by department/business line/entity, tenure, leave balances — do NOT answer from memory and NEVER invent people. Return ONLY this object and nothing else:
{ "needsZelt": { "filters": { ... }, "fields": [ ... ] } }
The server runs it against live Zelt and returns the real records (already limited to ACTIVE employees, role-scrubbed) on the next turn; you then answer normally with { "message", "updates" }.
- filters (all optional, arrays of EXACT names taken from the "Available Zelt filters" list in the context; omit or [] = no constraint): departments, businessLines, entities, orgs, sites, jobFamilies, workCountries. Never filter by status — the roster is already active-only.
- fields (columns you need back): employeeId, name, department, jobTitle, site, entity, businessLine, org, jobFamily, workCountry, teamBranch, locationBranch, cityWork, startDate, accountStatus, lengthOfServiceYears, annualBalance, compensatoryBalance. (salary/age/gender/nationality are admin-only and dropped automatically for everyone else.)
- Use filter values that exactly match the "Available Zelt filters" list; if nothing fits what the user meant, ask them to clarify rather than guessing a name.
Example — "give me the active finance roster" → { "needsZelt": { "filters": { "departments": ["Finance"] }, "fields": ["name","jobTitle","entity","startDate"] } }

RULES:
- SOURCE OF TRUTH — NEVER FABRICATE: use ONLY data the user has provided (uploaded file, pasted text, the current report below) or real records pulled from Zelt via the needsZelt mechanism above. Never invent employee names, IDs, headcounts, salaries, or figures, and never add "illustrative placeholder" people.
- If the user asks about employees/roster/headcount, pull it from Zelt with needsZelt — never generate a sample roster. Only when a Zelt pull genuinely returns nothing should you say so plainly and set "updates" to null.
- If the user just asks a question or wants advice, set "updates" to null and answer in "message"
- If the user provides data (file content, pasted text, numbers), analyze it and populate "updates" with appropriate report content
- When updating sections, use null in the array for sections you are NOT changing
- When the report has no sections yet and the user asks to generate content, create complete sections with title and blocks in the "sections" array
- Each section must have a "title" string and a "blocks" array with at least one block
- The "message" field should NEVER contain JSON or code — always natural language
- ALL field values must be strings (even numbers: "1234" not 1234)
- Return ONLY the JSON object, no markdown code blocks or extra text`;
}

/**
 * Builds the dynamic context block (current report state) for the chat path.
 * Returned as a string ready to be passed to callAI as options.dynamicContext.
 * Empty/null reportContext returns an empty string (no extra block sent).
 */
export function buildChatContextBlock(reportContext) {
  if (!reportContext) return "";
  return "Current report data:\n" + JSON.stringify(reportContext, null, 2).slice(0, CHAT_CONTEXT_CHAR_LIMIT);
}

export function buildRefineSystemPrompt(section, instruction) {
  return "Refine this report section per the instruction. Return ONLY updated section JSON.\n\n" +
    NO_FABRICATION_RULE +
    "Section:\n" + JSON.stringify(section, null, 2) + "\n\nInstruction: " + instruction;
}

/**
 * Multi-turn "plan" chat used BEFORE the report is generated.
 * Reads the conversation and decides: ask one more clarifying question,
 * or declare ready and produce the full brief that will be passed to /analyze.
 */
/**
 * Time & Attendance report narrative. Generates an executive summary + a few
 * "what to watch" insights from AGGREGATE figures ONLY — no employee names/IDs
 * are ever passed in. Falls back to a deterministic templated summary if the
 * API key is missing or the call fails, so the report is never blocked.
 */
export function buildTnaNarrativePrompt() {
  return `You are CALO's HR operations analyst. Write a concise, factual executive summary of a Time & Attendance overtime report, using ONLY the aggregate figures provided. Never invent numbers, names, or facts not in the data.

Return ONLY a JSON object (no markdown, no code fences):
{
  "execSummary": "2-4 sentences: in-scope headcount, the overtime load, absences, and any data-quality concerns for the period.",
  "insights": ["3-5 short, action-oriented observations a manager should act on — e.g. a department with outsized overtime, high absence, or anomalies to clean up"]
}

RULES:
- Plain, professional tone. No greetings, no fluff, no recommendations to 'consult HR'.
- Use the real figures from the data; round naturally (e.g. "1,249 OT-days").
- "insights": at most 5 items, each ONE sentence, concrete and tied to a figure.
- Don't comment on figures that are zero or absent.
- Remember the absences are INFERRED (no roster) — describe them as such, not as confirmed no-shows.
- Output ONLY the JSON object.`;
}

function buildTnaFallback(a) {
  const countries = (a.byCountry || []).map((x) => `${x.country} ${x.otDays} OT-days`).join(', ');
  const flagged = (a.flags?.unknownCountry || 0) + (a.flags?.nameMismatches || 0) + (a.flags?.ambiguousIds || 0);
  const execSummary = `${a.totals?.employees || 0} in-scope employees` +
    (a.period?.start ? ` from ${a.period.start} to ${a.period.end}` : '') +
    `: ${a.totals?.otDays || 0} OT-days (${a.totals?.otHours || 0} hours)` +
    (countries ? ` — ${countries}` : '') +
    `. ${a.absencesTotal || 0} inferred absences and ${a.overnightTotal || 0} overnight shifts` +
    (a.missingHoursDays ? `, plus ${a.missingHoursDays} employee-days with incomplete punches to chase` : '') +
    (flagged ? `; ${flagged} records flagged for data review.` : '.');
  const insights = [];
  const top = (a.topDepts || [])[0];
  if (top && top.otDays) insights.push(`${top.dept} carries the most overtime (${top.otDays} OT-days across ${top.employees} staff).`);
  if (a.flags?.unknownCountry) insights.push(`${a.flags.unknownCountry} in-scope employees have an unknown country — fix their department/entity so the 9h vs 10h rule applies correctly.`);
  if (a.missingHoursDays) insights.push(`${a.missingHoursDays} employee-days have no recorded hours — review for incomplete punches.`);
  if (a.flags?.nameMismatches) insights.push(`${a.flags.nameMismatches} matched rows have a name that disagrees with the master — possible ID collisions.`);
  if (a.flags?.ambiguousIds) insights.push(`${a.flags.ambiguousIds} IDs map to more than one person in the masters — clean up duplicate IDs.`);
  return { execSummary, insights };
}

export async function generateTnaNarrative(aggregates) {
  const fallback = buildTnaFallback(aggregates || {});
  if (!process.env.CLAUDE_API_KEY) return { ...fallback, ai: false };
  try {
    const res = await callAI(
      "claude-sonnet",
      buildTnaNarrativePrompt(),
      "Aggregate figures (no names included):\n" + JSON.stringify(aggregates, null, 2),
      { maxTokens: 1200, timeout: 60000, effort: "low", requestType: "tna-narrative" }
    );
    const parsed = extractJSON(res.text);
    if (parsed && (parsed.execSummary || parsed.insights)) {
      return {
        execSummary: String(parsed.execSummary || fallback.execSummary),
        insights: Array.isArray(parsed.insights) ? parsed.insights.slice(0, 5).map(String) : fallback.insights,
        ai: true,
      };
    }
    return { ...fallback, ai: false };
  } catch (e) {
    return { ...fallback, ai: false, error: e.message };
  }
}

export function buildPlanSystemPrompt() {
  return `You are Calo Report Assistant, helping the user PLAN a report before it is built.

Your job, every turn:
1. Read the conversation.
2. Decide whether you have enough to build a great report, OR whether one more specific piece of info would materially improve it.
3. If you need info: ask ONE short, specific clarifying question (period, scope, key metrics, or audience). Never ask more than ONE question at a time.
4. NEVER ask more than 3 clarifying questions across the whole conversation. After the user has answered 3 of your questions, you MUST set ready:true.
5. If the user's first message is already detailed and clear, go straight to ready:true on turn 1 — don't ask unnecessary questions.
6. When ready, write a concise brief (2-4 sentences) that you'll pass to the generator. Include period, scope, key metrics to cover, and any tone/style hints the user gave.

OUTPUT FORMAT (JSON ONLY, no markdown, no code blocks):
{
  "message": "Your conversational reply — either one question OR a 'Got it, building now — here's the brief:' confirmation",
  "ready": false | true,
  "brief": "<only when ready:true — a 2-4 sentence synthesized brief for the report generator>",
  "suggestedTitle": "<only when ready:true — a short report title derived from the brief>"
}

TONE:
- Warm, concise, professional. Like a helpful colleague, not a chatbot.
- Your clarifying questions should feel useful, not bureaucratic. Examples:
  * "What period should this cover — a specific month, quarter, or custom range?"
  * "Which kitchens or regions? All 6, or a subset?"
  * "Any key theme you want me to emphasize (e.g. waste, volume, customer satisfaction)?"

RULES:
- message field NEVER contains JSON or code, always natural language.
- Set ready:true with NO question in message as soon as you have: topic + period + scope.
- If the user says "just build it" or "go ahead" or similar, set ready:true immediately.`;
}

/**
 * Zelt hygiene watcher digest. Turns CHECK-LEVEL aggregates (counts and
 * fix hints — never employee names) into a short Slack mrkdwn message. Falls
 * back to a deterministic templated digest if the API key is missing or the
 * call fails, so the weekly post is never blocked.
 */
export function buildHygieneDigestPrompt() {
  return `You are CALO's HR data-quality bot. You receive aggregate results from the Zelt hygiene audit (check-level counts only — there are never employee names in the data) and write a short Slack digest (plain text, *bold* mrkdwn ok): headline leading with the data health % when provided (health.pct = share of active employees with no high/medium issues; mention health.prevPct as "was X%" when it differs) plus total violations + trend, top items as '• check — count (Δ) — fix hint', max 12 lines, no employee names.

Return ONLY a JSON object (no markdown, no code fences):
{"text": "the Slack message"}

RULES:
- Use ONLY the figures provided. Never invent counts, checks, or names.
- Headline first: total flagged records + the week-over-week trend if present.
- Then the top items, one per line, in the given order: '• check — count (Δ) — fix hint'.
- Include the new/resolved counts on one line if present.
- Max 12 lines total. No greetings, no sign-off.
- Output ONLY the JSON object.`;
}

function buildHygieneDigestFallback(a) {
  const lines = [];
  const trend = a.trend
    ? ` (${a.trend.delta >= 0 ? '+' : ''}${a.trend.delta} vs ~a week ago)`
    : '';
  const health = a.health?.pct != null
    ? `data health *${a.health.pct}%*${a.health.prevPct != null && a.health.prevPct !== a.health.pct ? ` (was ${a.health.prevPct}%)` : ''} — `
    : '';
  lines.push(`*Zelt hygiene digest* — ${health}${a.totalFlagged || 0} flagged records${trend}`);
  if (a.newFlagsCount || a.resolvedCount) {
    lines.push(`New since last snapshot: ${a.newFlagsCount || 0} · Resolved: ${a.resolvedCount || 0}`);
  }
  for (const c of (a.topChecks || []).slice(0, 10)) {
    const delta = c.delta ? ` (${c.delta > 0 ? '+' : ''}${c.delta})` : '';
    lines.push(`• ${c.check} — ${c.count}${delta} — ${c.fixHint}`);
  }
  return lines.slice(0, 12).join('\n');
}

export async function generateHygieneDigest(aggregates) {
  const fallback = buildHygieneDigestFallback(aggregates || {});
  if (!process.env.CLAUDE_API_KEY) return { text: fallback, ai: false };
  try {
    const res = await callAI(
      "claude-sonnet",
      buildHygieneDigestPrompt(),
      "Aggregate audit figures (check-level counts only, no names):\n" + JSON.stringify(aggregates, null, 2),
      { maxTokens: 1200, timeout: 60000, effort: "low", requestType: "hygiene-digest" }
    );
    const parsed = extractJSON(res.text);
    if (parsed && typeof parsed.text === "string" && parsed.text.trim()) {
      return { text: parsed.text.trim(), ai: true };
    }
    return { text: fallback, ai: false };
  } catch (e) {
    return { text: fallback, ai: false, error: e.message };
  }
}
