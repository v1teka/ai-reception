// Удаляем целиком один прямой чат владельца в одной точке. Совпадения по
// имени, телефону или Telegram ID записи сами по себе не доказывают связь.
const { createHash } = require("node:crypto");
const { esc, oneLine, truncate } = require("./util");
const { fmtTime } = require("./time");
const { isUpcoming } = require("./schedule");

function inspectDemo(p, uid, vid) {
  const app = p.apps.get(vid);
  if (!p.isOwner(uid) || !p.sharedConsole || !p.isShared(app) || p.state.venues[vid]?.bot.mode !== "shared" || app.store.closed) {
    return { error: "Сброс недоступен." };
  }
  const key = `d:${uid}`;
  const c = app.convByKey(key);
  if (!c) return { error: "В этой точке у вас нет демо для сброса." };
  const conflict = "Не удалось однозначно определить ваш диалог и записи. Данные не изменены.";
  if (c.kind !== "direct" || c.key !== key || String(c.chatId) !== String(uid) ||
      String(c.client?.id) !== String(uid) || app.conv(c.id) !== c ||
      Object.values(app.state.conversations).some((other) => other !== c && (other.key === key || other.id === c.id))) {
    return { error: conflict };
  }
  const bookings = app.state.bookings.filter((b) => b.client?.key === c.id);
  if (c.ycAttempt || bookings.some(b => b.yc && b.status === "active" && isUpcoming(app.shop, b, p.now()))) {
    return { error: "Сначала проверьте реальные записи в YCLIENTS. Сброс демо не отменяет их." };
  }
  if (bookings.some((b) => b.client.tgId != null && String(b.client.tgId) !== String(uid))) return { error: conflict };

  // Фоновые задачи включают отправку приветствия, напоминаний и «уточню».
  // Не прерываем их и не ждём с последующим удалением вслепую.
  if (app.activeUpdates || !app.quiet() || app.holding.has(c.id) || app.holdTasks.has(c.id) || app.rerun.has(c.id)) {
    return { error: "Бот ещё обрабатывает сообщения. Повторите сброс через несколько секунд." };
  }
  const snapshot = createHash("sha256").update(JSON.stringify([vid, app.shop.name, app.shop.timezone, c, bookings])).digest("hex");
  return { app, c, bookings, snapshot };
}

function previewReset(p, uid, vid) {
  const { app, bookings, snapshot, error } = inspectDemo(p, uid, vid);
  if (error) return { error };
  const title = esc(truncate(oneLine(p.venueName(vid)), 100));
  const header = [
    `🧹 <b>Начать своё демо заново?</b>\n${title} · ${vid}`,
    "Будет удалён весь ваш прямой диалог с этой точкой на сервере, включая историю до смены бота.",
    `Ваши записи — ${bookings.length}. Время точки (${esc(app.shop.timezone)}).`,
  ];
  if (p.userVenue(uid) !== vid) header.push("Сейчас в клиентском боте выбрана другая точка. Выбор сохранится.");
  const parts = [];
  let text = header.join("\n\n");
  for (const b of bookings) {
    const status = b.status === "cancelled" ? "отменена" : isUpcoming(app.shop, b, p.now()) ? "активна" : "прошла";
    const line = [b.id, b.date, fmtTime(b.start), truncate(oneLine(b.serviceName), 55), truncate(oneLine(b.staffName), 40), status].filter(Boolean).join(" · ");
    text += "\n" + esc(line);
    if (text.length > 3000) {
      parts.push(text);
      text = `<b>${title}</b> · ваши записи (продолжение)`;
    }
  }
  if (bookings.length) text += "\n\n<b>Подтвердите, только если все записи тестовые.</b> Действующие записи освободят время в расписании.";
  text += "\n\nДанные точки и чужие диалоги сохранятся. На телефоне сообщения останутся. Отменить удаление нельзя.";
  return { text, parts, snapshot };
}

// Номер старого уведомления оставляем в ограниченном по размеру списке, но убираем
// связь с диалогом. По ответу на такое сообщение можно безопасно сообщить об удалении.
function withoutDialog(refs, id) {
  return Object.fromEntries(Object.entries(refs).map(([k, v]) => [k, v === id ? "deleted" : v]));
}

function resetDemo(p, uid, vid, expected) {
  const { app, c, snapshot, error } = inspectDemo(p, uid, vid);
  if (error) return error;
  if (snapshot !== expected) return "Диалог или записи изменились. Проверьте их ещё раз.";
  const state = app.state;
  const previous = { ...state };
  const admins = { ...state.admins };
  for (const [id, admin] of Object.entries(admins)) {
    if (admin.relayTo === c.id) admins[id] = { ...admin, relayTo: null, focus: admin.mode ? "setup" : null };
  }
  state.admins = admins;
  state.bookings = state.bookings.filter((b) => b.client?.key !== c.id);
  state.conversations = { ...state.conversations };
  delete state.conversations[c.id];
  state.consoleRefs = withoutDialog(state.consoleRefs, c.id);
  if (state.refsStash) {
    state.refsStash = Object.fromEntries(Object.entries(state.refsStash).map(([bot, refs]) => [bot, withoutDialog(refs, c.id)]));
  }

  // Все изменения в одном файле, без await. Счётчики остаются монотонными:
  // старая кнопка Telegram не сможет сослаться на новый разговор или запись.
  try {
    app.store.flush();
  } catch (e) {
    Object.assign(state, previous);
    p.log.error("Сохранить сброс демо не удалось", vid, e.code);
    return "Не удалось сохранить сброс. Данные восстановлены.";
  }
  app.keyIndex.delete(c.key);
  return null;
}

module.exports = { previewReset, resetDemo };
