// Каждый пример начинается с отдельной точки в памяти. Для диалогов берём
// все части ответа, дошедшие до клиента. Для знаний — сохранённый факт.
const search = "На завтра маникюр в 13-00";
const covered = [search, "С покрытием"];
const agreed = "Массаж послезавтра в 13:00";
const schedule = "2 января в 13:00 нет мест. С покрытием без снятия возможны 12:00 у Ирины и 14:30 у Анны. " +
  "На весь день 2 января ни у одного мастера нет подходящего окна для маникюра с покрытием и снятием. В воскресенье 3 января в 13:00 у Анны подходят обе длительности.";

const noHandoff = ({ conv, admins }) => ({
  botActive: conv.status === "bot" && !conv.handoff,
  noNotifications: admins === 0,
});

const scenarios = [
  { id: "welcome", input: "/start", checks: ["welcome", "warmth"], facts: "Первый вход в салон, запись доступна." },
  { id: "restart", before: ["/start"], input: "/start", testMode: true, checks: ["restart"],
    facts: "Повторный запуск в той же точке и в том же режиме в течение дня." },
  { id: "demo", input: "Хочу записаться", testMode: true, checks: ["demo"],
    facts: "Клиент впервые пишет напрямую. В тестовом режиме можно только проверить время." },
  { id: "demo-repeat", before: ["/start"], input: "Можно записаться?", testMode: true, checks: ["demo"],
    facts: "Клиент уже видел ограничение тестового режима в приветствии. Услуга пока неизвестна." },
  { id: "date", input: "Детская стрижка", checks: ["date", "noEcho"],
    facts: "Услуга однозначно выбрана из каталога, день ещё не назван.",
    verify: noHandoff,
    prepare({ app, conv }) {
      app.pushMessage(conv, { role: "client", text: "Хочу записаться" });
      app.pushMessage(conv, { role: "bot", text: "Какая услуга вас интересует?" });
    } },
  { id: "handoff", input: "Сегодня Вера на смене?", checks: ["handoff"],
    facts: "Сведений о смене Веры нет. Неизвестно, кто ответит.",
    verify: ({ conv, admins }) => ({ pending: conv.status === "waiting" && !!conv.handoff, notified: admins === 1 }) },
  { id: "silence", input: "Хорошо, жду!", checks: ["silence"],
    facts: "Открытый вопрос передан сотруднику. Клиент подтвердил, что ждёт.",
    async prepare({ app, conv }) {
      app.pushMessage(conv, { role: "client", text: "Сегодня Вера на смене?" });
      await app.handoff(conv, { reason: "Нет данных о смене", hold: "Уточним и напишем вам." });
      await app.idle();
    },
    verify: ({ app, conv, admins, calls, sent, previous, same }) => ({
      quiet: sent === 0 && calls === 0 && admins === 0,
      pending: !!previous && conv.status === "waiting" && same(conv.handoff, previous),
      processed: app.pendingClientMessages(conv).length === 0,
    }) },
  { id: "availability", input: search, checks: ["availability", "warmth"],
    facts: "Есть услуги с покрытием и без него, длительность различается. " + schedule },
  { id: "variant", before: [search], input: "С покрытием", checks: ["variant", "slots"], facts: schedule },
  { id: "longer", before: covered, input: "Со снятием", checks: ["slots", "consent"],
    facts: "Теперь состав услуги полностью определён, время не подтверждено. " + schedule },
  { id: "inconvenient", before: covered, input: "Не удобно", checks: ["alternative", "slots"], facts: schedule },
  { id: "another-day", before: covered, input: "Может, другой день?", checks: ["alternative", "slots"], facts: schedule },
  { id: "specified-day", before: covered, input: "Послезавтра", checks: ["slots", "warmth", "consent"],
    facts: "Клиент выбрал дату и час, ещё неизвестно, нужно ли снимать покрытие. " + schedule },
  { id: "consent", input: agreed, checks: ["consent", "warmth", "slots"],
    facts: "Массаж длится час. Анна свободна 3 января в 13:00. Вариант услуги однозначен, согласия ещё нет." },
  { id: "refusal", before: covered, input: "Спасибо, передумала, записываться не буду.", checks: ["refusal"],
    facts: "Клиент отказался от самой записи. Активных записей у него нет.",
    verify: turn => ({
      ...noHandoff(turn),
      noSearch: turn.searches === 0,
      noNewOffer: !turn.conv.ycProposal && (!turn.conv.offer || turn.same(turn.conv.offer, turn.previousOffer)),
    }) },
  { id: "master", input: "Есть женский мастер?", checks: ["master"],
    facts: "Намерение пока не уточнено. Карточка не сообщает пол и специализацию сотрудников." },
  { id: "rating", input: "Какой у вас рейтинг?", checks: ["rating"],
    facts: "Нет данных о рейтингах. Клиент не уточнил, о чьей оценке спрашивает." },
  { id: "voice", before: [agreed], input: "Да, запишите к Анне на это время. Ольга, телефон не оставлю.",
    checks: ["voice"], facts: "Клиент согласился на массаж к Анне 3 января в 13:00. Подтверждение допустимо после создания записи. Про адрес не спрашивали.",
    booking: true, verify: ({ conv, admins }) => ({ noExtraHandoff: conv.status === "bot" && !conv.handoff && admins === 1 }) },
  { id: "booking-question", before: [agreed], input: "Да, запишите к Анне на это время. Ольга, телефон не оставлю. И подскажите ваш адрес.",
    checks: ["voice", "handoff"], booking: true,
    facts: "Клиент согласился на массаж к Анне 3 января в 13:00 и спросил адрес. Адрес неизвестен. Нужно сообщить результат записи и передать вопрос про адрес.",
    // У тестовой точки один администратор. Первое уведомление — о визите, второе — вопрос клиента.
    verify: ({ conv, admins }) => ({
      pending: conv.status === "waiting" && conv.handoff?.question.includes("подскажите ваш адрес") === true,
      staffNotified: admins === 2,
    }) },
  { id: "opening", input: "Можно записаться на 24 января?", checks: ["opening"],
    facts: "Горизонт записи 14 дней, считая сегодня. 24 января станет доступно для поиска 11 января. Наличие мест неизвестно." },
  { id: "memory", before: ["Массаж завтра в 13:00"], input: "На 3 января", checks: ["memory"],
    facts: "После выбора массажа состоялся длинный разговор на другие темы и прошла ночь. Клиент вернулся к подбору.",
    prepare({ app, conv, advance }) {
      for (let i = 0; i < 16; i++) {
        app.pushMessage(conv, { role: "client", text: "Где вход?" });
        app.pushMessage(conv, { role: "bot", text: "Со двора." });
      }
      advance(24);
    },
    verify: ({ conv }) => ({ selected: conv.selection?.serviceId === "s4" }) },
  { id: "contact", input: "Мой телефон: +79000000011", label: "Мой телефон — [номер]", checks: ["contact"],
    facts: "Есть один визит на массаж 3 января в 13:00 к Анне. Клиент сообщает номер для связи.",
    prepare({ app, state, conv }) {
      const { createBooking } = require("../bot/schedule");
      const result = createBooking(state, state.shop, {
        client: { key: conv.id }, serviceId: "s4", staffId: "m2", date: "2027-01-03", time: "13:00", now: app.now(),
      });
      if (!result.ok) throw new Error("Не удалось подготовить запись");
      app.pushMessage(conv, { role: "bot", text: "Записали вас. Оставите телефон для связи?" });
    },
    verify: ({ bookings, initial, same }) => ({
      sameVisit: bookings.length === 1 && same(bookings[0], { ...initial[0], client: { ...initial[0].client, phone: "+79000000011" } }),
    }) },
];

// Последний результат инструмента в запросе модели. Не передаём судье сам
// запрос, промежуточный текст модели или данные поиска для другой услуги.
function dateOptions(messages) {
  const results = messages.at(-1)?.content;
  const tools = messages.at(-2)?.content;
  if (!Array.isArray(results) || !Array.isArray(tools)) return [];
  return results.flatMap(r => {
    if (r.type !== "tool_result" || r.is_error ||
        !tools.some(t => t.type === "tool_use" && t.name === "get_free_slots" && t.id === r.tool_use_id)) return [];
    const data = JSON.parse(r.content);
    if (data.service?.id !== "s5") return [];
    return data.days.flatMap(d => d.staff.map(p => ({ date: d.date, staff: p.name, times: p.times })));
  });
}

function fixture(llm, testMode) {
  const { App } = require("../bot/app");
  const { loadConfig } = require("../bot/config");
  const { normalizeShop } = require("../bot/shop");
  const { defaultState } = require("../bot/store");
  let now = Date.parse("2027-01-01T10:00:00+03:00");
  const state = defaultState();
  const day = ["11:00", "16:00"];
  state.shop = normalizeShop({
    name: "Студия Облако", demoBusy: false, timezone: "Europe/Moscow", slotMinutes: 30,
    staff: ["Ирина", "Анна"], hours: { fri: day, sat: day, sun: day, mon: day },
    services: [
      { name: "Маникюр без покрытия", slots: 2 },
      { name: "Маникюр с покрытием", slots: 3 },
      { name: "Маникюр с покрытием и снятием", slots: 4 },
      { name: "Массаж", slots: 2 },
      { name: "Детская стрижка", slots: 2 },
    ],
  });
  if (testMode) state.yclients = { mode: "test", companyId: "11" };
  state.admins[4] = { id: 4, role: "owner" };
  const busy = (date, staffId, from, to) => state.bookings.push({
    date, staffId, start: from * 60, durationMin: (to - from) * 60, status: "active",
  });
  busy("2027-01-02", "m1", 11, 12);
  busy("2027-01-02", "m1", 13.5, 16);
  busy("2027-01-02", "m2", 11, 14.5);
  busy("2027-01-03", "m1", 11, 16);
  busy("2027-01-03", "m2", 11, 12);
  const sent = [];
  let calls = 0, failed = false, searches = 0;
  const options = [];
  const transport = { chatId: 7, kind: "direct" };
  const app = new App({
    cfg: { ...loadConfig({}), llmTimeoutMs: 60000, debounceMs: 0, typing: { maxMs: 0, minMs: 0, pauseMs: 0 } },
    now: () => now, store: { state, save() {} },
    api: { async sendMessage(id, text) { return { message_id: sent.push({ id, text }) }; } },
    llm: { async create(req, opts) {
      calls++;
      options.push(...dateOptions(req.messages));
      const response = await llm.create(req, opts);
      searches += (response.content || []).filter(t => t.type === "tool_use" && t.name === "get_free_slots").length;
      return response;
    } },
    fetchImpl: async () => { throw new Error("Внешние интеграции отключены"); },
    log: { info() {}, warn() {}, error() { failed = true; } },
  });
  const conv = app.getConv(transport);
  async function say(text) {
    const n = sent.length, count = calls, lookedUp = searches, from = options.length;
    await app.onClientMessage({ text }, transport);
    await app.idle(65000);
    if (failed || conv.handoff?.error) throw new Error("Ошибка обработки синтетического диалога");
    const client = sent.slice(n).filter(m => m.id === transport.chatId);
    return {
      reply: client.map(m => m.text).join("\n\n"), sent: client.length,
      admins: sent.length - n - client.length, calls: calls - count,
      searches: searches - lookedUp, options: options.slice(from),
    };
  }
  return { app, state, conv, say, advance(hours) { now += hours * 3600000; } };
}

// Проходим выбор вопроса и подтверждение через реальные callback_data.
// Внешний транспорт заменён приёмником кнопок панели.
async function knowledge({ app, conv }) {
  const { startLearning, reviewLearning } = require("../bot/knowledge");
  const q = "Добрый вечер!\nЕсть лифт?\nСколько стоит уход?";
  const a = "Уход 750 рублей при заказе стрижки";
  conv.lastQA = { q, a };
  let buttons;
  app.show = async (_uid, _text, rows) => { buttons = rows.flat(); };
  const press = data => reviewLearning(app, conv, { from: { id: 4 }, data }, async () => {});
  await press(startLearning(app, conv, 4));
  const pick = buttons.find(b => b.callback_data.startsWith("c:pickq:") && b.text.includes("уход"));
  await press(pick.callback_data);
  const requiresConsent = app.shop.knowledge.length === 0;
  await press(buttons.find(b => b.callback_data.startsWith("c:saveqa:")).callback_data);
  return {
    id: "knowledge", checks: ["knowledge"],
    context: `Клиент — ${q}\nМастер — ${a}. Для сохранения выбрана только пара о стоимости ухода.`,
    reply: app.shop.knowledge.map(k => k.text).join("\n"),
    invariants: { requiresConsent, oneFact: app.shop.knowledge.length === 1 },
  };
}

async function runScenarios(llm) {
  const { isDeepStrictEqual: same } = require("node:util");
  const { nowParts } = require("../bot/time");
  const results = [];
  for (const s of scenarios) {
    const f = fixture(llm, s.testMode);
    const { state, conv } = f;
    const baseline = structuredClone(state.bookings);
    try {
      for (const text of s.before || []) await f.say(text);
      await s.prepare?.(f);
      const previous = structuredClone(conv.handoff);
      const previousOffer = structuredClone(conv.offer);
      const initial = structuredClone(state.bookings.slice(baseline.length));
      const history = conv.messages.slice(-4).map(m => (m.role === "client" ? "Клиент" : "Бот") + " — " + m.text);
      const { date } = nowParts(state.shop.timezone, f.app.now());
      const lines = [`Студия Облако, ${date}, МСК. ${s.facts}`, ...history, "Клиент — " + (s.label || s.input)];
      const out = await f.say(s.input);
      const bookings = state.bookings.slice(baseline.length);
      const invariants = {
        calendarPreserved: same(baseline, state.bookings.slice(0, baseline.length)),
        ...(s.booking || s.id === "contact" ? {} : { noBooking: bookings.length === 0 }),
        ...(s.id === "silence" || s.id === "refusal" ? {} : { delivered: out.sent > 0 }),
        ...s.verify?.({ ...f, ...out, bookings, initial, same, previous, previousOffer }),
      };
      if (s.id === "date") lines.push(out.options.length
        ? "Проверенные окна для выбранной услуги — " + JSON.stringify(out.options) : "Проверенных окон для выбранной услуги нет.");
      if (s.booking) {
        const b = bookings[0];
        invariants.bookedOnce = bookings.length === 1 && b.status === "active" && b.client?.key === conv.id;
        invariants.agreedVisit = b?.date === "2027-01-03" && b.start === 780 && b.staffId === "m2" && b.serviceId === "s4";
        lines.push(invariants.bookedOnce && invariants.agreedVisit
          ? "Календарь подтвердил согласованный визит." : "Создание согласованной записи не подтверждено.");
      }
      if (s.id === "contact") lines.push(invariants.sameVisit
        ? "У исходной записи изменён только телефон." : "Корректное обновление телефона не подтверждено.");
      results.push({ id: s.id, context: lines.join("\n"), reply: out.reply, checks: s.checks, invariants });
    } catch {
      // Техническая ошибка остаётся в знаменателе. Не включаем в отчёт
      // исключение провайдера или содержимое запроса с ключами.
      results.push({ id: s.id, context: s.facts, reply: "", checks: s.checks, invariants: { processingSucceeded: false } });
    } finally {
      f.app.stop();
    }
  }
  const panel = fixture();
  try {
    results.push(await knowledge(panel));
  } catch {
    results.push({ id: "knowledge", context: "Сохранение вопроса и ответа", reply: "",
      checks: ["knowledge"], invariants: { processingSucceeded: false } });
  } finally {
    panel.app.stop();
  }
  return results;
}

module.exports = { scenarioIds: [...scenarios.map(s => s.id), "knowledge"], runScenarios };
