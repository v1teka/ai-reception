// Ядро бота: маршрутизация апдейтов, разговоры с клиентами, ответы ИИ,
// передача мастеру, Telegram Business, Авито, напоминания. Панель мастера — в console.js.
const { generateReply, unansweredTail, replyIndex } = require("./assistant");
const { YclientsApi, YclientsError } = require("./yclients");
const { YclientsBooking, handoff: ycHandoff, reply: ycReply } = require("./yclients-booking");
const { editContact } = require("./booking-contact");
const { localOffer, rememberOffer } = require("./slot-offer");
const { onSelectionMessage, resumeSelection } = require("./selection");
const { typingDuration, splitReply } = require("./typing");
const { upcomingBookings, bookingLabel, minutesUntilStart } = require("./schedule");
const { nowParts, fmtTime } = require("./time");
const { esc, truncate, oneLine, sleep: realSleep, randomCode, userName } = require("./util");

const HOUR = 3600000;

// Что написать клиенту, когда бот зовёт мастера, а ИИ сам фразу не предложил
const HOLD_TEXT = "Уточню и скоро вам отвечу";
// То же, когда прежний вопрос ещё ждёт мастера, а уточнить нужно и новое
const HOLD_MORE = "Это тоже уточню и скоро отвечу";
// Мастеру, чьи обычные сообщения сейчас ушли бы не этому клиенту (см. elsewhereNote)
const REPLY_HERE = "Чтобы ответить этому клиенту, ответьте реплаем на это сообщение или нажмите «Взять диалог».";

// Вложения, которые бот не разбирает: поле сообщения, как назвать мастеру и что ответить клиенту сразу
const MEDIA = [
  ["photo", "фото", "Посмотрю и скоро отвечу"],
  ["voice", "голосовое", "Послушаю и скоро отвечу"],
  ["video_note", "видеосообщение", "Посмотрю и скоро отвечу"],
  ["video", "видео", "Посмотрю и скоро отвечу"],
  ["audio", "аудио", "Послушаю и скоро отвечу"],
  // У гифки Telegram заполняет и document, поэтому она раньше файла.
  // Гифка — обычно реакция, обещать «посмотрю» странно.
  ["animation", "гифку", ""],
  ["document", "файл", "Посмотрю и скоро отвечу"],
];
const MEDIA_HOLD = Object.fromEntries(MEDIA.map(([, label, hold]) => [label, hold]));
// Как показать вложение мастеру: метод Bot API, его поле, расширение файла (если его надо загрузить заново)
// и как назвать в подписи. У видеосообщения подписи не бывает.
const SEND_MEDIA = {
  photo: ["sendPhoto", "photo", "jpg", "Фото"],
  voice: ["sendVoice", "voice", "ogg", "Голосовое"],
  video_note: ["sendVideoNote", "video_note", "mp4", "Видеосообщение"],
  video: ["sendVideo", "video", "mp4", "Видео"],
  audio: ["sendAudio", "audio", "mp3", "Аудио"],
  animation: ["sendAnimation", "animation", "mp4", "Гифка"],
  document: ["sendDocument", "document", "bin", "Файл"],
};

// Реакция Telegram (ReactionType) — как её показать
const reactionLabel = (r) => (r?.type === "emoji" ? r.emoji : r?.type === "paid" ? "⭐" : "свой смайлик");
const sameReaction = (a, b) => a.type === b.type && a.emoji === b.emoji && a.custom_emoji_id === b.custom_emoji_id;

// Черновик без начатого ответа в начале: начатое клиент получает отдельным сообщением, второй раз не повторяем
const withoutStart = (text, start) => (start && text.startsWith(start) ? text.slice(start.length).trim() : text);

// Простое «жду» в ответ на доставленное обещание уточнить. Уточнения, вопросы,
// согласие на запись и ответ на другой вопрос бота проходят обычную обработку.
function waitingThanks(conv, pending) {
  if (conv.status !== "waiting" || !conv.handoff || conv.ycProposal || !pending.length) return false;
  const last = conv.messages.findLast((m) => m.role !== "client");
  if (!last?.hold || last.seq <= conv.handoff.upTo || last.text.includes("?") || last.at < conv.session?.startedAt) return false;
  const closing = /^(?:(?:хорошо|ок(?:ей)?|спасибо|понятно)(?:[,.!]?\s+(?:жду|ожидаю))?|жду|ожидаю)[.!…]*$/iu;
  return pending.every((m) => m.seq > last.seq && !m.reaction && !m.media && !m.needsHuman && closing.test(m.text.trim()));
}

// Команды в меню Telegram у мастера
const ADMIN_COMMANDS = [
  { command: "panel", description: "Панель мастера" },
  { command: "chats", description: "Текущие переписки" },
  { command: "bookings", description: "Записи" },
  { command: "settings", description: "Настройки точки и знания" },
  { command: "help", description: "Как это работает" },
];

// Один App — одна точка (заведение). Когда заведений несколько, их App создаёт и держит Platform (platform.js):
// platform — она сама (владельцы, подписи уведомлений, меню команд), venueId — какое это заведение.
class App {
  constructor({ cfg, store, api, consoleApi, llm, log = console, now = () => Date.now(), sleep = realSleep, fetchImpl, platform = null, venueId = null }) {
    this.cfg = cfg;
    this.platform = platform;
    this.venueId = venueId;
    this.store = store;
    this.api = api; // бот для клиентов
    this.consoleApi = consoleApi || api; // бот с панелью мастера (может быть тем же)
    this.separateConsole = Boolean(consoleApi && consoleApi !== api);
    this.llm = llm;
    this.log = log;
    this.now = now;
    this.sleep = sleep;
    this.fetchImpl = fetchImpl;
    this.yclients = platform?.yclients || new YclientsApi({ token: cfg.yclientsToken, appToken: cfg.yclientsAppToken, timeoutMs: cfg.yclientsTimeoutMs, fetchImpl });
    this.yclientsWriting = new Set(); // диалоги с незавершённой операцией в журнале
    this.avito = null; // подключение Авито (avito.js, AvitoLink): его подключает платформа
    this.timers = new Map(); // id разговора -> таймер «дождаться, пока клиент допишет»
    this.busy = new Set(); // разговоры, по которым сейчас думает ИИ
    this.rerun = new Set(); // разговоры, где клиент написал, пока проход заканчивался: после него — ещё проход
    this.greetings = new Map(); // отправка ответа на /start по каждому разговору
    this.holding = new Set(); // разговоры, где бот сейчас «печатает» «уточню и скоро отвечу»
    this.holdTasks = new Map(); // id разговора -> отправка «уточню»: следующий ответ бота ждёт, пока она закончится
    this.setupBuffers = new Map(); // id мастера -> накопленный ввод для настройки
    this.tasks = new Set();
    this.activeUpdates = 0; // в том числе обработчики панели, ожидающие Telegram вне run()
    this.keyIndex = new Map();
    for (const c of Object.values(this.state.conversations)) {
      this.keyIndex.set(c.key, c.id);
      // Переписка из версии, где сообщения ещё не нумеровались: всё, что в ней есть, было «до» любого нового
      // сообщения. Без номера «последнее, что видел бот» (seen, after, upTo) ни с чем не сравнить.
      if (!c.msgCount) c.msgCount = c.messages?.length || 0;
      this.normalizeLegacyHandoff(c);
    }
  }

  // Переписка ждёт мастера (или он взял её по карточке) с версии, где карточка не помнила, какие сообщения
  // клиента в ней (upTo) и откуда начинается вопрос (from). Тогда мастеру показывали всё, что клиент писал,
  // поэтому всё до этой минуты — за мастером, а вопрос начинается после последнего ответа клиенту.
  normalizeLegacyHandoff(c) {
    const h = c.status === "waiting" ? c.handoff : c.status === "admin" ? c.takenHandoff : null;
    const lastAnswer = (upTo) => c.messages?.filter((m) => m.role !== "client" && !m.hold && !m.notice && (m.seq ?? 0) <= upTo).at(-1)?.seq ?? 0;
    if (h) {
      h.upTo ??= c.msgCount;
      h.from ??= lastAnswer(h.upTo);
    }
    if (c.status === "admin" && c.takenAt == null) c.takenAt = h?.from ?? lastAnswer(c.msgCount);
  }

  get state() {
    return this.store.state;
  }
  get shop() {
    return this.state.shop;
  }
  save() {
    this.store.save();
  }

  // ---------- запуск ----------

  async init() {
    this.me = await this.api.getMe();
    this.consoleMe = this.separateConsole ? await this.consoleApi.getMe() : this.me;
    for (const id of this.cfg.ownerIds) this.ensureAdmin({ id }, "owner");
    for (const id of this.cfg.adminIds) if (!this.state.admins[id]) this.ensureAdmin({ id }, "admin");
    const hasOwner = Object.values(this.state.admins).some((a) => a.role === "owner");
    // Владельца платформы с несколькими заведениями назначает сама платформа (одна ссылка own_ на все заведения)
    if (!hasOwner && !this.platform) {
      this.state.ownerClaimCode = this.state.ownerClaimCode || randomCode(9);
      this.log.info(
        `\n👑 Владельца ещё нет. Откройте ссылку, чтобы стать владельцем бота:\n   https://t.me/${this.consoleMe.username}?start=own_${this.state.ownerClaimCode}\n`
      );
    }
    this.save();
    await this.setCommands().catch((e) => this.log.warn("setMyCommands:", e.message));
    this.resumePending();
  }

  // Перезапуск (например, автодеплой) обрывает ответы «на лету»: сообщение клиента уже сохранено,
  // а ответа нет и никто его не запланирует. Подхватываем такие переписки за последний час.
  resumePending(maxAgeMs = HOUR) {
    const now = this.now();
    let n = 0;
    for (const c of Object.values(this.state.conversations)) {
      // Завершённый диалог не поднимаем: следующий вопрос клиента начнёт новый разговор
      if (!this.botLeads(c) || c.session?.closed || now - (c.lastClientAt || 0) > maxAgeMs) continue;
      // Без ответа — сообщение клиента, то, что бот не дослал, или переписка, которую мастер вернул боту
      // и которую бот ещё не перечитал (см. returnToBot)
      if (!c.unsent && !c.recheck && !this.pendingClientMessages(c).length) continue;
      this.schedule(c.id);
      n++;
    }
    if (n) this.log.info(`Переписок без ответа после перезапуска: ${n}, отвечаю.`);
  }

  async setCommands() {
    // Заведений несколько: меню у человека одно на все его заведения в этом боте — его собирает платформа
    if (this.platform) return this.platform.syncCommands(this);
    const adminCommands = ADMIN_COMMANDS;
    if (this.separateConsole) {
      await this.consoleApi.call("setMyCommands", { commands: adminCommands });
    } else {
      for (const a of Object.values(this.state.admins)) {
        await this.api
          .call("setMyCommands", { commands: adminCommands, scope: { type: "chat", chat_id: a.id } })
          .catch(() => {});
      }
    }
  }

  // Фоновые задачи (нужно тестам, чтобы дождаться тишины)
  run(fn) {
    const p = Promise.resolve()
      .then(fn)
      .catch((e) => this.log.error("Ошибка задачи:", e));
    this.tasks.add(p);
    p.finally(() => this.tasks.delete(p));
    return p;
  }

  // Ничего не идёт и не запланировано: ни ответов, ни ожидания, не допишет ли клиент, ни разбора настройки
  quiet() {
    return !this.tasks.size && !this.timers.size && !this.busy.size && ![...this.setupBuffers.values()].some((b) => b.timer);
  }

  async idle(maxMs = 20000) {
    const until = Date.now() + maxMs;
    while (Date.now() < until) {
      if (this.quiet()) return;
      await Promise.race([...this.tasks, realSleep(10)]);
    }
    throw new Error("idle timeout");
  }

  // Заведение удалили: запланированные ответы и разбор настройки больше не начинаются, файл не пишется
  stop() {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const b of this.setupBuffers.values()) clearTimeout(b.timer);
    this.setupBuffers.clear();
    this.store.close?.();
  }

  // ---------- роли ----------

  role(userId) {
    const a = this.state.admins[userId];
    if (this.cfg.ownerIds.includes(Number(userId)) || a?.role === "owner") return "owner";
    if (this.cfg.adminIds.includes(Number(userId)) || a) return "admin";
    return null;
  }

  ensureAdmin(user, role) {
    const prev = this.state.admins[user.id] || {};
    const a = {
      notify: true,
      mode: null,
      relayTo: null,
      pending: null,
      joinedAt: this.now(),
      ...prev,
      id: user.id,
      role: prev.role === "owner" ? "owner" : role,
      name: user.first_name ? userName(user) : prev.name || "",
      username: user.username || prev.username || "",
    };
    this.state.admins[user.id] = a;
    this.save();
    return a;
  }

  admin(userId) {
    if (!this.role(userId)) return null;
    return this.state.admins[userId] || this.ensureAdmin({ id: userId }, this.role(userId));
  }

  // ---------- маршрутизация ----------

  async handleUpdate(u, source = "main") {
    this.activeUpdates++;
    try {
      return await this.dispatchUpdate(u, source);
    } finally {
      this.activeUpdates--;
    }
  }

  async dispatchUpdate(u, source) {
    // Бот панели клиентам не пишет: Telegram Business подключают к боту, которому пишут клиенты
    if (source === "console" && (u.business_connection || u.business_message)) {
      return u.business_connection ? this.refuseBusiness(u.business_connection) : undefined;
    }
    if (u.business_connection) return this.onBusinessConnection(u.business_connection);
    if (u.business_message) return this.onBusinessMessage(u.business_message);
    if (u.callback_query) return this.onCallback(u.callback_query, source);
    if (u.message) return this.onMessage(u.message, source);
    if (u.message_reaction) return this.onReaction(u.message_reaction, source);
  }

  apiFor(source) {
    return source === "console" ? this.consoleApi : this.api;
  }

  async onMessage(msg, source) {
    if (msg.chat?.type !== "private" || !msg.from || msg.from.is_bot) return;
    const uid = msg.from.id;
    const text = msg.text || "";
    const api = this.apiFor(source);

    if (text.startsWith("/start ")) {
      const payload = text.slice(7).trim();
      if (payload.startsWith("own_")) return this.claimOwner(msg.from, payload.slice(4), api);
      if (payload.startsWith("adm_")) return this.acceptInvite(msg.from, payload.slice(4), api);
      if (payload.startsWith("bizChat") && this.role(uid)) return this.openBusinessChat(uid, payload.slice(7));
    }

    const isAdmin = Boolean(this.role(uid));
    if (source === "console") {
      if (!isAdmin) {
        await api.sendMessage(uid, "Это панель мастера. Доступ выдаёт владелец бота по ссылке-приглашению.");
        return;
      }
      await this.onAdminMessage(msg, api, { fallthrough: false });
      return;
    }
    if (isAdmin && !this.separateConsole) {
      const handled = await this.onAdminMessage(msg, api, { fallthrough: true });
      if (handled) return;
    }
    return this.onClientMessage(msg, { kind: "direct", chatId: msg.chat.id });
  }

  // ---------- разговоры ----------

  convByKey(key) {
    const id = this.keyIndex.get(key);
    return id ? this.state.conversations[id] : null;
  }

  conv(id) {
    return this.state.conversations[id] || null;
  }

  getConv(transport, user) {
    const key = { direct: `d:${transport.chatId}`, avito: `a:${transport.chatId}` }[transport.kind] || `b:${transport.connId}:${transport.chatId}`;
    let c = this.convByKey(key);
    if (!c) {
      this.state.seq.conv = (this.state.seq.conv || 0) + 1;
      const id = String(this.state.seq.conv);
      c = {
        id,
        key,
        kind: transport.kind,
        chatId: transport.chatId,
        connId: transport.connId || null,
        client: {},
        status: "bot", // bot | waiting | admin
        handledBy: null,
        handoff: null,
        messages: [],
        session: { startedAt: this.now(), booked: false, closed: false },
        unread: [],
        sentMids: [],
        createdAt: this.now(),
        updatedAt: this.now(),
        lastClientAt: 0,
      };
      this.state.conversations[id] = c;
      this.keyIndex.set(key, id);
    }
    if (user && user.id) {
      c.client = { id: user.id, name: userName(user), username: user.username || "" };
    }
    return c;
  }

  // after — номер последнего сообщения, которое видел ИИ (или бот, начиная отправку).
  // Ответ встаёт сразу за ним, а то, что клиент дописал, пока бот думал или «печатал»,
  // остаётся в конце и считается неотвеченным — иначе такие сообщения терялись.
  pushMessage(conv, m, { after } = {}) {
    conv.msgCount = (conv.msgCount || conv.messages.length) + 1;
    const msgs = conv.messages;
    msgs.splice(replyIndex(msgs, after), 0, { at: this.now(), seq: conv.msgCount, ...m });
    if (msgs.length > 100) msgs.splice(0, msgs.length - 100);
    conv.updatedAt = this.now();
  }

  // Диалог ведёт бот: сам или пока вопрос ждёт мастера (тогда бот отвечает на всё, что клиент пишет после
  // этого вопроса). Молчит бот, только когда диалог взял мастер.
  botLeads(conv) {
    return conv.status === "bot" || conv.status === "waiting";
  }

  // Сообщения клиента, на которые бот сейчас должен ответить. «Уточню и скоро отвечу» и напоминания
  // ответом не считаются. Пока вопрос ждёт мастера, сам этот вопрос (сообщения до handoff.upTo) — за мастером.
  // Реакции и короткие подтверждения ожидания с признаком quiet второй раз не разбираем.
  pendingClientMessages(conv) {
    const upTo = conv.status === "waiting" ? conv.handoff?.upTo : null;
    return unansweredTail(conv.messages, conv.session?.startedAt).filter(
      (m) => m.role === "client" && !m.quiet && (upTo == null || (m.seq ?? 0) > upTo)
    );
  }

  // Можно ли сейчас написать клиенту «уточню» с таким текстом. Одного обещания на вопрос хватает: пока оно
  // уходит или клиент после него ничего не дописал, второе не шлём. Клиент дописал — стандартную фразу
  // всё равно не повторяем, а свои слова ИИ (own) отправляем: в них бывает ответ на часть нового.
  mayHold(conv, text, own = false) {
    if (!text || this.holding.has(conv.id)) return false;
    const tail = unansweredTail(conv.messages, conv.session?.startedAt);
    const last = tail.findLastIndex((m) => m.hold);
    if (last < 0) return true;
    if (!own || !tail.slice(last + 1).some((m) => m.role === "client")) return false;
    const said = tail.filter((m) => m.hold).map((m) => m.text);
    return !splitReply(text).every((part) => said.includes(part)); // слово в слово то же самое не повторяем
  }

  // Клиент написал что-то новое текстом после сообщения номер seq. Голосовое или фото ответ
  // на прежний вопрос не меняют — их потом разберёт мастер. Реакция тоже: её бот разберёт следующим кругом.
  wroteSince(conv, seq) {
    return conv.messages.some((m) => m.role === "client" && !m.service && !m.needsHuman && !m.reaction && m.seq > seq);
  }

  // Мастер написал клиенту после сообщения номер seq: ответил сам или, например, отменил его запись из панели
  masterWroteSince(conv, seq) {
    return conv.messages.some((m) => m.role === "admin" && m.seq > seq);
  }

  // Сообщения клиента в текущем разговоре после сообщения номер seq (реакции-эмоции, на которые бот решил
  // не отвечать, не считаем)
  clientMessagesSince(conv, seq) {
    const since = conv.session?.startedAt || 0;
    return conv.messages.filter((m) => m.role === "client" && !m.service && !m.quiet && m.at >= since && (m.seq ?? 0) > seq);
  }

  // На сообщение клиента бот ответил сам: следом за ним в переписке — ответ бота, а не «уточню» и не напоминание
  botAnswered(conv, m) {
    const i = conv.messages.indexOf(m);
    const next = i < 0 ? null : conv.messages.slice(i + 1).find((x) => x.role !== "client");
    return next?.role === "bot" && !next.hold && !next.notice;
  }

  isOwnChat(conv, adminId) {
    return conv.kind === "direct" && Number(conv.chatId) === Number(adminId);
  }

  // Режим секретаря: бот подключён к личному Telegram администратора (Business), и тот включил «отвечать от моего
  // имени» (console.js, showSecretary). Тогда ИИ пишет от первого лица — именем и в роде администратора, — а на личные
  // сообщения не отвечает (assistant.js). null — режим выключен или это не его личный чат.
  secretaryOf(conv) {
    if (conv.kind !== "business") return null;
    const conn = this.conn(conv);
    const s = conn ? this.state.admins[conn.userId]?.secretary : null;
    if (!s?.on) return null;
    return { name: s.name || "", gender: s.gender || "", confirmed: Boolean(conv.clientConfirmed) };
  }

  // Подключение Telegram Business этого мастера (последнее рабочее)
  businessConnOf(adminId) {
    return (
      Object.values(this.state.businessConnections)
        .filter((c) => Number(c.userId) === Number(adminId) && c.allowed && c.enabled !== false)
        .sort((a, b) => (b.at || 0) - (a.at || 0))[0] || null
    );
  }

  // Секретарь уже знает, что в этом чате пишет клиент: бот здесь отвечал или так сказал сам администратор
  knownClient(conv) {
    return Boolean(conv.clientConfirmed) || conv.messages.some((m) => m.role === "bot");
  }

  // Секретарю написали по личному делу (друг, родственник, коллега): бот в этом чате замолкает, как будто администратор
  // взял диалог сам, — сообщения остаются непрочитанными, и ответит он сам. Такие чаты не видны в списках панели.
  // Знает об этом только сам администратор: если это всё-таки клиент, кнопка вернёт чат боту (returnToBot).
  // media — не ИИ решил, что это личное, а незнакомый собеседник прислал вложение, которое бот не разбирает.
  async leavePersonal(conv, media = null) {
    const conn = this.conn(conv);
    await this.takeover(conv, conn?.userId ?? null, { quiet: true, relay: false });
    conv.personal = true;
    this.save();
    this.log.info(`Разговор ${conv.id}: ${media ? `незнакомый собеседник прислал ${media}` : "пишут по личному"} — бот в нём не отвечает`);
    const a = conn && this.state.admins[conn.userId];
    if (!a || a.notify === false) return;
    const last = this.clientMessagesSince(conv, -1).at(-1);
    const quote = last ? `«${esc(truncate(oneLine(this.panelText(last)), 200))}»` : "";
    const name = `<b>${esc(conv.client.name || "Собеседник")}</b>`;
    await this.notifyAdmin(
      a.id,
      (media
        ? `🔕 ${name}: ${quote}\nКлиент это или знакомый, бот не знает, а вложения он не разбирает.`
        : `🔕 ${name} пишет вам, похоже, по личному делу${quote ? `: ${quote}` : ""}`) +
        "\nБот в этом чате не отвечает и не отмечает сообщения прочитанными — ответьте сами.",
      [[{ text: "🤖 Это клиент — пусть бот ответит", callback_data: `c:bot:${conv.id}` }]],
      conv.id
    );
  }

  // Мастер пишет своей же точке как клиент. В одном боте ответить себе как мастер нельзя: панель и переписка — один
  // и тот же чат. С отдельным ботом панели можно: так и проверяют обе роли — пишут точке и отвечают себе из панели
  blockOwnChat(conv, adminId) {
    return !this.separateConsole && this.isOwnChat(conv, adminId);
  }

  // Что прислал клиент: текст или то, что бот разобрать не может
  messageContent(msg) {
    const caption = msg.caption ? ` ${msg.caption}` : "";
    if (msg.text) return { text: msg.text };
    if (msg.contact) return { text: `Мой телефон: ${msg.contact.phone_number}`, phone: msg.contact.phone_number };
    if (msg.sticker) return { text: `[стикер ${msg.sticker.emoji || ""}]`.replace(" ]", "]") };
    if (msg.location) return { text: "[отправил геолокацию]" };
    for (const [field, label] of MEDIA) {
      if (msg[field]) return { text: `[${label}]${caption}`, needsHuman: label, media: this.mediaOf(msg) };
    }
    return { text: "[сообщение]", needsHuman: "сообщение без текста" };
  }

  // Вложение, которое мастер сможет посмотреть из панели: какое и его file_id (у фото — самый крупный размер)
  mediaOf(msg) {
    for (const [field] of MEDIA) {
      const v = msg[field];
      if (!v) continue;
      const file = Array.isArray(v) ? v[v.length - 1] : v;
      if (file?.file_id) return { kind: field, fileId: file.file_id, name: file.file_name || "" };
    }
    return null;
  }

  // ---------- клиент пишет ----------

  // content — уже разобранное сообщение (Авито), иначе разбираем сообщение Telegram
  async onClientMessage(msg, transport, content = this.messageContent(msg)) {
    const conv = this.getConv(transport, msg.from);
    const now = this.now();
    if (!this.state.yclients && conv.kind === "direct") onSelectionMessage(conv, this.shop, now, content.text || "");
    if (!conv.session || conv.session.closed || now - conv.updatedAt > 12 * HOUR) {
      conv.session = { startedAt: now, booked: false, closed: false };
    }

    if (transport.kind === "direct" && /^\/start(\s|$)/.test(msg.text || "")) {
      delete conv.ycProposal;
      this.pushMessage(conv, { role: "client", text: "/start", mid: msg.message_id, service: true });
      this.save();
      if (this.botLeads(conv)) this.queueGreeting(conv, msg.venueChanged);
      return;
    }

    if (content.phone) conv.phone = content.phone;
    this.pushMessage(conv, { role: "client", text: content.text, mid: msg.message_id, needsHuman: content.needsHuman || null, ...(content.media ? { media: content.media } : {}) });
    conv.lastClientAt = now;
    // В Business и на Авито сообщение остаётся непрочитанным, пока бот не ответит (см. markRead)
    if (transport.kind !== "direct") conv.unread.push(msg.message_id);
    this.save();

    if (conv.status === "admin") return this.run(() => this.forwardToHandler(conv, content.text, conv.messages.at(-1)));
    // Бот ведёт диалог, даже если прежний вопрос ждёт мастера: на новое он отвечает сам (см. pendingClientMessages)
    this.schedule(conv.id);
  }

  // Реакция клиента на сообщение. Бывает ответом («👍» на «Записать вас на 15:00?»), поэтому бот видит её как
  // сообщение клиента, а мастер — в переписке и сразу, если ведёт диалог. Telegram присылает реакции только
  // в чате с самим ботом: в чатах Telegram Business их видно только в Telegram мастера.
  async onReaction(r, source) {
    if (source === "console" || r.chat?.type !== "private" || !r.user || r.user.is_bot) return;
    const conv = this.convByKey(`d:${r.chat.id}`);
    if (!conv) return;
    const added = (r.new_reaction || []).filter((n) => !(r.old_reaction || []).some((o) => sameReaction(o, n)));
    if (!added.length) return; // реакцию убрали — ответом это не бывает
    const target = conv.messages.find((m) => m.mid === r.message_id && !m.service);
    // Мастер отметил сообщение панели в своём же чате с ботом — к его проверке «как клиент» это не относится
    if (!target && this.role(r.user.id)) return;
    const reaction = { emoji: added.map(reactionLabel).join(""), to: r.message_id, on: target?.role || null, quote: target ? truncate(oneLine(target.text), 80) : "" };
    // ИИ видит реакцию с его точки зрения: «на ваше сообщение» — на сообщение бота
    const whose = { client: " на своё сообщение", admin: " на сообщение мастера", bot: " на ваше сообщение" }[reaction.on] || "";
    const text = `[реакция ${reaction.emoji}${whose}${reaction.quote ? ` «${reaction.quote}»` : ""}]`;
    // Завершённый разговор реакция не открывает заново: в истории она есть, отвечать на неё некому
    const closed = Boolean(conv.session?.closed);
    this.pushMessage(conv, { role: "client", text, mid: null, reaction, ...(closed ? { quiet: true } : {}) });
    if (!closed) conv.lastClientAt = this.now();
    this.save();
    const m = conv.messages.at(-1);
    // Диалог ведёт мастер — реакция приходит ему, даже если разговор до этого завершили: он мог сам спросить клиента
    if (conv.status === "admin") return this.run(() => this.forwardToHandler(conv, this.panelText(m), m));
    if (closed) return;
    this.schedule(conv.id);
  }

  // Сообщение клиента для панели мастера: реакцию — словами для мастера, а не так, как её видит ИИ
  panelText(m) {
    if (!m.reaction) return m.text;
    const { emoji, on, quote } = m.reaction;
    const whose = { client: "своё сообщение", admin: "сообщение мастера", bot: "сообщение бота" }[on] || "сообщение";
    return `${emoji} на ${whose}${quote ? ` «${quote}»` : ""}`;
  }

  // Только доставленное приветствие считается показанным. При смене режима,
  // филиала или точки по ссылке надо снова сказать, куда попал клиент.
  welcomeContext(conv) {
    const { shop, state: { yclients } } = this;
    const day = nowParts(shop.timezone, this.now()).date;
    const mode = yclients?.mode || (shop.demo ? "demo" : "local");
    const company = yclients?.companyId;
    const last = conv.welcome;
    const same = last?.day === day && last.mode === mode && last.company === company && last.name === shop.name;
    return { same, current: { day, mode, company, name: shop.name } };
  }

  // Два нажатия до отправки приветствия — один ответ, при сбое повторяем.
  // В истории отвечаем именно на /start, чтобы не потерять одновременный вопрос.
  queueGreeting(conv, venueChanged) {
    const after = conv.msgCount;
    const previous = this.greetings.get(conv.id);
    const task = this.run(async () => {
      if (previous) await previous;
      const { same, current } = this.welcomeContext(conv);
      if (previous && same && !venueChanged) return;
      const text = same && !venueChanged ? "Чем можем помочь?" : this.greeting();
      const result = await this.deliver(conv, text, "bot", { after });
      if (!result.failed && !result.stopped) {
        conv.welcome = current;
        this.save();
      }
    });
    this.greetings.set(conv.id, task);
    task.finally(() => {
      if (this.greetings.get(conv.id) === task) this.greetings.delete(conv.id);
    });
  }

  greeting() {
    const { shop, state: { yclients } } = this;
    if (!yclients && shop.greeting) return shop.greeting;
    const name = yclients && shop.demo ? "" : shop.name;
    const test = yclients && yclients.mode !== "live";
    const note = test ? " Сейчас можно только проверить время без бронирования."
      : !yclients && shop.demo ? " Это демо-версия, данные точки тестовые." : "";
    return `Здравствуйте!${name ? " Это " + name + "." : ""}${note} Чем можем помочь?`;
  }

  schedule(id, delay = this.cfg.debounceMs) {
    clearTimeout(this.timers.get(id));
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id);
        this.run(() => this.processConv(id));
      }, delay)
    );
  }

  cancelScheduled(id) {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
  }

  // Технические подробности идут владельцу платформы в его панель, даже если у
  // заведения собственный бот. Краткое сообщение получают администраторы этой точки.
  async notifyYclientsFailure(e, link, conv = null) {
    const where = `${this.shop.name || "Заведение"} (${this.venueId || "основное"}), филиал ${link.companyId}`;
    const heading = `⚠️ <b>YCLIENTS</b> · ${esc(where)}`;
    const check = conv?.ycAttempt ? " Проверьте журнал перед повтором, результат операции неизвестен." : "";
    const brief = `${heading}\nНе удалось получить ответ от YCLIENTS.${conv ? " Ответьте клиенту вручную." : ""}${check}`;
    const details = [heading, `Режим ${link.mode}${conv ? " · диалог " + conv.id : ""} · ${new Date(this.now()).toISOString()}`,
      esc(truncate(e.diagnostic(), 2200)), check].filter(Boolean).join("\n");
    const staff = Object.values(this.state.admins).filter(a => this.role(a.id) === "admin");
    await Promise.all([
      this.platform ? this.platform.notifyOwners(details) : this.notifyOwners(details),
      ...staff.map(a => this.notifyAdmin(a.id, brief, conv ? [[{ text: "💬 Переписка", callback_data: `c:open:${conv.id}` }]] : null, conv?.id)),
    ]);
  }

  yclientsFailure(e, link, conv) {
    if (e.method === "PUT" && e.status === 422 && [433, 436, 437].includes(e.code)) {
      return ycReply("Новое время уже недоступно. Запись не переносилась. Подобрать другое время?");
    }
    if (e.method === "POST" && e.status === 422 && e.code === 438) return ycReply("Эта услуга больше недоступна. Запись не создана. Подобрать другую?");
    if (e.method === "POST" && e.status === 422 && [433, 436, 437].includes(e.code)) {
      return ycReply("Это время уже недоступно. Запись не создана. Подобрать другое время?");
    }
    if (e.status === 422 && e.code === 431) return ycReply("Не получилось проверить телефон. Уточните, пожалуйста, номер с кодом страны.");
    if (e.code === 432 || e.code === 434) return ycHandoff("YCLIENTS требует подтверждения или ограничивает онлайн-запись. Помогите клиенту.");
    this.run(() => this.notifyYclientsFailure(e, link, conv));
    return ycHandoff(conv.ycAttempt
      ? "YCLIENTS не подтвердил операцию. Перед повтором обязательно проверьте журнал и ответьте клиенту."
      : "Не удалось получить данные YCLIENTS. Ответьте клиенту вручную.");
  }

  async answerClient(conv, pending, options) {
    const yc = this.state.yclients ? new YclientsBooking(this, conv) : null;
    const proposal = conv.ycProposal;
    delete conv.ycProposal;
    if (conv.ycAttempt && (!yc || options.recheck || conv.status !== "waiting")) {
      return ycHandoff("Результат записи в YCLIENTS неизвестен. Проверьте журнал и ответьте клиенту.");
    }
    // Учитываем только непосредственный ответ клиента на доставленное предложение.
    // Реплики модели, реакции, старые «да» и повторное чтение диалога запись не создают.
    if (proposal && pending.length === 1 && pending[0].seq === proposal.after + 1 && !options.recheck) {
      const text = pending[0].text.trim();
      if (/^нет[.!]?$/i.test(text)) return ycReply(proposal.action === "create" ? "Хорошо, запись не создаю." : "Хорошо, ничего не меняю.");
      if (/^(да|подтверждаю|да,? подтверждаю)[.!]?$/i.test(text)) {
        if (!yc || proposal.invalid) return ycReply("Условия записи изменились. Никаких действий не выполнено. Проверить ещё раз?");
        try {
          return await yc.confirm(proposal);
        } catch (e) {
          const failure = e instanceof YclientsError ? e : new YclientsError("Не удалось сохранить результат операции", { code: "STORAGE" });
          return this.yclientsFailure(failure, yc.link, conv);
        }
      }
    }
    if (!yc && !options.persona && !options.recheck && !options.draft && pending.length === 1 && !pending[0].reaction) {
      const updated = editContact(this.state, conv, pending[0], this.now());
      if (updated) return updated;
      const resume = resumeSelection(conv, this.shop, this.now());
      if (resume) return resume;
      const offer = localOffer({ state: this.state, shop: this.shop, conv, now: this.now() });
      if (offer) return offer;
    }
    // Чистый запрос на запись при входе: ещё нет выбранной услуги, которую
    // можно было бы потерять. Предупреждаем только если приветствия не было.
    if (yc?.link.mode === "test" && conv.kind === "direct" && conv.status === "bot" && !proposal &&
        !options.draft && !options.recheck && pending.length === 1 &&
        /^(?:хочу|можно) записаться[?!.]?$/iu.test(pending[0].text.trim())) {
      const question = "Какая услуга вас интересует?";
      if (conv.messages.length === 1) return ycReply("Сейчас можно только проверить время без бронирования. " + question);
      const afterStart = conv.messages.at(-2)?.service ||
        (conv.messages.at(-3)?.service && conv.messages.at(-2)?.role === "bot");
      if (afterStart && this.welcomeContext(conv).same) return ycReply(question);
    }
    const result = await generateReply({ ...options, yc, conv, llm: this.llm, cfg: this.cfg, state: this.state,
      shop: this.shop, now: this.now(), log: this.log });
    if (result.kind === "yclients_error") return this.yclientsFailure(result.error, yc.link, conv);
    return result;
  }

  async processConv(id) {
    // Текущий проход подхватит новые сообщения сам, а если он уже позвал мастера и заканчивается — запустит ещё один
    if (this.busy.has(id)) return void this.rerun.add(id);
    this.rerun.delete(id);
    this.busy.add(id);
    let again = false;
    try {
      // Бот ещё «печатает» «уточню» по прежнему вопросу — ответ на новое уйдёт после него, а не вперемешку
      await this.holdTasks.get(id);
      await this.greetings.get(id);
      // Ответ, который бот не отправил, потому что клиент дописал. ИИ увидит его в следующем круге
      // и решит, как поступил бы человек: отправить и дописать про новое или ответить заново.
      // С него же начинается проход, если мастер вернул боту диалог с тем, что не ушло из-за сбоя (conv.unsent).
      const resumed = this.conv(id);
      let draft = resumed?.unsent || null;
      // Мастер вернул диалог боту (см. returnToBot): если в конце переписки нет сообщения клиента без ответа,
      // ИИ перечитает её с того места, где звали мастера, — мастер мог ответить не на всё
      let recheck = resumed?.recheck || null;
      if (resumed) [resumed.unsent, resumed.recheck] = [null, null];
      // Следующий круг нового ответа не дал (сбой ИИ, лимит, вложение) — отправляем начатый как есть:
      // на то, что клиент спросил раньше, он отвечал верно. false — диалог уже взял мастер, дальше не идём.
      // Что не ушло из-за сбоя отправки, остаётся в lost; lostAfter — на какие сообщения клиента оно отвечало.
      let lost = "";
      let lostAfter = null;
      let lostError = "";
      // stopIf — бросить, если клиент дописал, пока бот «печатал»: остаток снова станет начатым ответом.
      const flush = async (conv, stopIf = null) => {
        if (draft) {
          const started = draft;
          draft = null;
          const out = await this.deliver(conv, started.text, "bot", { after: started.after, stopIf });
          if (out.failed) [lost, lostAfter, lostError] = [out.unsent, started.after, out.error];
          else if (out.unsent) draft = { ...started, text: out.unsent };
        }
        return this.botLeads(conv);
      };
      // Сбой отправки передачу мастеру не отменяет: вопрос клиента не должен пропасть. Клиенту тогда больше
      // не пишем (о сбое мастера уже знают), а то, что не ушло, мастер получит в начале черновика. Если кроме
      // этого в черновике ничего нет, он отвечает только на прежние сообщения клиента (draftAfter): после
      // «Отправить черновик» новое, ради которого звали мастера, остаётся без ответа и снова уйдёт мастеру.
      // Само неотправленное карточка помнит отдельно (lost): «Бот, попробуй ещё» вернёт его боту (см. returnToBot).
      const toMaster = (conv, h) => {
        if (!lost) return this.handoff(conv, h);
        const full = [lost, h.draft].filter(Boolean).join("\n\n");
        return this.handoff(conv, { ...h, draft: full, hold: "", draftAfter: h.draft ? null : lostAfter, lost: { text: lost, after: lostAfter } });
      };
      const sendFailed = (conv, question) => toMaster(conv, { reason: `не удалось отправить ответ клиенту: ${lostError}`, question, sendFailed: true });
      for (let round = 0; round < 4; round++) {
        const conv = this.conv(id);
        if (!conv || !this.botLeads(conv)) return;
        // Мастера звали только потому, что готовый ответ не ушёл (сбой Telegram), а клиент снова пишет: бот забирает
        // диалог обратно, как по «Бот, попробуй ещё», — недосланное уйдёт или ИИ решит, что из него ещё верно
        if (conv.status === "waiting" && conv.handoff?.sendFailed && this.pendingClientMessages(conv).length) {
          await this.returnToBot(conv, { resume: true });
          [draft, recheck] = [conv.unsent || draft, conv.recheck || recheck];
          [conv.unsent, conv.recheck] = [null, null];
        }
        // Мастер вернул боту то, что не ушло из-за сбоя, а клиент с тех пор ничего не написал: ответ по-прежнему
        // верен и уходит как есть, ИИ заново не зовём. (Обычный начатый ответ сюда не попадает: он появляется,
        // только когда клиент дописал.) Написал — ниже ИИ увидит этот ответ как неотправленный и решит сам. То же,
        // если клиент дописал, пока бот «печатал» досылаемое: как любой ответ, оно не уходит, и остаток увидит ИИ.
        if (draft && !this.wroteSince(conv, draft.after)) {
          const { question = "", upTo = 0, after } = draft;
          if (!(await flush(conv, () => this.wroteSince(conv, after)))) return;
          if (!lost) recheck = null; // недосланное ушло: на то, о чём звали мастера, ответ есть
          if (!lost) continue; // дальше — то, что клиент прислал после (фото, голосовое) или дописал сейчас
          // Снова не ушло: диалог опять ждёт мастера. В вопросе — прежний вопрос и то, что клиент прислал после него
          const more = this.pendingClientMessages(conv).filter((m) => m.seq > upTo).map((m) => this.panelText(m));
          await sendFailed(conv, [question, ...more].filter(Boolean).join("\n"));
          return;
        }
        const pending = this.pendingClientMessages(conv);
        if (!draft && !recheck && waitingThanks(conv, pending)) {
          for (const m of pending) m.quiet = true;
          this.save();
          return;
        }
        // Перечитать после возврата: о чём клиент писал с тех пор, как звали мастера (или мастер взял диалог).
        // Реакция в конце (👍 на ответ мастера) перечитывать не мешает: она бывает и просто «спасибо».
        const onlyReactions = pending.length > 0 && pending.every((m) => m.reaction);
        const asked = recheck && (!pending.length || onlyReactions) ? this.clientMessagesSince(conv, recheck.since) : [];
        // Позовёт мастера снова — вопрос в карточке то, о чём клиент писал с тех пор (кроме того, на что бот уже
        // ответил сам), и перечитывать потом отсюда же. «Уточню» с тех пор клиенту уже писали — второй раз не обещаем.
        const open = asked.filter((m) => !this.botAnswered(conv, m));
        const re = asked.length ? { question: (open.length ? open : asked).map((m) => this.panelText(m)).join("\n"), from: recheck.since } : {};
        const promised = asked.length > 0 && conv.messages.some((m) => m.hold && (m.seq ?? 0) > recheck.since);
        recheck = null;
        if (!pending.length && !asked.length) return;

        const odd = pending.find((m) => m.needsHuman);
        if (odd) {
          if (!(await flush(conv))) return;
          // Секретарю прислали фото или голосовое, а клиент ли это, пока неизвестно: может, пишет друг. Тогда бот
          // не пишет «посмотрю и скоро отвечу» и вложение коллегам не показывает — решит сам администратор
          if (this.secretaryOf(conv) && !this.knownClient(conv)) {
            await this.leavePersonal(conv, odd.needsHuman);
            return;
          }
          // Вложения — те же, что войдут в карточку: пока бот дописывал начатое, клиент мог прислать ещё
          const media = this.pendingClientMessages(conv).filter((m) => m.media);
          await toMaster(conv, { reason: `клиент прислал ${odd.needsHuman} — бот такое не разбирает`, hold: MEDIA_HOLD[odd.needsHuman] || "" });
          // Само вложение — следом за карточкой: в обычном чате с ботом мастер иначе его не увидит
          for (const m of media) await this.showMediaToAdmins(conv, m);
          return;
        }

        // Защита от спама: не больше LLM_CALLS_PER_HOUR ответов ИИ в час на одного клиента
        conv.llmCalls = (conv.llmCalls || []).filter((t) => this.now() - t < HOUR);
        if (conv.llmCalls.length >= this.cfg.llmCallsPerHour) {
          if (!(await flush(conv))) return;
          await toMaster(conv, { reason: "клиент пишет слишком часто — бот взял паузу", ...re });
          return;
        }
        conv.llmCalls.push(this.now());

        const seen = conv.msgCount;
        // Отвечать не обязательно, если бот перечитывает переписку после мастера или клиент только поставил реакцию
        const silentOk = Boolean(asked.length) || pending.every((m) => m.reaction);
        const result = await this.answerClient(conv, pending, {
          draft,
          recheck: Boolean(asked.length),
          silentOk,
          persona: this.secretaryOf(conv),
        });
        for (const ef of result.effects) await this.onEffect(conv, ef);
        this.save();
        if (!this.botLeads(conv)) return; // мастер перехватил, пока ИИ думал
        if (result.kind === "handoff" && result.yclients) {
          await toMaster(conv, { reason: result.reason, hold: promised ? "" : HOLD_TEXT, ...re });
          return;
        }

        // Клиент дописал, пока ИИ думал или бот «печатал», — ответ мог устареть: не отправляем его,
        // а переписываем с учётом нового. Если ИИ уже записал или отменил запись, ответ о сделанном
        // уходит как есть, а новое бот разберёт следующим кругом. В последнем круге тоже отправляем как есть.
        const canRedo = round < 3 && !result.effects.length;
        const outdated = () => canRedo && this.wroteSince(conv, seen);
        if (outdated()) {
          // Новый ответ заменяет прежний черновик. Не ответил (сбой, нужен мастер) — прежний остаётся.
          if (result.kind === "reply" && !result.proposal) draft = { text: result.text, after: seen };
          continue;
        }

        if (result.kind === "personal") {
          // Секретарю пишут по личному: бот уходит из чата молча. Начатый ответ тоже не уходит — его писали,
          // принимая собеседника за клиента.
          await this.leavePersonal(conv);
          return;
        }

        if (result.kind === "silent") {
          // ИИ решил, что отвечать не на что: реакция-эмоция или мастер уже ответил на всё. Начатое уходит как есть.
          for (const m of pending) if (m.reaction) m.quiet = true;
          this.save();
          if (!(await flush(conv))) return;
          continue;
        }

        if (result.kind === "error") {
          // При сбое ИИ молчим: неизвестно, что именно клиент спросил и нужно ли ему что-то обещать
          if (!(await flush(conv))) return;
          await toMaster(conv, { reason: result.reason, error: true, ...re });
          return;
        }
        if (result.kind === "handoff") {
          // ИИ сам написал «уточню»: неотправленный ответ он видел и что в нём ещё верно, перенёс туда.
          // Иначе (не уверен, отказался, «уточню» уже ушло, а клиент после него не писал) начатый ответ
          // уходит как есть.
          const ownHold = !promised && this.mayHold(conv, result.hold, true);
          const started = !ownHold && draft ? draft.text : "";
          if (!ownHold && !(await flush(conv))) return;
          // Черновик для мастера — только про новое: начатое уже ушло клиенту, а что из него не ушло из-за
          // сбоя, встанет в начало черновика само (toMaster) — второй раз не повторяем
          await toMaster(conv, {
            reason: result.reason,
            ...re,
            draft: withoutStart(result.draft || "", started),
            confidence: result.confidence,
            // ИИ не знает ответа — клиенту «уточню и скоро отвечу» (своими словами или стандартной фразой).
            // Нет hold — ИИ отказался отвечать, ничего не написал или сообщение нетипичное: тогда молчим.
            hold: result.hold == null || promised ? "" : ownHold ? result.hold : HOLD_TEXT,
            own: ownHold,
            carried: ownHold ? draft : null, // не уйдёт «уточню» — начатое вернётся мастеру в черновик (см. handoff)
            silent: Boolean(result.silent), // нетипичное сообщение: ИИ позвал мастера молча
          });
          return;
        }
        const out = await this.deliver(conv, result.text, "bot", { after: seen, stopIf: outdated });
        if (out.failed) {
          // Ответ не ушёл. ИИ впустую не крутим и клиенту больше не пишем: диалог переходит к мастеру, а то,
          // что не ушло, — в черновик, чтобы отправить ещё раз одним нажатием. Что клиент прислал уже после
          // этого ответа (фото, голосовое), после отправки черновика бот разберёт как обычно.
          [lost, lostAfter, lostError] = [out.unsent, seen, out.error];
          // Вопрос в карточке — то, на что этот ответ отвечал, и то, что клиент дописал после. Если первая часть
          // ответа ушла, эти сообщения уже считаются отвеченными, и сама карточка их бы не показала.
          const question = [...new Set([...pending, ...asked, ...this.pendingClientMessages(conv)])].map((m) => this.panelText(m)).join("\n");
          if (this.botLeads(conv)) await sendFailed(conv, question);
          return;
        }
        if (result.offer && !out.unsent && !out.stopped && conv.msgCount === seen + 1) {
          rememberOffer(conv, this.shop, result.offer);
          this.save();
        }
        if (result.proposal && !out.unsent && !out.stopped && conv.msgCount === seen + 1) {
          conv.ycProposal = this.state.yclients?.revision === result.proposal.revision
            ? { ...result.proposal, after: conv.msgCount } : { after: conv.msgCount, invalid: true };
          this.save();
        }
        draft = out.unsent && !result.proposal ? { text: out.unsent, after: seen } : null;
        // следующий круг ответит на то, что клиент написал, пока бот думал или «печатал»
      }
      again = true;
    } finally {
      this.busy.delete(id);
      if (again || this.rerun.delete(id)) this.schedule(id);
    }
  }

  // ---------- отправка клиенту ----------

  conn(conv) {
    return conv.kind === "business" ? this.state.businessConnections[conv.connId] : null;
  }

  transportExtra(conv) {
    return conv.kind === "business" ? { business_connection_id: conv.connId } : {};
  }

  // В Telegram Business сообщение остаётся непрочитанным, пока мы сами не отметим его.
  // Отмечаем только то, на что отвечаем: сообщения клиента позже upTo (см. after в pushMessage)
  // остаются непрочитанными — на них ответит следующий круг или мастер.
  // Авито отмечает прочитанным только весь чат: пока в нём есть сообщение без ответа, не отмечаем ничего.
  async markRead(conv, upTo = Infinity) {
    if (conv.kind === "direct" || !conv.unread?.length) return;
    const later = new Set(conv.messages.filter((m) => m.role === "client" && m.seq > upTo).map((m) => m.mid));
    const read = conv.unread.filter((id) => !later.has(id));
    if (!read.length) return;
    conv.unread = conv.unread.filter((id) => later.has(id));
    if (conv.kind === "avito") {
      if (conv.unread.length || !this.avito) return;
      return this.avito.read(conv.chatId).catch((e) => this.log.warn("Авито, прочитать чат:", e.message));
    }
    if (!this.conn(conv)?.rights?.can_read_messages) return;
    await this.api
      .call("readBusinessMessage", { business_connection_id: conv.connId, chat_id: conv.chatId, message_id: read[read.length - 1] })
      .catch((e) => this.log.warn("readBusinessMessage:", e.message));
  }

  // «Печатает…» ms миллисекунд. stopIf — бросить на полуслове (клиент дописал): тогда вернёт false.
  async typing(conv, ms, stopIf = null) {
    let left = ms;
    while (left > 0) {
      if (stopIf?.()) return false;
      // На Авито статуса «печатает» в API нет — просто выдерживаем паузу: мгновенный ответ выдаёт бота
      if (conv.kind !== "avito") {
        await this.api
          .call("sendChatAction", { chat_id: conv.chatId, action: "typing", ...this.transportExtra(conv) })
          .catch((e) => this.log.warn("sendChatAction:", e.message));
      }
      let chunk = Math.min(left, 4500); // статус живёт ~5 секунд
      left -= chunk;
      // Пока печатаем, несколько раз в секунду смотрим, не дописал ли клиент
      while (chunk > 0) {
        const step = stopIf ? Math.min(chunk, 250) : chunk;
        await this.sleep(step);
        chunk -= step;
        if (stopIf?.()) return false;
      }
    }
    return true;
  }

  async sendToClient(conv, text) {
    const sent = conv.kind === "avito" ? await this.sendToAvito(conv, text) : await this.api.sendMessage(conv.chatId, truncate(text, 4096), this.transportExtra(conv));
    if (sent?.message_id) {
      conv.sentMids.push(sent.message_id);
      if (conv.sentMids.length > 50) conv.sentMids.splice(0, conv.sentMids.length - 50);
    }
    return sent;
  }

  // Ответ бота: прочитать → «печатает» пропорционально длине → отправить. Длинный ответ — частями.
  // after — см. pushMessage; по умолчанию ответ относится ко всему, что было до начала отправки.
  // hold — «уточню и скоро отвечу», пока диалог ждёт мастера; notice — напоминание о записи: уходит,
  // даже если диалог ведёт мастер. Ни то ни другое не ответ по существу, поэтому сообщения клиента
  // бот прочитанными не отмечает (это сделает тот, кто ответит).
  // stopIf — бросить устаревший ответ, если клиент дописал: вернёт неотправленный остаток в unsent.
  // Сбой отправки — { failed: true, sent: сколько частей ушло, unsent: что не ушло, error }, мастерам уже написали (кроме мастера
  // by: он сам нажал кнопку, и ему ответит вызвавший). Мастер перехватил диалог, пока бот «печатал», —
  // { stopped: true, sent: сколько частей успело уйти }.
  async deliver(conv, text, role = "bot", { after = conv.msgCount, hold = false, notice = false, stopIf = null, by } = {}) {
    const parts = splitReply(text);
    if (!parts.length) return {};
    if (!hold && !notice) await this.markRead(conv, after);
    // Бот пишет, только пока диалог у него (а «уточню» — пока вопрос ждёт мастера)
    const mayGo = () => notice || role !== "bot" || (hold ? conv.status === "waiting" : this.botLeads(conv));
    const flags = hold ? { hold: true } : notice ? { notice: true } : {};
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) await this.sleep(this.cfg.typing.pauseMs);
      const typed = await this.typing(conv, typingDuration(parts[i], this.cfg.typing), stopIf);
      if (!mayGo()) {
        this.save(); // первые части могли уйти
        return { stopped: true, sent: i }; // мастер перехватил на полуслове
      }
      if (!typed || stopIf?.()) {
        this.save(); // первые части могли уйти
        return { unsent: parts.slice(i).join("\n\n") };
      }
      try {
        const sent = await this.sendToClient(conv, parts[i]);
        this.pushMessage(conv, { role, text: parts[i], mid: sent?.message_id, ...flags }, { after });
        conv.lastReplyAt = this.now();
      } catch (e) {
        this.log.error("Не удалось отправить клиенту:", e.message);
        this.save();
        const unsent = parts.slice(i).join("\n\n");
        await this.notifyAdmins(
          `⚠️ Не удалось отправить сообщение клиенту <b>${esc(conv.client.name)}</b>: ${esc(e.message)}\nНе ушло: «${esc(truncate(unsent, 700))}»`,
          [[{ text: "📜 Переписка", callback_data: `c:open:${conv.id}` }]],
          null,
          { except: by }
        );
        return { failed: true, sent: i, unsent, error: e.message };
      }
    }
    this.save();
    return {};
  }

  // ---------- передача мастеру ----------

  // hold — что сразу написать клиенту («уточню и скоро отвечу»), чтобы он не ждал в тишине.
  // Пустая строка — бот молчит (например, при сбое ИИ). own — это слова самого ИИ, а не стандартная фраза.
  // draftAfter — черновик отвечает только на сообщения клиента до этого номера (обычно — на все).
  // carried — начатый ответ { text, after }, который бот отдельно не отправлял: ИИ перенёс его в своё «уточню».
  // question — вопрос для карточки, если это не просто всё, что сейчас без ответа.
  // lost — та часть черновика { text, after }, которую бот уже отправлял клиенту и не смог (см. returnToBot).
  // Вопрос уже ждёт мастера, а бот позвал его ещё раз (на новое тоже нужен мастер): карточка одна на оба вопроса —
  // вопрос, черновик и недосланное прежней карточки остаются, к ним добавляется новое.
  // silent — сообщение нетипичное, и ИИ позвал мастера молча: клиенту ничего не пишем (hold пустой), в карточке так
  // и сказано, а пока она ждёт мастера, ИИ молчит и о том, о чём клиент переспрашивает (assistant.js, dynamicPrompt).
  async handoff(conv, { reason, draft = "", confidence = null, error = false, hold = "", own = false, draftAfter = null, carried = null, question = null, lost = null, from = null, sendFailed = false, silent = false }) {
    delete conv.ycProposal;
    this.cancelScheduled(conv.id);
    const prev = conv.status === "waiting" ? conv.handoff : null;
    const pending = this.pendingClientMessages(conv); // пока вопрос ждёт мастера — только то, что клиент написал после него
    const asked = question ?? pending.map((m) => this.panelText(m)).join("\n");
    // Одного «уточню» на вопрос хватает: после «Бот, попробуй ещё» второй раз не обещаем (см. mayHold).
    // Ещё один вопрос к мастеру, пока прежний ждёт его, — стандартная фраза другая («это тоже уточню»): клиент
    // написал новое, и обещание касается его. Слово в слово то же самое бот не повторяет. «Тоже» — только если
    // про прежний вопрос клиенту что-то обещали (при сбое ИИ бот молчал).
    const told = prev && conv.messages.some((m) => m.hold && (m.seq ?? 0) > (prev.from ?? -1));
    const more = told && hold === HOLD_TEXT;
    const standard = conv.kind === "direct" && hold === HOLD_TEXT;
    const promise = standard ? (more ? "Это тоже уточним" : "Уточним и напишем вам") : (more ? HOLD_MORE : hold);
    const holdText = this.mayHold(conv, promise, own || more) ? promise : "";
    if (holdText) this.holding.add(conv.id); // сразу: пока это «уточню» не ушло, второе не начинаем
    conv.status = "waiting";
    // Черновик прежней карточки отвечал только на её вопрос: если нового черновика нет, после отправки
    // бот разберёт то, что клиент написал позже (draftAfter)
    const after = !prev || draft ? draftAfter : prev.draft ? (prev.draftAfter ?? prev.upTo) : null;
    // А если черновик есть только у нового вопроса, прежний он не закрывает: после «Отправить черновик» прежний
    // вопрос снова ждёт мастера (open — его карточка без черновика)
    const open = !prev ? null : prev.open ?? (!prev.draft && draft ? { reason: prev.reason, question: prev.question, at: prev.at, upTo: prev.upTo, from: prev.from, hold: prev.hold } : null);
    const h = (conv.handoff = {
      reason,
      draft: [prev?.draft, draft].filter(Boolean).join("\n\n"),
      draftAfter: after,
      lost: lost ?? prev?.lost ?? null,
      confidence,
      error,
      hold: holdText,
      at: prev?.at ?? this.now(),
      upTo: conv.msgCount, // вопрос ниже охватывает сообщения клиента до этого номера
      // С какого сообщения начинается вопрос: отсюда бот перечитает переписку, когда мастер вернёт её (returnToBot)
      from: prev?.from ?? from ?? (pending.length ? Math.min(...pending.map((m) => m.seq ?? 0)) - 1 : conv.msgCount),
      question: [prev?.question, asked].filter(Boolean).join("\n"),
      v: (conv.handoffCount = (conv.handoffCount || 0) + 1), // кнопки старой карточки отличим от новой
      // Мастер нужен только потому, что ответ не ушёл: напишет клиент снова — бот попробует сам (см. processConv)
      sendFailed: sendFailed && (!prev || Boolean(prev.sendFailed)),
      // Молча — только пока клиенту ни по одному вопросу этой карточки ничего не обещали
      silent: silent && !holdText && (!prev || Boolean(prev.silent)),
      open,
    });
    this.save();
    this.log.info(`→ мастеру: разговор ${conv.id} (${reason})`);
    await this.notifyHandoff(conv).catch((e) => this.log.error("Карточка мастеру:", e));
    // «Печатает…» идёт в фоне: если мастер успеет ответить или нажать кнопку, «уточню» не уйдёт
    if (!holdText) return;
    const task = this.run(async () => {
      try {
        // «Уточню» — ответ на вопрос к мастеру (сообщения до h.upTo): в переписке оно встаёт сразу после него,
        // даже если клиент дописал, пока карточка уходила мастерам
        const out = await this.deliver(conv, holdText, "bot", { hold: true, after: h.upTo });
        // Своё «уточню» не ушло совсем, а начатый ответ был только в нём. Он не пропадает: встаёт в начало
        // черновика (как в toMaster), и мастера получают карточку заново — без «Клиенту пишу», с кнопкой.
        // Пока она не пришла, «Отправить черновик» под прежней карточкой просит подождать (holding).
        // Только если ИИ перенёс начатое в «уточню» как есть, каждое сообщение слово в слово: переписал — значит,
        // оно устарело (клиент уточнил вопрос), и одним нажатием такое отправлять нельзя. Что не ушло, мастера
        // видят в предупреждении.
        const said = oneLine(holdText);
        const kept = carried && splitReply(carried.text).every((part) => said.includes(oneLine(part)));
        if (out.failed && !out.sent && kept && conv.handoff === h) {
          const rest = withoutStart(h.draft, carried.text);
          Object.assign(h, { draft: [carried.text, rest].filter(Boolean).join("\n\n"), draftAfter: rest ? null : carried.after, lost: { ...carried }, hold: "" });
          this.save();
          await this.notifyHandoff(conv).catch((e) => this.log.error("Карточка мастеру:", e));
        }
      } finally {
        this.holding.delete(conv.id);
      }
    });
    this.holdTasks.set(conv.id, task);
    task.finally(() => this.holdTasks.get(conv.id) === task && this.holdTasks.delete(conv.id));
  }

  async onEffect(conv, ef) {
    const b = ef.booking;
    const today = nowParts(this.shop.timezone, this.now()).date;
    if (ef.type === "contact") {
      await this.notifyAdmins(`Телефон для записи ${b.id} обновлён. Время визита сохранили.`,
        [[{ text: "💬 Переписка", callback_data: `c:open:${conv.id}` }]], conv.id);
    } else if (ef.type === "booked") {
      conv.session.booked = true;
      await this.notifyAdmins(
        `🆕 <b>Новая запись</b> ${b.id}${b.yc ? " · YCLIENTS №" + esc(b.yc.recordId) : ""}\n${esc(b.serviceName)} · ${esc(b.price)}\n🗓 ${esc(bookingLabel(b, today))} · мастер ${esc(
          b.staffName
        )}\n👤 ${esc(b.client.name || conv.client.name)}${b.client.phone ? ` · ${esc(b.client.phone)}` : ""}${
          b.client.username ? ` · @${esc(b.client.username)}` : ""
        }${b.comment ? `\n💬 ${esc(b.comment)}` : ""}`,
        [
          [
            { text: "💬 Переписка", callback_data: `c:open:${conv.id}` },
            ...(b.yc ? [] : [{ text: "❌ Отменить запись", callback_data: `b:cx:${b.id}` }]),
          ],
        ],
        conv.id
      );
    } else if (ef.type === "rescheduled") {
      conv.session.booked = true;
      await this.notifyAdmins(
        `🗓 <b>Клиент перенёс запись</b> ${b.id} · YCLIENTS №${esc(b.yc.recordId)}\n${esc(b.serviceName)} · ${esc(b.staffName)}\nБыло — ${esc(ef.from)}\nСтало — ${esc(bookingLabel(b, today))}\n👤 ${esc(b.client.name || conv.client.name)}`,
        [[{ text: "💬 Переписка", callback_data: `c:open:${conv.id}` }]], conv.id
      );
    } else if (ef.type === "cancelled") {
      await this.notifyAdmins(
        `❌ <b>Клиент отменил запись</b> ${b.id}${b.yc ? " · YCLIENTS №" + esc(b.yc.recordId) : ""}\n${esc(b.serviceName)} · ${esc(bookingLabel(b, today))} · ${esc(b.staffName)}\n👤 ${esc(
          b.client.name || conv.client.name
        )}`,
        [[{ text: "💬 Переписка", callback_data: `c:open:${conv.id}` }]],
        conv.id
      );
    }
  }

  // ---------- мастер пишет клиенту ----------

  // relay — обычные сообщения мастера из панели теперь уходят этому клиенту.
  // keepSetup — мастер ответил реплаем посреди настройки точки, которой занят прямо сейчас: обычные
  // сообщения по-прежнему идут в настройку, а к клиенту он вернётся реплаем или «Писать сюда».
  // Настройку, которую давно не трогали (бросил на полпути), реплай клиенту отодвигает.
  async takeover(conv, adminId, { quiet = false, relay = true, keepSetup = false } = {}) {
    delete conv.ycProposal;
    this.cancelScheduled(conv.id);
    if (conv.status === "waiting" && conv.handoff) conv.takenHandoff = conv.handoff;
    // С какого сообщения мастер ведёт диалог: отсюда бот перечитает переписку, когда её вернут (returnToBot)
    if (conv.status !== "admin") conv.takenAt = conv.msgCount;
    conv.status = "admin";
    conv.handledBy = adminId;
    conv.handoff = null;
    conv.unsent = null; // отвечает мастер — недосланное бот уже не досылает
    conv.recheck = null;
    // Взял диалог — его обычные сообщения теперь уходят клиенту, даже если он не закончил
    // настройку точки (иначе ответ клиенту попадал в «Обновляю данные…»)
    const a = this.admin(adminId);
    if (relay && a) {
      if (keepSetup && this.setupFresh(a)) a.relayTo = conv.id;
      else this.focusDialog(a, conv.id);
    }
    this.save();
    if (!quiet) await this.sendTakeoverHint(conv, adminId);
  }

  focusDialog(a, convId) {
    if (!a) return;
    a.relayTo = convId;
    a.focus = "dialog";
  }

  // by — мастер, который нажал кнопку: ему скажут об этом там, где он нажал
  // resume — бот продолжает с того места, где позвал мастера («Бот, попробуй ещё», «Вернуть боту»). То, что он
  // уже отправлял клиенту и не смог (handoff.lost), остаётся за ним: с этого начнётся следующий проход
  // (processConv). Так же, если мастер взял диалог и вернул, ничего клиенту не написав. А если мастер после
  // недосланного сам написал клиенту или диалог завершили, оно больше не нужно.
  // Сам проход бота запускает тот, кто вернул диалог.
  async returnToBot(conv, { by = null, resume = false } = {}) {
    // Чат снова ведёт бот, хоть секретарь и решил, что пишут по личному (leavePersonal): решит заново. Сказал
    // администратор, что это клиент («Вернуть боту»), — больше так не решит (console.js, clientConfirmed)
    conv.personal = false;
    const taken = conv.status === "admin" ? conv.takenHandoff : null;
    // Что мастер написал клиенту с тех пор, как бот его позвал
    const answer = !taken
      ? ""
      : conv.messages
          .filter((m) => m.role === "admin" && m.at >= taken.at)
          .map((m) => m.text)
          .join("\n");
    // Карточка, по которой бот звал мастера: диалог её ещё ждёт или мастер по ней взял диалог
    const called = conv.status === "waiting" ? conv.handoff : taken;
    // Недосланное остаётся за ботом, только пока после него клиенту не написал мастер. Брать диалог для этого
    // не обязательно: сообщение об отмене записи из панели тоже уходит клиенту от имени мастера.
    const lost = resume && called?.lost && !this.masterWroteSince(conv, called.lost.after) ? called.lost : null;
    // Диалог уже у бота (кнопку нажали дважды подряд, проход ещё не начался) — недосланное остаётся за ним
    if (!resume || conv.status !== "bot") {
      conv.unsent = lost ? { ...lost, question: called.question, upTo: called.upTo } : null;
      // Если в конце переписки не окажется сообщения клиента без ответа, бот перечитает её с того места, где звали
      // мастера или мастер взял диалог: пока мастер отвечал, клиент мог написать то, на что мастер не ответил,
      // а пока вопрос ждал мастера, бот мог ответить на другое, и сам вопрос в конце уже не стоит
      const since = called?.from ?? (conv.status === "admin" ? conv.takenAt : null);
      conv.recheck = resume && since != null ? { since } : null;
    }
    conv.status = "bot";
    conv.handledBy = null;
    conv.handoff = null;
    // Чьи обычные сообщения уходили этому клиенту: вернул диалог другой мастер — скажем им
    const others = [];
    for (const a of Object.values(this.state.admins)) {
      if (a.relayTo !== conv.id) continue;
      a.relayTo = null;
      // Диалога больше нет: обычные сообщения идут в открытую настройку, и мастер снова занят ею
      if (a.mode) a.focus = "setup";
      if (a.id !== by) others.push(a);
    }
    // Для кнопки «Запомнить ответ»: вопрос, на который бот не смог, и ответ мастера
    if (taken) conv.lastQA = answer ? { q: taken.question, a: answer } : null;
    if (answer && !this.yclientsWriting.has(conv.id)) delete conv.ycAttempt;
    conv.takenHandoff = null;
    this.save();
    for (const a of others) {
      await this.notifyAdmin(
        a.id,
        `🤖 Диалог с <b>${esc(conv.client.name)}</b> вернули боту — ваши сообщения этому клиенту больше не уходят.${
          a.mode ? " Обычные сообщения теперь идут в настройку точки." : ""
        }`,
        [[{ text: "✋ Взять диалог", callback_data: `c:take:${conv.id}` }]],
        conv.id
      );
    }
  }

  async relay(adminId, conv, msg, api) {
    const a = this.admin(adminId);
    if (conv.status !== "admin" || conv.handledBy !== adminId) {
      // Написал клиенту без «Перехватить» (например, реплаем) — бот в этом чате встаёт на паузу, говорим об этом
      await this.takeover(conv, adminId, { keepSetup: true });
    } else if (a?.mode && a.focus === "setup" && !this.setupFresh(a)) {
      // Уже ведёт этот диалог, а настройку точки открыл и давно не трогал: раз ответил клиенту реплаем,
      // дальше обычные сообщения снова идут клиенту — как после нового сообщения от него
      this.focusDialog(a, conv.id);
      this.save();
      await this.notifyAdmin(
        adminId,
        `Настройка точки не закончена, но обычные сообщения теперь снова уходят клиенту <b>${esc(conv.client.name || "Клиент")}</b>. Чтобы вернуться к настройке, нажмите «Писать в настройку».`,
        [[{ text: "✏️ Писать в настройку", callback_data: "s:focus" }]],
        conv.id
      );
    }
    const text = msg.text || msg.caption || "";
    try {
      await this.markRead(conv);
      if (msg.text) {
        const sent = await this.sendToClient(conv, text);
        this.pushMessage(conv, { role: "admin", text, mid: sent?.message_id });
      } else if (conv.kind === "direct" && !this.separateConsole) {
        const sent = await this.api.call("copyMessage", { chat_id: conv.chatId, from_chat_id: msg.chat.id, message_id: msg.message_id });
        this.pushMessage(conv, { role: "admin", text: text || "[вложение]", mid: sent?.message_id });
      } else {
        await api.sendMessage(
          adminId,
          conv.kind === "business"
            ? "В чат через Telegram Business передаю только текст. Вложение отправьте прямо из своего Telegram."
            : conv.kind === "avito"
              ? "На Авито передаю клиенту только текст. Фото отправьте прямо из приложения Авито."
              : "Из отдельного бота-панели передаю клиенту только текст."
        );
        return;
      }
      this.save();
      await api
        .call("setMessageReaction", { chat_id: adminId, message_id: msg.message_id, reaction: [{ type: "emoji", emoji: "👍" }] })
        .catch(() => {});
    } catch (e) {
      await api.sendMessage(adminId, `⚠️ Не удалось отправить: ${e.message}`);
    }
  }

  // ---------- Telegram Business ----------

  async onBusinessConnection(bc) {
    const uid = bc.user.id;
    const rec = (this.state.businessConnections[bc.id] = {
      id: bc.id,
      userId: uid,
      userChatId: bc.user_chat_id,
      rights: bc.rights || {},
      enabled: bc.is_enabled !== false,
      allowed: Boolean(this.role(uid)),
      name: userName(bc.user),
      firstName: bc.user.first_name || "", // имя секретаря по умолчанию (console.js, secretaryName)
      date: bc.date ?? null, // когда мастер подключил бота: по ней платформа узнаёт то же подключение (routeBusinessConnection)
      at: this.now(),
    });
    this.save();
    if (!rec.enabled) return this.tellBusiness(rec, "Бот отключён от вашего аккаунта. Клиентам он больше не отвечает.");
    if (!rec.allowed) {
      // Подключил не мастер точки. Станет мастером (откроет приглашение) — подключение заработает само (adoptBusiness)
      return this.tellBusiness(
        rec,
        this.platform?.isShared(this)
          ? "Бот подключён к вашему Telegram, но пока молчит: вы ещё не администратор ни одной точки в нём, и он не знает, от какой точки отвечать вашим клиентам. Откройте ссылку-приглашение администратора, которую вам дали, — бот начнёт отвечать сам, подключать его заново не нужно."
          : "Этот бот уже работает для другой точки, поэтому подключение не активно. Чтобы подключить свою, попросите у владельца ссылку-приглашение."
      );
    }
    return this.greetBusiness(rec);
  }

  // Сообщение тому, кто подключил бота к своему Telegram, — в его чат с этим ботом
  tellBusiness(rec, text) {
    return this.api.sendMessage(rec.userChatId, text, { parse_mode: "HTML" }).catch((e) => this.log.warn(e.message));
  }

  // Неактивные подключения Telegram Business этого человека: он подключил бота, ещё не будучи мастером точки
  idleBusiness(uid) {
    return Object.values(this.state.businessConnections).filter((c) => Number(c.userId) === Number(uid) && !c.allowed && c.enabled !== false);
  }

  // Человек подключил бота к своему Telegram раньше, чем стал мастером этой точки: подключение лежит неактивным —
  // здесь или, если заведений несколько, в другом (Platform.takeIdleBusiness). Теперь оно работает на эту точку:
  // бот начинает отвечать его клиентам сам, переподключать не нужно.
  async adoptBusiness(uid) {
    if (!this.role(uid)) return;
    const idle = this.platform?.isShared(this) ? this.platform.takeIdleBusiness(this, uid) : this.idleBusiness(uid);
    for (const rec of idle) {
      const on = (this.state.businessConnections[rec.id] = { ...rec, allowed: true, at: this.now() });
      this.save();
      this.log.info(`Telegram Business ${rec.id}: ${rec.name} стал мастером — подключение работает на эту точку`);
      await this.greetBusiness(on);
    }
  }

  // Подключение Telegram Business работает на эту точку: что бот теперь делает и чего ему не хватает. При первом
  // подключении следом — экран режима секретаря.
  async greetBusiness(rec) {
    const uid = rec.userId;
    const r = rec.rights || {};
    const notes = [];
    if (!r.can_reply) notes.push("⚠️ Нет права «Отвечать на сообщения» — без него бот не сможет писать клиентам.");
    if (!r.can_read_messages)
      notes.push("ℹ️ Нет права «Отмечать сообщения прочитанными» — бот будет отвечать, но сообщения останутся непрочитанными до вашего ответа.");
    // Режим секретаря: при первом подключении экран с ним придёт следом, дальше — только напоминание, где он
    const a = this.admin(uid);
    const first = !a.secretary;
    const sec = this.secretaryOfAdmin(a); // имя по умолчанию — из Telegram
    this.save();
    const mode = first
      ? ""
      : sec.on
        ? `🗣 Режим секретаря включён: бот пишет как вы сами, от первого лица${sec.name ? ` и именем «${esc(sec.name)}»` : ""}, а на личные сообщения не отвечает. Изменить — /settings → «Режим секретаря».`
        : "🗣 Чтобы бот писал как вы сами — от первого лица и вашим именем, — включите режим секретаря: /settings → «Режим секретаря».";
    // Мастер (или владелец) нескольких заведений общего бота: какому из них досталось подключение и как
    // перенести его в другое (Platform.routeBusinessConnection)
    const many = Boolean(this.platform?.isShared(this)) && this.platform.staffVenues(uid).length > 1;
    const where = many ? `🏪 <b>${esc(this.shop.name || "Заведение")}</b>\n` : "";
    await this.tellBusiness(
      rec,
      where +
        `✅ <b>Бот подключён к вашему Telegram.</b>\nТеперь он отвечает клиентам в ваших личных чатах от вашего имени.\n\n` +
        `• Если бот не знает ответа, он пишет клиенту, что уточнит и скоро ответит, и зовёт вас.\n` +
        `• На нетипичное сообщение бот клиенту не пишет ничего: оставляет его непрочитанным и зовёт вас.\n` +
        `• Если случилась ошибка, бот <b>не читает</b> сообщение и молча зовёт вас — непрочитанный чат будет у вас в списке, как обычно.\n` +
        `• Ответите клиенту сами — бот в этом чате замолчит, пока вы не вернёте его кнопкой.\n` +
        (where
          ? `\n🏪 Клиентам бот отвечает от точки «${esc(this.shop.name || "Заведение")}» — той, чью панель вы открывали последней. Нужна другая — откройте её панель, а в Telegram отключите бота и подключите снова.\n`
          : "") +
        (mode ? `\n${mode}\n` : "") +
        (notes.length ? `\n${notes.join("\n")}` : "")
    );
    // Экран — в панели мастера (там же, где настройки точки): с отдельным ботом панели — в нём
    if (first) await this.showSecretary(uid).catch((e) => this.log.warn("Режим секретаря:", e.message));
  }

  // Мастер подключил к своему Telegram бот панели. Подключение Telegram примет, но клиентам отвечает другой бот,
  // а чужим подключением он писать не может — ответы бы не уходили. Не запоминаем и говорим, кого подключить.
  async refuseBusiness(bc) {
    if (bc.is_enabled === false) return;
    await this.consoleApi
      .sendMessage(
        bc.user_chat_id,
        `Этот бот — только панель мастера: отвечать клиентам из вашего Telegram он не может. Подключите вместо него @${this.me.username} — бота, которому пишут клиенты (Настройки → Telegram для бизнеса → Чат-боты), а этого оттуда уберите.`
      )
      .catch((e) => this.log.warn("Бот панели в Telegram Business:", e.message));
  }

  async onBusinessMessage(msg) {
    const conn = this.state.businessConnections[msg.business_connection_id];
    if (!conn || !conn.allowed || conn.enabled === false) return;
    if (msg.chat?.type !== "private") return;
    const transport = { kind: "business", connId: conn.id, chatId: msg.chat.id };

    if (msg.from?.id === conn.userId) {
      // Это пишет сам мастер (или бот от его имени)
      if (msg.sender_business_bot) return;
      const conv = this.getConv(transport, null);
      if (!conv.client.id) conv.client = { id: msg.chat.id, name: userName(msg.chat), username: msg.chat.username || "" };
      if (conv.sentMids.includes(msg.message_id)) return;
      this.pushMessage(conv, { role: "admin", text: msg.text || msg.caption || "[вложение]", mid: msg.message_id });
      conv.unread = [];
      if (conv.status !== "admin") {
        // Мастер отвечает из своего Telegram — сообщения из панели в этот чат не перенаправляем
        await this.takeover(conv, conn.userId, { quiet: true, relay: false });
        await this.notifyAdmin(
          conn.userId,
          `✋ Вы ответили <b>${esc(conv.client.name)}</b> сами — бот в этом чате на паузе.`,
          [[{ text: "🤖 Вернуть боту", callback_data: `c:bot:${conv.id}` }]],
          conv.id
        );
      }
      this.save();
      return;
    }
    if (msg.from?.is_bot) return;
    return this.onClientMessage(msg, transport);
  }

  async openBusinessChat(adminId, chatId) {
    const conv = Object.values(this.state.conversations).find((c) => c.kind === "business" && String(c.chatId) === String(chatId));
    if (!conv) return this.consoleApi.sendMessage(adminId, "Этой переписки пока нет в истории бота.");
    return this.showChat(adminId, conv.id);
  }

  // ---------- Авито ----------

  // Новое сообщение в чате Авито (его находит AvitoLink): входящее — от клиента, исходящее не от бота — мастер
  // ответил сам из приложения Авито, и бот в этом чате замолкает, как в Telegram Business.
  // m — сообщение API Авито, info — собеседник и объявление (avito.js, chatInfo).
  async onAvitoMessage(chatId, m, info) {
    const { avitoContent } = require("./avito");
    const transport = { kind: "avito", chatId };
    const content = avitoContent(m);
    if (!content) return; // удалённое, служебное, чат-боты самого Авито
    if (m.direction === "out") {
      const conv = this.getConv(transport, null);
      if (conv.sentMids.includes(m.id)) return;
      this.avitoContext(conv, info);
      this.pushMessage(conv, { role: "admin", text: content.text, mid: m.id });
      conv.unread = [];
      if (conv.status !== "admin") {
        // Мастер ответил из приложения — сообщения из панели в этот чат не перенаправляем
        await this.takeover(conv, null, { quiet: true, relay: false });
        await this.notifyAdmins(
          `✋ <b>${esc(conv.client.name)}</b>: на Авито ответили сами — бот в этом чате на паузе.`,
          [[{ text: "🤖 Вернуть боту", callback_data: `c:bot:${conv.id}` }]],
          conv.id
        );
      }
      this.save();
      return;
    }
    const conv = this.getConv(transport, null);
    this.avitoContext(conv, info);
    return this.onClientMessage({ message_id: m.id, from: null, text: content.text }, transport, content);
  }

  // Кто пишет и по какому объявлению — в переписку: это видят ИИ (assistant.js) и мастер
  avitoContext(conv, info) {
    if (info?.client?.name) conv.client = { id: info.client.id, name: info.client.name, username: "" };
    if (info?.item) conv.avitoItem = info.item;
  }

  async sendToAvito(conv, text) {
    if (!this.avito) throw new Error("Авито не подключён");
    const sent = await this.avito.send(conv.chatId, text);
    return { message_id: sent?.id || null };
  }

  // ---------- напоминания ----------

  async checkReminders() {
    const shop = this.shop;
    let changed = false;
    for (const b of upcomingBookings(this.state, shop, { now: this.now() })) {
      // Подтверждение и напоминания для внешних записей ведёт YCLIENTS.
      // Партнёрский ключ не даёт сверить внешние отмены перед отправкой.
      if (b.yc) continue;
      if (b.remindedAt) continue;
      const left = minutesUntilStart(b, shop, this.now());
      if (left > this.cfg.reminderMinutes || left <= 0) continue;
      b.remindedAt = this.now();
      changed = true;
      // Не напоминаем о записи, сделанной перед самым визитом
      if (minutesUntilStart(b, shop, b.createdAt) < this.cfg.reminderMinutes + 30) continue;
      const conv = this.conv(b.client?.key);
      if (!conv) continue;
      const today = nowParts(shop.timezone, this.now()).date;
      const when = bookingLabel(b, today).replace(/–\d\d:\d\d$/, "");
      const address = shop.address ? [shop.city, shop.address].filter(Boolean).join(", ") : "";
      const text = `Напоминаем о записи. ${b.serviceName}, ${when}. Ваш мастер — ${b.staffName}.${
        shop.demo ? " Это демо-запись, приходить не нужно." : address ? " Ждём вас по адресу " + address + "." : ""
      }`;
      // Напоминание уходит, даже если диалог сейчас ведёт или ждёт мастер
      await this.deliver(conv, text, "bot", { notice: true }).catch((e) => this.log.warn("Напоминание:", e.message));
    }
    // Проверка идёт раз в минуту — без изменений не переписываем файл состояния
    if (changed) this.save();
  }

  // ---------- уведомления мастерам ----------

  noteRef(adminId, messageId, convId) {
    if (!convId || !messageId) return;
    const refs = this.state.consoleRefs;
    refs[`${adminId}:${messageId}`] = convId;
    const keys = Object.keys(refs);
    if (keys.length > 500) for (const k of keys.slice(0, keys.length - 500)) delete refs[k];
  }

  // Сообщение в панель (HTML). Если Telegram не разобрал разметку — шлём простым текстом.
  async sendHtml(chatId, text, extra = {}) {
    const opts = { parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...extra };
    try {
      return await this.consoleApi.sendMessage(chatId, text, opts);
    } catch (e) {
      if (!/parse entities/i.test(e.message)) throw e;
      delete opts.parse_mode;
      const plain = text.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
      return this.consoleApi.sendMessage(chatId, plain, opts);
    }
  }

  // Мастеру нескольких заведений в одном боте — над уведомлением название заведения, иначе пусто
  venueLabel(adminId) {
    return this.platform?.adminLabel(this, adminId) || "";
  }

  async notifyAdmin(adminId, text, keyboard, convId) {
    try {
      const sent = await this.sendHtml(adminId, this.venueLabel(adminId) + text, keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {});
      this.noteRef(adminId, sent?.message_id, convId);
      return sent;
    } catch (e) {
      this.log.warn(`Не удалось уведомить мастера ${adminId}:`, e.message);
    }
  }

  async notifyAdmins(text, keyboard, convId, { except } = {}) {
    const targets = Object.values(this.state.admins).filter((a) => a.notify !== false && Number(a.id) !== Number(except));
    // text — строка или функция от мастера: у каждого свой адресат обычных сообщений
    for (const a of targets) await this.notifyAdmin(a.id, typeof text === "function" ? text(a) : text, keyboard, convId);
    this.save();
  }

  // Технические сообщения (сбои импорта и т. п.) — только владельцам бота, не мастерам точки.
  // Переключатель «Уведомления» здесь не действует: он про переписки с клиентами.
  async notifyOwners(text, { except } = {}) {
    for (const a of Object.values(this.state.admins)) {
      if (this.role(a.id) !== "owner" || Number(a.id) === Number(except)) continue;
      await this.notifyAdmin(a.id, text);
    }
  }

  clientLine(conv) {
    const c = conv.client || {};
    const item = conv.kind === "avito" && conv.avitoItem?.title ? ` по объявлению «${esc(truncate(conv.avitoItem.title, 80))}»` : "";
    const via = conv.kind === "business" ? "пишет вам в Telegram" : conv.kind === "avito" ? `пишет вам на Авито${item}` : "пишет боту";
    return `👤 <b>${esc(c.name || "Клиент")}</b>${c.username ? ` @${esc(c.username)}` : ""} · ${via}`;
  }

  async notifyHandoff(conv) {
    const h = conv.handoff;
    const lines = [`🔴 <b>Нужен ответ мастера</b>`, this.clientLine(conv)];
    if (h.question) lines.push(`💬 «${esc(truncate(h.question, 700))}»`);
    lines.push(`⚠️ ${esc(h.reason)}`);
    if (h.hold) lines.push(`🕐 Клиенту пишу: «${esc(truncate(h.hold, 300))}»`);
    else if (h.silent) lines.push("🤐 Клиенту ничего не пишу: сообщение нетипичное.");
    if (h.draft) lines.push(`📝 Черновик бота${h.open ? " — только на последний вопрос" : ""}: «${esc(truncate(h.draft, 700))}»`);
    // Последняя строка — как ответить. Если обычное сообщение мастера сейчас ушло бы не этому клиенту
    // (в незакрытую настройку точки или другому клиенту), говорим об этом прямо в карточке
    // «Осталось непрочитанным» — только если это правда: «уточню» не уходило и бот ничего не отмечал прочитанным
    // (перед ответом, который потом не ушёл, он это уже сделал)
    const own = h.hold || !conv.unread?.length ? "Ответить можно прямо в своём Telegram." : "Сообщение осталось непрочитанным — можно ответить прямо в своём Telegram.";
    const how = (a) => {
      const where = this.elsewhereNote(a, conv);
      if (conv.kind === "business") return `<i>${where ? `${where} ` : ""}${own}</i>`;
      if (conv.kind === "avito") {
        const app = h.hold || !conv.unread?.length ? "Или ответьте прямо в приложении Авито." : "Чат на Авито остался непрочитанным — можно ответить прямо там.";
        return `<i>${where ? `${where} ${REPLY_HERE}` : "Ответьте реплаем на это сообщение — я отправлю клиенту на Авито."} ${app}</i>`;
      }
      return `<i>${where ? `${where} ${REPLY_HERE}` : "Ответьте реплаем на это сообщение — я передам клиенту."}</i>`;
    };
    const kb = [[{ text: "✋ Взять диалог", callback_data: `c:take:${conv.id}` }]];
    if (h.draft) kb[0].push({ text: "✅ Отправить черновик", callback_data: `c:send:${conv.id}:${h.v || ""}` });
    kb.push([
      { text: "🔁 Бот, попробуй ещё", callback_data: `c:retry:${conv.id}` },
      { text: "📜 Переписка", callback_data: `c:open:${conv.id}` },
    ]);
    await this.notifyAdmins((a) => [...lines, how(a)].join("\n"), kb, conv.id);
  }

  async notifyMoreFromClient(conv, text) {
    const head = `💬 <b>${esc(conv.client.name)}</b> (ждёт ответа): ${esc(truncate(text, 1000))}`;
    await this.notifyAdmins(
      (a) => {
        const where = this.elsewhereNote(a, conv);
        return where ? `${head}\n\n<i>${where} ${REPLY_HERE}</i>` : head;
      },
      [
        [
          { text: "✋ Взять диалог", callback_data: `c:take:${conv.id}` },
          { text: "🔁 Бот, попробуй ещё", callback_data: `c:retry:${conv.id}` },
        ],
      ],
      conv.id
    );
  }

  // Мастер ведёт диалог: пересылаем ему новые сообщения клиента (m — само сообщение: вложение уходит следом)
  async forwardToHandler(conv, text, m = null) {
    const targets = conv.handledBy ? [conv.handledBy] : Object.keys(this.state.admins).map(Number);
    for (const id of targets) {
      if (conv.kind === "business" && this.conn(conv)?.userId === id) continue; // он и так видит чат у себя
      const a = this.admin(id);
      const lines = [`💬 <b>${esc(conv.client.name)}</b>: ${esc(truncate(text, 3000))}`];
      const kb = [[{ text: "🤖 Вернуть боту", callback_data: `c:bot:${conv.id}` }]];
      // Обычный ответ мастера сейчас ушёл бы не этому клиенту (в настройку точки или в другой чат) —
      // говорим об этом сразу, иначе ответ снова пропадёт в «Обновляю настройки…»
      if (this.dialogFocus(a) !== conv.id) {
        if (a?.relayTo === conv.id && !this.setupFresh(a)) {
          // Настройку давно не трогали, а клиент пишет сейчас — диалог важнее
          this.focusDialog(a, conv.id);
          lines.push("", "<i>Настройка точки не закончена, но обычные сообщения теперь снова уходят этому клиенту.</i>");
          kb.push([{ text: "✏️ Писать в настройку", callback_data: "s:focus" }]);
        } else {
          const where = this.elsewhereNote(a, conv);
          lines.push("", `<i>${where ? `${where} ` : ""}Ответьте реплаем на это сообщение или нажмите «Писать сюда».</i>`);
          kb.unshift([{ text: "✍️ Писать сюда", callback_data: `c:write:${conv.id}` }]);
        }
      }
      await this.notifyAdmin(id, lines.join("\n"), kb, conv.id);
      if (m?.media) await this.sendMedia(id, conv, m);
    }
    this.save();
  }

  // ---------- вложения клиента ----------

  // Показать вложение клиента всем мастерам (после карточки «Нужен ответ мастера»). Тот, к чьему Telegram подключён
  // бот через Business, видит его у себя в чате.
  async showMediaToAdmins(conv, m) {
    for (const a of Object.values(this.state.admins)) {
      if (a.notify === false) continue;
      if (conv.kind === "business" && Number(this.conn(conv)?.userId) === Number(a.id)) continue;
      await this.sendMedia(a.id, conv, m);
    }
    this.save();
  }

  // Отправить мастеру вложение из переписки. Реплай на него — ответ этому клиенту, как на любое сообщение о нём.
  // file_id годится только тому боту, который его получил: если панель — отдельный бот, файл скачиваем и загружаем заново.
  async sendMedia(adminId, conv, m) {
    const [method, field, ext, label] = SEND_MEDIA[m.media.kind] || SEND_MEDIA.document;
    const who = `<b>${esc(conv.client.name || "Клиент")}</b>`;
    const caption = `${this.venueLabel(adminId)}📎 ${label} · ${who} · ${fmtTime(nowParts(this.shop.timezone, m.at).minutes)}\n<i>Ответьте реплаем, чтобы написать клиенту.</i>`;
    const extra = m.media.kind === "video_note" ? {} : { caption, parse_mode: "HTML" };
    if (conv.kind === "avito") return this.sendAvitoMedia(adminId, conv, m, { label, who, caption });
    try {
      let sent;
      if (!this.separateConsole) sent = await this.api.call(method, { chat_id: adminId, [field]: m.media.fileId, ...extra });
      else {
        const buf = await this.api.downloadFile(m.media.fileId);
        sent = await this.consoleApi.upload(method, { chat_id: adminId, ...extra }, field, buf, m.media.name || `${m.media.kind}.${ext}`);
      }
      this.noteRef(adminId, sent?.message_id, conv.id);
      return sent;
    } catch (e) {
      this.log.warn("Вложение мастеру:", e.message);
      await this.notifyAdmin(adminId, `Не получилось показать вложение (${label.toLowerCase()}) от ${who}: ${esc(e.message)}`, null, conv.id);
    }
  }

  // Вложение с Авито: фото Telegram забирает сам по ссылке, голосовое — ссылкой (формат файла Авито не обещает)
  async sendAvitoMedia(adminId, conv, m, { label, who, caption }) {
    let url = m.media.url || null;
    try {
      if (!url && m.media.voiceId && this.avito) url = await this.avito.voiceUrl(m.media.voiceId);
      if (url && m.media.kind === "photo") {
        const sent = await this.consoleApi.call("sendPhoto", { chat_id: adminId, photo: url, caption, parse_mode: "HTML" });
        this.noteRef(adminId, sent?.message_id, conv.id);
        return sent;
      }
    } catch (e) {
      this.log.warn("Вложение с Авито мастеру:", e.message);
    }
    const link = url ? `<a href="${esc(url)}">открыть</a>` : "посмотрите в приложении Авито";
    return this.notifyAdmin(adminId, `📎 ${label} с Авито · ${who}: ${link}\n<i>Ответьте реплаем, чтобы написать клиенту.</i>`, null, conv.id);
  }
}

module.exports = { App, HOUR, ADMIN_COMMANDS };
require("./console").install(App);
