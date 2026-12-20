// Экраны /venues для владельца платформы. Все действия идут через onOwnerCallback
// в личном чате панели. Ссылку можно пересылать, управляющие кнопки — нет.
const { esc, oneLine, randomCode, truncate } = require("./util");
const { nowParts, fmtTime } = require("./time");
const { previewReset, resetDemo } = require("./demo-reset");

const PAGE = 10;
const CONFIRM_MS = 5 * 60 * 1000;
const label = (name, n = 60) => truncate(oneLine(name), n);
const back = (p) => [p.btn("◀️ Пользователи", "demo:users")];

function demoButtons(p, rec) {
  const app = p.apps.get(rec.id);
  const split = p.sharedConsole && p.isShared(app);
  const live = app?.state.yclients?.mode === "live";
  return [
    [{ text: split ? "👀 Открыть как клиент" : "🔗 Открыть бота", url: p.clientLink(rec) }],
    [p.btn(live ? "📤 Поделиться ссылкой на запись" : "📤 Поделиться демо", `demo:share:${rec.id}`)],
  ];
}

function shareDemo(p, api, owner, rec) {
  const link = p.clientLink(rec);
  const yc = p.apps.get(rec.id).state.yclients;
  const text = [
    `<b>${esc(label(p.venueName(rec.id), 120))}</b>`,
    "",
    "Попробуйте ИИ-администратора в роли клиента. Спросите об услугах, ценах и свободном времени.",
    yc ? (yc.mode === "live" ? "Это рабочий режим. Подтверждение создаст настоящую запись в YCLIENTS."
      : "Это тестовый режим. Можно проверить реальное свободное время без создания записи.")
      : "Это демо. Подтверждённая запись займёт время в расписании.",
    "",
    esc(link),
  ];
  return p.sendHtml(api, owner, text.join("\n"));
}

function directId(c) {
  const id = Number(c?.chatId);
  if (c?.kind !== "direct" || !Number.isSafeInteger(id) || id <= 0 || c.key !== `d:${id}`) return null;
  return c.client?.id == null || Number(c.client.id) === id ? id : null;
}

// Поздний ответ ИИ может стоять перед тем, что клиент дописал за время ожидания.
function latestMessage(c) {
  let last;
  for (const m of c.messages) {
    if (m.service || !Number.isFinite(m.at)) continue;
    if (!last || m.at > last.at || (m.at === last.at && (m.seq || 0) > (last.seq || 0))) last = m;
  }
  return last;
}

// Один и тот же человек может писать нескольким точкам. users без перебора
// разговоров недостаточно: при входе без ссылки отдельного выбора может не быть.
function clients(p) {
  const items = new Map();
  for (const key of Object.keys(p.state.users)) {
    const id = Number(key);
    if (Number.isSafeInteger(id) && id > 0) items.set(id, { id });
  }
  for (const app of p.sharedApps()) {
    for (const a of Object.values(app.state.admins)) {
      const u = items.get(Number(a.id));
      if (u && !u.updated && !u.name) Object.assign(u, { name: a.name, username: a.username });
    }
    for (const c of Object.values(app.state.conversations)) {
      const id = directId(c);
      if (!id) continue;
      const u = items.get(id) || { id };
      if (!u.updated || c.updatedAt > u.updated) {
        Object.assign(u, { name: c.client?.name || u.name, username: c.client?.username, updated: c.updatedAt });
      }
      const last = latestMessage(c);
      if (last && (!u.last || last.at > u.last.at)) Object.assign(u, { last, vid: app.venueId });
      items.set(id, u);
    }
  }
  return items;
}

function venueLabel(p, vid) {
  if (!vid || !p.state.venues[vid]) return "нет доступной точки";
  return `${label(p.venueName(vid))} · ${vid}`;
}

function route(p, id) {
  const chosen = p.state.users[id]?.venue;
  const vid = p.userVenue(id);
  if (!vid) return chosen ? "выбранная точка удалена" : "нет основной точки";
  const moved = p.movedTo(p.state.venues[vid]);
  const status = !p.apps.has(vid) ? "недоступна" : moved ? `переезд в @${moved}` : chosen ? "выбрана явно" : "основная, без выбора";
  return `${venueLabel(p, vid)} (${status})`;
}

function person({ name, username, id }) {
  return [label(name), username && "@" + label(username, 32), id].filter(Boolean).join(" · ");
}

function pageOf(p, items, page, action) {
  const pages = Math.max(1, Math.ceil(items.length / PAGE));
  const index = Math.min(/^\d+$/.test(page) ? Number(page) : 0, pages - 1);
  const nav = [];
  if (index > 0) nav.push(p.btn("◀️ Назад", `${action}:${index - 1}`));
  if (index + 1 < pages) nav.push(p.btn("Далее ▶️", `${action}:${index + 1}`));
  return { rows: items.slice(index * PAGE, (index + 1) * PAGE), nav, suffix: pages > 1 ? ` · ${index + 1}/${pages}` : "" };
}

function showClients(p, api, owner, cq, page = 0, query = "") {
  const q = query.replace(/^@/, "").toLowerCase();
  const items = [...clients(p).values()].filter((u) =>
    /^\d+$/.test(q) ? String(u.id) === q : person(u).toLowerCase().includes(q)
  );
  items.sort((a, b) => (b.last?.at || 0) - (a.last?.at || 0) || a.id - b.id);
  const { rows, nav, suffix } = pageOf(p, items, page, "demo:users");
  const lines = [`👥 <b>Пользователи клиентского бота</b> · ${items.length}${q ? "" : suffix}`];
  if (!items.length) lines.push(q ? "Никого не нашёл." : "Пока нет пользователей.");
  if (q && items.length > PAGE) lines.push(`Первые ${PAGE} совпадений. Нажмите «Найти пользователя» и уточните запрос.`);
  const kb = rows.map((u) => {
    const point = p.userVenue(u.id);
    const name = label(u.name || (u.username && "@" + u.username) || "Клиент", 18);
    return [p.btn(`${name} · ${u.id} · ${point ? label(p.venueName(point), 22) : "—"}`, `demo:user:${u.id}`)];
  });
  if (nav.length && !q) kb.push(nav);
  if (p.sharedConsole) kb.push([p.btn("🔎 Найти пользователя", "demo:find")]);
  if (q) kb.push(back(p));
  kb.push([p.btn("◀️ Заведения", "list")]);
  return p.ownerShow(api, owner, lines.join("\n"), kb, cq);
}

function messageLine(m) {
  if (!m) return "В истории только запуск бота.";
  const { date, minutes } = nowParts("Europe/Moscow", m.at);
  const author = { client: "клиент", admin: "мастер", bot: "бот" }[m.role] || "сообщение";
  let detail = m.reaction ? "реакция" : m.media ? "вложение" : m.notice ? "уведомление" : "";
  // Ссылки, контакты и коды в карточку не дублируем. Полная история доступна отдельно.
  if (!detail && m.text && !/[@:/_]|\p{L}\.\p{L}|(?:\d[ ()+-]*){7}|[\w-]{25,}/u.test(m.text)) {
    detail = `«${esc(label(m.text, 100))}»`;
  }
  return `${date} в ${fmtTime(minutes)} МСК · ${author}${detail ? " · " + detail : ""}`;
}

function dialogStatus(app, c) {
  if (c.session?.closed) return "завершён";
  if (c.status === "waiting") return "вопрос ждёт мастера, на остальное отвечает бот";
  if (c.status === "admin") {
    const master = app.state.admins[c.handledBy];
    return "ведёт мастер" + (c.handledBy ? " · " + esc(label(master?.name || c.handledBy)) : "");
  }
  return c.status === "bot" ? "ведёт бот" : "статус неизвестен";
}

function showClient(p, api, cq, user, notice = "") {
  const { id } = user;
  const vid = p.userVenue(id);
  const app = p.apps.get(vid);
  const c = p.isShared(app) && app.convByKey(`d:${id}`);
  const lines = [`👤 <b>${esc(person(user))}</b>`, "", `💬 Клиентская точка — ${esc(route(p, id))}`];
  const kb = [];
  if (directId(c) === id) {
    lines.push(`Прямой диалог — ${dialogStatus(app, c)}`, messageLine(latestMessage(c)));
    kb.push([{ text: "📜 Открыть переписку", callback_data: `${vid}|c:open:${c.id}` }]);
  } else if (p.isShared(app)) {
    lines.push("В этой точке нет прямой переписки.");
  }

  const panel = p.panelVenue(id);
  if (user.vid && user.vid !== vid) {
    lines.push("", `Последнее сообщение — ${esc(venueLabel(p, user.vid))}`, messageLine(user.last));
  }
  const adminOf = [...p.apps.values()].filter((a) => a.role(id) === "admin")
    .map((a) => venueLabel(p, a.venueId) + (p.isShared(a) ? "" : " (свой бот)"));
  const role = p.isOwner(id) ? "владелец платформы" : adminOf.length ? "администратор · " + esc(truncate(adminOf.join(", "), 400)) : "нет доступа";
  lines.push("", `🛠 Панель — ${role}`);
  if (panel) {
    const current = p.state.users[id]?.admin === panel.venueId;
    lines.push(`${current ? "Точка панели" : "Панель без явного выбора откроется здесь"} — ${esc(venueLabel(p, panel.venueId))}`);
  }
  const business = [];
  for (const a of p.sharedApps()) {
    for (const bc of Object.values(a.state.businessConnections)) {
      if (Number(bc.userId) !== id) continue;
      let state;
      if (!bc.enabled) state = "отключён";
      else if (!bc.allowed || !a.role(id)) state = "ожидает приглашения";
      else if (p.state.business[bc.id] !== a.venueId) state = "проверьте подключение";
      else state = bc.rights?.can_reply ? "может отвечать" : "нет права ответа";
      business.push(`${venueLabel(p, a.venueId)} (${state})`);
    }
  }
  lines.push(`Telegram Business — ${esc(truncate(business.join(", ") || "не подключён", 300))}`);
  if (p.sharedConsole) kb.push([p.btn("🔄 Сменить точку клиента", `demo:pick:${id}`)]);
  else lines.push("Для независимой смены точки подключите отдельного бота панели.");
  if (notice) lines.push("", notice);
  kb.push([p.btn("↻ Обновить", `demo:user:${id}`), ...back(p)]);
  return p.ownerShow(api, cq.from.id, lines.join("\n"), kb, cq);
}

function canSelect(p, vid) {
  const app = p.apps.get(vid);
  return p.state.venues[vid]?.bot?.mode === "shared" && p.isShared(app) && !app.store.closed;
}

function pickVenue(p, api, cq, user, page) {
  const choices = p.venueList().filter((v) => !v.slugPending && canSelect(p, v.id));
  const { rows, nav, suffix } = pageOf(p, choices, page, `demo:pick:${user.id}`);
  const current = p.userVenue(user.id);
  const kb = rows.map(({ id }) => [
    p.btn((id === current ? "✓ " : "") + venueLabel(p, id), `demo:move:${user.id}:${id}`),
  ]);
  if (nav.length) kb.push(nav);
  kb.push([p.btn("Отмена", `demo:user:${user.id}`)]);
  const text = [`Выберите точку · ${esc(person(user))}${suffix}`, `Сейчас — ${esc(route(p, user.id))}`];
  if (!rows.length) text.push("У общего бота нет доступных точек.");
  return p.ownerShow(api, cq.from.id, text.join("\n"), kb, cq);
}

function confirm(p, api, cq, action, text, button, cancel, separate = false) {
  const token = randomCode(12);
  p.demoConfirmations.set(cq.from.id, { ...action, token, api, expires: p.now() + CONFIRM_MS });
  return p.ownerShow(api, cq.from.id, text, [
    [p.btn(button, `demo:confirm:${token}`)],
    [p.btn("Отмена", cancel)],
  ], separate ? null : cq);
}

function moveSnapshot(p, id, vid) {
  const user = p.state.users[id];
  return JSON.stringify([user?.venue, user?.at, route(p, id), p.userVenue(id), venueLabel(p, vid)]);
}

// От проверки до смены состояния нет await. Владелец и бот проверены заново,
// номер пользователя и точка для подтверждения берутся только с сервера.
async function applyConfirmation(p, api, cq, token, answer) {
  const owner = cq.from.id;
  const action = p.demoConfirmations.get(owner);
  const stale = () => answer("Подтверждение устарело. Откройте карточку заново.", true);
  if (!action || action.token !== token) return stale();
  p.demoConfirmations.delete(owner);
  const { vid, id, snapshot } = action;
  if (api !== action.api || p.now() >= action.expires || !canSelect(p, vid)) return stale();
  if (action.kind === "move") {
    const user = clients(p).get(id);
    if (!user || p.state.venues[vid].slugPending || snapshot !== moveSnapshot(p, id, vid)) return stale();
    const previous = p.state.users[id] && { ...p.state.users[id] };
    p.enter(id, vid);
    try {
      p.store.flush();
    } catch (e) {
      if (previous) p.state.users[id] = previous;
      else delete p.state.users[id];
      p.log.error("Сохранить выбор точки не удалось", vid, e.code);
      return answer("Не удалось сохранить выбор. Точка не изменилась.", true);
    }
    await answer("Клиентская точка выбрана");
    return showClient(p, api, cq, user, "✅ Следующее обычное сообщение пойдёт в выбранную точку. Права не изменились.");
  }
  if (action.kind === "reset") {
    const error = resetDemo(p, owner, vid, snapshot);
    if (error) return answer(error, true);
    await answer("Своё демо сброшено");
    if (!canSelect(p, vid)) return;
    return p.ownerShow(api, owner, `✅ Ваш разговор и записи в «${esc(venueLabel(p, vid))}» удалены. Историю на телефоне можно очистить в Telegram.`,
      [...demoButtons(p, p.state.venues[vid]), [p.btn("◀️ Заведение", `v:${vid}`)]], cq);
  }
  return stale();
}

async function onDemoCallback(p, api, cq, data, answer) {
  const owner = cq.from.id;
  if (!/^demo:(?:users(?::\d+)?|find|(?:share|reset):v\d+|user:\d+|pick:\d+(?::\d+)?|move:\d+:v\d+|confirm:[\w-]+)$/.test(data)) {
    return answer("Некорректная кнопка");
  }
  const [, act, arg, value] = data.split(":");
  if (act === "users") {
    await answer();
    return showClients(p, api, owner, cq, arg);
  }
  if (act === "share") {
    const rec = p.state.venues[arg];
    if (!rec || !p.apps.has(arg)) return answer("Заведение недоступно");
    const name = p.apps.get(arg).shop.name;
    if (rec.slugPending || !name || /:\/\/|https?:|@|[\p{L}\d]\.\p{L}{2,}|adm_|own_|(?:\d[ ()+-]*){10}/iu.test(name)) {
      return answer("Сначала проверьте название точки. Укажите его без ссылок, контактов и кодов.", true);
    }
    try {
      await shareDemo(p, api, owner, rec);
      return answer("Перешлите сообщение с клиентской ссылкой");
    } catch {
      return answer("Не удалось отправить демо. Попробуйте ещё раз.", true);
    }
  }
  if (!p.sharedConsole && act !== "user") return answer("Сначала подключите отдельного бота панели.", true);
  if (act === "confirm") return applyConfirmation(p, api, cq, arg, answer);
  if (act === "find") {
    p.setMode(owner, "find-client");
    await answer();
    return p.ownerShow(api, owner, "Пришлите имя, @username или Telegram ID пользователя.", [back(p)], cq);
  }
  if (act === "reset") {
    if (!canSelect(p, arg)) return answer("Точка недоступна в общем боте.", true);
    const { error, text, parts, snapshot } = previewReset(p, owner, arg);
    if (error) return answer(error, true);
    await answer();
    try {
      for (const part of parts) await p.sendHtml(api, owner, part);
    } catch {
      return api.sendMessage(owner, "Не удалось показать все записи. Сброс отменён.");
    }
    if (!p.isOwner(owner) || api !== p.sharedConsole || !canSelect(p, arg)) return;
    return confirm(p, api, cq, { kind: "reset", vid: arg, snapshot }, text, "Сбросить моё демо", `v:${arg}`, parts.length > 0);
  }

  const user = clients(p).get(Number(arg));
  if (!user) return answer("Пользователь не найден");
  const id = user.id;
  if (act === "move") {
    if (!canSelect(p, value) || p.state.venues[value].slugPending) return answer("Точка недоступна в общем боте.", true);
    if (p.state.users[id]?.venue === value) return answer("Эта точка уже выбрана");
    const text = [
      `Сменить точку клиента <b>${esc(person(user))}</b>?`,
      `Сейчас — ${esc(route(p, id))}`,
      `После подтверждения — ${esc(venueLabel(p, value))} (явный выбор)`,
      "",
      "Уведомление не придёт. Права, диалоги и панель сохранятся. Клиент сможет сменить точку по ссылке или ответом на старое сообщение.",
    ].join("\n");
    const result = confirm(p, api, cq, { kind: "move", id, vid: value, snapshot: moveSnapshot(p, id, value) }, text, "Подтвердить выбор", `demo:user:${id}`);
    await answer();
    return result;
  }
  await answer();
  if (act === "user") return showClient(p, api, cq, user);
  if (act === "pick") return pickVenue(p, api, cq, user, value);
}

module.exports = { demoButtons, onDemoCallback, showClients };
