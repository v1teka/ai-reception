// Фейковые Telegram Bot API и Anthropic API для интеграционных тестов.
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function readBody(req, binary = false) {
  return new Promise((resolve) => {
    const parts = [];
    req.on("data", (c) => parts.push(c));
    req.on("end", () => {
      const buf = Buffer.concat(parts);
      resolve(binary ? buf : buf.toString("utf8"));
    });
  });
}

// Загрузка файла (multipart/form-data): поля — строками, файлы — { filename, size, data }
function parseMultipart(buf, type) {
  const boundary = "--" + type.match(/boundary=(?:"([^"]+)"|([^;]+))/).slice(1).find(Boolean);
  const out = {};
  const text = buf.toString("latin1");
  for (const part of text.split(boundary).slice(1, -1)) {
    const [head, ...rest] = part.replace(/^\r\n/, "").split("\r\n\r\n");
    const body = rest.join("\r\n\r\n").replace(/\r\n$/, "");
    const name = head.match(/name="([^"]+)"/)[1];
    const filename = head.match(/filename="([^"]*)"/)?.[1];
    const data = Buffer.from(body, "latin1");
    out[name] = filename != null ? { filename, size: data.length, data } : data.toString("utf8");
  }
  return out;
}

class FakeTelegram {
  constructor() {
    this.calls = [];
    this.msgId = 1000;
    this.files = {};
    this.updates = {};
    this.fail = null; // (method, params, token) → { code, description } — ответить ошибкой Telegram
    this.bots = {}; // токен -> ответ getMe (свои боты заведений); без записи — по токену, см. me()
    this.canManageBots = false; // getMe общего бота: включены ли Managed Bots
    this.managedTokens = {}; // id управляемого бота -> токен (getManagedBotToken)
  }

  // Кто этот бот: admin… — бот панели, 123456:… — свой бот заведения с id 123456, остальное — общий бот
  me(token) {
    if (this.bots[token]) return this.bots[token];
    if (token.startsWith("admin")) return { id: 2, is_bot: true, first_name: "Test", username: "test_admin_bot" };
    const own = token.match(/^(\d+):/);
    if (own) return { id: Number(own[1]), is_bot: true, first_name: "Venue", username: `venue${own[1]}_bot` };
    return { id: 1, is_bot: true, first_name: "Test", username: "test_bot", ...(this.canManageBots ? { can_manage_bots: true } : {}) };
  }

  async start() {
    const { server, url } = await listen((req, res) => this.handle(req, res));
    this.server = server;
    this.url = url;
    return this;
  }

  async handle(req, res) {
    const fileMatch = req.url.match(/^\/file\/bot([^/]+)\/(.+)$/);
    if (fileMatch) {
      const buf = this.files[fileMatch[2]];
      res.statusCode = buf ? 200 : 404;
      return res.end(buf || "");
    }
    const m = req.url.match(/^\/bot([^/]+)\/(\w+)/);
    const raw = await readBody(req, true);
    const type = req.headers["content-type"] || "";
    const params = type.startsWith("multipart/") ? parseMultipart(raw, type) : raw.length ? JSON.parse(raw.toString("utf8")) : {};
    const token = m[1];
    const method = m[2];
    this.calls.push({ token, method, params, at: Date.now() });
    const err = this.fail?.(method, params, token) || (method === "getManagedBotToken" && !this.managedTokens[params.user_id] ? { code: 400, description: "Bad Request: bot not found" } : null);
    if (err) {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ ok: false, error_code: err.code || 400, description: err.description || "Bad Request" }));
    }
    let result = true;
    switch (method) {
      case "getMe":
        result = this.me(token);
        break;
      case "getManagedBotToken":
        result = this.managedTokens[params.user_id];
        break;
      case "getMyDescription":
        result = { description: "" };
        break;
      case "getMyShortDescription":
        result = { short_description: "" };
        break;
      case "sendMessage":
      case "copyMessage":
      case "sendPhoto":
      case "sendVoice":
      case "sendVideo":
      case "sendVideoNote":
      case "sendAudio":
      case "sendAnimation":
      case "sendDocument":
        result = { message_id: ++this.msgId, chat: { id: params.chat_id }, date: 0, text: params.text };
        break;
      case "editMessageText":
        result = { message_id: params.message_id, chat: { id: params.chat_id }, text: params.text };
        break;
      case "getFile":
        result = { file_id: params.file_id, file_path: `photos/${params.file_id}.jpg` };
        break;
      case "getUpdates": {
        const q = (this.updates[token] || []).filter((u) => !params.offset || u.update_id >= params.offset);
        this.updates[token] = q;
        result = q;
        if (!q.length) await new Promise((r) => setTimeout(r, 50));
        break;
      }
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, result }));
  }

  of(method, filter = () => true) {
    return this.calls.filter((c) => c.method === method && filter(c.params));
  }

  sentTo(chatId) {
    return this.of("sendMessage", (p) => String(p.chat_id) === String(chatId));
  }

  reset() {
    this.calls = [];
    this.fail = null;
    this.bots = {};
    this.canManageBots = false;
    this.managedTokens = {};
  }

  close() {
    this.server.close();
  }
}

// Ответы задаются функцией respond(body, n) → объект ответа | { delayMs, response } | { status, error }
class FakeAnthropic {
  constructor() {
    this.requests = [];
    this.respond = () => final({ reply: "Ок", confidence: 0.9, handoff: false, handoff_reason: "" });
  }

  async start() {
    const { server, url } = await listen((req, res) => this.handle(req, res));
    this.server = server;
    this.url = url;
    return this;
  }

  async handle(req, res) {
    const body = JSON.parse(await readBody(req));
    this.requests.push({ body, headers: req.headers, url: req.url, at: Date.now() });
    let out = this.respond(body, this.requests.length);
    if (out && out.delayMs) {
      await new Promise((r) => setTimeout(r, out.delayMs));
      out = out.response;
    }
    if (res.destroyed) return;
    res.setHeader("content-type", "application/json");
    if (out && out.status) {
      res.statusCode = out.status;
      return res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: out.error || "boom" } }));
    }
    res.end(JSON.stringify(out));
  }

  reset() {
    this.requests = [];
  }

  close() {
    this.server.closeAllConnections?.();
    this.server.close();
  }
}

// Фейковый API Авито: токен, аккаунт, чаты и сообщения мессенджера. Чаты и сообщения — свежие сверху, как у Авито.
// clientWrites / ownerWrites — сообщение клиента и ответ хозяина аккаунта прямо из приложения Авито.
class FakeAvito {
  constructor() {
    this.reset();
  }

  reset() {
    this.calls = [];
    this.chats = {}; // id -> { id, users, context, created, updated, messages: [] }
    this.userId = 9000;
    this.name = "Студия «Ноготки»";
    this.clientId = "cid";
    this.clientSecret = "secret";
    this.tokens = 0;
    this.validFrom = 0;
    this.seq = 0;
    this.clock = () => Math.floor(Date.now() / 1000);
    this.fail = null; // (method, path) → { status, body } — ответить ошибкой
  }

  async start() {
    const { server, url } = await listen((req, res) => this.handle(req, res));
    this.server = server;
    this.url = url;
    return this;
  }

  async handle(req, res) {
    const u = new URL(req.url, this.url);
    const raw = await readBody(req);
    const type = req.headers["content-type"] || "";
    const body = type.includes("json") ? JSON.parse(raw || "{}") : Object.fromEntries(new URLSearchParams(raw));
    const path = u.pathname;
    this.calls.push({ method: req.method, path, query: Object.fromEntries(u.searchParams), body, auth: req.headers.authorization || "" });
    const send = (status, obj) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(obj));
    };
    const err = this.fail?.(req.method, path);
    if (err) return send(err.status, err.body ?? { error: { code: err.status, message: "boom" } });
    if (path === "/token") {
      if (body.client_id !== this.clientId || body.client_secret !== this.clientSecret) return send(400, { error: "invalid_client" });
      return send(200, { access_token: `tok${++this.tokens}`, expires_in: 86400, token_type: "Bearer" });
    }
    // Токены до validFrom Авито «отозвал» (истекли раньше срока)
    const tok = (req.headers.authorization || "").match(/^Bearer tok(\d+)$/);
    if (!tok || Number(tok[1]) < this.validFrom) return send(401, { error: { code: 401, message: "Unauthorized" } });
    if (path === "/core/v1/accounts/self") return send(200, { id: this.userId, name: this.name, profile_url: "https://avito.ru/user/abc" });
    const m = path.match(/^\/messenger\/v\d\/accounts\/(\d+)\/(chats|getVoiceFiles)(?:\/([^/]+))?(?:\/(messages|read))?\/?$/);
    if (!m || Number(m[1]) !== this.userId) return send(404, { error: { code: 404, message: "not found" } });
    const [, , what, chatId, sub] = m;
    if (what === "getVoiceFiles") return send(200, { voices_urls: { [u.searchParams.get("voice_ids")]: "https://avito.example/voice.m4a" } });
    if (!chatId) {
      const list = Object.values(this.chats).sort((a, b) => b.updated - a.updated || b.seq - a.seq);
      return send(200, { chats: list.slice(0, Number(u.searchParams.get("limit") || 100)).map((c) => this.chatView(c)) });
    }
    const chat = this.chats[decodeURIComponent(chatId)];
    if (!chat) return send(404, { error: { code: 404, message: "chat not found" } });
    if (sub === "read") {
      chat.readAt = this.clock();
      return send(200, { ok: true });
    }
    if (sub === "messages" && req.method === "POST") {
      const msg = this.push(chat, { author_id: this.userId, direction: "out", type: "text", content: { text: body.message?.text }, viaApi: true });
      return send(200, { id: msg.id, created: msg.created, direction: "out", type: "text", content: msg.content });
    }
    if (sub === "messages") return send(200, { messages: chat.messages.slice().reverse().map(({ viaApi, ...x }) => x) });
    return send(200, this.chatView(chat));
  }

  chatView(c) {
    const last = c.messages.at(-1);
    return {
      id: c.id,
      created: c.created,
      updated: c.updated,
      users: c.users,
      context: c.context,
      last_message: last ? { id: last.id, author_id: last.author_id, created: last.created, direction: last.direction, type: last.type, content: last.content } : null,
    };
  }

  chat(chatId, { name = "Мария", clientId = 555, item = { id: 77, title: "Маникюр с покрытием гель-лак", price_string: "1 500 ₽", url: "https://avito.ru/77" } } = {}) {
    if (!this.chats[chatId]) {
      this.chats[chatId] = {
        id: chatId,
        seq: ++this.seq,
        created: this.clock(),
        updated: this.clock(),
        users: [
          { id: clientId, name },
          { id: this.userId, name: this.name },
        ],
        context: item ? { type: "item", value: item } : null,
        messages: [],
      };
    }
    return this.chats[chatId];
  }

  push(chat, msg) {
    const m = { id: `m${++this.seq}`, created: this.clock(), is_read: false, ...msg };
    chat.messages.push(m);
    chat.updated = m.created;
    chat.seq = this.seq;
    return m;
  }

  clientWrites(chatId, text, { type = "text", content = null, ...opts } = {}) {
    const chat = this.chat(chatId, opts);
    return this.push(chat, { author_id: chat.users[0].id, direction: "in", type, content: content || { text } });
  }

  ownerWrites(chatId, text) {
    return this.push(this.chat(chatId), { author_id: this.userId, direction: "out", type: "text", content: { text } });
  }

  // Что бот отправил в чат через API
  sentTo(chatId) {
    return (this.chats[chatId]?.messages || []).filter((m) => m.viaApi).map((m) => m.content.text);
  }

  of(method, re) {
    return this.calls.filter((c) => c.method === method && re.test(c.path));
  }

  close() {
    this.server.close();
  }
}

let n = 0;
function message(content, stop_reason) {
  return {
    id: `msg_${++n}`,
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content,
    stop_reason,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 10 },
  };
}

const final = (obj) => message([{ type: "text", text: JSON.stringify(obj) }], "end_turn");
const toolUse = (name, input, id = `tu_${++n}`) => message([{ type: "tool_use", id, name, input }], "tool_use");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "barber-bot-"));
}

function tmpFile() {
  return path.join(tmpDir(), "state.json");
}

module.exports = { FakeTelegram, FakeAnthropic, FakeAvito, final, toolUse, message, tmpFile, tmpDir };
