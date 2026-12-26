const test = require("node:test");
const assert = require("node:assert/strict");
const { loadConfig } = require("../bot/config");
const { App } = require("../bot/app");
const { runTool } = require("../bot/assistant");
const { normalizeShop } = require("../bot/shop");
const { defaultState } = require("../bot/store");

// Синтетический диалог, локальное расписание и неизменный запасной ответ.
// Проверяем извлечение и применение выбора до вызова модели.
function fixture(venueId = "studio") {
  let now = Date.parse("2027-01-01T10:00:00+03:00");
  const state = defaultState();
  const day = ["10:00", "18:00"];
  state.shop = normalizeShop({
    name: "Студия", demoBusy: false, timezone: "Europe/Moscow", slotMinutes: 30,
    staff: ["Ира", "Анна"], hours: { fri: day, sat: day, sun: day, mon: day, tue: day },
    services: [
      { name: "Массаж", slots: 2 },
      { name: "Массаж + уход", slots: 3 },
      { name: "Стрижка + борода", slots: 4 },
    ],
  });
  const sent = [], calls = [];
  const app = new App({
    cfg: { ...loadConfig({}), typing: { maxMs: 0 } },
    store: { state, save() {} }, venueId, now: () => now,
    api: { async sendMessage(id, text) { return { message_id: sent.push(text) }; } },
    llm: { async create(req) {
      calls.push(req);
      const reply = { confidence: 1, reply: "Какую услугу смотрим?", handoff: false, silent_handoff: false };
      return { content: [{ type: "text", text: JSON.stringify(reply) }] };
    } },
  });
  app.schedule = () => {};
  const transport = { kind: "direct", chatId: 7 };
  const conv = app.getConv(transport);
  const tool = (name, data) => runTool(name, data, { state, shop: state.shop, conv, now });
  const send = text => app.onClientMessage({ text }, transport);
  const say = async text => {
    await send(text);
    const n = sent.length;
    await app.processConv(conv.id);
    assert.equal(sent.length, n + 1);
    return sent.at(-1);
  };
  const search = async (text = "Массаж и уход", service_id = "s2", extra = {}) => {
    await send(text);
    const result = tool("get_free_slots", { service_id, date_from: "2027-01-05", days: 1, ...extra });
    app.pushMessage(conv, { text: "Когда удобно?", role: "bot" });
    return result;
  };
  function discuss(n = 16) {
    for (let i = 0; i < n; i++) {
      app.pushMessage(conv, { text: "Где вход?", role: "client" });
      app.pushMessage(conv, { text: "Со двора.", role: "bot" });
    }
  }
  return { app, state, conv, calls, search, discuss, say, send, tool, advance(h) { now += h * 3600000; } };
}

test("контекст: после 32 реплик и ночи подтверждаем услугу и день, не обещая окно для короткого варианта", async () => {
  const f = fixture();
  await f.search();
  f.discuss();
  f.advance(24);
  const answer = await f.say("На 5 число");
  assert.match(answer, /Массаж \+ уход.*5 число.*\?/u);
  assert.doesNotMatch(answer, /\d+:\d+|записаны/iu);
  assert.equal(f.calls.length, 0);
  assert.equal(f.state.bookings.length, 0);
  await f.say("Да");
  assert.equal(f.calls.length, 1);
  assert.equal(f.state.bookings.length, 0);
});

test("контекст: двусоставная услуга сохраняется и после вытеснения исходной реплики из хранилища", async () => {
  const f = fixture();
  await f.search("Хочу голову и бороду", "s3");
  f.discuss(55);
  const answer = await f.say("Тогда на завтра");
  assert.match(answer, /Стрижка \+ борода.*завтра.*\?/u);
  assert.equal(f.calls.length, 0);
});

test("контекст: запрос другого дня использует последнюю явно выбранную услугу", async () => {
  const f = fixture();
  await f.search();
  await f.search("Хочу только массаж", "s1");
  f.discuss();
  const answer = await f.say("А на 4 января?");
  assert.match(answer, /Массаж.*4 января.*\?/u);
  assert.doesNotMatch(answer, /уход/iu);
});

test("контекст: после однозначного локального предложения и смены дня спрашиваем об услуге, не о согласии", async () => {
  const f = fixture();
  await f.say("На завтра массаж в 13-00");
  f.discuss();
  f.advance(20);
  const answer = await f.say("Послезавтра");
  assert.match(answer, /Массаж.*послезавтра.*\?/u);
  assert.doesNotMatch(answer, /записать|\d+:\d+/iu);
});

test("контекст: запоминаем только запрошенные параметры, без текста, контактов и найденных окон", async () => {
  const f = fixture();
  await f.search("Массаж и уход 5 января на 12:30, мастер Анна. Код EXTRA.", "s2", { staff_id: "m2" });
  const { serviceId, date, time, staffId } = f.conv.selection || {};
  assert.deepEqual({ serviceId, date, time, staffId }, { serviceId: "s2", date: "2027-01-05", time: "12:30", staffId: "m2" });
  assert.doesNotMatch(JSON.stringify(f.conv.selection), /EXTRA|staff:|times|phone|Анна/u);
  await f.search("Массаж", "s1", { staff_id: "m2" });
  assert.equal(f.conv.selection.serviceId, "s1");
  for (const key of ["staffId", "date", "time"]) assert.equal(f.conv.selection[key], undefined);
});

test("контекст: завершение диалога, начало заново, отказ, протухание и смена каталога сбрасывают подбор", async () => {
  for (const reason of ["закрыт", "Давайте начнём заново", "Передумала", "старый", "обновлён"]) {
    const f = fixture();
    await f.search();
    if (reason === "закрыт") f.conv.session.closed = true;
    else if (reason === "старый") f.advance(48);
    else if (reason === "обновлён") f.state.shop.updatedAt++;
    else await f.say(reason);
    f.discuss();
    const answer = await f.say("На 5 число");
    assert.doesNotMatch(answer, /уход/iu, reason);
    assert.equal(f.conv.selection, undefined, reason);
  }
});

test("контекст: успешная запись завершает подбор, ошибка записи сохраняет запрос", async () => {
  const f = fixture();
  await f.search();
  const create = time => f.tool("create_booking", { service_id: "s2", date: "2027-01-05", time, staff_id: "m1" });
  assert.equal(create("21:00").isError, true);
  assert.equal(f.conv.selection?.serviceId, "s2");
  assert.equal(JSON.parse(create("13:00").content).ok, true);
  assert.equal(f.conv.selection, undefined);
  f.discuss();
  assert.doesNotMatch(await f.say("На 5 число"), /уход/iu);
  assert.equal(f.state.bookings.length, 1);
});

test("контекст: не сохраняем догадку инструмента, неуспешный поиск и неоднозначный выбор", async () => {
  for (const [text, id] of [["Свободные часы?", "s2"], ["Массаж и уход", "s1"], ["Массаж или стрижка?", "s1"], ["Массаж", "unknown"]]) {
    const f = fixture();
    await f.search(text, id);
    f.discuss();
    assert.doesNotMatch(await f.say("На 5 число"), /массаж/iu);
    assert.equal(f.conv.selection, undefined);
  }
});

test("контекст: выбранная услуга не переходит в другую точку для того же чата", async () => {
  const a = fixture(), b = fixture("another");
  await a.search();
  a.discuss();
  b.discuss();
  assert.doesNotMatch(await b.say("На 5 число"), /уход/iu);
  assert.equal(b.calls.length, 1);
  assert.match(await a.say("На 5 число"), /Массаж \+ уход/u);
});

test("контекст: не перехватываем другие темы, короткий диалог и новый явный запрос", async () => {
  const f = fixture();
  await f.search();
  await f.say("На 5 число");
  assert.equal(f.calls.length, 1);
  f.discuss();
  for (const text of ["Сколько стоит?", "На 5 число где парковаться?", "Хочу массаж на 5 число"]) {
    assert.doesNotMatch(await f.say(text), /уход/iu);
  }
  assert.equal(f.calls.length, 4);
  assert.equal(f.conv.selection, undefined);
});

test("контекст: мастер и время в отдельных репликах, произвольный мастер инструмента не считается выбранным", async () => {
  const f = fixture();
  await f.send("Массаж и уход к Анне");
  await f.search("На 5 января в 12:30", "s2", { staff_id: "m2" });
  assert.equal(f.conv.selection?.staffId, "m2");
  assert.equal(f.conv.selection.date, "2027-01-05");
  assert.equal(f.conv.selection.time, "12:30");
  const other = fixture();
  await other.search("Меня зовут Анна. Массаж и уход", "s2", { staff_id: "m2" });
  assert.equal(other.conv.selection?.staffId, undefined);
});

test("контекст: новый поиск с выбором мастера не теряет ранее названные дату и время", async () => {
  const f = fixture();
  await f.search("Массаж и уход на 5 января к 11:30", "s2");
  await f.search("Лучше к Анне", "s2", { staff_id: "m2" });
  assert.equal(f.conv.selection?.staffId, "m2");
  assert.equal(f.conv.selection.date, "2027-01-05");
  assert.equal(f.conv.selection.time, "11:30");
});

test("контекст: после явного отказа от подбора нет повторного предложения этой услуги", async () => {
  const f = fixture();
  await f.search();
  await f.say("Спасибо, записываться не буду");
  f.discuss();
  assert.doesNotMatch(await f.say("На завтра"), /уход/iu);
  assert.equal(f.conv.selection, undefined);
});
