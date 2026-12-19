// Офлайн-симулятор n8n workflow для локальных тестов JSON-копии.
// Выполняет реальные jsCode нод Code и выражения ={{ ... }} в vm, реальные связи графа, IF/Switch,
// и подменяет Postgres / Telegram / HTTP / ExecuteWorkflow моками. Сети здесь нет вообще.

import vm from "node:vm";
import crypto from "node:crypto";

const MONTHS_RU = [
  "января", "февраля", "марта", "апреля", "мая", "июня",
  "июля", "августа", "сентября", "октября", "ноября", "декабря",
];
const WEEKDAYS_RU = [
  "воскресенье", "понедельник", "вторник", "среда", "четверг", "пятница", "суббота",
];

function createDateTimeShim() {
  class DT {
    constructor(date) {
      this.date = new Date(date.getTime());
      this.zone = "UTC";
      this.locale = "ru";
    }
    static now() { return new DT(new Date()); }
    static fromJSDate(d) { return new DT(d); }
    static fromISO(s) { return new DT(new Date(s)); }
    setZone(z) { this.zone = z || "UTC"; return this; }
    setLocale(l) { this.locale = l || "ru"; return this; }
    toISO() { return this.date.toISOString(); }
    toFormat(fmt) {
      // Сдвиг в Europe/Moscow (UTC+3) — достаточно для проверки строк в тестах
      const shifted = new Date(this.date.getTime() + (this.zone === "Europe/Moscow" ? 3 * 3600e3 : 0));
      const map = {
        yyyy: String(shifted.getUTCFullYear()),
        MMMM: MONTHS_RU[shifted.getUTCMonth()],
        cccc: WEEKDAYS_RU[shifted.getUTCDay()],
        dd: String(shifted.getUTCDate()).padStart(2, "0"),
        d: String(shifted.getUTCDate()),
        MM: String(shifted.getUTCMonth() + 1).padStart(2, "0"),
        HH: String(shifted.getUTCHours()).padStart(2, "0"),
        mm: String(shifted.getUTCMinutes()).padStart(2, "0"),
      };
      return fmt.replace(/yyyy|MMMM|cccc|dd|HH|mm|MM|d/g, (t) => map[t]);
    }
  }
  return DT;
}

export function asBodyObject(v) {
  if (v && typeof v === "object") return v;
  if (typeof v === "string") {
    try { return JSON.parse(v); } catch { return {}; }
  }
  return {};
}

export function makeLlmResponse({ content = "", toolCalls = null, model = null, promptTokens = 120, completionTokens = 40 } = {}) {
  const msg = { role: "assistant", content: content || null };
  if (toolCalls?.length) {
    msg.tool_calls = toolCalls.map((tc, i) => ({
      id: tc.id || `call_${i + 1}`,
      type: "function",
      function: { name: tc.name, arguments: typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments || {}) },
    }));
  }
  return {
    model: model || "gemini-3-flash-preview",
    choices: [{ index: 0, message: msg, finish_reason: toolCalls?.length ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
  };
}

export function seedPlans() {
  return [
    {
      code: "free", grade: 0, title: "Free", price_rub: 0, days: 0,
      images_limit: 0, monthly_token_limit: 100000, api_budget_rub: 50,
      memory_window: 10, chat_model: "gemini-3.1-flash-lite", premium_model: "gemini-3.1-flash-lite",
      premium_token_limit: 10000, window_token_limit: 100000, window_hours: 3,
    },
    {
      code: "pro", grade: 1, title: "Pro", price_rub: 499, days: 30,
      images_limit: 30, monthly_token_limit: 5000000, api_budget_rub: 500,
      memory_window: 20, chat_model: "gemini-3-flash-preview", premium_model: "claude-sonnet-5-5",
      premium_token_limit: 100000, window_token_limit: 500000, window_hours: 3,
    },
    {
      code: "max", grade: 2, title: "Max", price_rub: 1290, days: 30,
      images_limit: 100, monthly_token_limit: 20000000, api_budget_rub: 2000,
      memory_window: 40, chat_model: "claude-sonnet-5-5", premium_model: "claude-sonnet-5-5",
      premium_token_limit: 500000, window_token_limit: 2000000, window_hours: 2,
    },
  ];
}

export function setUserPlan(db, tgId, plan, { daysLeft = 10 } = {}) {
  const u = ensureUser(db, tgId);
  u.plan = plan;
  u.plan_until = plan === "free" ? null : new Date(Date.now() + daysLeft * 86400e3).toISOString();
  const planRow = db.plans.find((p) => p.code === plan);
  u.images_left = planRow ? planRow.images_limit : 0;
  return u;
}

export function createDb() {
  return {
    plans: seedPlans(),
    users: new Map(), // tg_id (string) -> user row
    apiUsage: new Map(), // request_key -> row
    messages: [],
    userFacts: [],
    reminders: [],
    errorLogs: [],
    queries: [],
    sideEffects: [], // 'image_generated' | 'fact_saved' | 'reminder_saved' | 'reminder_delivered'
    imagesSent: [],
    forceBudgetDeny: null, // например 'budget_exceeded' или 'monthly_limit_exceeded'
    reserveCalls: 0,
    finishCalls: 0,
  };
}

function ensureUser(db, tgId, username = null, firstName = "") {
  const key = String(tgId);
  if (!db.users.has(key)) {
    db.users.set(key, {
      tg_id: key,
      username: username || "tester",
      first_name: firstName || "Тестер",
      plan: "free",
      plan_until: null,
      session_id: crypto.randomUUID(),
      tokens_used: 0,
      window_started_at: null,
      images_left: 0,
      free_image_used: false,
      messages_count: 0,
      warned_pct: 0,
      last_photos: JSON.stringify([]),
      communication_style: "auto",
      active_payment_id: null,
    });
  }
  return db.users.get(key);
}

function defaultPostgresMock({ node, query, params, db, outbox }) {
  const q = String(query || "").trim();
  const qLower = q.toLowerCase();

  if (qLower.includes("from upserted")) {
    const [tgId, username, firstName] = params;
    const u = ensureUser(db, tgId, username, firstName);
    // Модель истечения подписки как в SQL: истёкший pro/max переводится в free
    if ((u.plan === "pro" || u.plan === "max") && (!u.plan_until || Date.parse(u.plan_until) <= Date.now())) {
      u.plan = "free";
      u.plan_until = null;
      u.images_left = 0;
      u.tokens_used = 0;
      u.window_started_at = null;
      u.warned_pct = 0;
    }
    const plan = db.plans.find((p) => p.code === u.plan) || db.plans[0];
    const row = {
      plan: u.plan, plan_until: u.plan_until, session_id: u.session_id,
      tokens_used: u.tokens_used, window_started_at: u.window_started_at,
      images_left: u.images_left, free_image_used: u.free_image_used,
      messages_count: u.messages_count, warned_pct: u.warned_pct, last_photos: u.last_photos,
      communication_style: u.communication_style, active_payment_id: u.active_payment_id,
      plan_grade: plan.grade, plan_title: plan.title, price_rub: plan.price_rub, days: plan.days,
      images_limit: plan.images_limit, monthly_token_limit: plan.monthly_token_limit,
      api_budget_rub: plan.api_budget_rub, memory_window: plan.memory_window,
      chat_model: plan.chat_model, premium_model: plan.premium_model,
      premium_token_limit: plan.premium_token_limit, window_token_limit: plan.window_token_limit,
      window_hours: plan.window_hours,
    };
    return [row];
  }

  if (qLower.includes("public.reserve_api_usage(")) {
    db.reserveCalls++;
    const [bodyJson, ready, tgId, requestKey, model, operation, reservedRub, reservedTokens, fx, isPremium] = params;
    if (!db.nextUsageId) db.nextUsageId = 1;
    const body = asBodyObject(bodyJson);
    const reservation = (obj) => ({ body, reservation_result: obj });

    if (!ready) return [reservation({ allowed: false, reason: "media_not_supported" })];
    if (db.apiUsage.has(requestKey)) {
      return [reservation({ allowed: false, reason: "duplicate_request" })];
    }
    if (db.forceBudgetDeny) {
      return [reservation({ allowed: false, reason: db.forceBudgetDeny })];
    }
    const id = db.nextUsageId++;
    db.apiUsage.set(requestKey, {
      id, request_key: requestKey, tg_id: String(tgId), model, operation,
      reserved_rub: Number(reservedRub), reserved_tokens: Number(reservedTokens),
      fx: Number(fx), is_premium: Boolean(isPremium),
      status: "reserved", settled: false, tokens_in: null, tokens_out: null, cost_usd: null,
      body, nodeName: node.name,
    });
    return [reservation({ allowed: true, reason: "ok", id, usage_id: id })];
  }

  if (qLower.includes("public.finish_api_usage(")) {
    db.finishCalls++;
    let respJson, lookupId, requestKey = null, tgId = null, status, tokensIn, tokensOut, costUsdStr;
    if (params.length === 7) {
      [respJson, requestKey, tgId, status, tokensIn, tokensOut, costUsdStr] = params;
    } else {
      // Finish Voice Usage: $2 = usage_id напрямую, 6 параметров
      [respJson, lookupId, status, tokensIn, tokensOut, costUsdStr] = params;
    }
    const row = [...db.apiUsage.values()].find((r) => {
      if (requestKey !== null) return r.request_key === requestKey && String(r.tg_id) === String(tgId);
      return String(r.id) === String(lookupId);
    });
    if (!row) {
      return [{ response: asBodyObject(respJson), settlement_status: status, finish_result: { ok: false, reason: "not_found" } }];
    }
    row.settled = true;
    row.status = status;
    row.tokens_in = Number(tokensIn);
    row.tokens_out = Number(tokensOut);
    row.cost_usd = costUsdStr === "" || costUsdStr == null ? null : Number(costUsdStr);
    row.finish_node = node.name;
    return [{
      response: asBodyObject(respJson),
      settlement_status: status,
      finish_result: { ok: true, status },
    }];
  }

  if (qLower.startsWith("insert into errors") || qLower.includes("insert into public.errors")) {
    db.errorLogs.push({ node: node.name, query: q, params });
    if (q.includes("AS reservation_result")) {
      return [{ reservation_result: { reason: String(params[1] || "unknown") } }];
    }
    return [{ success: true }];
  }

  if (qLower.includes("insert into user_facts")) {
    db.userFacts.push({ tg_id: String(params[0]), fact: String(params[1]) });
    db.sideEffects.push("fact_saved");
    return [{ success: true }];
  }

  if (qLower.includes("insert into reminders")) {
    const [tgId, chatId, text, remindAt] = params;
    const ts = Date.parse(remindAt);
    if (!Number.isFinite(ts) || ts <= Date.now()) return [];
    const row = { id: String(1000 + db.reminders.length), tg_id: String(tgId), chat_id: String(chatId), text: String(text), remind_at: new Date(ts).toISOString(), job: "reminder", sent: false };
    db.reminders.push(row);
    db.sideEffects.push("reminder_saved");
    return [{ id: row.id, remind_at: row.remind_at, job: "reminder" }];
  }

  if (qLower.includes("from public.reminders")) {
    const id = String(params[0]);
    return db.reminders
      .filter((r) => r.id === id && !r.sent && Date.parse(r.remind_at) <= Date.now())
      .map((r) => ({ id: r.id, chat_id: r.chat_id, text: r.text }));
  }

  if (qLower.includes("update public.reminders")) {
    for (const r of db.reminders) if (r.id === String(params[0])) r.sent = true;
    db.sideEffects.push("reminder_delivered");
    return [{ id: String(params[0]), sent: true }];
  }

  if (qLower.startsWith("with s as") || (qLower.includes("tokens_used") && qLower.includes("warn_now"))) {
    const [tgId, addTokens, hours, limit] = params;
    const u = ensureUser(db, tgId);
    u.tokens_used = Number(u.tokens_used || 0) + Number(addTokens || 0);
    u.window_started_at = u.window_started_at || new Date().toISOString();
    u.messages_count = Number(u.messages_count || 0) + 1;
    return [{ tokens_used: u.tokens_used, window_started_at: u.window_started_at, warn_now: false, _limit: limit, _hours: hours }];
  }

  if (qLower.includes("update users set") && qLower.includes("images_left")) {
    const [tgId, isPro] = params;
    const u = ensureUser(db, tgId);
    if (isPro) u.images_left = Math.max(u.images_left - 1, 0);
    else u.free_image_used = true;
    db.sideEffects.push("image_generated");
    return [{ success: true }];
  }

  if (qLower.includes("insert into messages") && qLower.includes("'user', $3")) {
    db.messages.push(
      { tg_id: String(params[0]), role: "user", text: String(params[2] ?? "") },
      { tg_id: String(params[0]), role: "assistant", text: String(params[4] ?? "") }
    );
    return [{ success: true }];
  }

  if (qLower.includes("insert into messages")) {
    db.messages.push({ tg_id: String(params[0]), role: "assistant", text: String(params[3] ?? "") });
    return [{ success: true }];
  }

  if (qLower.startsWith("select") && q.includes("AS history")) {
    const tgId = String(params[0]);
    const sessionId = params[1];
    const limit = Number(params[2]) || 10;
    const history = db.messages
      .filter((m) => String(m.tg_id) === tgId)
      .slice(-limit);
    void sessionId;
    return [{ trends: "", user_facts: "", history: JSON.stringify(history) }];
  }

  db.queries.push({ node: node.name, query: q, params });
  if (qLower.startsWith("select")) return [];
  return [{ success: true }];
}

export function createN8nSimulator(workflow, shared = {}) {
  const nodesByName = new Map(workflow.nodes.map((n) => [n.name, n]));
  const connections = workflow.connections || {};
  const db = shared.db || createDb();
  const DateTime = createDateTimeShim();

  async function run({
    payload,
    triggerNode = "Telegram Trigger",
    vars = {},
    executionId = crypto.randomUUID(),
    workflowId = "test-workflow-id",
    hooks = {},
  } = {}) {
    const state = {
      executed: new Set(),
      nodeOutputs: new Map(),
      runCounts: new Map(),
      execCount: 0,
      nodeErrors: [],
      fatalError: null,
      executedOrder: [],
    };
    const outbox = [];
    const varsObj = { ...vars };

    const nodeOutputsOf = (name) => state.nodeOutputs.get(name) || [];
    const wrapItems = (items) => items.map((it) => ({ json: it.json, ...(it.binary ? { binary: it.binary } : {}) }));

    function makeSandbox({ batch, currentItem, runIndex }) {
      const refFn = (name) => {
        const list = () => nodeOutputsOf(name);
        const ensure = () => {
          if (!state.executed.has(name)) {
            throw new Error(`Expression references unexecuted node '${name}'`);
          }
        };
        const getFirst = () => {
          ensure();
          const items = list();
          if (!items.length) throw new Error(`Node '${name}' has no output items`);
          return { json: items[0].json, ...(items[0].binary ? { binary: items[0].binary } : {}) };
        };
        return {
          get isExecuted() { return state.executed.has(name); },
          get item() { return getFirst(); },
          first: getFirst,
          all: () => wrapItems(list()),
        };
      };

      const sandbox = {
        $json: currentItem ? currentItem.json : (batch[0]?.json ?? {}),
        $input: {
          first: () => {
            const it = currentItem || batch[0];
            return { json: it?.json, ...(it?.binary ? { binary: it.binary } : {}) };
          },
          all: () => batch.map((it) => ({ json: it.json, ...(it.binary ? { binary: it.binary } : {}) })),
          get item() {
            const it = currentItem || batch[0];
            return { json: it?.json, ...(it?.binary ? { binary: it.binary } : {}) };
          },
        },
        $: refFn,
        $vars: varsObj,
        $execution: { id: executionId, mode: "manual" },
        $workflow: { id: workflowId, name: workflow.name },
        $now: DateTime.now(),
        $today: DateTime.now(),
        $runIndex: runIndex,
        $itemIndex: 0,
        $prevNode: { name: "Telegram Trigger", outputIndex: 0 },
        Buffer,
        URL,
        URLSearchParams,
        TextEncoder,
        TextDecoder,
        DateTime,
        console: { log() {}, warn() {}, error() {}, info() {} },
        setTimeout,
        clearTimeout,
      };
      return sandbox;
    }

    const runJs = (code, sandbox, thisArg = {}) => {
      sandbox.thisArg = thisArg;
      return vm.runInNewContext(`(async function() {\n${code}\n}).call(thisArg)`, sandbox, { timeout: 5000 });
    };

    const evalExpr = (expr, sandbox) =>
      vm.runInNewContext(`(${expr})`, sandbox, { timeout: 2000 });

    function resolveParam(value, sandbox) {
      if (Array.isArray(value)) return value.map((v) => resolveParam(v, sandbox));
      if (value && typeof value === "object") {
        const out = {};
        for (const [k, v] of Object.entries(value)) out[k] = resolveParam(v, sandbox);
        return out;
      }
      if (typeof value !== "string" || !value.startsWith("=")) return value;
      const body = value.slice(1);
      const trimmed = body.trim();
      if (trimmed.startsWith("{{") && trimmed.endsWith("}}") && (trimmed.match(/\{\{/g) || []).length === 1) {
        return evalExpr(trimmed.slice(2, -2), sandbox);
      }
      return body.replace(/\{\{([\s\S]*?)\}\}/g, (_m, expr) => {
        const v = evalExpr(expr, sandbox);
        if (v === null || v === undefined) return "";
        return typeof v === "object" ? JSON.stringify(v) : String(v);
      });
    }

    const normalizeItem = (r) => {
      if (r && typeof r === "object" && "json" in r && r.json && typeof r.json === "object") {
        return { json: r.json, ...(r.binary ? { binary: r.binary } : {}) };
      }
      return { json: r && typeof r === "object" ? r : { value: r } };
    };

    function evalConditionGroup(condGroup, item, batch, runIndex) {
      const sandbox = makeSandbox({ batch, currentItem: item, runIndex });
      const options = condGroup.options || {};
      const caseSensitive = options.caseSensitive !== false;
      const loose = options.typeValidation === "loose" || condGroup.looseTypeValidation === true;
      const conds = condGroup.conditions || [];
      const results = conds.map((c) => {
        const leftRaw = resolveParam(c.leftValue, sandbox);
        const rightRaw = resolveParam(c.rightValue, sandbox);
        const op = c.operator || {};
        const type = op.type || "string";
        const operation = op.operation || "equals";
        const cmpStr = (a, b) => {
          const s1 = a === null || a === undefined ? "" : String(a);
          const s2 = b === null || b === undefined ? "" : String(b);
          return caseSensitive ? [s1, s2] : [s1.toLowerCase(), s2.toLowerCase()];
        };
        if (type === "boolean") {
          const lv = loose ? (leftRaw === true || leftRaw === "true" || leftRaw === 1) : leftRaw === true;
          if (operation === "true") return lv;
          if (operation === "false") return loose ? !lv : leftRaw === false;
          if (operation === "equals") return leftRaw === rightRaw;
          return false;
        }
        if (type === "number") {
          const l = Number(leftRaw);
          const r = Number(rightRaw);
          switch (operation) {
            case "equals": return l === r;
            case "notEquals": return l !== r;
            case "larger": case "gt": return l > r;
            case "largerEqual": case "gte": return l >= r;
            case "smaller": case "lt": return l < r;
            case "smallerEqual": case "lte": return l <= r;
            default: return false;
          }
        }
        const [l, r] = cmpStr(leftRaw, rightRaw);
        switch (operation) {
          case "equals": return l === r;
          case "notEquals": return l !== r;
          case "contains": return l.includes(r);
          case "notContains": return !l.includes(r);
          case "startsWith": return l.startsWith(r);
          case "endsWith": return l.endsWith(r);
          case "empty": return l.trim() === "";
          case "notEmpty": return l.trim() !== "";
          default: return false;
        }
      });
      return (condGroup.combinator || "and") === "or" ? results.some(Boolean) : results.every(Boolean);
    }

    const deliverOutputs = (nodeName, outputs) => {
      const conn = connections[nodeName];
      if (!conn || !Array.isArray(conn.main)) return [];
      const byTarget = new Map(); // target -> Map(targetIndex -> items[])
      outputs.forEach((outItems, outIdx) => {
        if (!Array.isArray(outItems) || outItems.length === 0) return;
        const edges = conn.main[outIdx] || [];
        for (const e of edges) {
          if (!byTarget.has(e.node)) byTarget.set(e.node, new Map());
          const inputsMap = byTarget.get(e.node);
          const tIdx = e.index ?? 0;
          if (!inputsMap.has(tIdx)) inputsMap.set(tIdx, []);
          inputsMap.get(tIdx).push(...outItems);
        }
      });
      const deliveries = [];
      for (const [targetName, inputsMap] of byTarget.entries()) {
        // Все связи этого workflow идут в input index 0; поддерживаем и несколько индексов
        const allItems = [];
        for (const tIdx of [...inputsMap.keys()].sort((a, b) => a - b)) allItems.push(...inputsMap.get(tIdx));
        if (allItems.length) deliveries.push({ nodeName: targetName, batch: allItems });
      }
      return deliveries;
    };

    async function executeNode(node, batch, execRunIndex) {
      const type = node.type;
      if (node.disabled) return [batch];

      if (type === "n8n-nodes-base.code") {
        const js = node.parameters.jsCode || "";
        const mode = node.parameters.mode || "runOnceForAllItems";
        if (mode === "runOnceForEachItem") {
          const results = [];
          for (let i = 0; i < batch.length; i++) {
            const item = batch[i];
            const sb = makeSandbox({ batch, currentItem: item, runIndex: execRunIndex });
            const thisArg = { helpers: binaryHelpers(item, batch) };
            const r = await runJs(js, sb, thisArg);
            if (r === undefined || r === null) continue;
            if (Array.isArray(r)) results.push(...r.map(normalizeItem));
            else results.push(normalizeItem(r));
          }
          return [results];
        }
        const sb = makeSandbox({ batch, currentItem: batch[0], runIndex: execRunIndex });
        const thisArg = { helpers: binaryHelpers(batch[0], batch) };
        const r = await runJs(js, sb, thisArg);
        if (r === undefined || r === null) return [[]];
        const arr = Array.isArray(r) ? r : [r];
        return [arr.map(normalizeItem)];
      }

      if (type === "n8n-nodes-base.if") {
        const p = node.parameters;
        const item = batch[0];
        const ok = evalConditionGroup({ ...p.conditions, looseTypeValidation: p.looseTypeValidation }, item, batch, execRunIndex);
        return ok ? [batch, []] : [[], batch];
      }

      if (type === "n8n-nodes-base.switch") {
        const p = node.parameters;
        const outCount = (p.rules?.values?.length || 0) + 2;
        const outputs = Array.from({ length: outCount }, () => []);
        for (const item of batch) {
          const rules = p.rules?.values || [];
          let matched = -1;
          for (let i = 0; i < rules.length; i++) {
            if (evalConditionGroup({ ...rules[i].conditions }, item, batch, execRunIndex)) {
              matched = i;
              break;
            }
          }
          if (matched >= 0) {
            outputs[matched].push(item);
          } else {
            const fb = p.options?.fallbackOutput;
            if (fb === "extra") outputs[rules.length].push(item);
            else if (typeof fb === "number" && fb >= 0) outputs[fb].push(item);
          }
        }
        return outputs;
      }

      if (type === "n8n-nodes-base.postgres") {
        const rows = [];
        for (const item of batch) {
          const sb = makeSandbox({ batch, currentItem: item, runIndex: execRunIndex });
          const query = resolveParam(node.parameters.query || "", sb);
          const qr = node.parameters.options?.queryReplacement;
          const params = qr ? resolveParam(qr, sb) : [];
          let result;
          if (hooks.postgres) {
            result = await hooks.postgres({ node, query, params, item, db, outbox });
          }
          if (result === undefined) result = defaultPostgresMock({ node, query, params, db, outbox });
          for (const r of result || []) rows.push(normalizeItem(r));
        }
        return [rows];
      }

      if (type === "n8n-nodes-base.httpRequest") {
        const results = [];
        for (const item of batch) {
          const sb = makeSandbox({ batch, currentItem: item, runIndex: execRunIndex });
          const params = resolveParam(node.parameters, sb);
          if (!hooks.http) throw new Error(`HTTP node '${node.name}' has no mock handler — внешние вызовы запрещены`);
          const r = await hooks.http({ node, params, item, db, outbox });
          results.push(normalizeItem(r ?? {}));
        }
        return [results];
      }

      if (type === "n8n-nodes-base.telegram") {
        const results = [];
        for (const item of batch) {
          const sb = makeSandbox({ batch, currentItem: item, runIndex: execRunIndex });
          const params = resolveParam(node.parameters, sb);
          const op = params.resource === "callback" ? "answerCallbackQuery"
            : params.resource === "file" ? "getFile"
            : (params.operation || "sendMessage");
          if (hooks.telegram) {
            const custom = await hooks.telegram({ node, params, op, item, db, outbox });
            if (custom !== undefined) {
              results.push(normalizeItem(custom));
              continue;
            }
          }
          if (params.resource === "file") {
            const isVoice = node.name.toLowerCase().includes("voice") || String(params.fileId || "").startsWith("voice");
            const fileInfo = shared.telegramFile || (isVoice
              ? { data: Buffer.concat([Buffer.from("OggS"), Buffer.from("mock-voice-audio")]), mimeType: "audio/ogg", fileName: "voice.oga" }
              : { text: "ФАЙЛ_КОНТЕНТ_МАРКЕР: текст документа для анализа", mimeType: "text/plain", fileName: "note.txt" });
            const buf = Buffer.isBuffer(fileInfo.data) ? fileInfo.data : Buffer.from(String(fileInfo.data ?? fileInfo.text ?? ""), "utf8");
            const b64 = buf.toString("base64");
            const tgFile = {
              json: { file_id: params.fileId || "file-1", file_path: "files/file-1", result: { file_id: params.fileId || "file-1", file_path: "files/file-1" } },
              binary: { data: { data: b64, mimeType: fileInfo.mimeType || "application/octet-stream", fileName: fileInfo.fileName || "file" } },
            };
            outbox.push({ node: node.name, op: "getFile", params });
            results.push(tgFile);
            continue;
          }
          if (op === "sendChatAction") {
            outbox.push({ node: node.name, op: "sendChatAction", params });
            results.push({ json: { result: { ok: true }, ok: true } });
            continue;
          }
          if (op === "deleteMessage" || op === "answerCallbackQuery") {
            outbox.push({ node: node.name, op, params });
            results.push({ json: { result: { ok: true }, ok: true } });
            continue;
          }
          const sendOp = op === "sendPhoto" ? "sendPhoto" : "sendMessage";
          const msgId = 1000 + outbox.filter((m) => m.op === "sendMessage" || m.op === "sendPhoto").length + 1;
          const entry = { node: node.name, op: sendOp, chatId: params.chatId, text: params.text, html: params.text, params };
          outbox.push(entry);
          results.push({
            json: {
              result: { message_id: msgId, chat: { id: params.chatId }, text: params.text },
              message_id: msgId,
              chat: { id: params.chatId },
              text: params.text,
            },
          });
        }
        return [results];
      }

      if (type === "n8n-nodes-base.executeWorkflow") {
        // Под-воркфлоу typing-цикла в тестах не запускаем — изолированный no-op
        return [[]];
      }

      if (type === "n8n-nodes-base.wait") {
        if (hooks.wait) return [await hooks.wait({ node, batch })];
        return [batch];
      }

      if (type === "n8n-nodes-base.extractFromFile") {
        return [batch.map((it) => ({ json: { ...it.json, text: shared.extractedFileText || "Текст PDF из файла" }, binary: it.binary }))];
      }

      if (type === "n8n-nodes-base.compression" || type === "n8n-nodes-base.respondToWebhook") {
        return [type === "n8n-nodes-base.respondToWebhook" ? [] : batch];
      }

      throw new Error(`Нет симулятора для типа ноды '${type}' ('${node.name}')`);
    }

    function binaryHelpers(currentItem, batch) {
      return {
        async getBinaryDataBuffer(itemIndex, propertyName = "data") {
          const it = (itemIndex === 0 && currentItem) ? currentItem : batch[itemIndex];
          const b64 = it?.binary?.[propertyName]?.data;
          if (!b64) return Buffer.from("");
          return Buffer.from(String(b64), "base64");
        },
      };
    }

    // Запуск триггера
    const trigger = nodesByName.get(triggerNode);
    if (!trigger) throw new Error(`Unknown trigger node: ${triggerNode}`);
    const initialItems = (Array.isArray(payload) ? payload : [payload]).map((j) => ({ json: j }));
    state.executed.add(triggerNode);
    state.nodeOutputs.set(triggerNode, initialItems);
    state.executedOrder.push(triggerNode);
    state.execCount = 1;

    let queue = deliverOutputs(triggerNode, [initialItems]);

    while (queue.length && !state.fatalError) {
      const next = queue.shift();
      const node = nodesByName.get(next.nodeName);
      if (!node) throw new Error(`Unknown node in connections: ${next.nodeName}`);
      const runIndex = state.runCounts.get(node.name) || 0;
      state.runCounts.set(node.name, runIndex + 1);

      state.execCount++;
      if (state.execCount > (shared.maxNodeExecutions || 400)) {
        throw new Error(`Превышен лимит выполнений нод (${state.execCount}) — похоже на бесконечный цикл`);
      }

      try {
        const outputs = await executeNode(node, next.batch, runIndex);
        state.executed.add(node.name);
        state.executedOrder.push(node.name);
        const flat = [];
        for (const arr of outputs) if (Array.isArray(arr)) flat.push(...arr);
        state.nodeOutputs.set(node.name, flat);
        const deliveries = deliverOutputs(node.name, outputs);
        queue.push(...deliveries);
      } catch (err) {
        const message = String(err?.message || err);
        state.nodeErrors.push({ node: node.name, error: message, onError: node.onError || "stopWorkflow" });
        if (node.onError === "continueErrorOutput") {
          const outputs = [[], [{ json: { error: message } }]];
          state.executed.add(node.name);
          state.executedOrder.push(node.name);
          state.nodeOutputs.set(node.name, outputs[1]);
          queue.push(...deliverOutputs(node.name, outputs));
        } else if (node.onError === "continueRegularOutput") {
          const outputs = [[{ json: { error: message } }]];
          state.executed.add(node.name);
          state.executedOrder.push(node.name);
          state.nodeOutputs.set(node.name, outputs[0]);
          queue.push(...deliverOutputs(node.name, outputs));
        } else {
          state.fatalError = { node: node.name, error: message };
        }
      }
    }

    const userMessages = outbox.filter((m) => m.op === "sendMessage" || m.op === "sendPhoto" || !m.op);
    return {
      executionId,
      error: state.fatalError,
      nodeErrors: state.nodeErrors,
      executed: (name) => state.executed.has(name),
      executedOrder: state.executedOrder.slice(),
      outputOf: (name) => (state.nodeOutputs.get(name) || []).map((i) => i.json),
      outbox,
      userMessages,
      db,
    };
  }

  return { run, db };
}

/** Моки HTTP для workflow: все вызовы проходят через мок и считаются. */
export function createHttpMock({
  onLlm,
  onSearchLlm,
  onSearchHttp,
  onImageHttp,
  onStt,
  onOtherHttp,
} = {}) {
  const calls = { llm: [], searchLlm: [], searchHttp: [], imageHttp: [], stt: [], other: [] };
  const handler = async ({ node, params }) => {
    const url = String(params.url || "");
    if (node.name === "LLM: laozhang") {
      const body = asBodyObject(params.jsonBody);
      calls.llm.push({ url, body, params });
      if (onLlm) {
        const r = await onLlm(body, calls.llm.length, params);
        if (r instanceof Error) throw r;
        if (r && typeof r === "object" && typeof r.throwError === "string") throw new Error(r.throwError);
        return r;
      }
      return makeLlmResponse({ content: "Обычный ответ модели", model: body.model });
    }
    if (node.name === "Search LLM") {
      const body = asBodyObject(params.jsonBody);
      calls.searchLlm.push({ url, body, params });
      const fn = onSearchLlm || onLlm;
      if (!fn) throw new Error("Для Search LLM нужен мок onSearchLlm/onLlm");
      const r = await fn(body, calls.searchLlm.length, params);
      if (r instanceof Error) throw r;
      if (r && typeof r === "object" && typeof r.throwError === "string") throw new Error(r.throwError);
      return r;
    }
    if (node.name === "Search Internal HTTP") {
      const body = asBodyObject(params.jsonBody);
      calls.searchHttp.push({ url, body, params });
      if (!onSearchHttp) throw new Error("Для Search Internal HTTP нужен onSearchHttp mock");
      return onSearchHttp(body, calls.searchHttp.length, url, params);
    }
    if (node.name === "GPT image: generate" || node.name === "GPT image: edit" || node.name === "Gemini image (fallback)") {
      calls.imageHttp.push({ node: node.name, url, params });
      if (onImageHttp) return onImageHttp(node.name, asBodyObject(params.jsonBody));
      return { data: [{ b64_json: Buffer.from("fake-png-bytes").toString("base64") }] };
    }
    if (node.name === "STT: laozhang") {
      calls.stt.push({ url, params });
      if (onStt) return onStt(params);
      return {
        candidates: [{ content: { parts: [{ text: "голосовой текст" }] } }],
        modelVersion: "gemini-3.1-flash-lite",
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 0, totalTokenCount: 120 },
      };
    }
    calls.other.push({ node: node.name, url, params });
    if (onOtherHttp) return onOtherHttp({ node, url, params });
    throw new Error(`Неожиданный HTTP-вызов из ноды '${node.name}' на '${url}'`);
  };
  return { handler, calls };
}
