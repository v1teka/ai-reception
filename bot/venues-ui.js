// Экраны владельца платформы в общем боте: список заведений, новое заведение по карточке в Яндекс.Картах или 2ГИС,
// ссылки для клиентов и администратора, администраторы, свой бот у заведения. Кнопки — «P:…» (см. onOwnerCallback).
const { App } = require("./app");
const { renderSummary, emptyShop } = require("./shop");
const { extractMapUrl, mapOf } = require("./maps");
const { checkLines, hasErrors } = require("./review");
const { esc, truncate } = require("./util");
const { demoButtons, onDemoCallback, showClients } = require("./demo");
const { validId, YclientsError } = require("./yclients");

const TOKEN_RE = /\d{5,}:[A-Za-z0-9_-]{30,}/;

const methods = {
  // Отредактировать сообщение, на кнопке которого нажали, или прислать новое
  async ownerShow(api, uid, text, keyboard, cq) {
    if (cq?.message) {
      try {
        await api.call("editMessageText", {
          chat_id: cq.message.chat.id,
          message_id: cq.message.message_id,
          text,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          reply_markup: { inline_keyboard: keyboard || [] },
        });
        return;
      } catch (e) {
        if (/not modified/i.test(e.message)) return;
      }
    }
    return this.sendHtml(api, uid, text, keyboard).catch((e) => this.log.warn("Экран владельца:", e.message));
  },

  // /venues и /new [ссылка] — true, если это была команда владельца
  async onOwnerCommand(msg, source) {
    const m = (msg.text || "").match(/^\/(venues|new)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
    if (!m) return false;
    const uid = msg.from.id;
    const api = this.uiApi(source);
    this.demoConfirmations.delete(uid);
    if (m[1].toLowerCase() === "venues") {
      this.setMode(uid, null);
      await this.showVenues(uid, api);
      return true;
    }
    const url = extractMapUrl(m[2] || "");
    if (url) {
      this.setMode(uid, null);
      this.run(() => this.createFromUrl(uid, url, api));
      return true;
    }
    this.setMode(uid, "await_venue");
    await this.askVenueUrl(uid, api);
    return true;
  },

  // Владелец нажал «Новое заведение» или «Прислать токен» и теперь пишет — true, если сообщение для этого
  async onOwnerInput(msg, source, u) {
    const uid = msg.from.id;
    const mode = this.mode(uid);
    if (!mode) return false;
    const api = this.uiApi(source);
    const text = msg.text || msg.caption || "";
    // Команда (/panel, /cancel…) — владелец занялся другим: ссылку или токен больше не ждём
    if (text.startsWith("/")) {
      this.setMode(uid, null);
      return false;
    }
    if (mode === "find-client") {
      this.setMode(uid, null);
      if (this.sharedConsole && source === "console") await showClients(this, api, uid, null, 0, text.trim());
      return true;
    }
    if (mode.startsWith("yc:")) {
      const [, id, revision] = mode.split(":");
      const cancel = [[this.btn("Отмена", `yc:${id}`)]];
      if (!validId(text.trim())) {
        await this.sendHtml(api, uid, "Пришлите только числовой ID филиала YCLIENTS.", cancel);
        return true;
      }
      this.setMode(uid, null);
      this.run(async () => {
        try {
          if (revision !== (this.apps.get(id)?.state.yclients?.revision || "-")) throw new Error("Настройки уже изменились.");
          await this.setYclients(id, text.trim());
          await this.showYclients(uid, id, api);
        } catch (e) {
          await this.sendHtml(api, uid, `⚠️ Не удалось подключить филиал ${text.trim()}.\n${esc(e instanceof YclientsError ? e.diagnostic() : e.message)}`, cancel);
        }
      });
      return true;
    }
    if (mode === "await_venue") {
      const url = extractMapUrl(text);
      if (url) {
        this.setMode(uid, null);
        this.run(() => this.createFromUrl(uid, url, api));
        return true;
      }
      // Скриншоты карточки или описание словами — пустое заведение, а данные разберёт его настройка точки
      if (msg.photo || /^image\//.test(msg.document?.mime_type || "") || text.trim().length >= 30) {
        this.setMode(uid, null);
        await this.createEmpty(uid, api, { forward: { u, source } });
        return true;
      }
      await this.sendHtml(api, uid, "Пришлите ссылку на карточку заведения в Яндекс.Картах или 2ГИС — или скриншоты карточки и прайса, или описание словами.", [
        [this.btn("📝 Создать пустое", "empty"), this.btn("❌ Отмена", "cancel")],
      ]);
      return true;
    }
    if (mode === "panel-token") {
      const token = (text.match(TOKEN_RE) || [])[0];
      if (!token) {
        await this.sendHtml(api, uid, "Это не похоже на токен бота. Его выдаёт @BotFather, вида <code>123456789:AA…</code>", [[this.btn("❌ Отмена", "cancel")]]);
        return true;
      }
      // Токен — ключ от бота: в переписке его не оставляем
      api.call("deleteMessage", { chat_id: uid, message_id: msg.message_id }).catch(() => {});
      this.setMode(uid, null);
      this.run(async () => {
        try {
          const me = await this.attachPanelBot(token, { creatorId: uid });
          await this.sendHtml(api, uid, this.panelAttachedText(me), [[{ text: `Открыть @${me.username}`, url: `https://t.me/${me.username}?start=panel` }]]);
        } catch (e) {
          await this.sendHtml(api, uid, `⚠️ Бот панели не подключён: ${esc(e.message)}`, [[this.btn("🛠 Бот панели", "panel")]]);
        }
      });
      return true;
    }
    if (mode.startsWith("token:")) {
      const venueId = mode.slice(6);
      const token = (text.match(TOKEN_RE) || [])[0];
      if (!token) {
        await this.sendHtml(api, uid, "Это не похоже на токен бота. Его выдаёт @BotFather, вида <code>123456789:AA…</code>", [[this.btn("❌ Отмена", "cancel")]]);
        return true;
      }
      // Токен — ключ от бота: в переписке его не оставляем
      api.call("deleteMessage", { chat_id: uid, message_id: msg.message_id }).catch(() => {});
      this.setMode(uid, null);
      this.run(async () => {
        try {
          const rec = await this.attachBot(venueId, token);
          await this.sendHtml(api, uid, `✅ Бот @${esc(rec.bot.username)} подключён к <b>${esc(this.venueName(venueId))}</b>.\nСсылка для клиентов: ${esc(this.clientLink(rec))}`, [
            [this.btn("🏪 Заведение", `v:${venueId}`)],
          ]);
        } catch (e) {
          await this.sendHtml(api, uid, `⚠️ Бот не подключён: ${esc(e.message)}`, [[this.btn("🤖 Отдельный бот", `bot:${venueId}`)]]);
        }
      });
      return true;
    }
    return false;
  },

  async askVenueUrl(uid, api) {
    return this.sendHtml(
      api,
      uid,
      "➕ <b>Новое заведение</b>\n\nПришлите ссылку на карточку заведения в Яндекс.Картах или 2ГИС (в приложении: карточка → «Поделиться» → «Скопировать ссылку»). Бот заберёт название, адрес, график, телефон и прайс, создаст заведение и даст ссылки для клиентов и администратора.\n\nНет карточки или карты не пускают — пришлите скриншоты карточки и прайса или опишите заведение словами.",
      [[this.btn("📝 Создать пустое", "empty"), this.btn("❌ Отмена", "cancel")]]
    );
  },

  async createFromUrl(uid, url, api) {
    await api.sendMessage(uid, `⏳ Загружаю карточку ${mapOf(url)?.from || "с карт"} и создаю заведение… Обычно это до минуты.`).catch(() => {});
    const r = await this.importVenue({ url, by: uid });
    if (!r.ok) {
      // Владелец видит техническую причину целиком: он и разбирается со сбоями
      return this.sendHtml(
        api,
        uid,
        `😕 Не получилось создать заведение по карточке.\n\n${App.prototype.importFailureDetails(r)}\n\nМожно создать пустое заведение и прислать скриншоты карточки и прайса или описать его словами.`,
        [[this.btn("📝 Создать пустое", "empty"), this.btn("🔁 Другая ссылка", "new")]]
      );
    }
    this.enter(uid, r.rec.id, { panel: true });
    return this.sendCreated(uid, r.rec, r.app, { checks: r.checks, api });
  },

  // Пустое заведение: данные владелец присылает в его настройку точки — словами или скриншотами.
  // forward — сообщение, с которого он уже начал (скриншоты, описание): его сразу разбирает настройка.
  async createEmpty(uid, api, { forward = null } = {}) {
    const { rec, app } = await this.createVenue({ shop: emptyShop(), by: uid });
    this.enter(uid, rec.id, { panel: true });
    app.startSetup(app.admin(uid), "await_edit", { freshBase: true, pending: null });
    if (forward) return app.handleUpdate(forward.u, forward.source);
    return app.sendHtml(
      uid,
      "📝 <b>Новое заведение</b>\n\nОпишите его: название, адрес, график, услуги с ценами и длительностью — можно одним сообщением или скриншотами карточки и прайса. Бот покажет, что понял, и сохранит после подтверждения, а потом пришлёт ссылки для клиентов и администратора.",
      { reply_markup: { inline_keyboard: [[{ text: "❌ Отменить", callback_data: "s:cancel" }]] } }
    );
  },

  // Текст «заведение готово»: что проверить, что загружено, ссылки для клиентов и одноразовая — для администратора.
  // checks — что бот просит проверить (review.js), сверху: ссылку клиентам отдают после этого
  createdText(rec, app, { checks = [], invite, via = "", title = "Заведение создано" } = {}) {
    const lines = [`✅ <b>${esc(title)}</b>${via ? ` <i>(${esc(via)})</i>` : ""}`, ""];
    if (checks.length) lines.push("⚠️ <b>Проверьте, прежде чем отдавать ссылку клиентам</b>", ...checkLines(checks.slice(0, 12)), "");
    lines.push(renderSummary(app.shop), "");
    lines.push(
      hasErrors(checks)
        ? "🔗 <b>Ссылка для клиентов</b> — опубликуйте её, когда поправите то, что отмечено ❗:"
        : "🔗 <b>Ссылка для клиентов</b> — её можно публиковать:",
      esc(this.clientLink(rec)),
      ""
    );
    // Бот панели отдельный: администратор попадёт в него, а в общем боте он, как и все, — клиент
    const panel = this.sharedConsole && this.isShared(app) ? this.sharedConsoleMe.username : null;
    lines.push(
      `👤 <b>Ссылка для администратора</b> — одноразовая, действует 7 дней. Перешлите её представителю заведения: по ней он станет администратором и сразу увидит данные своей точки${panel ? ` в боте панели @${esc(panel)}` : ""}.`,
      esc(invite)
    );
    if (panel) {
      lines.push(
        "",
        `<i>Обе роли можно проверить и самому: по ссылке для клиентов в @${esc(this.sharedMe.username)} вы — клиент, а карточки «нужен мастер» приходят в @${esc(panel)}, пока у заведения нет своего администратора.</i>`
      );
    }
    return lines.join("\n");
  },

  createdKeyboard(rec) {
    return [
      ...demoButtons(this, rec),
      [this.btn("💈 Панель заведения", `open:${rec.id}`), { text: "✏️ Поправить данные", callback_data: `${rec.id}|s:edit` }],
      [this.btn("🏪 Все заведения", "list")],
    ];
  },

  async sendCreated(uid, rec, app, { checks = [], api = this.shared } = {}) {
    const invite = this.adminInvite(rec.id, uid);
    return this.sendHtml(api, uid, this.createdText(rec, app, { checks, invite }), this.createdKeyboard(rec));
  },

  // Заведение создали не в чате с владельцем (командой на сервере или файлом из venues/) — ссылки приходят владельцам
  async announceVenue(rec, app, { checks = [], via = "", invite = null } = {}) {
    if (!this.ownerIds().length) return;
    invite ||= this.adminInvite(rec.id, null);
    return this.notifyOwners(this.createdText(rec, app, { checks, invite, via }), this.createdKeyboard(rec));
  },

  // ---------- списки и карточка заведения ----------

  async showVenues(uid, api, cq, page = 0) {
    const list = this.venueList();
    const pages = Math.max(1, Math.ceil(list.length / 20));
    page = Number.isSafeInteger(page) ? Math.min(pages - 1, Math.max(0, page)) : 0;
    const visible = list.slice(page * 20, page * 20 + 20);
    const cur = this.userVenue(uid);
    const lines = [`🏪 <b>Заведения</b> · ${list.length}`, ""];
    for (const rec of visible) {
      const d = this.describe(rec);
      const bot = d.bot.mode === "own" ? `свой бот @${esc(d.bot.username)}` : `?start=${esc(rec.slug)}`;
      const admins = d.admins.length ? `админов: ${d.admins.length}` : "без администратора";
      lines.push(`${rec.id === cur ? "▶️" : "•"} <b>${esc(truncate(d.name, 60))}</b>${d.default ? " · основное" : ""} · ${bot} · ${admins}`);
    }
    if (pages > 1) lines.push(`Страница ${page + 1} из ${pages}`);
    lines.push("", "<i>Новое заведение — кнопка ниже или команда /new со ссылкой на карточку в Яндекс.Картах или 2ГИС.</i>");
    if (this.sharedConsole) lines.push(`<i>Клиенты пишут в @${esc(this.sharedMe.username)}, панель мастера — здесь, в @${esc(this.sharedConsoleMe.username)}.</i>`);
    const kb = visible.map((rec) => [this.btn(`${rec.id === cur ? "▶️ " : ""}${truncate(this.venueName(rec.id), 40)}`, `v:${rec.id}`)]);
    const nav = [];
    if (page > 0) nav.push(this.btn("‹ Назад", `list:${page - 1}`));
    if (page + 1 < pages) nav.push(this.btn("Далее ›", `list:${page + 1}`));
    if (nav.length) kb.push(nav);
    kb.push([this.btn("➕ Новое заведение", "new")]);
    kb.push([this.btn("👥 Пользователи", "demo:users")]);
    kb.push([this.btn("🛠 Бот панели", "panel")]);
    return this.ownerShow(api, uid, lines.join("\n"), kb, cq);
  },

  async showVenue(uid, id, api, cq) {
    const rec = this.state.venues[id];
    const app = this.apps.get(id);
    if (!rec || !app) return this.ownerShow(api, uid, "Заведение не найдено — возможно, его удалили.", [[this.btn("🏪 Заведения", "list")]], cq);
    const d = this.describe(rec);
    const s = app.shop;
    const lines = [`🏪 <b>${esc(d.name)}</b>${d.default ? " · основное" : ""}${s.demo ? " <i>(демо-данные)</i>" : ""}`];
    if (s.city || s.address) lines.push(`📍 ${esc([s.city, s.address].filter(Boolean).join(", "))}`);
    const yc = d.yclients;
    if (yc) lines.push(`YCLIENTS · филиал ${yc.companyId} · ${yc.mode === "live" ? "рабочий" : "тестовый"} режим`);
    lines.push(`✂️ ${yc ? "Услуг при подключении" : "Услуг"}: ${yc?.services ?? d.services} · 💬 переписок: ${d.conversations} · 📅 записей: ${d.bookings}`);
    lines.push(
      d.admins.length
        ? `👤 Администраторы: ${d.admins.map((a) => `${esc(a.name || "без имени")}${a.username ? ` @${esc(a.username)}` : ""}`).join(", ")}`
        : "👤 Администратора пока нет — отправьте ссылку-приглашение"
    );
    if (rec.bot?.mode === "own") {
      lines.push(d.bot.connected ? `🤖 Свой бот: @${esc(rec.bot.username)}` : `⚠️ Свой бот @${esc(rec.bot.username || "?")} недоступен${rec.bot.error ? `: ${esc(rec.bot.error)}` : ""} — работает общий`);
    } else lines.push(`🤖 Общий бот @${esc(this.sharedMe.username)}`);
    lines.push(`🔗 Для клиентов: ${esc(d.clientLink)}`);
    const kb = [
      ...demoButtons(this, rec),
      [this.btn("💈 Панель заведения", `open:${id}`), this.btn("🔗 Ссылка администратору", `inv:${id}`)],
      [this.btn("👤 Администраторы", `adm:${id}`), this.btn("🤖 Отдельный бот", `bot:${id}`)],
      [this.btn("📅 YCLIENTS", `yc:${id}`)],
    ];
    if (this.sharedConsole && this.isShared(app) && rec.bot.mode === "shared") {
      kb.push([this.btn("🧹 Начать своё демо заново", `demo:reset:${id}`)]);
    }
    if (!d.default) kb.push([this.btn("⭐ Сделать основным", `def:${id}`), this.btn("🗑 Удалить", `del:${id}`)]);
    kb.push([this.btn("◀️ Заведения", "list")]);
    if (d.default) lines.push("", "<i>Основное заведение: в него попадает тот, кто открыл бота без ссылки заведения.</i>");
    return this.ownerShow(api, uid, lines.join("\n"), kb, cq);
  },

  async showYclients(uid, id, api, cq) {
    const yc = this.apps.get(id)?.state.yclients;
    const lines = [`📅 <b>YCLIENTS · ${esc(this.venueName(id))}</b>`, ""];
    const kb = [];
    if (yc) {
      const live = yc.mode === "live";
      lines.push(`Филиал <code>${yc.companyId}</code> · <b>${live ? "Рабочий" : "Тестовый"} режим</b>`,
        `При подключении — услуг ${yc.services}, мастеров ${yc.staff}.`,
        "Услуги, цены, мастера и свободное время запрашиваются в YCLIENTS.",
        live ? "Бот создаёт и переносит записи после подтверждения клиентом." : "Бот проверяет доступность через book_check. Журнал не меняется.");
      lines.push(this.yclients.canCancel
        ? "Ключ приложения задан. Для отмены нужны права просмотра и удаления записей в филиале."
        : "Отмены принимает администратор. Для автоматической отмены задайте YCLIENTS_APP_TOKEN на сервере.");
      kb.push([live ? this.btn("Переключить в тестовый", `yctest:${id}:${yc.revision}`)
        : this.btn("Включить рабочий режим", `yclive:${id}:${yc.revision}`)]);
      kb.push([this.btn("Сменить филиал", `ycid:${id}`), this.btn("Отключить", `ycoff:${id}:${yc.revision}`)]);
    } else {
      lines.push("Филиал не подключён. После подключения бот начнёт с тестового режима.");
      kb.push([this.btn("Указать ID филиала", `ycid:${id}`)]);
    }
    kb.push([this.btn("◀️ Заведение", `v:${id}`)]);
    return this.ownerShow(api, uid, lines.join("\n"), kb, cq);
  },

  async showAdmins(uid, id, api, cq) {
    const rec = this.state.venues[id];
    if (!rec || !this.apps.get(id)) return this.showVenues(uid, api, cq);
    const d = this.describe(rec);
    const lines = [`👤 <b>Администраторы ${esc(d.name)}</b>`, ""];
    if (!d.admins.length) lines.push("Пока никого. Отправьте представителю заведения ссылку-приглашение.");
    for (const a of d.admins) lines.push(`• ${esc(a.name || "без имени")}${a.username ? ` @${esc(a.username)}` : ""} (id ${a.id})`);
    lines.push("", "<i>Администратор видит переписки, записи и настройки только этого заведения. Назначить по Telegram ID можно и с сервера: node bot/cli.js admin.</i>");
    const kb = d.admins.slice(0, 20).map((a) => [this.btn(`❌ Убрать ${truncate(a.name || String(a.id), 30)}`, `rm:${id}:${a.id}`)]);
    kb.push([this.btn("🔗 Пригласить", `inv:${id}`), this.btn("◀️ Заведение", `v:${id}`)]);
    return this.ownerShow(api, uid, lines.join("\n"), kb, cq);
  },

  async showBot(uid, id, api, cq) {
    const rec = this.state.venues[id];
    if (!rec || !this.apps.get(id)) return this.showVenues(uid, api, cq);
    const name = esc(this.venueName(id));
    const own = rec.bot?.mode === "own";
    const lines = [`🤖 <b>Отдельный бот для ${name}</b>`, ""];
    lines.push(
      own
        ? `Сейчас у заведения свой бот @${esc(rec.bot.username)}${this.ownBots.has(id) ? "" : " (сейчас недоступен — работает общий)"}.`
        : `Сейчас заведение в общем боте @${esc(this.sharedMe.username)}: клиенты приходят по ссылке ${esc(this.clientLink(rec))}.`
    );
    lines.push(
      "",
      "Со своим ботом у заведения своё имя в Telegram, а клиенты пишут прямо в него. Переписки, записи и настройки остаются те же; клиентам общего бота он подскажет новый адрес."
    );
    const kb = [];
    if (this.canManageBots()) {
      lines.push("", "«Создать бота» откроет в Telegram экран создания бота — имя и адрес уже подставлены. Бот подключится к заведению сам.");
      kb.push([{ text: "🆕 Создать бота в Telegram", url: this.managedBotLink(id, uid) }]);
    } else {
      lines.push(
        "",
        `Чтобы создавать ботов одной кнопкой, включите для @${esc(this.sharedMe.username)} в @BotFather управление другими ботами (Managed Bots) и перезапустите бота. Пока можно подключить бота, созданного в @BotFather, по токену.`
      );
    }
    const pool = this.state.pool.slice(0, 5);
    if (pool.length) {
      lines.push("", `В запасе: ${pool.map((b) => `@${esc(b.username)}`).join(", ")} — такой бот получит название заведения.`);
      for (const b of pool) kb.push([this.btn(`📦 Взять @${truncate(b.username, 30)}`, `pool:${id}:${b.id}`)]);
    }
    kb.push([this.btn("🔑 Прислать токен от @BotFather", `tok:${id}`)]);
    if (own) kb.push([this.btn("↩️ Вернуть в общий бот", `unbot:${id}`)]);
    kb.push([this.btn("◀️ Заведение", `v:${id}`)]);
    return this.ownerShow(api, uid, lines.join("\n"), kb, cq);
  },

  // Бот панели: панель мастера и экраны владельца — в отдельном боте, а в общем боте все клиенты
  async showPanelBot(uid, api, cq) {
    const info = this.panelInfo();
    const client = esc(this.sharedMe.username);
    const lines = ["🛠 <b>Бот панели</b>", ""];
    if (info.connected) lines.push(`Панель мастера — в @${esc(info.username)}${info.env ? " (задан на сервере: ADMIN_BOT_TOKEN)" : ""}, клиенты пишут в @${client}.`);
    else if (info.error) lines.push(`⚠️ Бот панели @${esc(info.username || "?")} недоступен: ${esc(info.error)}. Пока панель мастера — в @${client}.`);
    else lines.push(`Сейчас и клиентов, и мастеров обслуживает один бот — @${client}.`);
    lines.push(
      "",
      `С отдельным ботом панели в @${client} все становятся клиентами — и вы, и администраторы точек, — а переписки, записи, настройки и заведения переезжают в бот панели. Так любой может проверить обе роли сразу: написать точке как клиент и ответить себе из панели.`,
      "",
      "<i>Для демо будущему владельцу точки: сначала ссылка для клиентов — что получат его клиенты, потом ссылка администратора — как это выглядит для него.</i>"
    );
    const kb = [];
    if (!info.env) {
      if (!info.connected && this.canManageBots()) {
        lines.push("", `«Создать бота» откроет в Telegram экран создания бота — имя «${esc(this.panelBotName())}» уже подставлено. Бот подключится сам.`);
        kb.push([{ text: "🆕 Создать бота в Telegram", url: this.managedPanelLink(uid) }]);
      } else if (!info.connected) {
        lines.push("", `Бот создаётся в @BotFather: /newbot, имя — например, «${esc(this.panelBotName())}». Потом пришлите сюда его токен.`);
      }
      kb.push([this.btn(info.connected ? "🔑 Другой бот по токену" : "🔑 Прислать токен от @BotFather", "ptok")]);
      if (this.state.panelBot) kb.push([this.btn("↩️ Отключить бота панели", "unpanel")]);
    }
    kb.push([this.btn("◀️ Заведения", "list")]);
    return this.ownerShow(api, uid, lines.join("\n"), kb, cq);
  },

  // ---------- кнопки владельца ----------

  async onOwnerCallback(cq, data, source) {
    const uid = cq.from.id;
    const api = this.uiApi(source);
    const answer = (text, alert = false) => api.call("answerCallbackQuery", { callback_query_id: cq.id, ...(text ? { text, show_alert: alert } : {}) }).catch(() => {});
    if (!this.isOwner(uid)) return answer("Нет доступа");
    // Кнопка со старого экрана в общем боте, а заведения теперь в боте панели — туда
    if (this.sharedConsole && source === "main") {
      await answer(`Заведения — в боте панели @${this.sharedConsoleMe.username}`, true);
      return this.sayPanelMoved(uid);
    }
    if (cq.message?.chat?.type !== "private" || cq.message.chat.id !== uid) return answer("Откройте /venues в личном чате с ботом");
    const confirming = data.startsWith("demo:confirm:");
    if (!confirming) this.demoConfirmations.delete(uid);
    if (data.startsWith("demo:")) {
      if (!confirming && this.mode(uid)) this.setMode(uid, null);
      return onDemoCallback(this, api, cq, data, answer);
    }
    const [act, id, arg] = data.split(":");
    const rec = id ? this.state.venues[id] : null;
    if (id && !rec && act !== "list") {
      await answer("Заведение не найдено — возможно, его удалили");
      return this.showVenues(uid, api, cq);
    }
    // Любая кнопка, кроме самого «Нового заведения», отменяет ожидание ссылки или токена
    if (!["new", "empty"].includes(act)) this.setMode(uid, null);
    switch (act) {
      case "list":
        await answer();
        return this.showVenues(uid, api, cq, Number(id));
      case "v":
        await answer();
        return this.showVenue(uid, id, api, cq);
      case "yc":
        await answer();
        return this.showYclients(uid, id, api, cq);
      case "ycid": {
        await answer();
        const yc = this.apps.get(id)?.state.yclients;
        this.setMode(uid, `yc:${id}:${yc?.revision || "-"}`);
        return this.sendHtml(api, uid, `Пришлите числовой ID филиала YCLIENTS для <b>${esc(this.venueName(id))}</b>. Проверю услуги и мастеров. После успешной проверки включится тестовый режим.`, [[this.btn("Отмена", `yc:${id}`)]]);
      }
      case "yclive":
      case "ycoff":
      case "ycconfirm":
      case "ycdisable":
      case "yctest": {
        const yc = this.apps.get(id)?.state.yclients;
        if (!yc || !arg || yc.revision !== arg) return answer("Настройки уже изменились. Откройте заведение заново.", true);
        if (act === "yclive" || act === "ycoff") {
          await answer();
          const live = act === "yclive";
          return this.ownerShow(api, uid, [
            `<b>${esc(this.venueName(id))}</b> · филиал ${yc.companyId}`,
            live ? "Включить рабочий режим? После подтверждения клиентом бот сможет создавать и переносить реальные записи в YCLIENTS, а с правами приложения — отменять их."
              : "Отключить YCLIENTS и вернуться к локальному расписанию? Существующие брони в YCLIENTS сохранятся.",
          ].join("\n"), [[this.btn(live ? "Да, создавать записи" : "Да, отключить", `${live ? "ycconfirm" : "ycdisable"}:${id}:${arg}`)], [this.btn("Назад", `yc:${id}`)]], cq);
        }
        try {
          await this.setYclients(id, { ycconfirm: "live", ycdisable: "off", yctest: "test" }[act]);
        } catch (e) {
          return answer(e.message, true);
        }
        await answer();
        return this.showYclients(uid, id, api, cq);
      }
      case "new":
        await answer();
        this.setMode(uid, "await_venue");
        return this.askVenueUrl(uid, api);
      case "empty":
        await answer("Создаю");
        this.setMode(uid, null);
        return this.createEmpty(uid, api);
      case "cancel":
        await answer("Отменено");
        return api.sendMessage(uid, "Отменено.").catch(() => {});
      case "open": {
        await answer();
        const app = this.apps.get(id);
        if (!this.isShared(app)) {
          return this.sendHtml(api, uid, `Панель ${esc(this.venueName(id))} — в его боте @${esc(rec.bot.username)}.`, [
            [{ text: `Открыть @${rec.bot.username}`, url: `https://t.me/${rec.bot.username}?start=panel` }],
          ]);
        }
        this.enter(uid, id, { panel: true });
        return app.showPanel(uid);
      }
      case "inv": {
        await answer();
        const link = this.adminInvite(id, uid);
        return this.sendHtml(
          api,
          uid,
          `👤 <b>Ссылка для администратора ${esc(this.venueName(id))}</b>\n\nОдноразовая, действует 7 дней. Перешлите её представителю заведения: по ней он станет администратором и сразу увидит данные своей точки.\n\n${esc(link)}`
        );
      }
      case "adm":
        await answer();
        return this.showAdmins(uid, id, api, cq);
      case "rm": {
        await answer();
        const a = this.apps.get(id)?.state.admins[arg];
        return this.ownerShow(
          api,
          uid,
          `Убрать <b>${esc(a?.name || arg)}</b> из администраторов ${esc(this.venueName(id))}? Диалоги, которые он ведёт, вернутся боту.`,
          [[this.btn("Да, убрать", `rm2:${id}:${arg}`), this.btn("Нет", `adm:${id}`)]],
          cq
        );
      }
      case "rm2": {
        try {
          await this.removeAdmin(id, arg);
          await answer("Убран");
          const app = this.apps.get(id);
          app?.sendHtml(Number(arg), `Вы больше не администратор <b>${esc(app.shop.name || "точки")}</b> в этом боте.`).catch(() => {});
        } catch (e) {
          await answer(e.message, true);
        }
        return this.showAdmins(uid, id, api, cq);
      }
      case "bot":
        await answer();
        return this.showBot(uid, id, api, cq);
      case "tok":
        await answer();
        this.setMode(uid, `token:${id}`);
        return this.sendHtml(
          api,
          uid,
          `🔑 Пришлите токен бота для ${esc(this.venueName(id))}. Создать бота и получить токен — в @BotFather: /newbot. Сообщение с токеном я сразу удалю из переписки.`,
          [[this.btn("❌ Отмена", "cancel")]]
        );
      case "pool":
        await answer("Подключаю");
        try {
          const r = await this.assignFromPool(id, arg);
          await this.sendHtml(api, uid, `✅ Бот @${esc(r.bot.username)} подключён к <b>${esc(this.venueName(id))}</b>.\nСсылка для клиентов: ${esc(this.clientLink(r))}`);
        } catch (e) {
          await this.sendHtml(api, uid, `⚠️ ${esc(e.message)}`);
        }
        return this.showVenue(uid, id, api);
      case "unbot":
        await answer();
        return this.ownerShow(
          api,
          uid,
          `Вернуть ${esc(this.venueName(id))} в общий бот? Свой бот @${esc(rec.bot?.username || "")} уйдёт в запас, а клиентам, которые пишут в него, бот отвечать перестанет.`,
          [[this.btn("Да, вернуть", `unbot2:${id}`), this.btn("Нет", `bot:${id}`)]],
          cq
        );
      case "unbot2":
        await answer("Готово");
        await this.detachBot(id);
        return this.showVenue(uid, id, api, cq);
      case "panel":
        await answer();
        return this.showPanelBot(uid, api, cq);
      case "ptok":
        await answer();
        this.setMode(uid, "panel-token");
        return this.sendHtml(
          api,
          uid,
          `🔑 Пришлите токен бота для панели. Создать бота и получить токен — в @BotFather: /newbot, имя — например, «${esc(this.panelBotName())}». Сообщение с токеном я сразу удалю из переписки.`,
          [[this.btn("❌ Отмена", "cancel")]]
        );
      case "unpanel":
        await answer();
        return this.ownerShow(
          api,
          uid,
          `Отключить бота панели @${esc(this.state.panelBot?.username || "")}? Панель мастера и заведения вернутся в @${esc(this.sharedMe.username)} — туда, где клиенты, — а мастерам точек я напишу об этом.`,
          [[this.btn("Да, отключить", "unpanel2"), this.btn("Нет", "panel")]],
          cq
        );
      case "unpanel2":
        try {
          await this.detachPanelBot();
          await answer("Отключён");
        } catch (e) {
          await answer(e.message, true);
          return this.showPanelBot(uid, api, cq);
        }
        return this.ownerShow(api, uid, `↩️ Бот панели отключён: панель мастера и заведения снова в @${esc(this.sharedMe.username)}.`, [[{ text: `Открыть @${this.sharedMe.username}`, url: `https://t.me/${this.sharedMe.username}?start=venues` }]], cq);
      case "def":
        this.setDefault(id);
        await answer("Теперь это основное заведение");
        return this.showVenue(uid, id, api, cq);
      case "del":
        await answer();
        return this.ownerShow(
          api,
          uid,
          `🗑 <b>Удалить ${esc(this.venueName(id))}?</b>\nКлиенты по ссылке больше не попадут в это заведение. Переписки и записи не пропадут: они останутся в архиве на сервере (data/venues/_deleted).`,
          [[this.btn("Да, удалить", `del2:${id}`), this.btn("Нет", `v:${id}`)]],
          cq
        );
      case "del2":
        try {
          await this.deleteVenue(id);
          await answer("Удалено");
        } catch (e) {
          await answer(e.message, true);
        }
        return this.showVenues(uid, api, cq);
    }
    return answer();
  },
};

function install(Platform) {
  Object.assign(Platform.prototype, methods);
}

module.exports = { install };
