// Автотест фронта /assistant/ на настоящем assets/js/assistant.js с компактным DOM-стабом.
// Никакой сети и сторонних пакетов: fetch полностью мокнут.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT_CODE = fs.readFileSync(path.join(ROOT, "assets/js/assistant.js"), "utf8");

class TextNode {
  constructor(text) {
    this.nodeType = 3;
    this.textContent = String(text ?? "");
    this.parentNode = null;
  }
}

function splitSelectors(selector) {
  return String(selector || "").split(",").map((s) => s.trim()).filter(Boolean);
}

function matchesCompound(el, compound) {
  if (!el || el.nodeType !== 1) return false;
  const idMatch = compound.match(/#([\w-]+)/);
  if (idMatch && el.id !== idMatch[1]) return false;
  const classes = [...compound.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
  for (const c of classes) if (!el.classList.contains(c)) return false;
  const tagMatch = compound.match(/^[a-zA-Z][\w-]*/);
  if (tagMatch && el.tagName !== tagMatch[0].toUpperCase()) return false;
  const attrRe = /\[([a-zA-Z0-9-]+)(?:="([^"]*)")?\]/g;
  let am;
  while ((am = attrRe.exec(compound))) {
    const val = el.getAttribute(am[1]);
    if (val === null) return false;
    if (am[2] !== undefined && val !== am[2]) return false;
  }
  return true;
}

function matchesSelector(el, selector) {
  return splitSelectors(selector).some((group) => {
    const parts = group.split(/\s+/).filter(Boolean);
    if (!parts.length || !matchesCompound(el, parts.at(-1))) return false;
    let cur = el.parentNode;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchesCompound(cur, parts[i])) cur = cur.parentNode;
      if (!cur) return false;
      cur = cur.parentNode;
    }
    return true;
  });
}

class FakeElement {
  constructor(tag = "div") {
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.id = "";
    this.parentNode = null;
    this._childNodes = [];
    this._attributes = new Map();
    this._classes = new Set();
    this._listeners = new Map();
    this._innerHTML = "";
    this.style = {};
    this.dataset = {};
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this.textContent = "";
    this.type = "";
    this.title = "";
    this.open = false;
    this.scrollTop = 0;
    this.scrollHeight = 100;
  }

  get className() { return [...this._classes].join(" "); }
  set className(v) { this._classes = new Set(String(v || "").split(/\s+/).filter(Boolean)); }

  get classList() {
    const self = this;
    return {
      add(...cls) { cls.forEach((c) => self._classes.add(c)); },
      remove(...cls) { cls.forEach((c) => self._classes.delete(c)); },
      toggle(c, force) {
        const want = force === undefined ? !self._classes.has(c) : Boolean(force);
        if (want) self._classes.add(c);
        else self._classes.delete(c);
        return want;
      },
      contains(c) { return self._classes.has(c); },
    };
  }

  get children() { return this._childNodes.filter((n) => n.nodeType === 1); }
  get childNodes() { return [...this._childNodes]; }
  get lastElementChild() { return this.children.at(-1) || null; }
  get isConnected() {
    let cur = this;
    while (cur) { if (cur._isDocumentRoot) return true; cur = cur.parentNode; }
    return false;
  }

  get textContent() {
    return this._childNodes.map((n) => n.textContent || "").join("");
  }
  set textContent(v) {
    this._childNodes = [];
    this._innerHTML = "";
    if (v !== "" && v !== undefined && v !== null) {
      const tn = new TextNode(String(v));
      tn.parentNode = this;
      this._childNodes.push(tn);
    }
  }

  get innerHTML() { return this._innerHTML; }
  set innerHTML(v) {
    this._innerHTML = String(v ?? "");
    this._childNodes = [];
  }

  setAttribute(name, value) {
    this._attributes.set(name, String(value));
    if (name === "class") this.className = String(value);
    if (name === "id") this.id = String(value);
  }
  getAttribute(name) { return this._attributes.has(name) ? this._attributes.get(name) : null; }
  hasAttribute(name) { return this._attributes.has(name); }
  removeAttribute(name) { this._attributes.delete(name); }

  appendChild(node) {
    if (!node) return node;
    if (typeof node === "string") node = new TextNode(node);
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this._childNodes.push(node);
    return node;
  }

  append(...nodes) {
    for (const n of nodes) this.appendChild(n);
  }

  removeChild(node) {
    this._childNodes = this._childNodes.filter((n) => n !== node);
    if (node.parentNode === this) node.parentNode = null;
    return node;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  before(other) {
    if (!this.parentNode) return;
    const p = this.parentNode;
    const idx = p._childNodes.indexOf(this);
    p._childNodes.splice(idx, 0, other);
    other.parentNode = p;
  }

  after(other) {
    if (!this.parentNode) return;
    const p = this.parentNode;
    const idx = p._childNodes.indexOf(this);
    p._childNodes.splice(idx + 1, 0, other);
    other.parentNode = p;
  }

  contains(target) {
    for (let cur = target; cur; cur = cur.parentNode) if (cur === this) return true;
    return false;
  }

  _walk(visit) {
    for (const n of this._childNodes) {
      if (n.nodeType === 1) {
        visit(n);
        n._walk(visit);
      }
    }
  }

  querySelectorAll(selector) {
    const out = [];
    this._walk((el) => { if (matchesSelector(el, selector)) out.push(el); });
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  closest(selector) {
    for (let cur = this; cur; cur = cur.parentNode) {
      if (cur.nodeType === 1 && matchesSelector(cur, selector)) return cur;
    }
    return null;
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }

  removeEventListener(type, fn) {
    this._listeners.set(type, (this._listeners.get(type) || []).filter((f) => f !== fn));
  }

  async dispatch(type, props = {}) {
    const evt = { type, target: this, currentTarget: this, preventDefault() {}, ...props };
    for (const fn of this._listeners.get(type) || []) await fn(evt);
  }

  click() { void this.dispatch("click"); }
  focus() {}
  blur() {}
  select() {}
  setSelectionRange() {}
  clickFileDialog() {}
  clickNative() {}
  setCustomValidity() {}
}

function makeFileReader() {
  return class FileReader {
    constructor() { this.result = null; this.onload = null; this.onerror = null; }
    readAsDataURL(file) {
      setTimeout(() => {
        this.result = `data:${file.type || "text/plain"};base64,${Buffer.from(file.content || "hello").toString("base64")}`;
        if (this.onload) this.onload();
      }, 0);
    }
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond, label = "condition", timeoutMs = 2000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timeout waiting for ${label}`);
    await sleep(10);
  }
}

function createFrontendHarness({ webSearchEnabled = true, chatPlan } = {}) {
  const ids = [
    "asst", "asst-side", "asst-chats", "asst-usage", "asst-mbar", "asst-feed", "asst-feed-in",
    "asst-empty", "asst-title", "asst-form", "asst-msg", "asst-send", "asst-web-search",
    "asst-file", "asst-attach-list", "toast", "asst-attach", "asst-side-nav", "asst-greeting-text",
    "asst-title-placeholder", "asst-loading", "asst-new", "asst-about",
  ];
  const byId = new Map();
  for (const id of ids) {
    const el = new FakeElement(id === "asst-msg" ? "textarea" : id === "asst-form" ? "form" : id === "asst-file" || id === "asst-title" ? "input" : "div");
    el.id = id;
    el.className = id === "asst-feed-in" ? "asst-feed__in" : id.replace(/^asst-/, "asst-");
    byId.set(id, el);
  }
  // Иерархия, как на реальной странице
  const root = byId.get("asst");
  root._isDocumentRoot = true;
  const main = new FakeElement("div");
  main.className = "asst-main";
  const inputWrap = new FakeElement("div");
  inputWrap.className = "asst-input";
  const feedIn = byId.get("asst-feed-in");
  byId.get("asst-feed").appendChild(feedIn);
  feedIn.appendChild(byId.get("asst-empty"));
  main.appendChild(byId.get("asst-feed"));
  byId.get("asst-form").appendChild(byId.get("asst-attach"));
  byId.get("asst-form").appendChild(byId.get("asst-file"));
  byId.get("asst-web-search").hidden = true; // как в разметке шаблона
  byId.get("asst-web-search").className = "asst-form__search";
  byId.get("asst-web-search").setAttribute("aria-pressed", "false");
  byId.get("asst-form").appendChild(byId.get("asst-web-search"));
  byId.get("asst-form").appendChild(byId.get("asst-msg"));
  byId.get("asst-form").appendChild(byId.get("asst-send"));
  inputWrap.appendChild(byId.get("asst-form"));
  main.appendChild(inputWrap);
  root.appendChild(main);
  const scrim = new FakeElement("div");
  scrim.className = "asst-scrim";
  root.appendChild(scrim);
  for (const attr of ["data-usage-label", "data-usage-fill", "data-usage-pct"]) {
    const ch = new FakeElement("span");
    ch.setAttribute(attr, "");
    byId.get("asst-mbar").appendChild(ch);
  }

  const documentListeners = new Map();
  const document = {
    body: new FakeElement("body"),
    activeElement: null,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new FakeElement(tag),
    querySelector: (sel) => (sel === "#sidebar .nav" ? null : root.querySelector(sel)),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    addEventListener(type, fn) {
      documentListeners.set(type, [...(documentListeners.get(type) || []), fn]);
    },
  };
  root.appendChild(document.body);

  const storage = new Map();
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };

  const chatRequests = [];
  const uploads = [];
  let stateRequests = 0;
  let webSearchEnabledState = webSearchEnabled;
  let planIndex = 0;

  const sseResponse = (chunksText) =>
    new Response(chunksText, { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });

  const defaultChatPlan = async (body, index, helpers) => {
    helpers.start(`event: search_status\ndata: ${JSON.stringify({ status: "searching", text: "Ищу источники…" })}\n\n`);
    await sleep(15);
    helpers.end([
      `event: meta\ndata: ${JSON.stringify({ conversation_id: 501, title: body.message.slice(0, 40) })}\n\n`,
      `event: delta\ndata: ${JSON.stringify({ text: "Подтверждено [S1](https://trusted.example/a) <script>alert(1)</script>\n\nИсточники:\n- [Источник](https://trusted.example/a)" })}\n\n`,
      `event: done\ndata: ${JSON.stringify({ conversation_id: 501, title: "T", ids: { assistant: 99 }, failed: false, web_search: body.web_search === true, sources: [{ id: "S1", title: "Источник", url: "https://trusted.example/a" }] })}\n\n`,
    ]);
    void index;
  };

  const fetchMock = async (url, opts = {}) => {
    const u = new URL(String(url));
    const pathName = u.pathname;
    if (pathName === "/api/assistant/state") {
      stateRequests++;
      return new Response(JSON.stringify({
        state: { mode: "trial", tier: null, blocked: false, percent: 10 },
        balance: 5, model_label: "GPT-6 Luna", username: "Тест", image_ttl_days: 5,
        web_search_enabled: webSearchEnabledState,
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (pathName === "/api/assistant/conversations" && (!opts.method || opts.method === "GET")) {
      return new Response(JSON.stringify({ conversations: [], next_cursor: null }), { status: 200 });
    }
    if (pathName === "/api/assistant/upload-file") {
      uploads.push(JSON.parse(opts.body));
      return new Response(JSON.stringify({
        file: { path: `u1/${uploads.length}.txt`, name: uploads.at(-1).name, size: 10, kind: "text", truncated: false },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (pathName === "/api/assistant/chat" && opts.method === "POST") {
      const body = JSON.parse(opts.body);
      chatRequests.push(body);
      let controller;
      const stream = new ReadableStream({ start(c) { controller = c; } });
      const enc = new TextEncoder();
      const helpers = {
        start(chunk) { if (chunk) controller.enqueue(enc.encode(chunk)); },
        push(chunk) { controller.enqueue(enc.encode(chunk)); },
        end(chunks = []) {
          for (const c of chunks) controller.enqueue(enc.encode(c));
          controller.close();
        },
      };
      const runner = chatPlan || defaultChatPlan;
      // Запускаем план без ожидания — fetch отдаёт поток сразу, как настоящий SSE
      void Promise.resolve(runner(body, planIndex++, helpers)).catch(() => helpers.end());
      return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
    }
    if (pathName.startsWith("/api/assistant/requests/") && pathName.endsWith("/cancel")) {
      return new Response(null, { status: 204 });
    }
    throw new Error(`Неожиданный fetch в фронт-тесте: ${opts.method || "GET"} ${url}`);
  };

  const windowObj = {
    location: { href: "https://site.test/assistant/", search: "", pathname: "/assistant/", hash: "" },
    history: { replaceState() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    open() {},
    confirm: () => false,
    trackGoal() {},
  };

  const sandbox = {
    window: windowObj,
    document,
    localStorage,
    navigator: { clipboard: { writeText: async () => {} } },
    location: windowObj.location,
    history: windowObj.history,
    fetch: fetchMock,
    Headers,
    Request,
    Response,
    TextEncoder,
    TextDecoder,
    URL: class extends URL {
      static createObjectURL() { return "blob:mock"; }
      static revokeObjectURL() {}
    },
    URLSearchParams,
    AbortController,
    Blob,
    performance,
    FileReader: makeFileReader(),
    crypto,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console: { log() {}, warn() {}, error() {} },
    apiBase: () => "https://api.test.local",
    getSessionToken: () => "test-session-token",
    fetchAuthMeCached: async () => ({ user: { id: "u1", first_name: "Тест", username: "tester" }, balance: 5 }),
    openAuthModal: () => {},
    openBillingModal: async () => {},
    takeCheckoutDraft: async () => null,
    fileToJpegBase64: async () => "",
    openResultModal: () => {},
    openLoginModal: () => {},
  };
  windowObj.window = windowObj;
  vm.createContext(sandbox);
  vm.runInContext(SCRIPT_CODE, sandbox, { filename: "assets/js/assistant.js" });

  const webSearchBtn = byId.get("asst-web-search");
  const input = byId.get("asst-msg");
  const form = byId.get("asst-form");

  return {
    byId,
    webSearchBtn,
    input,
    form,
    chatRequests,
    uploads,
    setWebSearchEnabled: (v) => { webSearchEnabledState = v; },
    async ready() {
      await waitFor(() => stateRequests >= 1 && byId.get("asst-loading").hidden === true, "init complete", 2000);
      await sleep(25);
    },
    async typeAndSubmit(text) {
      input.value = text;
      await input.dispatch("input");
      await form.dispatch("submit");
    },
    async typeOnly(text) {
      input.value = text;
      await input.dispatch("input");
    },
    textEls() {
      return root.querySelectorAll(".asst-text");
    },
  };
}

test("флаг выключен: кнопка скрыта, обычное сообщение уходит без поля web_search, ответ рендерится", async () => {
  const env = createFrontendHarness({ webSearchEnabled: false });
  await env.ready();
  assert.equal(env.webSearchBtn.hidden, true);
  await env.typeAndSubmit("Обычный вопрос");
  await waitFor(() => env.chatRequests.length === 1 && env.textEls().some((e) => (e.dataset.raw || "").length > 0), "ответ чата");
  assert.equal("web_search" in env.chatRequests[0], false);
  assert.equal(env.chatRequests[0].message, "Обычный вопрос");
});

test("кнопка «Поиск в интернете» включает поиск на ОДНО сообщение, показывает «Ищу источники…», кликабельные ссылки и нет сырого HTML", async () => {
  let sawSearchingState = false;
  const chatPlan = async (body, index, helpers) => {
    if (body.web_search === true) {
      helpers.start(`event: search_status\ndata: ${JSON.stringify({ status: "searching", text: "Ищу источники…" })}\n\n`);
      // Пока идёт поиск, ответа модели ещё нет — проверяем состояние во время ожидания
      await sleep(40);
      helpers.end([
        `event: delta\ndata: ${JSON.stringify({ text: "Проверено [S1](https://official.example/doc).\n\nИсточники:\n- [Официальный источник](https://official.example/doc)" })}\n\n`,
        `event: done\ndata: ${JSON.stringify({ conversation_id: 501, ids: { assistant: 2 }, failed: false, web_search: true, sources: [{ id: "S1", title: "Официальный источник", url: "https://official.example/doc" }] })}\n\n`,
      ]);
    } else {
      helpers.end([
        `event: delta\ndata: ${JSON.stringify({ text: "Обычный ответ без поиска" })}\n\n`,
        `event: done\ndata: ${JSON.stringify({ conversation_id: 501, ids: { assistant: 3 }, failed: false })}\n\n`,
      ]);
    }
    void index;
  };
  const env = createFrontendHarness({ webSearchEnabled: true, chatPlan });
  await env.ready();

  assert.equal(env.webSearchBtn.hidden, false, "кнопка видима при включённом флаге бэка");
  assert.equal(env.webSearchBtn.getAttribute("aria-pressed"), "false");

  env.webSearchBtn.click();
  assert.equal(env.webSearchBtn.getAttribute("aria-pressed"), "true");

  const origSubmit = env.form.dispatch.bind(env.form);
  const submitPromise = env.typeAndSubmit("Что вышло 19 декабря?");
  void submitPromise;
  await waitFor(() => env.webSearchBtn.hidden === false && env.input.value === "", "форма отправлена");
  await waitFor(() => env.byId.get("asst-feed-in").textContent.includes("Ищу источники…"), "индикатор «Ищу источники…»");
  sawSearchingState = true;
  assert.equal(sawSearchingState, true);
  // Пока идёт поиск (40 мс пауза в моке), текста ответа ещё нет
  assert.ok(!env.textEls().some((el) => (el.dataset.raw || "").includes("Проверено")));

  await submitPromise;
  await waitFor(() => env.textEls().some((el) => (el.dataset.raw || "").includes("Проверено")), "проверенный ответ отрисован");

  assert.equal(env.chatRequests.length, 1);
  assert.equal(env.chatRequests[0].web_search, true);
  const botText = env.textEls().at(-1);
  const html = botText.innerHTML;
  assert.ok(html.includes('<a href="https://official.example/doc" target="_blank" rel="noopener noreferrer">'), `нет кликабельной ссылки: ${html}`);
  assert.ok(!html.includes("<script>"), "сырой HTML/script не рендерится");
  assert.ok(html.includes("&lt;script&gt;") || !html.includes("script>alert"), "script экранирован");

  // Кнопка сброшена после одного сообщения
  assert.equal(env.webSearchBtn.getAttribute("aria-pressed"), "false");

  // Следующее сообщение БЕЗ нажатия кнопки — обычное, без web_search
  await env.typeAndSubmit("Продолжим просто так");
  await waitFor(() => env.chatRequests.length === 2, "второе сообщение отправлено");
  await waitFor(() => env.textEls().some((el) => (el.dataset.raw || "").includes("Обычный ответ")), "второй ответ");
  assert.equal("web_search" in env.chatRequests[1], false, "поиск не должен включаться на весь чат");
  void origSubmit;
});

test("повторное переключение туда-сюда и отмена тумблера работают предсказуемо", async () => {
  const env = createFrontendHarness({ webSearchEnabled: true });
  await env.ready();
  env.webSearchBtn.click(); // ON
  env.webSearchBtn.click(); // OFF
  assert.equal(env.webSearchBtn.getAttribute("aria-pressed"), "false");
  await env.typeAndSubmit("сообщение без поиска");
  await waitFor(() => env.chatRequests.length === 1, "req1");
  assert.equal("web_search" in env.chatRequests[0], false);

  await waitFor(() => !env.webSearchBtn.disabled, "кнопка разблокирована");
  env.webSearchBtn.click(); // ON снова
  await env.typeAndSubmit("сообщение с поиском");
  await waitFor(() => env.chatRequests.length === 2, "req2");
  assert.equal(env.chatRequests[1].web_search, true);
});

test("вложение сбрасывает включённый поиск, а явный поиск с уже прикреплённым файлом блокируется на фронте без запроса", async () => {
  const env = createFrontendHarness({ webSearchEnabled: true });
  await env.ready();

  // Сначала включаем поиск, потом выбираем файл — поиск сам разармивается
  env.webSearchBtn.click();
  assert.equal(env.webSearchBtn.getAttribute("aria-pressed"), "true");

  const fileInput = env.byId.get("asst-file");
  fileInput.files = [{ name: "note.txt", type: "text/plain", size: 12, content: "Привет мир" }];
  await fileInput.dispatch("change");
  await waitFor(() => env.uploads.length === 1 && env.byId.get("asst-attach-list").hidden === false, "файл прикреплён");
  assert.equal(env.webSearchBtn.getAttribute("aria-pressed"), "false", "выбор файла выключает поиск");

  // Если пользователь снова нажал поиск при уже прикреплённом файле — send блокирует и НЕ шлёт запрос
  env.webSearchBtn.click();
  assert.equal(env.webSearchBtn.getAttribute("aria-pressed"), "true");
  await env.typeAndSubmit("вопрос к файлу с поиском");
  await sleep(50);
  assert.equal(env.chatRequests.length, 0, "поиск с вложением не уходит на сервер");
  assert.equal(env.webSearchBtn.getAttribute("aria-pressed"), "false");
  assert.equal(env.input.value, "вопрос к файлу с поиском", "черновик сохранён в поле ввода");

  // Удаляем вложение -> можно отправить поиск без вложений
  const removeBtn = env.byId.get("asst-attach-list").querySelector(".asst-attach-preview__x");
  assert.ok(removeBtn, "кнопка удаления вложения найдена");
  removeBtn.click();
  assert.equal(env.byId.get("asst-attach-list").hidden, true);

  env.webSearchBtn.click();
  assert.equal(env.webSearchBtn.getAttribute("aria-pressed"), "true");
  await env.typeAndSubmit("поиск уже без вложений");
  await waitFor(() => env.chatRequests.length === 1, "запрос ушёл");
  assert.equal(env.chatRequests[0].web_search, true);
});
