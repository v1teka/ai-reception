// Панель мастера в Telegram: переписки, перехват и возврат боту, записи,
// настройки точки (ссылка на Яндекс.Карты или 2ГИС, правки словами, знания), приглашение мастера.
const { esc, truncate, oneLine, randomCode, userName, atMost } = require("./util");
const { nowParts, fmtTime, fmtDate, fmtDateRelative, addDays, ago } = require("./time");
const { upcomingBookings, bookingLabel, cancelBooking, freeStarts } = require("./schedule");
const { renderSummary, renderFull, demoShop, emptyShop, serviceLine, hoursKnown } = require("./shop");
const { importFromMap, updateFromMessage, noteFromImages } = require("./setup");
const { findMapLink } = require("./maps");
const { reviewShop, checkLines } = require("./review");
const { YclientsBooking } = require("./yclients-booking");
const { YclientsError } = require("./yclients");

const DAY = 86400000;
const SETUP_FRESH_MS = 15 * 60 * 1000;
const btn = (text, data) => ({ text, callback_data: data });
const BACK = [btn("◀️ Меню", "m:panel")];
// Проход бота по диалогу ещё идёт (ИИ думает, бот «печатает» или рассылает карточку мастерам)
const BOT_BUSY = "Секунду: бот ещё занят этим диалогом — нажмите ещё раз";
// Сколько бот после «Вернуть боту» ждёт, пока мастеру уйдёт «Бот снова ведёт диалог», прежде чем отвечать клиенту
const NOTE_WAIT_MS = 1500;

// Длинный HTML режем по строкам, чтобы не упереться в лимит 4096 символов
function chunks(text, max = 3900) {
  const out = [];
  let cur = "";
  for (const line of text.split("\n")) {
    if ((cur + "\n" + line).length > max && cur) {
      out.push(cur);
      cur = line;
    } else cur = cur ? cur + "\n" + line : line;
  }
  if (cur) out.push(cur);
  return out;
}

// Подпись кнопки, по которой мастер смотрит вложение из переписки
const MEDIA_BUTTON = { photo: "Фото", voice: "Голосовое", video_note: "Видеосообщение", video: "Видео", audio: "Аудио", animation: "Гифка", document: "Файл" };

const STATUS = {
  waiting: { icon: "🔴", text: "вопрос ждёт мастера, на остальное отвечает бот" },
  admin: { icon: "✋", text: "ведёт мастер" },
  bot: { icon: "🤖", text: "ведёт бот" },
};
// Секретарю написали по личному делу (App.leavePersonal): бот в этом чате не отвечает
const PERSONAL = { icon: "🔕", text: "пишут вам по личному — бот не отвечает" };

// Режим секретаря: как бот пишет о себе от лица администратора (assistant.js, voiceOf)
const GENDER_LABEL = { f: "в женском роде («записала»)", m: "в мужском роде («записал»)", "": "без рода («готово, вы записаны»)" };

// Имя, которым секретарь представляется клиентам: буквы, пробел, дефис, точка, апостроф — без ссылок, цифр
// и кавычек (имя попадает в подсказку для ИИ). Не годится — пустая строка.
function secretaryName(text) {
  const name = String(text || "").replace(/\s+/g, " ").trim();
  return /^[\p{L}\p{M}][\p{L}\p{M} .'’-]{0,39}$/u.test(name) ? name : "";
}

const methods = {
  // ---------- общие помощники ----------

  async show(adminId, text, keyboard, cq) {
    const markup = { reply_markup: { inline_keyboard: keyboard || [] } };
    if (cq?.message) {
      try {
        await this.consoleApi.call("editMessageText", {
          chat_id: cq.message.chat.id,
          message_id: cq.message.message_id,
          text,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          ...markup,
        });
        // На месте карточки переписки теперь другой экран: реплай на него — уже не ответ тому клиенту
        // (showChat после show() привязывает своё сообщение заново)
        delete this.state.consoleRefs[`${adminId}:${cq.message.message_id}`];
        return;
      } catch (e) {
        if (/not modified/i.test(e.message)) return;
      }
    }
    return this.sendHtml(adminId, text, markup).catch((e) => this.log.warn("Панель:", e.message));
  },

  async sendLong(adminId, html, keyboard) {
    const parts = chunks(html);
    for (let i = 0; i < parts.length; i++) {
      await this.sendHtml(adminId, parts[i], i === parts.length - 1 && keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}).catch(
        (e) => this.log.warn("Панель:", e.message)
      );
    }
  },

  lists() {
    const now = this.now();
    // Личные чаты администратора (пишут ему по личному, бот там не отвечает) в списках не показываем
    const all = Object.values(this.state.conversations).filter((c) => !c.personal && c.messages.some((m) => m.role === "client"));
    const waiting = all.filter((c) => c.status === "waiting").sort((a, b) => (a.handoff?.at || 0) - (b.handoff?.at || 0));
    const mine = all.filter((c) => c.status === "admin").sort((a, b) => b.updatedAt - a.updatedAt);
    const current = all.filter((c) => now - c.updatedAt < DAY).sort((a, b) => b.updatedAt - a.updatedAt);
    const unfinished = all
      .filter((c) => !c.session?.closed && !c.session?.booked && now - (c.lastClientAt || 0) < 7 * DAY)
      .filter((c) => c.messages.some((m) => m.role === "client" && !m.service))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    return { waiting, mine, current, unfinished };
  },

  convIcon(c) {
    if (c.status !== "bot") return STATUS[c.status].icon;
    return c.session?.booked ? "✅" : "💬";
  },

  // ---------- главное меню ----------

  async showPanel(adminId, cq, { hint = false } = {}) {
    const l = this.lists();
    const a = this.admin(adminId);
    const today = nowParts(this.shop.timezone, this.now()).date;
    const bookings = upcomingBookings(this.state, this.shop, { days: 2, now: this.now() });
    const lines = [
      `💈 <b>Панель мастера</b> · ${esc(this.shop.name || "точка не настроена")}${this.shop.demo ? " <i>(демо)</i>" : ""}`,
      "",
      `🔴 Ждут ответа: <b>${l.waiting.length}</b>`,
      `✋ Ведёте вы: <b>${l.mine.length}</b>`,
      `💬 Переписок за сутки: <b>${l.current.length}</b> · ⏳ незавершённых: <b>${l.unfinished.length}</b>`,
      `📅 Записей сегодня: <b>${bookings.filter((b) => b.date === today).length}</b>, завтра: <b>${
        bookings.filter((b) => b.date === addDays(today, 1)).length
      }</b>`,
    ];
    // Мастер ведёт диалог — говорим, куда уходят его обычные сообщения: «просто напишите» отправило бы
    // проверочный вопрос его клиенту, а /panel посреди настройки закрывает её
    const note = this.relayNote(a);
    if (hint) {
      lines.push(
        "",
        note
          ? `<i>${note} Чтобы проверить бота как клиент, сначала верните этот диалог боту.</i>`
          : "<i>Чтобы проверить бота как клиент, просто напишите ему обычное сообщение.</i>"
      );
    } else if (note) lines.push("", `<i>${note}</i>`);
    const kb = [];
    if (l.waiting.length) kb.push([btn(`🔴 Ждут ответа (${l.waiting.length})`, "m:list:waiting")]);
    if (l.mine.length) kb.push([btn(`✋ Ведёте вы (${l.mine.length})`, "m:list:mine")]);
    kb.push([btn("💬 Текущие", "m:list:current"), btn("⏳ Незавершённые", "m:list:unfinished")]);
    kb.push([btn("📅 Записи", "m:bookings"), btn("🕐 Свободное время", "m:slots")]);
    kb.push([btn("⚙️ Настройки точки", "m:settings")]);
    kb.push([btn(`🔔 Уведомления: ${a?.notify !== false ? "вкл" : "выкл"}`, "m:notify"), btn("❓ Помощь", "m:help")]);
    if (this.role(adminId) === "owner") kb.push([btn("👤 Пригласить мастера", "m:invite")]);
    // Владельцу платформы — переход к списку заведений
    kb.push(...(this.platform?.panelRows(this, adminId) || []));
    return this.show(adminId, lines.join("\n"), kb, cq);
  },

  async showList(adminId, kind, cq) {
    const l = this.lists();
    const titles = {
      waiting: "🔴 Ждут ответа мастера",
      mine: "✋ Диалоги, которые ведёте вы",
      current: "💬 Текущие переписки (за сутки)",
      unfinished: "⏳ Незавершённые: писали, но не записались",
    };
    const items = (l[kind] || []).slice(0, 12);
    const lines = [`<b>${titles[kind]}</b>`, ""];
    if (!items.length) lines.push("Пока пусто 👌");
    for (const c of items) {
      // «Уточню и скоро отвечу» и напоминания не показываем: важнее, что спросил клиент. Если вопрос ждёт мастера —
      // сам вопрос: на другое бот мог с тех пор ответить
      const last = [...c.messages].reverse().find((m) => !m.service && !m.hold && !m.notice);
      const preview = c.status === "waiting" && c.handoff?.question ? c.handoff.question.split("\n").at(-1) : last ? this.panelText(last) : "";
      lines.push(
        `${this.convIcon(c)} <b>${esc(c.client.name || "Клиент")}</b> — «${esc(truncate(preview, 70))}» · ${ago(c.updatedAt, this.now())}`
      );
    }
    const kb = items.map((c) => [btn(`${this.convIcon(c)} ${truncate(c.client.name || "Клиент", 30)} · ${ago(c.updatedAt, this.now())}`, `c:open:${c.id}`)]);
    kb.push(BACK);
    return this.show(adminId, lines.join("\n"), kb, cq);
  },

  // ---------- карточка переписки ----------

  async showChat(adminId, convId, cq) {
    const c = this.conv(convId);
    if (!c) return this.show(adminId, "Переписка не найдена.", [BACK], cq);
    const tz = this.shop.timezone;
    const st = c.personal ? PERSONAL : STATUS[c.status];
    const lines = [
      `${this.venueLabel(adminId)}${st.icon} <b>${esc(c.client.name || "Клиент")}</b>${c.client.username ? ` @${esc(c.client.username)}` : ""} · ${st.text}`,
      c.kind === "business"
        ? "📱 Пишет вам в Telegram (через Business)"
        : c.kind === "avito"
          ? `🟢 Пишет вам на Авито${c.avitoItem?.title ? ` по объявлению «${esc(truncate(c.avitoItem.title, 100))}»${c.avitoItem.price ? `, ${esc(c.avitoItem.price)}` : ""}` : ""}`
          : "🤖 Пишет боту",
    ];
    if (c.phone) lines.push(`📞 ${esc(c.phone)}`);
    if (c.status === "waiting" && c.handoff) {
      lines.push(`⚠️ ${esc(c.handoff.reason)}`);
      if (c.handoff.draft) lines.push(`📝 Черновик бота${c.handoff.open ? " — только на последний вопрос" : ""}: «${esc(truncate(c.handoff.draft, 500))}»`);
    }
    const today = nowParts(tz, this.now()).date;
    const bookings = upcomingBookings(this.state, this.shop, { clientKey: c.id, now: this.now() });
    for (const b of bookings) lines.push(`🗓 ${b.id}: ${esc(b.serviceName)}, ${esc(bookingLabel(b, today))}, ${esc(b.staffName)}`);
    lines.push("", "<b>Последние сообщения</b>");
    const icons = { client: "👤", bot: "🤖", admin: "✂️" };
    const shown = c.messages.filter((x) => !x.service).slice(-12);
    for (const m of shown) {
      const p = nowParts(tz, m.at);
      const when = p.date === today ? fmtTime(p.minutes) : `${fmtDate(p.date)} ${fmtTime(p.minutes)}`;
      lines.push(`${icons[m.role] || "•"} <i>${when}</i> ${esc(truncate(this.panelText(m), 400))}${m.media ? " 📎" : ""}`);
    }
    const own = this.blockOwnChat(c, adminId);
    if (own) lines.push("", "<i>Это ваш собственный чат с ботом (проверка в роли клиента).</i>");
    else if (this.isOwnChat(c, adminId)) lines.push("", `<i>Это вы пишете точке как клиент: ответ мастера придёт вам в @${esc(this.me.username)}.</i>`);
    const kb = [];
    if (c.status === "bot" && !own) kb.push([btn("✋ Перехватить", `c:take:${c.id}`)]);
    if (c.status === "waiting") {
      const row = [];
      if (!own) row.push(btn("✋ Взять диалог", `c:take:${c.id}`));
      if (c.handoff?.draft) row.push(btn("✅ Отправить черновик", `c:send:${c.id}:${c.handoff.v || ""}`));
      if (row.length) kb.push(row);
      kb.push([btn("🔁 Бот, попробуй ещё", `c:retry:${c.id}`)]);
    }
    if (c.personal) kb.push([btn("🤖 Это клиент — пусть бот ответит", `c:bot:${c.id}`)]);
    else if (c.status === "admin") {
      const row = [];
      if (this.dialogFocus(this.admin(adminId)) !== c.id && !own) row.push(btn("✍️ Писать сюда", `c:write:${c.id}`));
      row.push(btn("🤖 Вернуть боту", `c:bot:${c.id}`));
      kb.push(row);
    }
    if (!c.session?.closed && !c.personal) kb.push([btn("✅ Завершить диалог", `c:close:${c.id}`)]);
    // Вложения из показанных сообщений: по кнопке бот пришлёт само фото, голосовое или файл
    const media = shown.filter((m) => m.media && m.seq).slice(-6);
    for (let i = 0; i < media.length; i += 2) {
      kb.push(
        media.slice(i, i + 2).map((m) => btn(`📎 ${MEDIA_BUTTON[m.media.kind] || "Файл"} ${fmtTime(nowParts(tz, m.at).minutes)}`, `c:media:${c.id}:${m.seq}`))
      );
    }
    kb.push(BACK);
    const sent = await this.show(adminId, chunks(lines.join("\n"))[0], kb, cq);
    if (sent?.message_id) this.noteRef(adminId, sent.message_id, c.id);
    else if (cq?.message) this.noteRef(adminId, cq.message.message_id, c.id);
  },

  async sendTakeoverHint(conv, adminId) {
    const last = this.pendingClientMessages(conv).map((m) => this.panelText(m)).join("\n");
    const a = this.admin(adminId);
    const here = this.dialogFocus(a) === conv.id;
    const lines = [`✋ Вы ведёте диалог с <b>${esc(conv.client.name)}</b>. Бот в этом чате молчит.`];
    const kb = [[btn("🤖 Вернуть боту", `c:bot:${conv.id}`), btn("✅ Завершить", `c:close:${conv.id}`)]];
    if (here) {
      lines.push(
        conv.kind === "business"
          ? "Пишите сюда — я отправлю клиенту от вашего имени. Можно отвечать и прямо из своего Telegram."
          : conv.kind === "avito"
            ? "Пишите сюда — я отправлю клиенту на Авито от вашего имени. Можно отвечать и прямо в приложении Авито."
            : "Пишите сюда — я передам клиенту.",
        "Чтобы ответить в другой чат, ответьте реплаем на его сообщение."
      );
      // Настройка точки осталась открытой: поправка к ней теперь ушла бы клиенту
      if (a?.mode) {
        lines.push("Настройка точки не закончена: чтобы вернуться к ней, нажмите «Писать в настройку».");
        kb.push([btn("✏️ Писать в настройку", "s:focus")]);
      }
    } else {
      // Ответил реплаем посреди настройки точки — настройка остаётся главной
      lines.push("Вы сейчас в настройке точки, поэтому обычные сообщения идут туда. Клиенту отвечайте реплаем на его сообщение или нажмите «Писать сюда».");
      kb.unshift([btn("✍️ Писать сюда", `c:write:${conv.id}`)]);
    }
    if (last) lines.push("", `Последнее от клиента: «${esc(truncate(last, 800))}»`);
    await this.notifyAdmin(adminId, lines.join("\n"), kb, conv.id);
  },

  // ---------- записи и свободное время ----------

  async showBookings(adminId, cq) {
    const today = nowParts(this.shop.timezone, this.now()).date;
    const list = upcomingBookings(this.state, this.shop, { days: 7, now: this.now() });
    const lines = ["📅 <b>Записи на 7 дней</b>"];
    if (this.state.yclients || list.some(b => b.yc)) lines.push("Здесь только записи через бота. Переносы и отмены в YCLIENTS проверяйте в журнале филиала.");
    if (!list.length) lines.push("", "Пока записей нет.");
    let day = null;
    for (const b of list) {
      if (b.date !== day) {
        day = b.date;
        lines.push("", `<b>${esc(fmtDateRelative(b.date, today))}</b>`);
      }
      lines.push(
        `${fmtTime(b.start)}–${fmtTime(b.start + b.durationMin)} · ${esc(b.serviceName)} · ${esc(b.client?.name || "")}${
          b.client?.phone ? ` (${esc(b.client.phone)})` : ""
        } · ${esc(b.staffName)} · ${b.id}${b.yc ? " · YCLIENTS №" + esc(b.yc.recordId) : ""}`
      );
    }
    const kb = list.filter(b => !b.yc).slice(0, 10).map((b) => [btn(`❌ ${b.id} · ${fmtTime(b.start)} ${truncate(b.client?.name || "", 20)}`, `b:cx:${b.id}`)]);
    kb.push(BACK);
    return this.show(adminId, chunks(lines.join("\n"))[0], kb, cq);
  },

  async showSlots(adminId, cq) {
    if (this.state.yclients) return this.showYclientsSlots(adminId, cq);
    const shop = this.shop;
    const today = nowParts(shop.timezone, this.now()).date;
    const lines = [`🕐 <b>Свободное время</b> (слот ${shop.slotMinutes} мин)`];
    if (!hoursKnown(shop)) {
      lines.push("", "График работы не указан — бот не записывает клиентов. Укажите график в «Настройках точки».");
      return this.show(adminId, lines.join("\n"), [BACK], cq);
    }
    for (const date of [today, addDays(today, 1)]) {
      lines.push("", `<b>${esc(fmtDateRelative(date, today))}</b>`);
      for (const st of shop.staff) {
        const times = freeStarts(this.state, shop, { date, staffId: st.id, slots: 1, now: this.now() }).map(fmtTime);
        lines.push(`${esc(st.name)}: ${times.length ? times.join(", ") : "нет свободного времени"}`);
      }
    }
    if (shop.demoBusy) lines.push("", "<i>Включена демо-занятость: часть окон занята «для вида». Выключить — в настройках.</i>");
    return this.show(adminId, chunks(lines.join("\n"))[0], [BACK], cq);
  },

  async showYclientsSlots(adminId, cq, page = 0, serviceId = null) {
    if (!this.state.yclients) return this.showSlots(adminId, cq);
    const yc = new YclientsBooking(this);
    const kb = [];
    const lines = [`📅 <b>YCLIENTS · филиал ${yc.company}</b>`];
    try {
      if (!serviceId) {
        const services = await yc.services();
        const pages = Math.max(1, Math.ceil(services.length / 8));
        page = Number.isSafeInteger(page) ? Math.min(Math.max(0, page), pages - 1) : 0;
        lines.push(services.length ? `Выберите услугу · ${page + 1} из ${pages}` : "Услуг для онлайн-записи нет.");
        for (const s of services.slice(page * 8, page * 8 + 8)) {
          kb.push([btn(truncate(s.name + (s.price ? " · " + s.price : ""), 60), `m:yctime:${s.id}:${page}`)]);
        }
        const nav = [];
        if (page > 0) nav.push(btn("‹ Назад", `m:ycpage:${page - 1}`));
        if (page + 1 < pages) nav.push(btn("Далее ›", `m:ycpage:${page + 1}`));
        if (nav.length) kb.push(nav);
      } else {
        const result = await yc.freeSlots({ service_id: serviceId, date_from: yc.today, days: 2 });
        if (result.error) lines.push("Услуга недоступна. Выберите другую.");
        else {
          lines.push(esc(result.service.name + " " + result.service.price));
          for (const day of result.days) {
            lines.push("", `<b>${esc(day.label)}</b>`);
            if (!day.staff.length) lines.push("Нет свободного времени.");
            for (const s of day.staff) lines.push(`${esc(s.name)} — ${s.times.join(", ")}`);
          }
        }
        kb.push([btn("‹ Услуги", `m:ycpage:${page}`)]);
      }
    } catch (e) {
      if (!(e instanceof YclientsError)) throw e;
      this.run(() => this.notifyYclientsFailure(e, yc.link));
      return this.show(adminId, "Не удалось получить данные от YCLIENTS. Попробуйте позже.", [BACK], cq);
    }
    if (this.state.yclients !== yc.link) return this.showPanel(adminId, cq);
    kb.push(BACK);
    const parts = chunks(lines.join("\n"), 3800);
    if (parts.length > 1) return this.sendLong(adminId, lines.join("\n"), kb);
    return this.show(adminId, parts[0], kb, cq);
  },

  async adminCancelBooking(adminId, id) {
    const r = cancelBooking(this.state, id, { by: "admin", now: this.now() });
    if (!r.ok) return this.consoleApi.sendMessage(adminId, r.error);
    const b = r.booking;
    const today = nowParts(this.shop.timezone, this.now()).date;
    this.save();
    const conv = this.conv(b.client?.key);
    if (!conv) return this.consoleApi.sendMessage(adminId, `Запись ${b.id} отменена.`);
    // Сообщение клиенту «печатается» несколько секунд — отправляем в фоне, чтобы не задерживать другие апдейты
    this.run(async () => {
      await this.deliver(
        conv,
        `К сожалению, мастеру пришлось отменить вашу запись: ${b.serviceName}, ${bookingLabel(b, today)}. Подобрать другое время?`,
        "admin"
      );
      await this.consoleApi.sendMessage(adminId, `Запись ${b.id} отменена, клиенту отправлено сообщение.`);
    });
  },

  // ---------- настройки точки ----------

  async showSettings(adminId, cq) {
    const s = this.shop;
    // Здесь — только то, без чего бот не работает (нет графика, нет услуг): остальное показано при загрузке и правке
    const yc = this.state.yclients;
    const broken = s.demo || yc ? [] : reviewShop(s).filter((c) => c.level === "error");
    const lines = [
      "⚙️ <b>Настройки точки</b>",
      ...(yc ? [`📅 YCLIENTS · ${yc.companyId} · ${yc.mode === "live" ? "рабочий" : "тестовый"} режим`,
        "Услуги, цены, мастеров и время бот берёт из YCLIENTS. Ниже локальная карточка."] : []),
      "",
      renderSummary(s),
      ...(broken.length ? ["", ...checkLines(broken)] : []),
      "",
      "Загрузите свою точку по ссылке на карты (Яндекс.Карты или 2ГИС) или нажмите «Изменить словами или фото» и напишите, что изменить: услуги, цены, график, любые факты для ответов клиентам.",
    ];
    // Без кнопки сообщение в настройку не попадёт, а если мастер ведёт диалог — уйдёт клиенту
    const note = this.relayNote(this.admin(adminId));
    if (note) lines.push("", `<i>${note}</i>`);
    const kb = [
      [btn("🗺 Загрузить из Яндекс.Карт или 2ГИС", "s:yandex")],
      [btn("✏️ Изменить словами или фото", "s:edit")],
      [btn("📚 Знания", "s:kn"), btn("📋 Всё целиком", "s:all")],
      ...(yc ? [] : [[btn(`⏱ Слот: ${s.slotMinutes} мин`, "s:slot"), btn(`🎲 Демо-занятость: ${s.demoBusy ? "вкл" : "выкл"}`, "s:busy")]]),
      [btn(`🗣 Режим секретаря: ${this.admin(adminId)?.secretary?.on ? "вкл" : "выкл"}`, "s:sec")],
    ];
    if (this.role(adminId) === "owner") kb.push([btn("🧹 Сбросить точку", "s:reset")]);
    kb.push(BACK);
    return this.show(adminId, lines.join("\n"), kb, cq);
  },

  // Режим секретаря — у каждого мастера свой: бот, подключённый к его личному Telegram (Business), пишет клиентам
  // как он сам — от первого лица, его именем и в его роде (App.secretaryOf, assistant.js)
  async showSecretary(adminId, cq) {
    const s = this.admin(adminId)?.secretary || {};
    const gender = s.gender || "";
    const lines = [
      `🗣 <b>Режим секретаря</b> · ${s.on ? "включён ✅" : "выключен"}`,
      "",
      `Клиенты пишут вам в личный Telegram, а бот отвечает за вас: от первого лица и вашим именем, как администратор «${esc(this.shop.name || "точки")}». Подсказывает по услугам и ценам, подбирает время и записывает, а что решить не может — пишет «уточню» и зовёт вас. На нетипичное сообщение не пишет ничего — только зовёт вас.`,
      "На личные сообщения (друзья, родные, коллеги) бот не отвечает: такой чат остаётся непрочитанным, а вам придёт короткое уведомление.",
      "Если собеседник прямо спросит, не бот ли ему отвечает, бот не станет отрицать: скажет, что сейчас за вас отвечает ИИ-помощник.",
      "",
      `👤 Имя: ${s.name ? `<b>${esc(s.name)}</b>` : "не указано — бот не будет называть себя по имени"}`,
      `✍️ О себе: ${GENDER_LABEL[gender]}`,
      this.businessConnOf(adminId)
        ? "📱 Бот подключён к вашему Telegram ✅"
        : `📱 Бот ещё не подключён к вашему Telegram — без этого режим не работает. Подключить: Настройки → Telegram для бизнеса → Чат-боты → @${esc(this.me?.username || "бот")}.`,
    ];
    const mark = (g) => (gender === g ? "✓ " : "");
    const kb = [
      [s.on ? btn("⏸ Выключить", "s:secoff") : btn("✅ Включить", "s:secon")],
      [btn(`${mark("f")}«записала»`, "s:secg:f"), btn(`${mark("m")}«записал»`, "s:secg:m"), btn(`${mark("")}без рода`, "s:secg:n")],
      [btn("✏️ Изменить имя", "s:secname")],
      [btn("◀️ Настройки", "m:settings")],
    ];
    return this.show(adminId, lines.join("\n"), kb, cq);
  },

  // Настройки секретаря мастера a, впервые — с именем из Telegram
  secretaryOfAdmin(a) {
    const conn = this.businessConnOf(a.id);
    const name = secretaryName(conn?.firstName) || secretaryName(String(a.name || "").split(" ")[0]);
    a.secretary ||= { on: false, name, gender: "" };
    return a.secretary;
  },

  async showKnowledge(adminId, cq) {
    const k = this.shop.knowledge;
    const lines = ["📚 <b>Знания</b> — факты, которыми бот пользуется в ответах", ""];
    if (!k.length) lines.push("Пока пусто.");
    k.forEach((n) => lines.push(`<b>${n.id}</b>. ${esc(truncate(n.text, 250))}`));
    const kb = [[btn("➕ Добавить заметку", "s:kadd")]];
    for (let i = 0; i < k.length && i < 24; i += 4) {
      kb.push(k.slice(i, i + 4).map((n) => btn(`🗑 ${n.id}`, `s:kdel:${n.id}`)));
    }
    kb.push([btn("◀️ Настройки", "m:settings")]);
    // Заметка сохранена — настройка закрыта: если мастер ведёт диалог, следующая «заметка» ушла бы клиенту
    const note = this.relayNote(this.admin(adminId));
    const tail = note ? `\n\n<i>${note} Чтобы добавить заметку, нажмите «Добавить заметку».</i>` : "";
    return this.show(adminId, chunks(lines.join("\n"), 3900 - tail.length)[0] + tail, kb, cq);
  },

  // checks — что бот просит проверить (review.js): сверху, до данных, чтобы не потерялось в длинном прайсе
  async showPreview(adminId, shop, changes, checks = reviewShop(shop)) {
    const lines = ["👀 <b>Проверьте, что получилось</b>", ""];
    if (this.state.yclients) {
      lines.push("Услуги, цены, мастера и свободное время останутся из YCLIENTS. Вы редактируете локальную карточку.", "");
      const local = new Set(reviewShop(shop).map(c => c.text));
      checks = checks.filter(c => !local.has(c.text));
    }
    if (checks.length) lines.push("⚠️ <b>Обратите внимание</b>", ...checkLines(checks), "");
    lines.push(renderFull(shop));
    if (changes?.length) {
      lines.push("", "📝 <b>Что сделано</b>");
      for (const c of changes.slice(0, 15)) lines.push(`• ${esc(c)}`);
    }
    const kb = [[btn("✅ Сохранить", "s:save"), btn("❌ Отменить", "s:cancel")]];
    this.touchSetup(this.admin(adminId));
    const hint = this.setupFocusHint(this.admin(adminId));
    if (hint) {
      lines.push("", hint.note);
      kb.unshift(hint.row);
    } else lines.push("", "Можно написать поправку словами — я обновлю черновик.");
    return this.sendLong(adminId, lines.join("\n"), kb);
  },

  // Куда сейчас уходят обычные сообщения мастера: id диалога с клиентом или null (в настройку точки,
  // если она открыта). Решает то, что мастер выбрал последним: «Изменить словами», «Загрузить
  // из Яндекс.Карт или 2ГИС», «Добавить заметку» — настройка; «Взять диалог», «Писать сюда» — клиент.
  dialogFocus(a) {
    if (!a?.relayTo || (a.mode && a.focus === "setup")) return null;
    return a.relayTo;
  },

  // Настройка точки ждёт данных, а обычные сообщения мастера сейчас уходят клиенту
  // (он взял диалог, пока ИИ разбирал данные) — подсказка и кнопка, чтобы писать в настройку
  setupFocusHint(a) {
    const note = a?.mode ? this.relayNote(a) : "";
    if (!note) return null;
    return {
      note: `${note} Чтобы писать в настройку точки, нажмите «Писать в настройку».`,
      row: [btn("✏️ Писать в настройку", "s:focus")],
    };
  },

  // Мастер ведёт диалог, и его обычные сообщения уходят клиенту — фраза об этом (иначе пусто)
  relayNote(a) {
    const c = this.conv(this.dialogFocus(a));
    return c ? `Сейчас ваши сообщения уходят клиенту <b>${esc(c.client.name || "Клиент")}</b>.` : "";
  },

  // Обычное сообщение мастера ушло бы сейчас не этому клиенту (в настройку точки или другому клиенту) —
  // фраза об этом для уведомления, иначе пусто
  elsewhereNote(a, conv) {
    const focus = this.dialogFocus(a);
    if (focus === conv.id) return "";
    const other = this.conv(focus);
    if (other) return `Обычные сообщения сейчас уходят клиенту <b>${esc(other.client.name || "Клиент")}</b>.`;
    return a?.mode ? "Обычные сообщения сейчас идут в настройку точки." : "";
  },

  // Подробности сбоя импорта (HTML) — для владельца бота
  importFailureDetails(r) {
    const lines = [`<b>Причина:</b> ${esc(r.reason || "неизвестна")}`];
    if (r.details?.length) {
      lines.push("<b>Что было:</b>");
      for (const d of r.details.slice(0, 10)) lines.push(`• ${esc(truncate(d, 500))}`);
    }
    return lines.join("\n");
  },

  setMode(a, mode, extra = {}) {
    a.mode = mode;
    Object.assign(a, extra);
    this.save();
  },

  // Мастер сам открыл настройку (кнопкой или по приглашению): его обычные сообщения теперь идут
  // в неё, даже если он ведёт диалог. К клиенту вернут «Писать сюда» или реплай на его сообщение.
  startSetup(a, mode, extra = {}) {
    this.setMode(a, mode, { ...extra, focus: "setup", setupAt: this.now() });
  },

  // Мастер занят настройкой прямо сейчас: открыл её, писал в неё или получил от неё ответ не раньше
  // чем SETUP_FRESH_MS назад. Брошенная на полпути настройка уступает диалогу с клиентом.
  setupFresh(a) {
    return Boolean(a?.mode && a.focus === "setup" && this.now() - (a.setupAt || 0) < SETUP_FRESH_MS);
  },
  touchSetup(a) {
    if (!a?.mode) return;
    a.setupAt = this.now();
    this.save();
  },

  // Ввод для настройки копим ~1,5 с: альбом из нескольких фото приходит отдельными сообщениями
  bufferSetupInput(a, msg, api) {
    this.touchSetup(a);
    const buf = this.setupBuffers.get(a.id) || { items: [], timer: null };
    const photo = msg.photo ? msg.photo[msg.photo.length - 1].file_id : null;
    const imageDoc = msg.document && /^image\//.test(msg.document.mime_type || "") ? msg.document.file_id : null;
    buf.items.push({ text: msg.text || msg.caption || "", file: photo || imageDoc, mime: msg.document?.mime_type, api });
    clearTimeout(buf.timer);
    buf.timer = setTimeout(() => {
      buf.timer = null;
      this.setupBuffers.delete(a.id);
      this.run(() => this.processSetup(a.id, buf.items));
    }, this.cfg.debounceMs);
    this.setupBuffers.set(a.id, buf);
  },

  async processSetup(adminId, items) {
    const a = this.admin(adminId);
    if (!a || !a.mode) return;
    const text = items.map((i) => i.text).filter(Boolean).join("\n").trim();
    const say = (t, kb) => {
      // Пока ИИ разбирал данные, мастер мог вернуться к клиенту: тогда без подсказки
      // ответ на «пришлите текстом» ушёл бы клиенту
      const hint = this.setupFocusHint(this.admin(adminId));
      if (hint) {
        t += `\n\n${hint.note}`;
        kb = [hint.row, ...(kb || [])];
      }
      this.touchSetup(a); // настройка ответила мастеру — он ею занят
      return this.sendHtml(adminId, t, kb ? { reply_markup: { inline_keyboard: kb } } : {});
    };

    // Имя для режима секретаря — просто текст, ИИ не нужен
    if (a.mode === "await_secname") {
      const name = secretaryName(text);
      if (!name) return say("Пришлите имя текстом: буквами, без цифр и ссылок, до 40 символов.", [[btn("❌ Отменить", "s:cancel")]]);
      this.secretaryOfAdmin(a).name = name;
      this.setMode(a, null);
      return this.showSecretary(adminId);
    }

    const imageList = [];
    for (const it of items.filter((i) => i.file)) {
      try {
        const buf = await it.api.downloadFile(it.file);
        imageList.push({ mediaType: it.mime && /^image\/(png|webp|gif)$/.test(it.mime) ? it.mime : "image/jpeg", data: buf.toString("base64") });
      } catch (e) {
        this.log.warn("Фото:", e.message);
      }
    }
    if (!text && !imageList.length) return say("Пришлите текст или фото.");

    if (a.mode === "await_note") {
      let note = text;
      if (imageList.length) {
        await say("⏳ Читаю изображение…");
        const r = await noteFromImages({ llm: this.llm, cfg: this.cfg, imageList, caption: text });
        if (!r.ok) return say(`Не получилось: ${esc(r.reason)}. Пришлите текстом.`);
        note = r.text;
      }
      this.shop.knowledge.push({ id: null, text: note.slice(0, 2000) });
      this.state.shop = require("./shop").normalizeShop(this.shop);
      this.setMode(a, null);
      await say(`📚 Запомнил: «${esc(truncate(note, 300))}»`);
      return this.showKnowledge(adminId);
    }

    // Ссылка на карточку в Яндекс.Картах или 2ГИС — какие это карты, бот видит по ссылке сам
    const link = findMapLink(text);
    if (link) {
      const { url, map } = link;
      await say(`⏳ Загружаю карточку ${map.from} и разбираю услуги… Обычно это до минуты.`);
      const r = await importFromMap({ llm: this.llm, cfg: this.cfg, url, prevShop: this.shop, fetchImpl: this.fetchImpl, log: this.log });
      if (!r.ok) {
        this.setMode(a, "await_edit", { freshBase: true, pending: null });
        // Техническая причина — только владельцу бота. Мастер видит просьбу прислать данные иначе.
        const isOwner = this.role(adminId) === "owner";
        await say(
          `😕 Не получилось прочитать карточку ${map.from}.\n\nПришлите скриншоты карточки и прайса (можно несколько) или просто перечислите текстом: название, адрес, график и услуги с ценами и длительностью. Разберу сам.${
            isOwner ? `\n\n<i>Подробности видны только владельцу бота.</i>\n${this.importFailureDetails(r)}` : ""
          }`,
          [[btn("❌ Отменить", "s:cancel")]]
        );
        const who = `${esc(a.name || "Мастер")}${a.username ? ` @${esc(a.username)}` : ""} (id ${a.id})`;
        return this.notifyOwners(
          [
            `⚠️ <b>Не получилось загрузить точку ${map.from}</b>`,
            `👤 ${who}`,
            `🗺 ${esc(url)}`,
            "",
            this.importFailureDetails(r),
            "",
            "<i>Мастеру предложено прислать скриншоты или текст. Причину он не видит.</i>",
          ].join("\n"),
          { except: adminId }
        );
      }
      this.setMode(a, "review", { pending: r.shop, freshBase: false });
      return this.showPreview(adminId, r.shop, r.changes, r.checks);
    }

    const base = a.pending || (a.freshBase && this.shop.demo ? emptyShop(this.shop) : this.shop);
    await say("⏳ Обновляю настройки точки…");
    const r = await updateFromMessage({ llm: this.llm, cfg: this.cfg, shop: base, text, imageList });
    if (!r.ok) return say(`😕 Не получилось: ${esc(r.reason)}. Попробуйте ещё раз или сформулируйте иначе.`);
    if (!r.changes.length && !a.pending && JSON.stringify(r.shop.services) === JSON.stringify(base.services)) {
      return say("Кажется, в настройках точки менять нечего. Напишите, что именно поправить, или нажмите «Отменить», чтобы выйти из настройки.", [
        [btn("❌ Отменить", "s:cancel")],
      ]);
    }
    this.setMode(a, "review", { pending: r.shop, freshBase: false });
    return this.showPreview(adminId, r.shop, r.changes, r.checks);
  },

  async onSettingsAction(adminId, act, arg, cq) {
    const a = this.admin(adminId);
    const say = (t, kb) => this.sendHtml(adminId, t, kb ? { reply_markup: { inline_keyboard: kb } } : {});
    const cancelKb = [[btn("❌ Отменить", "s:cancel")]];
    switch (act) {
      // «yandex» и «await_yandex» — имена с тех пор, когда карты были одни: так они записаны в кнопках и данных
      case "yandex":
        this.startSetup(a, "await_yandex", { freshBase: true, pending: null });
        return say(
          "🗺 Пришлите ссылку на вашу точку в Яндекс.Картах или 2ГИС.\nВ приложении: карточка организации → «Поделиться» → «Скопировать ссылку».\n\nЯ заберу название, адрес, график, телефон и прайс. Если карты не пустят, подойдут скриншоты или текст.",
          [[btn("✏️ Опишу словами", "s:edit"), btn("❌ Отменить", "s:cancel")]]
        );
      case "edit":
        this.startSetup(a, "await_edit", { pending: a.pending || null });
        return say(
          "✏️ Напишите, что изменить или что боту нужно знать. Можно прислать фото прайса или скриншоты.\n\nНапример:\n• «по воскресеньям выходной»\n• «стрижка теперь 2000 ₽, длится час»\n• «добавь услугу укладка 700 ₽ на 30 минут»\n• «есть парковка во дворе, оплата только картой»",
          cancelKb
        );
      case "focus":
        if (!a.mode) return say("Настройка точки уже закрыта.");
        a.focus = "setup";
        this.touchSetup(a);
        return say("✏️ Теперь ваши сообщения идут в настройку точки. Клиенту можно ответить реплаем на его сообщение или кнопкой «✍️ Писать сюда» в переписке.");
      case "kn":
        return this.showKnowledge(adminId, cq);
      case "kadd":
        this.startSetup(a, "await_note");
        return say("📚 Пришлите заметку текстом или фото — сохраню как есть. Например: «Работаем без перерыва», «Скидка 10% студентам по студенческому».", cancelKb);
      case "kdel": {
        const before = this.shop.knowledge.length;
        this.shop.knowledge = this.shop.knowledge.filter((k) => k.id !== arg);
        if (this.shop.knowledge.length !== before) this.save();
        return this.showKnowledge(adminId, cq);
      }
      case "all":
        return this.sendLong(adminId, renderFull(this.shop), [[btn("◀️ Настройки", "m:settings")]]);
      case "slot": {
        const options = [15, 20, 30, 45, 60];
        const s = this.shop;
        const next = options[(options.indexOf(s.slotMinutes) + 1) % options.length] || 30;
        // Длительность услуг сохраняем: пересчитываем число слотов
        for (const sv of s.services) sv.slots = Math.max(1, Math.ceil((sv.slots * s.slotMinutes) / next));
        s.slotMinutes = next;
        this.save();
        return this.showSettings(adminId, cq);
      }
      case "busy":
        this.shop.demoBusy = !this.shop.demoBusy;
        this.save();
        return this.showSettings(adminId, cq);
      case "sec":
        return this.showSecretary(adminId, cq);
      case "secon":
      case "secoff":
        this.secretaryOfAdmin(a).on = act === "secon";
        this.save();
        return this.showSecretary(adminId, cq);
      case "secg":
        this.secretaryOfAdmin(a).gender = arg === "f" || arg === "m" ? arg : "";
        this.save();
        return this.showSecretary(adminId, cq);
      case "secname":
        this.secretaryOfAdmin(a);
        this.startSetup(a, "await_secname");
        return say("✏️ Как вас называть клиентам? Напишите имя — например, «Анна» или «Анна Сергеевна».", cancelKb);
      case "reset":
        if (this.role(adminId) !== "owner") return;
        return this.show(
          adminId,
          "🧹 <b>Сбросить точку?</b>\nДанные точки вернутся к демо, удалятся записи, переписки и доступы мастеров (кроме владельцев). Так бот можно передать другому мастеру." +
            (this.state.yclients ? "\nYCLIENTS отключится. Реальные записи в журнале сохранятся." : ""),
          [[btn("Да, сбросить", "s:reset2"), btn("Нет", "m:settings")]],
          cq
        );
      case "reset2": {
        if (this.role(adminId) !== "owner") return;
        if (this.yclientsWriting.size) return say("Сейчас создаётся запись. Повторите после её завершения.");
        const st = this.state;
        st.yclients = null;
        st.shop = demoShop();
        st.bookings = [];
        st.conversations = {};
        this.keyIndex.clear();
        st.consoleRefs = {};
        st.invites = {};
        for (const [id, adm] of Object.entries(st.admins)) {
          if (adm.role !== "owner" && !this.cfg.adminIds.includes(Number(id))) delete st.admins[id];
          else Object.assign(adm, { mode: null, pending: null, relayTo: null });
        }
        for (const [id, c] of Object.entries(st.businessConnections)) if (!this.role(c.userId)) delete st.businessConnections[id];
        this.save();
        return this.show(adminId, "✅ Точка сброшена на демо-данные. Пригласите нового мастера — он настроит свою точку сам.", [
          [btn("👤 Пригласить мастера", "m:invite")],
          BACK,
        ], cq);
      }
      case "save": {
        if (!a.pending) return say("Нечего сохранять.");
        this.state.shop = { ...a.pending, updatedAt: this.now() };
        this.setMode(a, null, { pending: null, freshBase: false });
        // У заведения, созданного пустым, появилось название — платформа даёт ему ссылку для клиентов
        const named = this.platform?.onShopSaved(this);
        await say("✅ Сохранено. Бот уже отвечает клиентам по новым данным.");
        await this.showSettings(adminId);
        if (named) await this.platform.sendVenueLinks(this, adminId);
        return;
      }
      case "cancel": {
        this.setMode(a, null, { pending: null, freshBase: false });
        const note = this.relayNote(a);
        return say(`Отменено, данные точки не менялись.${note ? ` ${note}` : ""}`, [[btn("⚙️ Настройки", "m:settings"), btn("💈 Меню", "m:panel")]]);
      }
    }
  },

  // ---------- доступы ----------

  // Новая одноразовая ссылка-приглашение мастера (на 7 дней)
  inviteLink(by) {
    const code = randomCode(8);
    this.state.invites[code] = { role: "admin", by, createdAt: this.now(), expiresAt: this.now() + 7 * DAY };
    this.save();
    return `https://t.me/${this.consoleMe.username}?start=adm_${code}`;
  },

  async createInvite(adminId) {
    const link = this.inviteLink(adminId);
    return this.sendHtml(
      adminId,
      `👤 <b>Приглашение для мастера</b>\n\nОтправьте эту ссылку мастеру. По ней он получит панель: переписки, записи и настройку своей точки — карточка из Яндекс.Карт или 2ГИС, услуги и любые «знания».\nСсылка одноразовая, действует 7 дней.\n\n${esc(link)}`
    );
  },

  async acceptInvite(user, code, api) {
    const inv = Object.hasOwn(this.state.invites, code) && this.state.invites[code];
    if (!inv || inv.usedBy || inv.role !== "admin" || !Number.isFinite(inv.expiresAt) || inv.expiresAt < this.now()) {
      return api.sendMessage(user.id, "Ссылка-приглашение недействительна или уже использована. Попросите у владельца новую.");
    }
    inv.usedBy = user.id;
    const a = this.ensureAdmin(user, "admin");
    // Применяем выбор до первого await: пока Telegram обновляет меню, пользователь
    // уже может открыть другую точку или принять следующее приглашение.
    const note = this.platform ? this.platform.onAdminJoined(this, user) : "";
    // Точку уже загрузили (например, владелец создал заведение по карточке с карт): мастер сразу видит
    // свои данные, а не просьбу прислать ссылку
    const ready = !this.shop.demo && Boolean(this.shop.name);
    if (!ready) this.startSetup(a, "await_yandex", { freshBase: true, pending: null });
    await this.setCommands().catch(() => {});
    for (const o of Object.values(this.state.admins).filter((x) => x.role === "owner" && Number(x.id) !== Number(user.id))) {
      await this.notifyAdmin(o.id, `👤 ${esc(userName(user))} принял приглашение и стал мастером.${note}`);
    }
    // Он уже подключил бота к своему Telegram (Business), ещё не будучи мастером: подключение заработает на эту точку
    // следом за приветствием (adoptBusiness) — объяснять, как подключить, не нужно
    const connected = (this.platform?.isShared(this) ? this.platform.sharedApps() : [this]).some((x) => x.idleBusiness(user.id).length);
    const selected = this.platform && this.separateConsole && this.platform.userVenue(user.id) === this.venueId
      ? "\n\nВ клиентском боте теперь выбрана эта же точка."
      : "";
    let sent;
    if (ready) {
      // Администратор точки знает её лучше всех: что бот просит проверить — сразу ему
      const yc = this.state.yclients;
      const checks = yc ? [] : reviewShop(this.shop);
      const review = yc
        ? `\n\n📅 Услуги, цены, мастера и свободное время — из YCLIENTS. ${yc.mode === "live" ? "Рабочий режим." : "Тестовый режим без создания записей."}`
        : checks.length ? `\n\n⚠️ <b>Обратите внимание</b>\n${checkLines(checks).join("\n")}` : "";
      // Панель в отдельном боте: в клиентском он, как и все, — клиент и может посмотреть на бота глазами клиентов
      const client = this.platform?.clientLinkOf(this) || `https://t.me/${this.me.username}`;
      const look = this.separateConsole
        ? `${selected}\n\n👀 <b>Как это видят клиенты:</b> откройте ${esc(client)} и напишите как клиент. Ответит бот, а если он позовёт мастера — карточка придёт сюда, и ответить можно отсюда.`
        : "";
      // Клиенты пишут и ему в личку: бот ответит и там, если подключить к Telegram бота, которому пишут клиенты
      const biz = connected
        ? ""
        : `\n\n📱 <b>Ответы в вашем Telegram:</b> чтобы бот отвечал и клиентам, которые пишут вам в личные сообщения, — от вашего имени, — подключите @${esc(this.me.username)} к своему аккаунту: Настройки → Telegram для бизнеса → Чат-боты.`;
      sent = await this.sendHtml(
        user.id,
        `Добро пожаловать, ${esc(user.first_name || "мастер")}! 💈\n\nЯ онлайн-администратор <b>${esc(this.shop.name)}</b>: отвечаю клиентам 24/7, показываю свободное время и записываю. Если я не уверен или что-то сломалось — сразу зову вас.\n\n<b>Данные вашей точки уже загружены:</b>\n${renderSummary(this.shop)}${review}\n\nПроверьте их: если что-то не так, откройте «Настройки точки» и напишите, что поправить, — словами или фото прайса.${look}${biz}`,
        { reply_markup: { inline_keyboard: [[btn("⚙️ Настройки точки", "m:settings"), btn("💈 Меню", "m:panel")]] } }
      );
    } else {
      sent = await this.sendHtml(
        user.id,
        `Добро пожаловать, ${esc(user.first_name || "мастер")}! 💈\n\nЯ онлайн-администратор: отвечаю клиентам 24/7, показываю свободное время и записываю. Если я не уверен или что-то сломалось — сразу зову вас.${selected}\n\n<b>Давайте настроим вашу точку.</b> Пришлите ссылку на ваш барбершоп в Яндекс.Картах или 2ГИС — я сам заберу адрес, график и прайс. Или нажмите «Опишу словами».`,
        { reply_markup: { inline_keyboard: [[btn("✏️ Опишу словами", "s:edit"), btn("💈 Меню", "m:panel")]] } }
      );
    }
    await this.adoptBusiness(user.id).catch((e) => this.log.warn("Telegram Business нового мастера:", e.message));
    return sent;
  },

  async claimOwner(user, code, api) {
    // Заведений несколько: владелец — один на все, его назначает платформа (и в своём боте заведения тоже)
    if (this.platform) return this.platform.claimOwner(user, code, api);
    if (!this.state.ownerClaimCode || code !== this.state.ownerClaimCode) {
      return api.sendMessage(user.id, "Ссылка владельца недействительна.");
    }
    this.state.ownerClaimCode = null;
    this.ensureAdmin(user, "owner");
    this.state.admins[user.id].role = "owner";
    this.save();
    await this.setCommands().catch(() => {});
    await this.consoleApi.sendMessage(
      user.id,
      "👑 Готово, вы владелец бота. Отсюда можно пригласить мастера: он получит панель и сам настроит точку.",
      { reply_markup: { inline_keyboard: [[btn("👤 Пригласить мастера", "m:invite")], [btn("💈 Панель", "m:panel")]] } }
    );
  },

  // Убрать мастера из точки (не владельца): диалоги, которые он вёл, возвращаются боту, его Telegram Business
  // больше не подключён к точке. false — такого мастера нет или убрать его нельзя (владелец, ADMIN_IDS).
  async removeAdmin(adminId, { by = null } = {}) {
    const a = this.state.admins[adminId];
    if (!a || this.role(adminId) === "owner" || this.cfg.adminIds.includes(Number(adminId))) return false;
    const resume = [];
    for (const c of Object.values(this.state.conversations)) {
      // Личные чаты мастера (режим секретаря) не трогаем: бот там не отвечал и отвечать не начнёт
      if (c.status !== "admin" || Number(c.handledBy) !== Number(adminId) || c.personal) continue;
      await this.returnToBot(c, { by: by ?? adminId, resume: true });
      resume.push(c.id);
    }
    delete this.state.admins[adminId];
    for (const bc of Object.values(this.state.businessConnections)) if (Number(bc.userId) === Number(adminId)) bc.allowed = false;
    this.save();
    for (const id of resume) this.run(() => this.processConv(id));
    return true;
  },

  helpText() {
    return [
      "❓ <b>Как это работает</b>",
      "",
      "• Бот отвечает клиентам: услуги, цены, адрес, свободное время, запись. Каждая услуга занимает 1–4 слота подряд.",
      "• Если бот не знает ответа или клиент прислал фото/голосовое — бот пишет клиенту, что уточнит и скоро ответит, а вам присылает карточку с черновиком и само вложение. Можно отправить черновик, ответить самому или дать боту попробовать ещё раз.",
      "• На нетипичное сообщение — непонятное, со странной просьбой, с предложением работы, рекламы или сотрудничества — бот клиенту ничего не пишет, даже «уточню», и только присылает вам карточку. В личном Telegram и на Авито сообщение остаётся непрочитанным.",
      "• Пока вопрос ждёт вас, на остальные сообщения клиента бот отвечает сам. Если и на новое нужен мастер, карточка придёт снова, с обоими вопросами. Бот замолкает, только когда вы взяли диалог или ответили клиенту.",
      "• Если ИИ не ответил вовремя или случился сбой — бот молчит и тоже присылает вам карточку.",
      "• «Перехватить» — бот замолкает в этом чате, а ваши сообщения отсюда уходят клиенту. «Вернуть боту» — бот снова отвечает сам: перечитывает переписку и отвечает на то, на что вы не ответили.",
      "• Реакции клиента (👍 на «Записать вас?») бот понимает как ответ. Их и вложения видно в переписке: фото, голосовое или файл бот пришлёт по кнопке.",
      "• Ответить реплаем на уведомление — сообщение уйдёт этому клиенту, даже если вы сейчас настраиваете точку.",
      "• Обычные сообщения идут туда, что вы выбрали последним: в диалог, который взяли, или в настройку точки, которую открыли. Переключают кнопки «Писать сюда» и «Писать в настройку». Настройку, которую вы 15 минут не трогали, бот считает отложенной: когда клиент напишет снова или вы ответите ему реплаем, обычные сообщения опять пойдут клиенту.",
      "• «Завершить диалог» — разговор окончен: переписка возвращается боту и пропадает из «Незавершённых», а следующее сообщение клиента начнёт новый разговор. В «Текущих» она остаётся: там все переписки за сутки.",
      "• Новые записи и отмены приходят сюда же.",
      "",
      "<b>Telegram Business (рекомендуется)</b>",
      `Подключите бота к своему аккаунту: Настройки → Telegram для бизнеса → Чат-боты → @${esc(this.me?.username || "бот")}. Тогда бот отвечает клиентам в ваших личных чатах, а сообщения, на которые он не ответил, <b>остаются непрочитанными</b>. Ответите сами — бот в этом чате замолчит.`,
      "<b>Режим секретаря</b> (Настройки → «Режим секретаря»): в ваших личных чатах бот пишет от первого лица, как вы сами, и вашим именем. Сообщения знакомых по личному делу он не трогает: не отвечает, оставляет непрочитанными и сообщает вам.",
      "",
      "<b>Настройки точки</b>: ссылка на Яндекс.Карты или 2ГИС, правки словами или фото прайса, заметки-«знания».",
    ].join("\n");
  },

  // ---------- входящие от мастера ----------

  async onAdminMessage(msg, api, { fallthrough }) {
    const uid = msg.from.id;
    const a = this.admin(uid);
    if (msg.from.first_name) a.name = userName(msg.from);
    if (msg.from.username) a.username = msg.from.username;
    const text = msg.text || "";
    const cmd = (text.match(/^\/([a-z_]+)/i) || [])[1];

    if (cmd) {
      switch (cmd.toLowerCase()) {
        case "start":
        case "panel":
        case "menu":
          this.setMode(a, null);
          await this.showPanel(uid, null, { hint: !this.separateConsole });
          return true;
        case "chats":
          await this.showList(uid, "current");
          return true;
        case "bookings":
          await this.showBookings(uid);
          return true;
        case "settings":
          await this.showSettings(uid);
          return true;
        case "help":
          await this.show(uid, this.helpText(), [BACK]);
          return true;
        case "cancel": {
          this.setMode(a, null, { pending: null, freshBase: false });
          const note = this.relayNote(a);
          await this.sendHtml(uid, note ? `Отменено. ${note}` : "Отменено.");
          return true;
        }
        default:
          if (!fallthrough) {
            await this.showPanel(uid);
            return true;
          }
          return false;
      }
    }

    // Реплай на сообщение о переписке — всегда ответ этому клиенту, даже посреди настройки точки
    const ref = msg.reply_to_message && this.state.consoleRefs[`${uid}:${msg.reply_to_message.message_id}`];
    const replyTo = ref ? this.conv(ref) : null;
    // Обычное сообщение — туда, что мастер выбрал последним (см. dialogFocus)
    const dialog = replyTo ? null : this.conv(this.dialogFocus(a));
    // Уведомление могло относиться к удалённому демо. Такой ответ нельзя
    // перенаправлять другому клиенту, даже если мастер сейчас пишет ему.
    if (msg.reply_to_message && !replyTo && (ref || dialog)) {
      await api.sendMessage(uid, "Не удалось определить переписку. Откройте её заново в панели.");
      return true;
    }
    if (a.mode && !replyTo && !dialog) {
      this.bufferSetupInput(a, msg, api);
      return true;
    }

    const target = replyTo || dialog;
    if (target) {
      if (this.blockOwnChat(target, uid)) {
        await api.sendMessage(uid, "Это ваш собственный чат с ботом — в него нельзя писать как мастер. Проверьте с другого аккаунта или подключите отдельного бота для панели.");
        return true;
      }
      await this.relay(uid, target, msg, api);
      return true;
    }
    if (!fallthrough) {
      await this.consoleApi.sendMessage(
        uid,
        "Сейчас вы не ведёте диалог. Откройте переписку в панели и нажмите «Перехватить» или ответьте реплаем на уведомление.",
        { reply_markup: { inline_keyboard: [BACK] } }
      );
      return true;
    }
    return false;
  },

  async onCallback(cq, source) {
    const uid = cq.from.id;
    const api = this.apiFor(source);
    const answer = (text, alert = false) =>
      api.call("answerCallbackQuery", { callback_query_id: cq.id, ...(text ? { text, show_alert: alert } : {}) }).catch(() => {});
    if (!this.role(uid)) return answer("Нет доступа");
    const [ns, act, arg, extra] = String(cq.data || "").split(":");
    const a = this.admin(uid);

    if (ns === "m") {
      await answer();
      if (act === "panel") return this.showPanel(uid, cq);
      if (act === "list") return this.showList(uid, arg, cq);
      if (act === "bookings") return this.showBookings(uid, cq);
      if (act === "slots" && this.state.yclients) return void this.run(() => this.showSlots(uid, cq));
      if (act === "slots") return this.showSlots(uid, cq);
      if (act === "ycpage") return void this.run(() => this.showYclientsSlots(uid, cq, Number(arg)));
      if (act === "yctime") return void this.run(() => this.showYclientsSlots(uid, cq, Number(extra), arg));
      if (act === "settings") return this.showSettings(uid, cq);
      if (act === "help") return this.show(uid, this.helpText(), [BACK], cq);
      if (act === "notify") {
        a.notify = a.notify === false;
        this.save();
        return this.showPanel(uid, cq);
      }
      if (act === "invite" && this.role(uid) === "owner") return this.createInvite(uid);
      return;
    }

    if (ns === "s") {
      await answer();
      return this.onSettingsAction(uid, act, arg, cq);
    }

    if (ns === "b") {
      const b = this.state.bookings.find((x) => x.id === arg);
      if (!b || b.status !== "active") return answer("Запись уже отменена или не найдена");
      if (b.yc) return answer("Для отмены откройте журнал YCLIENTS.", true);
      await answer();
      if (act === "cx") {
        const today = nowParts(this.shop.timezone, this.now()).date;
        return this.sendHtml(
          uid,
          `Отменить запись ${b.id}: ${esc(b.serviceName)}, ${esc(bookingLabel(b, today))}, ${esc(b.client?.name || "")}? Клиенту придёт сообщение.`,
          { reply_markup: { inline_keyboard: [[btn("Да, отменить", `b:cx2:${b.id}`), btn("Нет", "m:bookings")]] } }
        );
      }
      if (act === "cx2") return this.adminCancelBooking(uid, b.id);
      return;
    }

    if (ns === "c") {
      const conv = this.conv(arg);
      if (!conv) return answer("Переписка не найдена");
      switch (act) {
        case "open":
          await answer();
          return this.showChat(uid, conv.id, cq);
        case "take":
          if (this.blockOwnChat(conv, uid)) return answer("Это ваш собственный чат с ботом — перехватить его нельзя", true);
          await answer("Диалог ваш");
          return this.takeover(conv, uid);
        case "write":
          if (this.blockOwnChat(conv, uid)) return answer("Это ваш собственный чат с ботом — писать в него как мастер нельзя", true);
          await answer("Пишите — сообщения уйдут этому клиенту");
          // Кнопка могла остаться в старом сообщении, а диалог с тех пор вернули боту: берём его
          // заново, иначе «Вы ведёте диалог, бот молчит» было бы неправдой
          return this.takeover(conv, uid);
        case "bot": {
          // Бот как раз занят этим диалогом. Вернуть диалог ему в эту секунду — стереть передачу мастеру, которую
          // он только что оформил (карточка ещё рассылается), а новый проход не начнётся: вопрос повис бы у бота
          if (this.busy.has(conv.id)) return answer(BOT_BUSY);
          // Его обычные сообщения шли этому клиенту, а настройка точки не закрыта — дальше они пойдут в неё
          const toSetup = Boolean(a?.mode) && this.dialogFocus(a) === conv.id;
          // Секретарь решил, что администратору пишут по личному, а тот вернул чат боту: значит, это клиент,
          // и больше секретарь так не решит (App.secretaryOf, confirmed)
          if (conv.personal) conv.clientConfirmed = true;
          // Возврат — сразу за проверкой, не дожидаясь ответа на нажатие (returnToBot меняет состояние до первого
          // await): иначе в этот зазор успел бы начаться проход бота, и возврат стёр бы уже его передачу мастеру.
          const back = this.returnToBot(conv, { by: uid, resume: true });
          const kb = conv.lastQA ? [[btn("📚 Запомнить мой ответ", `c:learn:${conv.id}`)]] : null;
          const note = `🤖 Бот снова ведёт диалог с <b>${esc(conv.client.name)}</b>.${toSetup ? " Обычные сообщения теперь идут в настройку точки." : ""}`;
          const told = Promise.all([back, answer("Бот снова ведёт диалог"), this.notifyAdmin(uid, note, kb, conv.id)]);
          // Последним писал клиент (возможно, бот успел ответить «уточню») — бот отвечает по существу. Уже после
          // сообщения мастеру: если бот сразу позовёт мастера снова (клиент прислал фото), его карточка должна
          // прийти после «Бот снова ведёт диалог», а не перед ним. Но клиент из-за этого долго не ждёт: придержал
          // Telegram сообщение мастеру (лимит сообщений в один чат, медленная сеть) — бот начинает, не дождавшись.
          await atMost(told, NOTE_WAIT_MS);
          this.run(() => this.processConv(conv.id));
          // Сообщение мастеру дойдёт в фоне. Ждать его здесь нельзя: апдейты разбираются по одному, и то, что
          // клиент напишет в эти секунды, стояло бы в очереди за нажатием — бот отвечал бы, не видя нового.
          this.run(() => told);
          return;
        }
        case "media": {
          const m = conv.messages.find((x) => String(x.seq) === extra && x.media);
          if (!m) return answer("Этого вложения уже нет в истории");
          await answer();
          return this.sendMedia(uid, conv, m);
        }
        case "send": {
          if (conv.status !== "waiting" || !conv.handoff?.draft) return answer("Черновика уже нет");
          // Кнопка из прежней карточки, а бот с тех пор позвал мастера ещё раз: черновик теперь другой, он в новой карточке
          // (кнопка без номера — из карточки, которая этот черновик не показывала)
          if (conv.handoff.v && extra !== String(conv.handoff.v)) return answer("Черновик обновился — он в последней карточке по этому клиенту", true);
          // «Уточню» ещё «печатается», а в нём бывает часть ответа (начатое до того, как клиент дописал):
          // отправь мы черновик сейчас, оно бы не ушло совсем. Пусть сначала уйдёт.
          if (this.holding.has(conv.id)) return answer("Секунду: бот дописывает клиенту — нажмите ещё раз");
          // Карточка ещё рассылается мастерам: проход бота не закончен, и черновик пошёл бы вперемешку с ним
          if (this.busy.has(conv.id)) return answer(BOT_BUSY);
          const handoff = conv.handoff;
          // Черновик отвечает на то, что было до этой минуты, кроме того, что бот ещё не разобрал: пока вопрос ждёт мастера,
          // на новое отвечает бот, и сообщение, которое клиент прислал за секунду до нажатия, остаётся за ним.
          // А если в черновике то, что бот раньше не смог отправить, — только на прежние сообщения (draftAfter).
          // Что клиент написал после, остаётся без ответа, и бот ответит на это, когда черновик уйдёт.
          const fresh = this.pendingClientMessages(conv);
          const seen = fresh.length ? Math.min(...fresh.map((m) => m.seq ?? 0)) - 1 : conv.msgCount;
          const after = handoff.draftAfter ?? seen;
          conv.status = "bot";
          conv.handoff = null;
          // Диалог занимаем сразу, а не когда уйдёт «Отправляю»: в этот зазор успел бы начаться проход бота
          // (клиент дописал), и ИИ ответил бы на тот же вопрос, что и черновик
          this.busy.add(conv.id);
          this.save();
          await answer("Отправляю");
          // «Печатает…» идёт в фоне, чтобы не задерживать остальные апдейты. Пока черновик уходит,
          // ИИ в этом чате не отвечает, а потом отвечает на то, что клиент успел дописать.
          this.run(async () => {
            let out;
            try {
              out = await this.deliver(conv, handoff.draft, "bot", { after, by: uid });
            } finally {
              this.busy.delete(conv.id);
            }
            if (out.failed) {
              // Клиенту обещали ответ, а он не ушёл: диалог снова ждёт мастера, и то, что не ушло, остаётся
              // черновиком (и помечено как недосланное: lost). ИИ заново не зовём. Что клиент дописал, пока бот
              // «печатал», показываем мастерам.
              const back = conv.status === "bot"; // иначе диалог уже взял мастер
              if (back) {
                conv.status = "waiting";
                // Ответ мастер уже одобрил — напишет клиент снова, бот дошлёт его сам (см. processConv)
                conv.handoff = { ...handoff, draft: out.unsent, draftAfter: after, lost: { text: out.unsent, after }, sendFailed: true };
                this.save();
              }
              // Что клиент написал после того, на что отвечал черновик
              const late = back ? this.pendingClientMessages(conv).map((m) => this.panelText(m)) : [];
              const kb = [[btn("📜 Переписка", `c:open:${conv.id}`)]];
              if (back) kb[0].unshift(btn("✅ Отправить ещё раз", `c:send:${conv.id}:${conv.handoff.v || ""}`));
              await this.notifyAdmin(
                uid,
                `⚠️ Не удалось отправить черновик клиенту <b>${esc(conv.client.name)}</b>: ${esc(out.error)}` +
                  (back ? "\nДиалог снова ждёт ответа, а то, что не ушло, осталось в черновике." : ""),
                kb,
                conv.id
              );
              if (late.length) await this.notifyMoreFromClient(conv, late.join("\n"));
              return;
            }
            if (out.stopped) {
              const what = out.sent ? "ушёл не полностью" : "не отправлен";
              await this.notifyAdmin(
                uid,
                `Черновик для <b>${esc(conv.client.name)}</b> ${what}: диалог взял мастер, пока бот «печатал».`,
                [[btn("📜 Переписка", `c:open:${conv.id}`)]],
                conv.id
              );
              return;
            }
            // Черновик был только у последнего вопроса: прежний, без черновика, снова ждёт мастера
            const rest = handoff.open && conv.status === "bot" ? handoff.open : null;
            if (rest) {
              conv.status = "waiting";
              const v = (conv.handoffCount = (conv.handoffCount || 0) + 1);
              conv.handoff = { ...rest, hold: "", draft: "", draftAfter: null, lost: null, confidence: null, error: false, v, sendFailed: false, open: null };
              this.save();
            }
            if (!this.timers.has(conv.id)) this.schedule(conv.id, 0);
            await this.notifyAdmin(uid, `✅ Черновик отправлен <b>${esc(conv.client.name)}</b>.${rest ? " Вопрос, на который черновика не было, по-прежнему ждёт ответа — карточка ниже." : ""}`, null, conv.id);
            if (rest) await this.notifyHandoff(conv).catch((e) => this.log.error("Карточка мастеру:", e));
          });
          return;
        }
        case "retry":
          // handledBy нет — ответили прямо в приложении Авито: кто именно, неизвестно, вернуть может любой
          if (conv.status === "admin" && conv.handledBy != null && conv.handledBy !== uid) return answer("Этот диалог ведёт другой мастер", true);
          if (this.busy.has(conv.id)) return answer(BOT_BUSY); // как и «Вернуть боту»: бот ещё занят этим диалогом
          // Возврат — сразу за проверкой, без ожидания между ними (см. «Вернуть боту»). Что бот уже отправлял
          // клиенту и не смог, возвращается ему вместе с диалогом (resume): клиент с тех пор молчал — уйдёт как
          // есть, дописал — ИИ увидит это как неотправленный ответ и решит, что из него ещё верно.
          await Promise.all([this.returnToBot(conv, { by: uid, resume: true }), answer("Бот пробует ещё раз")]);
          this.run(() => this.processConv(conv.id));
          return;
        case "close":
          conv.session = { ...(conv.session || {}), closed: true };
          conv.unsent = null; // недосланное в завершённый диалог бот не досылает, даже если уже взялся («Бот, попробуй ещё»)
          // Личный чат администратора боту не возвращаем: там он молчит и дальше
          if (conv.status !== "bot" && !conv.personal) await this.returnToBot(conv, { by: uid });
          this.save();
          await answer("Диалог завершён");
          return this.showChat(uid, conv.id, cq);
        case "learn": {
          if (!conv.lastQA) return answer("Нечего запоминать");
          const { q, a: ans } = conv.lastQA;
          // Вопрос писал клиент, а знания точки увидит ИИ в разговоре с каждым: только в кавычках и одной строкой
          this.shop.knowledge.push({ id: null, text: `Клиент спросил: «${truncate(oneLine(q), 500)}». Ответ мастера: «${truncate(oneLine(ans), 1000)}».` });
          this.state.shop = require("./shop").normalizeShop(this.shop);
          conv.lastQA = null;
          this.save();
          return answer("Запомнил — в следующий раз бот ответит сам", true);
        }
      }
      return answer();
    }
    return answer();
  },
};

function install(App) {
  Object.assign(App.prototype, methods);
}

module.exports = { install, chunks };
