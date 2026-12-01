// Авито: клиенты пишут заведению в мессенджере Авито, бот отвечает им оттуда же от имени аккаунта заведения —
// как в Telegram Business. Панель мастера и уведомления остаются в Telegram.
//
// AvitoApi — запросы к API Авито (https://developers.avito.ru): токен по client_credentials (живёт сутки),
// чаты, сообщения, отправка, «прочитано». Messenger API в «Услугах» доступен на подписке «Расширенный»
// или «Максимальный» — без неё Авито отвечает 402/403, и это видно в `avito check`.
//
// AvitoLink — одно подключение Авито у одного заведения (App). Новые сообщения бот узнаёт опросом списка чатов
// раз в несколько секунд: вебхук потребовал бы публичный HTTPS-адрес у сервера. Что уже разобрано, помнит
// state.avito заведения: при первом запуске всё, что было в чатах раньше, — история, на неё бот не отвечает.
// Своё сообщение, отправленное через API, бот узнаёт по id (conv.sentMids); остальные исходящие пишет сам
// мастер из приложения Авито — тогда бот в этом чате замолкает, как в Telegram Business.
const { sleep: realSleep, truncate } = require("./util");

const BASE = "https://api.avito.ru";
const HOUR = 3600000;
// Длиннее Авито не принимает (sendMessageRequestBody: maxLength 1000)
const MAX_TEXT = 1000;

class AvitoError extends Error {
  constructor(message, { status = 0, body = "" } = {}) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

// Ошибка Авито словами: 402/403 у мессенджера — почти всегда нет подходящей подписки
function explain(status, path, body) {
  const short = truncate(String(body || "").replace(/\s+/g, " "), 300);
  if (status === 401) return `Авито не принял ключ (401)${short ? `: ${short}` : ""}`;
  if ((status === 402 || status === 403) && path.includes("/messenger/")) {
    return `Авито не даёт доступ к мессенджеру (${status}): в «Услугах» Messenger API работает на подписке «Расширенный» или «Максимальный»${short ? `. Ответ: ${short}` : ""}`;
  }
  if (status === 429) return "Авито просит реже (429): лимит запросов в минуту";
  return `Авито ответил ${status} на ${path}${short ? `: ${short}` : ""}`;
}

class AvitoApi {
  constructor({ clientId, clientSecret, base = BASE, fetchImpl = globalThis.fetch, now = () => Date.now(), timeoutMs = 15000 }) {
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.base = base.replace(/\/$/, "");
    this.fetch = fetchImpl;
    this.now = now;
    this.timeoutMs = timeoutMs;
    this.access = null; // { token, until }
    this.userId = null;
  }

  async token(force = false) {
    if (!force && this.access && this.access.until > this.now()) return this.access.token;
    const body = new URLSearchParams({ grant_type: "client_credentials", client_id: this.clientId, client_secret: this.clientSecret });
    const res = await this.request("POST", "/token", { body, auth: false });
    if (!res?.access_token) throw new AvitoError(`Авито не выдал токен: ${truncate(JSON.stringify(res), 300)}`);
    // Токен живёт сутки (expires_in), берём новый за 10 минут до конца
    const ttl = Math.max(60, Number(res.expires_in) || 86400) * 1000;
    this.access = { token: res.access_token, until: this.now() + ttl - Math.min(600000, ttl / 2) };
    return this.access.token;
  }

  async request(method, path, { query = null, json = undefined, body = undefined, auth = true, retried = false } = {}) {
    const qs = query ? `?${new URLSearchParams(Object.entries(query).filter(([, v]) => v != null && v !== "")).toString()}` : "";
    const headers = {};
    if (auth) headers.authorization = `Bearer ${await this.token()}`;
    if (json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(json);
    }
    let res;
    try {
      res = await this.fetch(`${this.base}${path}${qs}`, { method, headers, body, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      throw new AvitoError(`Авито недоступен: ${e.message}`);
    }
    const text = await res.text();
    // Токен отозвали или он истёк раньше срока — один раз берём новый
    if (res.status === 401 && auth && !retried) {
      this.access = null;
      return this.request(method, path, { query, json, body: json === undefined ? body : undefined, auth, retried: true });
    }
    if (!res.ok) throw new AvitoError(explain(res.status, path, text), { status: res.status, body: text });
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new AvitoError(`Авито ответил не JSON на ${path}: ${truncate(text, 200)}`, { status: res.status, body: text });
    }
  }

  // Чей это ключ: { id, name, profile_url, … }. id нужен во всех адресах мессенджера
  async self() {
    const me = await this.request("GET", "/core/v1/accounts/self");
    if (!me?.id) throw new AvitoError(`Авито не сказал, чей это ключ: ${truncate(JSON.stringify(me), 200)}`);
    this.userId = me.id;
    return me;
  }

  async uid() {
    if (!this.userId) await this.self();
    return this.userId;
  }

  // Чаты, свежие сверху: по объявлениям (u2i) и по профилю (u2u)
  async chats({ limit = 30, offset = 0 } = {}) {
    const r = await this.request("GET", `/messenger/v2/accounts/${await this.uid()}/chats`, { query: { chat_types: "u2i,u2u", limit, offset } });
    return Array.isArray(r?.chats) ? r.chats : [];
  }

  // Последние сообщения чата по порядку, старые сначала. В описании API ответ — массив, на деле бывает { messages }.
  // Авито отдаёт свежие сверху: разворачиваем, и сообщения одной секунды остаются в том порядке, в каком их писали
  async messages(chatId, { limit = 30 } = {}) {
    const r = await this.request("GET", `/messenger/v3/accounts/${await this.uid()}/chats/${encodeURIComponent(chatId)}/messages/`, { query: { limit, offset: 0 } });
    const list = Array.isArray(r) ? r : Array.isArray(r?.messages) ? r.messages : [];
    return list.slice().reverse().sort((a, b) => (a.created || 0) - (b.created || 0));
  }

  async send(chatId, text) {
    return this.request("POST", `/messenger/v1/accounts/${await this.uid()}/chats/${encodeURIComponent(chatId)}/messages`, {
      json: { message: { text: truncate(text, MAX_TEXT) }, type: "text" },
    });
  }

  // Прочитать чат целиком: отметить отдельные сообщения Авито не даёт
  async read(chatId) {
    return this.request("POST", `/messenger/v1/accounts/${await this.uid()}/chats/${encodeURIComponent(chatId)}/read`);
  }

  // Ссылка на файл голосового сообщения (живёт ограниченное время)
  async voiceUrl(voiceId) {
    const r = await this.request("GET", `/messenger/v1/accounts/${await this.uid()}/getVoiceFiles`, { query: { voice_ids: voiceId } });
    return r?.voices_urls?.[voiceId] || null;
  }
}

// Что прислал клиент на Авито — так же, как App.messageContent для Telegram: текст для ИИ и мастера,
// needsHuman — что бот не разбирает (тогда «посмотрю и скоро отвечу» и карточка мастеру), media — что показать мастеру.
// null — служебное, в переписку не попадает.
function avitoContent(m) {
  const c = m.content || {};
  switch (m.type) {
    case "text":
      return { text: String(c.text || "") };
    case "image": {
      const sizes = c.image?.sizes || {};
      // Самый крупный размер: ключи вида «1280x960»
      const best = Object.keys(sizes).sort((a, b) => area(b) - area(a))[0];
      return { text: "[фото]", needsHuman: "фото", media: best ? { kind: "photo", url: sizes[best] } : null };
    }
    case "voice":
      return { text: "[голосовое]", needsHuman: "голосовое", media: c.voice?.voice_id ? { kind: "voice", voiceId: c.voice.voice_id } : null };
    case "video":
      return { text: "[видео]", needsHuman: "видео", media: null };
    case "file":
      return { text: "[файл]", needsHuman: "файл", media: null };
    case "item": {
      const it = c.item || {};
      return { text: `[ссылка на объявление «${it.title || "без названия"}»${it.price_string ? `, ${it.price_string}` : ""}]` };
    }
    case "link":
      return { text: String(c.link?.text || c.link?.url || "[ссылка]") };
    case "location":
      return { text: `[отправил геолокацию${c.location?.text ? `: ${c.location.text}` : ""}]` };
    case "call":
    case "appCall":
      return { text: "[пропущенный звонок через Авито]" };
    default:
      // deleted, system (чат-боты самого Авито) и новые типы — не сообщения клиента
      return null;
  }
}

const area = (k) => k.split("x").reduce((a, b) => a * (Number(b) || 0), 1);

// Собеседник в чате и объявление, по которому он пишет
function chatInfo(chat, ownId) {
  const other = (chat.users || []).find((u) => String(u.id) !== String(ownId)) || {};
  const v = chat.context?.type === "item" ? chat.context.value || {} : null;
  return {
    client: { id: other.id ?? null, name: other.name || "Клиент Авито" },
    item: v ? { id: v.id ?? null, title: v.title || "", price: v.price_string || "", url: v.url || "" } : null,
  };
}

class AvitoLink {
  // app — App заведения; intervalMs — как часто смотреть чаты; maxAgeMs — сообщения старше (бот был выключен) не отвечаем
  constructor({ api, app, log = console, intervalMs = 5000, maxAgeMs = HOUR, sleep = realSleep }) {
    this.api = api;
    this.app = app;
    this.log = log;
    this.intervalMs = intervalMs;
    this.maxAgeMs = maxAgeMs;
    this.sleep = sleep;
    this.running = false;
    this.sending = new Map(); // id чата -> сколько отправок сейчас идёт
    this.sendGen = new Map(); // id чата -> сколько отправок начато: опрос, во время которого бот писал, повторяем
    this.errors = 0;
    this.lastError = null;
  }

  get st() {
    const s = this.app.state;
    s.avito ||= { userId: null, name: "", baselineAt: null, chats: {} };
    s.avito.chats ||= {};
    return s.avito;
  }

  now() {
    return this.app.now();
  }

  // Проверить ключ и узнать аккаунт: { id, name }. Аккаунт сменился — прежние отметки «разобрано» не годятся
  async connect() {
    const me = await this.api.self();
    const st = this.st;
    if (st.userId && String(st.userId) !== String(me.id)) Object.assign(st, { baselineAt: null, chats: {} });
    Object.assign(st, { userId: me.id, name: me.name || "" });
    this.app.save();
    return { id: me.id, name: me.name || "", url: me.profile_url || "" };
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.loop = this.run();
  }

  stop() {
    this.running = false;
  }

  async run() {
    while (this.running) {
      let wait = this.intervalMs;
      try {
        await this.tick();
        if (this.errors) this.log.info("Авито: снова на связи");
        this.errors = 0;
        this.lastError = null;
      } catch (e) {
        this.errors++;
        this.lastError = e.message;
        // Одна и та же ошибка подряд — в лог только первая и затем каждая двадцатая
        if (this.errors === 1 || this.errors % 20 === 0) this.log.error(`Авито (${this.errors} подряд):`, e.message);
        wait = Math.min(this.intervalMs * 2 ** Math.min(this.errors, 6), 5 * 60000);
      }
      if (this.running) await this.sleep(wait);
    }
  }

  // Один проход: какие чаты изменились — их новые сообщения по порядку в App
  async tick() {
    const st = this.st;
    if (!st.userId) await this.connect();
    const chats = await this.api.chats({ limit: 30 });
    if (!st.baselineAt) {
      // Первый запуск: всё, что уже есть в чатах, — история, отвечать на неё поздно
      for (const chat of chats) if (chat.last_message?.id) st.chats[chat.id] = { last: chat.last_message.created || 0, lastId: chat.last_message.id, done: [chat.last_message.id] };
      st.baselineAt = this.now();
      this.app.save();
      this.log.info(`Авито: подключён аккаунт ${st.name || st.userId}, чатов: ${chats.length}. Отвечаю на новые сообщения.`);
      return;
    }
    // Старые изменения сначала: так клиенты получают ответы в том порядке, в каком писали
    const changed = chats.filter((c) => c.last_message?.id && st.chats[c.id]?.lastId !== c.last_message.id).sort((a, b) => (a.updated || 0) - (b.updated || 0));
    for (const chat of changed) {
      if (!this.running && this.loop) return;
      await this.syncChat(chat);
    }
    this.pruneChats();
  }

  async syncChat(chat) {
    // Бот сейчас пишет в этот чат: его сообщение может прийти раньше, чем ответ на отправку с id, — и сойти за
    // сообщение мастера. Разберём чат следующим проходом.
    if (this.sending.get(chat.id)) return;
    const gen = this.sendGen.get(chat.id) || 0;
    const msgs = await this.api.messages(chat.id, { limit: 30 });
    if (this.sending.get(chat.id) || (this.sendGen.get(chat.id) || 0) !== gen) return;
    const st = this.st;
    const seen = st.chats[chat.id] || { last: Math.floor((st.baselineAt || 0) / 1000), lastId: null, done: [] };
    const done = new Set(seen.done);
    const oldest = (this.now() - this.maxAgeMs) / 1000;
    const info = chatInfo(chat, st.userId);
    for (const m of msgs) {
      if (!m.id || done.has(m.id) || (m.created || 0) < seen.last) continue;
      done.add(m.id);
      // Пока бот был выключен: отвечать через час странно, мастер мог ответить сам
      if ((m.created || 0) < oldest) continue;
      try {
        await this.app.onAvitoMessage(chat.id, m, info);
      } catch (e) {
        this.log.error("Авито: сообщение не разобрано:", e);
      }
    }
    const last = msgs.reduce((x, m) => Math.max(x, m.created || 0), seen.last);
    st.chats[chat.id] = { last, lastId: chat.last_message.id, done: [...done].slice(-50) };
    this.app.save();
  }

  // Отметки по чатам, которые давно не менялись, не копим
  pruneChats() {
    const ids = Object.keys(this.st.chats);
    if (ids.length <= 300) return;
    ids.sort((a, b) => this.st.chats[a].last - this.st.chats[b].last);
    for (const id of ids.slice(0, ids.length - 300)) delete this.st.chats[id];
  }

  // Отправка клиенту: опрос в это время чат не разбирает (см. syncChat)
  async send(chatId, text) {
    this.sending.set(chatId, (this.sending.get(chatId) || 0) + 1);
    this.sendGen.set(chatId, (this.sendGen.get(chatId) || 0) + 1);
    try {
      return await this.api.send(chatId, text);
    } finally {
      const n = (this.sending.get(chatId) || 1) - 1;
      if (n) this.sending.set(chatId, n);
      else this.sending.delete(chatId);
    }
  }

  read(chatId) {
    return this.api.read(chatId);
  }

  voiceUrl(voiceId) {
    return this.api.voiceUrl(voiceId);
  }

  info() {
    const st = this.st;
    return { userId: st.userId, name: st.name, running: this.running, error: this.lastError, since: st.baselineAt };
  }
}

module.exports = { AvitoApi, AvitoLink, AvitoError, avitoContent, chatInfo, MAX_TEXT };
