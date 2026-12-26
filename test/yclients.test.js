const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { FakeTelegram, final, toolUse, tmpDir } = require("./fakes");
const { loadConfig } = require("../bot/config");
const { Platform } = require("../bot/platform");
const { execute } = require("../bot/control");
const { cancelBooking } = require("../bot/schedule");
const { emptyShop } = require("../bot/shop");

const OWNER = 101;
const ADMIN = 202;
const CLIENT = 303;
const token = "partner-test-only";
const appToken = "application-test-only";
const ok = (data, status = 200) => Response.json({ success: true, data }, { status });
const failure = (status, code, message) => Response.json({ success: false, meta: { errors: { code, message } } },
  { status, headers: { "x-request-id": "request-test", "retry-after": "5" } });
const answer = (reply) => final({ reply, confidence: 1, handoff: false, handoff_reason: "" });
const date = "2026-12-21";
const dateTime = date + "T09:15:00+05:00";
const request = { service_id: "15", staff_id: "27", date, time: "09:15" };
const booking = { ...request, client_name: "Анна", phone: "+7 900 000 12 34", email: "example@example.test", comment: "У окна" };
const contactText = "Запишите меня на 09:15. Анна, +7 900 000 12 34, example@example.test";
const expected = { id: 1, services: [15], staff_id: 27, datetime: dateTime };
const quiet = { info() {}, warn() {}, error() {} };
let tg, mid = 1;
test.before(async () => { tg = await new FakeTelegram().start(); });
test.after(() => tg.close());
const texts = id => tg.sentTo(id).map(m => m.params.text).join("\n");
const lastScreen = id => tg.calls.filter(c => ["editMessageText", "sendMessage"].includes(c.method) && c.params.chat_id === id).at(-1)?.params;

async function setup(t, { dir = tmpDir(), linked = true, live = false, panel = false, application = false } = {}) {
  tg.reset();
  const cfg = {
    ...loadConfig({ OWNER_IDS: String(OWNER), ADMIN_IDS: String(ADMIN), DATA_DIR: dir,
      VENUES_DIR: "off", YCLIENTS_PARTNER_TOKEN: token, YCLIENTS_APP_TOKEN: application ? appToken : "", DEBOUNCE_MS: "1" }),
    telegramToken: "main", adminBotToken: panel ? "admin-panel" : "", telegramApiBase: tg.url,
    typing: { baseMs: 0, perCharMs: 0, minMs: 0, maxMs: 0, pauseMs: 0 },
  };
  const ctx = { dir, calls: [], llm: [], messages: [], now: Date.parse("2026-12-20T08:00:00Z") };
  const llm = {
    async create(params) {
      ctx.messages.push(structuredClone(params));
      return ctx.llm.shift() || answer("Хорошо");
    },
  };
  const fetchImpl = async (url, opts) => {
    assert.equal(opts.headers.Authorization, "Bearer " + (url.includes("/v1/record/") ? appToken : token));
    assert.equal(opts.redirect, "error");
    assert.ok(url.startsWith("https://partner-api.yclients.ru/api/v1/"));
    const path = url.split("/api/v1/")[1];
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    ctx.calls.push({ path, body, method: opts.method });
    const override = await ctx.respond?.(path, body, opts);
    if (override) return override;
    if (path.startsWith("book_services/")) return ok({ services: [
      { id: 15, title: "Точная стрижка", active: 1, price_min: 1250, price_max: 1500 },
      { id: 16, title: "Недоступная", active: 0 },
    ] });
    if (path.startsWith("book_staff/")) return ok([{ id: "27", name: "Максим", bookable: true }, { id: 33, name: "Пётр", bookable: false }]);
    if (path.startsWith("book_times/")) return ok(path.includes(date) ? [{ datetime: dateTime, time: "09:15", seance_length: 2700 }] : []);
    if (path.startsWith("book_check/")) return new Response(null, { status: 201 });
    if (path.startsWith("book_record/")) return ok([{ record_id: 12345, record_hash: "sensitive-hash" }], 201);
    throw new Error("Неожиданный запрос " + path);
  };
  const p = new Platform({ cfg, llm, log: quiet, fetchImpl, now: () => ctx.now });
  p.yclients.intervalMs = 0;
  await p.init();
  t.after(() => p.stop());
  const app = p.apps.get("v1");
  if (linked) await p.setYclients("v1", "555");
  if (live) await p.setYclients("v1", "live");
  ctx.calls.length = 0;
  const say = async (text, id = CLIENT, source = "main") => {
    await p.handleShared({ update_id: ++mid, message: { message_id: mid, chat: { id, type: "private" },
      from: { id, first_name: "Анна" }, text } }, source);
    await p.idle();
  };
  const press = async (data, id = OWNER, source = "main") => {
    await p.handleShared({ update_id: ++mid, callback_query: { id: String(mid), from: { id }, data,
      message: { message_id: mid, chat: { id, type: "private" } } } }, source);
    await p.idle();
  };
  return Object.assign(ctx, { p, app, say, press, conv: () => app.convByKey("d:" + CLIENT) });
}

test("только владелец подключает филиал в /venues, подтверждает live и отключает его, настройки изолированы", async t => {
  const { p, app, say, press, calls } = await setup(t, { linked: false, panel: true });
  await p.createVenue({ shop: emptyShop(), slug: "second" });
  await press("P:ycid:v1", ADMIN, "console");
  assert.equal(p.mode(ADMIN), null);
  await press("P:v:v1", OWNER, "console");
  assert.ok(lastScreen(OWNER).reply_markup.inline_keyboard.flat().some(b => b.callback_data === "P:yc:v1"));
  await press("P:ycid:v1", OWNER, "console");
  await say("abc", OWNER, "console");
  assert.equal(calls.length, 0);
  await say("555", OWNER, "console");
  const link = app.state.yclients;
  assert.equal(link.companyId, "555");
  assert.equal(link.mode, "test");
  assert.match(texts(OWNER), /Тестовый/);
  assert.equal(p.apps.get("v2").state.yclients, null);
  await press("P:yclive:v1:" + link.revision, OWNER, "console");
  assert.equal(app.state.yclients.mode, "test");
  const confirm = lastScreen(OWNER).reply_markup.inline_keyboard[0][0].callback_data;
  await press(confirm, ADMIN, "console");
  assert.equal(app.state.yclients.mode, "test");
  await press(confirm, OWNER, "console");
  assert.equal(app.state.yclients.mode, "live");
  await press("P:yctest:v1:" + app.state.yclients.revision, OWNER, "console");
  assert.equal(app.state.yclients.mode, "test");
  await p.setYclients("v1", "666");
  await press(confirm, OWNER, "console");
  assert.equal(app.state.yclients.mode, "test");
  assert.equal(app.state.yclients.companyId, "666");
  const before = app.shop;
  await press("P:ycdisable:v1:" + app.state.yclients.revision, OWNER, "console");
  assert.equal(app.state.yclients, null);
  assert.equal(app.shop, before);
});

test("неверный ID не меняет связь, локальные правки не затирают привязку, CLI требует --yes, режим переживает рестарт", async t => {
  const c = await setup(t);
  c.respond = () => failure(404, 11, "Нет филиала");
  await assert.rejects(c.p.setYclients("v1", "777"), /Нет филиала/);
  assert.equal(c.app.state.yclients.companyId, "555");
  const change = yes => execute(c.p, JSON.stringify({ cmd: "yclients", args: ["v1", "live"], opts: { yes } }), quiet);
  assert.equal((await change(false)).ok, false);
  assert.equal((await change(true)).ok, true);
  c.app.admin(ADMIN).pending = { ...emptyShop(), name: "Новая карточка" };
  await c.app.onSettingsAction(ADMIN, "save");
  c.p.flush();
  assert.ok(!fs.readFileSync(c.app.store.file, "utf8").includes(token));
  const other = await setup(t, { dir: c.dir, linked: false });
  assert.equal(other.app.state.yclients.mode, "live");
  assert.equal(other.app.state.yclients.companyId, "555");
  assert.equal(other.app.shop.name, "Новая карточка");
});

test("цены и мастера через инструменты, передача локального прайса отключена, для общего вопроса сеть не нужна", async t => {
  const c = await setup(t);
  Object.assign(c.app.shop, { demo: false, address: "Ленина, 8", hours: {}, knowledge: [{ text: "Есть парковка." }] });
  c.llm.push(answer("Ленина, 8"));
  await c.say("Какой адрес?");
  assert.deepEqual(c.calls, []);
  const prompt = c.messages[0].system[0].text;
  assert.match(prompt, /Есть парковка/);
  assert.doesNotMatch(prompt, /1 800 ₽|Артём|\[s1\]|слот 30 мин/);
  c.llm.push(toolUse("get_services", { staff_id: null }), toolUse("get_staff", { service_id: "15" }),
    toolUse("get_free_slots", { service_id: "15", staff_id: null, days: 1, date_from: date }), answer("Максим в 09:15"));
  await c.say("Сколько стоит стрижка и у кого завтра есть места?");
  const results = c.messages.at(-1).messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(x => x.type === "tool_result").map(x => x.content) : []);
  assert.match(results[0], /1250–1500 ₽/);
  assert.doesNotMatch(results[0], /Недоступная/);
  assert.match(results[1], /Максим/);
  assert.doesNotMatch(results[1], /Пётр/);
  assert.match(results[2], /09:15/);
  assert.deepEqual(c.calls.map(c => c.path), ["book_services/555", "book_staff/555?service_ids[]=15", "book_times/555/27/" + date + "?service_ids[]=15"]);
  assert.doesNotMatch(JSON.stringify(c.messages), new RegExp(token));
  assert.match(texts(CLIENT), /09:15/);
});

test("панель мастера показывает доступность YCLIENTS по услуге даже без локального графика", async t => {
  const c = await setup(t);
  c.app.state.shop = emptyShop();
  await c.press("m:slots", ADMIN);
  const btn = lastScreen(ADMIN).reply_markup.inline_keyboard[0][0];
  assert.match(btn.text, /Точная стрижка/);
  await c.press(btn.callback_data, ADMIN);
  assert.match(lastScreen(ADMIN).text, /Максим.*09:15/);
});

test("test проверяет актуальный слот без контактов, брони, напоминания и ложного подтверждения", async t => {
  const c = await setup(t);
  c.llm.push(toolUse("create_booking", request), answer("Вы записаны!"));
  await c.say("Хочу в 09:15");
  const posts = c.calls.filter(x => x.method === "POST");
  assert.deepEqual(posts, [{ path: "book_check/555", method: "POST", body: { appointments: [expected] } }]);
  assert.match(texts(CLIENT), /запись не создана/);
  assert.doesNotMatch(texts(CLIENT), /Вы записаны|Записали вас/);
  assert.doesNotMatch(texts(ADMIN), /Новая запись/);
  assert.equal(c.conv().session.booked, false);
  assert.deepEqual(c.app.state.bookings, []);
});

test("live запрашивает подтверждение, заново проверяет слот и один раз сохраняет record_id", async t => {
  const c = await setup(t, { live: true });
  c.llm.push(toolUse("create_booking", booking));
  await c.say(contactText);
  assert.equal(c.calls.filter(x => x.method === "POST").length, 0);
  assert.match(texts(CLIENT), /подтверждения/);
  assert.ok(c.conv().ycProposal);
  await c.say("Да");
  assert.equal(c.calls.filter(x => x.path.startsWith("book_times")).length, 2);
  assert.deepEqual(c.calls.filter(x => x.method === "POST").map(x => x.body),
    [{ fullname: "Анна", phone: "79000001234", email: booking.email, comment: "У окна", appointments: [expected] }]);
  assert.equal(c.app.state.bookings.length, 1);
  const b = c.app.state.bookings[0];
  assert.deepEqual(b.yc, { companyId: "555", recordId: "12345" });
  assert.equal(b.durationMin, 45);
  assert.equal(b.staffName, "Максим");
  assert.equal(c.conv().session.booked, true);
  assert.match(texts(ADMIN), /YCLIENTS №12345/);
  assert.match(texts(CLIENT), /Записали вас/);
  assert.doesNotMatch(JSON.stringify(c.app.state), /sensitive-hash/);
  await c.say("Да");
  assert.equal(c.calls.filter(x => x.method === "POST").length, 1);
  assert.equal(cancelBooking(c.app.state, b.id).ok, false);
  c.llm.push(toolUse("cancel_booking", { booking_id: b.id }));
  await c.say("Отмените запись");
  assert.equal(c.conv().status, "waiting");
  assert.equal(b.status, "active");
});

test("смена режима, истечение подтверждения, отказ и занятый слот исключают отправку book_record", async t => {
  const c = await setup(t, { live: true });
  for (const reason of ["expired", "no", "occupied", "mode"]) {
    c.llm.push(toolUse("create_booking", booking));
    await c.say(contactText);
    assert.ok(c.conv().ycProposal);
    if (reason === "mode") await c.p.setYclients("v1", "test");
    if (reason === "expired") c.now += 16 * 60 * 1000;
    if (reason === "occupied") c.respond = path => path.startsWith("book_times") && ok([]);
    await c.say(reason === "no" ? "Нет" : "Да");
    c.respond = null;
  }
  assert.equal(c.calls.filter(x => x.method === "POST").length, 0);
  assert.equal(c.app.state.bookings.length, 0);
});

test("ошибка сервиса сразу зовёт мастера, владельцу — код и безопасная диагностика, без локальной подмены", async t => {
  const c = await setup(t, { panel: true });
  c.app.admin(ADMIN).notify = false;
  c.respond = () => failure(503, 910, "Сервис недоступен " + token + " client@example.test");
  c.llm.push(toolUse("get_services", {}), answer("Цена с карт"));
  await c.say("А сколько стоит?");
  assert.equal(c.conv().status, "waiting");
  assert.match(texts(ADMIN), /Не удалось получить ответ от YCLIENTS/);
  assert.doesNotMatch(texts(ADMIN), /503|910|request-test/);
  assert.match(texts(OWNER), /book_services\/555.*HTTP 503.*910/);
  assert.match(texts(OWNER), /Сервис недоступен/);
  assert.match(texts(OWNER), /request-test/);
  assert.match(texts(OWNER), /Нужен ответ мастера/);
  assert.match(texts(CLIENT), /Уточним и напишем вам/);
  assert.doesNotMatch(texts(CLIENT), /YCLIENTS|Цена с карт|503/);
  assert.doesNotMatch(JSON.stringify(tg.calls), /partner-test-only|client@example.test/);
  assert.equal(c.messages.length, 1);
  assert.equal(c.app.state.bookings.length, 0);
});

test("потерянный ответ book_record и отсутствие record_id не приводят к повторному POST или локальной записи", async t => {
  for (const mode of ["timeout", "malformed"]) {
    const c = await setup(t, { live: true });
    c.respond = (path) => {
      if (path !== "book_record/555") return;
      if (mode === "malformed") return ok([{}], 201);
      throw new DOMException("timeout", "TimeoutError");
    };
    c.llm.push(toolUse("create_booking", booking));
    await c.say(contactText);
    await c.say("Да");
    assert.equal(c.conv().status, "waiting");
    assert.ok(c.conv().ycAttempt);
    assert.equal(c.app.state.bookings.length, 0);
    assert.doesNotMatch(texts(CLIENT), /Вы записаны|Записали вас/);
    assert.match(texts(OWNER), mode === "timeout" ? /TIMEOUT/ : /INVALID_RESPONSE/);
    assert.match(texts(ADMIN), /Проверьте журнал/);
    await c.say("Да");
    assert.equal(c.calls.filter(x => x.method === "POST").length, 1);
  }
});

test("прайс из заметки не уходит клиенту без запроса, при отсутствии ключа мастер получает диалог", async t => {
  const c = await setup(t);
  c.app.shop.demo = false;
  c.app.shop.knowledge = [{ text: "Цена из карт за стрижку 720 ₽." }];
  c.llm.push(answer("Стрижка 720 ₽."), toolUse("get_services", {}), answer("Стрижка 1250–1500 ₽."));
  await c.say("Сколько стоит стрижка?");
  assert.deepEqual(c.calls.map(c => c.path), ["book_services/555"]);
  assert.doesNotMatch(texts(CLIENT), /720/);
  assert.match(texts(CLIENT), /1250/);
  c.p.yclients.token = "";
  c.llm.push(final({ reply: "Завтра свободно в 12", confidence: 1, yclients_facts: "slots" }),
    toolUse("get_free_slots", { ...request, date_from: date, days: 1 }));
  await c.say("Что есть на завтра?");
  assert.equal(c.conv().status, "waiting");
  assert.doesNotMatch(texts(CLIENT), /свободно в 12/);
  assert.match(texts(OWNER), /NO_TOKEN/);
  assert.equal(c.calls.length, 1);
});

test("ошибка на второй дате не превращается в пустой список и не даёт выдать частичный результат", async t => {
  const c = await setup(t);
  c.respond = path => path.includes("/2026-12-22?") && new Response("bad gateway", { status: 502 });
  c.llm.push(toolUse("get_free_slots", { ...request, date_from: date, days: 2 }), answer("Есть 09:15"));
  await c.say("Что свободно на два дня?");
  assert.equal(c.conv().status, "waiting");
  assert.match(texts(OWNER), /book_times\/555\/27\/2026-12-22.*502.*INVALID_RESPONSE/);
  assert.match(texts(ADMIN), /YCLIENTS/);
  assert.doesNotMatch(texts(CLIENT), /09:15|нет мест/);
  assert.equal(c.messages.length, 1);
});

test("занятый слот при book_check не вызывает ложную тревогу о сбое", async t => {
  const c = await setup(t);
  c.respond = path => path.startsWith("book_check/") && failure(422, 433, "Занято");
  c.llm.push(toolUse("create_booking", request));
  await c.say("Хочу в 09:15");
  assert.match(texts(CLIENT), /время уже недоступно/);
  assert.doesNotMatch(texts(OWNER), /YCLIENTS/);
  assert.doesNotMatch(texts(ADMIN), /YCLIENTS/);
  assert.equal(c.app.state.bookings.length, 0);
});

test("придуманные контакты, изменение цены или длительности исключают реальную бронь", async t => {
  const c = await setup(t, { live: true });
  c.llm.push(toolUse("create_booking", booking), answer("Уточните телефон и email"));
  await c.say("Запишите меня на стрижку");
  assert.ok(!c.conv().ycProposal);
  assert.match(texts(CLIENT), /Уточните телефон/);
  for (const reason of ["price", "duration"]) {
    c.llm.push(toolUse("create_booking", booking));
    await c.say(contactText);
    assert.ok(c.conv().ycProposal);
    c.respond = path => {
      if (reason === "price" && path.includes("staff_id=27")) return ok({ services: [{ id: 15, title: "Точная стрижка", price_min: 1550 }] });
      if (reason === "duration" && path.startsWith("book_times/")) return ok([{ datetime: dateTime, time: "09:15", seance_length: 3600 }]);
    };
    await c.say("Подтверждаю");
    assert.ok(!c.conv().ycProposal);
    assert.match(lastScreen(CLIENT).text, /Условия записи изменились/);
    c.respond = null;
  }
  assert.equal(c.calls.filter(x => x.method === "POST").length, 0);
  assert.equal(c.app.state.bookings.length, 0);
});

test("после отключения филиала старое подтверждение не попадает в локальный планировщик", async t => {
  const c = await setup(t, { live: true });
  c.llm.push(toolUse("create_booking", booking));
  await c.say(contactText);
  await c.p.setYclients("v1", "off");
  assert.ok(!c.conv().ycProposal.contact);
  await c.say("Да");
  assert.equal(c.messages.length, 1);
  assert.match(lastScreen(CLIENT).text, /Никаких действий не выполнено/);
  assert.equal(c.app.state.bookings.length, 0);
});

test("перехват мастером во время повторной проверки останавливает создание записи", async t => {
  const c = await setup(t, { live: true });
  c.llm.push(toolUse("create_booking", booking));
  await c.say(contactText);
  c.respond = async path => {
    if (path.startsWith("book_times/")) await c.app.takeover(c.conv(), ADMIN, { quiet: true });
  };
  await c.say("Да");
  assert.equal(c.conv().status, "admin");
  assert.equal(c.calls.filter(x => x.method === "POST").length, 0);
  assert.doesNotMatch(texts(CLIENT), /Вы записаны|Записали вас/);
});

test("потерянный ответ не мешает уточнить адрес и блокирует повторную бронь до проверки мастером", async t => {
  const c = await setup(t, { live: true });
  c.respond = path => path === "book_record/555" && failure(504, 123, "Неизвестный результат");
  c.llm.push(toolUse("create_booking", booking));
  await c.say(contactText);
  await c.say("Да");
  assert.ok(c.conv().ycAttempt);
  c.llm.push(answer("Ленина, 8"), toolUse("create_booking", booking));
  const before = c.calls.length;
  await c.say("Какой адрес?");
  assert.match(lastScreen(CLIENT).text, /Ленина, 8/);
  assert.equal(c.calls.length, before);
  await c.say(contactText);
  assert.equal(c.calls.filter(x => x.method === "POST").length, 1);
  assert.equal(c.conv().status, "waiting");
  await c.app.takeover(c.conv(), ADMIN, { quiet: true });
  await c.app.deliver(c.conv(), "Проверили журнал и уточнили время", "admin");
  await c.app.returnToBot(c.conv(), { by: ADMIN });
  assert.ok(!c.conv().ycAttempt);
});

test("СМС-подтверждение передаётся человеку, у клиента не запрашиваем код", async t => {
  const c = await setup(t, { live: true });
  c.respond = path => path === "book_record/555" && failure(422, 432, "SMS");
  c.llm.push(toolUse("create_booking", booking));
  await c.say(contactText);
  await c.say("Да");
  assert.equal(c.conv().status, "waiting");
  assert.ok(!c.conv().ycAttempt);
  assert.doesNotMatch(texts(CLIENT), /SMS|СМС|код|Вы записаны|Записали вас/);
  assert.equal(c.app.state.bookings.length, 0);
});

test("филиал на второй странице /venues работает со своим ID и режимом, независимо от основной точки", async t => {
  const c = await setup(t, { live: true });
  for (let i = 2; i <= 21; i++) await c.p.createVenue({ slug: "shop-" + i });
  await c.say("/venues", OWNER);
  const buttons = () => lastScreen(OWNER).reply_markup.inline_keyboard.flat().map(b => b.callback_data);
  assert.ok(buttons().includes("P:list:1"));
  await c.press("P:list:1");
  assert.ok(buttons().includes("P:v:v21"));
  await c.press("P:ycid:v21");
  await c.say("777", OWNER);
  assert.equal(c.p.apps.get("v21").state.yclients.mode, "test");
  assert.equal(c.app.state.yclients.mode, "live");
  await c.say("/start shop-21");
  c.calls.length = 0;
  c.llm.push(toolUse("create_booking", request));
  await c.say("Проверьте 09:15");
  assert.deepEqual(c.calls.map(x => x.path.split("/")[1].split("?")[0]), ["777", "777", "777", "777"]);
  assert.equal(c.calls.at(-1).path, "book_check/777");
  assert.match(texts(CLIENT), /запись не создана/);
});

const newDate = "2026-12-22";
const newTime = "11:00";
const newDatetime = newDate + "T11:00:00+05:00";
const move = { booking_id: "B1", date: newDate, time: newTime };
const cancel = { booking_id: "B1" };
const journal = {
  id: 12345, company_id: 555, staff_id: 27, client: { phone: "79000001234" },
  datetime: dateTime, services: [{ id: 15 }], clients_count: 1, deleted: false, attendance: 0,
};

async function existing(t, opts = {}) {
  const c = await setup(t, { live: true, ...opts });
  c.llm.push(toolUse("create_booking", booking));
  await c.say(contactText);
  await c.say("Да");
  c.calls.length = 0;
  c.b = c.app.state.bookings[0];
  c.respond = (path, body, { method }) => {
    if (path.includes("/" + newDate + "?")) return ok([{ datetime: newDatetime, time: newTime, seance_length: 2700 }]);
    if (method === "PUT") return ok({ id: 12345, date: Date.parse(newDatetime) / 1000, deleted: false });
    if (path === "record/555/12345") return method === "GET" ? ok(journal) : new Response(null, { status: 204 });
  };
  return c;
}

test("перенос по ключу партнёра меняет только время и сохраняет номер записи, после «Да»", async t => {
  const c = await existing(t);
  c.llm.push(toolUse("list_client_bookings", {}), toolUse("reschedule_booking", move));
  await c.say("Перенесите на 22 декабря в 11");
  assert.match(lastScreen(CLIENT).text, /09:15.*Перенести.*11:00.*«Да»/);
  assert.equal(c.b.date, date);
  assert.ok(c.calls.every(x => x.method === "GET"));
  assert.match(JSON.stringify(c.messages.at(-1)), /staff_id/);
  await c.say("Да");
  assert.deepEqual(c.calls.filter(x => x.method !== "GET"), [
    { method: "PUT", path: "book_record/555/12345", body: { datetime: newDatetime } },
  ]);
  assert.equal(c.calls.filter(x => x.path.startsWith("book_times/555/27/")).length, 2);
  assert.equal(c.app.state.bookings.length, 1);
  assert.equal(c.b.id, "B1");
  assert.equal(c.b.yc.recordId, "12345");
  assert.equal(c.b.date, newDate);
  assert.equal(c.b.start, 660);
  assert.equal(c.b.datetime, newDatetime);
  assert.match(lastScreen(CLIENT).text, /Запись перенесена/);
  assert.match(texts(ADMIN), /Клиент перенёс запись.*12345/);
  await c.say("Да");
  assert.equal(c.calls.filter(x => x.method !== "GET").length, 1);
});

test("при отказе, занятом времени или смене режима старая запись сохраняется", async t => {
  const c = await existing(t);
  for (const reason of ["no", "occupied", "mode"]) {
    c.llm.push(toolUse("reschedule_booking", move));
    await c.say("Перенесите на 11");
    assert.equal(c.conv().ycProposal.action, "move");
    const mock = c.respond;
    if (reason === "mode") await c.p.setYclients("v1", "test");
    if (reason === "occupied") c.respond = path => path.startsWith("book_times") && ok([]);
    await c.say(reason === "no" ? "Нет" : "Да");
    c.respond = mock;
    assert.equal(c.b.date, date);
    assert.equal(c.b.status, "active");
    assert.ok(!c.conv().ycProposal);
  }
  assert.ok(c.calls.every(x => x.method === "GET"));
  assert.doesNotMatch(texts(CLIENT), /Запись перенесена/);
});

test("отмена только после подтверждения и сверки в журнале приложения, номер записи берётся из состояния", async t => {
  const c = await existing(t, { application: true });
  for (const answer of ["Нет", "Да"]) {
    c.llm.push(toolUse("cancel_booking", { ...cancel, record_id: "9999" }));
    await c.say("Отмена");
    assert.match(lastScreen(CLIENT).text, /Отменить запись.*09:15.*«Да»/);
    assert.equal(c.calls.length, 0);
    assert.equal(c.b.status, "active");
    await c.say(answer);
  }
  assert.deepEqual(c.calls.map(x => [x.method, x.path]), [["GET", "record/555/12345"], ["DELETE", "record/555/12345"]]);
  assert.equal(c.b.status, "cancelled");
  assert.equal(c.b.cancelledBy, "client");
  assert.match(lastScreen(CLIENT).text, /Запись отменена/);
  assert.match(texts(ADMIN), /Клиент отменил запись.*12345/);
  assert.doesNotMatch(JSON.stringify([tg.calls, c.messages, c.app.state]), /application-test-only/);
  await c.say("Да");
  assert.equal(c.calls.length, 2);
});

test("нельзя менять запись из чужого диалога, другого филиала, в тестовом режиме или после начала", async t => {
  for (const reason of ["foreign", "branch", "test", "past"]) {
    const c = await existing(t, { application: true });
    if (reason === "branch") await c.p.setYclients("v1", "777").then(() => c.p.setYclients("v1", "live"));
    if (reason === "test") await c.p.setYclients("v1", "test");
    if (reason === "past") c.now = Date.parse(dateTime) + 60000;
    c.calls.length = 0;
    for (const tool of ["reschedule_booking", "cancel_booking"]) {
      c.llm.push(toolUse(tool, move));
      await c.say("Изменить запись", reason === "foreign" ? 404 : CLIENT);
    }
    assert.equal(c.calls.length, 0);
    assert.equal(c.b.status, "active");
    assert.equal(c.b.date, date);
    assert.ok(!c.conv().ycProposal);
  }
});

test("изменённый вручную, оплаченный или чужой визит нельзя удалить", async t => {
  for (const different of [{ datetime: newDatetime }, { client: { phone: "79001234567" } }, { prepaid: true }, { staff_id: 29 }, { deleted: true }]) {
    const c = await existing(t, { application: true });
    c.respond = () => ok({ ...journal, ...different });
    c.llm.push(toolUse("cancel_booking", cancel));
    await c.say("Отмените запись");
    await c.say("Да");
    assert.deepEqual(c.calls.map(x => x.method), ["GET"]);
    assert.equal(c.conv().status, "waiting");
    assert.equal(c.b.status, "active");
  }
});

test("таймаут после DELETE и неожиданный ответ PUT не вызывают повтора даже после рестарта", async t => {
  for (const method of ["DELETE", "PUT"]) {
    const c = await existing(t, { application: true });
    const base = c.respond;
    c.respond = (path, body, opts) => {
      if (opts.method !== method) return base(path, body, opts);
      if (method === "DELETE") throw new DOMException("timeout", "TimeoutError");
      return ok({ id: 12345, datetime: dateTime });
    };
    c.llm.push(method === "DELETE" ? toolUse("cancel_booking", cancel) : toolUse("reschedule_booking", move));
    await c.say("Измените запись");
    await c.say("Да");
    assert.ok(c.conv().ycAttempt);
    assert.equal(c.b.status, "active");
    assert.equal(c.b.date, date);
    assert.equal(c.conv().status, "waiting");
    assert.match(texts(OWNER), method === "DELETE" ? /DELETE.*TIMEOUT/ : /PUT.*INVALID_RESPONSE/);
    assert.match(texts(ADMIN), /Проверьте журнал/);
    assert.equal(c.calls.filter(x => x.method === method).length, 1);
    c.p.flush();
    const restarted = await setup(t, { dir: c.dir, linked: false, application: true });
    assert.ok(restarted.conv().ycAttempt);
    restarted.llm.push(toolUse("cancel_booking", cancel));
    await restarted.say("Да");
    assert.equal(restarted.calls.length, 0);
  }
});

test("перенос нельзя подменить набором команд отмены и создания", async t => {
  const c = await existing(t, { application: true });
  const commands = toolUse("cancel_booking", cancel);
  commands.content.push(...toolUse("create_booking", booking).content);
  c.llm.push(commands);
  await c.say("Перенесите запись на завтра");
  assert.equal(c.conv().status, "waiting");
  assert.ok(!c.conv().ycProposal);
  assert.equal(c.calls.length, 0);
  assert.equal(c.b.status, "active");
});

test("нет прав приложения на удаление — исходная запись остаётся, ключ приложения скрыт", async t => {
  const c = await existing(t, { application: true });
  const base = c.respond;
  c.respond = (path, body, opts) => opts.method === "DELETE" ? failure(403, 90, "Нет доступа " + appToken) : base(path, body, opts);
  c.llm.push(toolUse("cancel_booking", cancel));
  await c.say("Отмените запись");
  await c.say("Да");
  assert.equal(c.b.status, "active");
  assert.equal(c.conv().status, "waiting");
  assert.ok(!c.conv().ycAttempt);
  assert.match(texts(OWNER), /DELETE.*403.*90/);
  assert.doesNotMatch(JSON.stringify(tg.calls), /application-test-only|partner-test-only/);
});

test("демо в рабочем режиме предупреждает о настоящей записи, сброс не удаляет её из истории", async t => {
  const c = await setup(t, { live: true, panel: true });
  await c.press("P:demo:share:v1", OWNER, "console");
  assert.match(texts(OWNER), /настоящую запись в YCLIENTS/);
  c.llm.push(toolUse("create_booking", booking));
  await c.say(contactText, OWNER);
  await c.say("Да", OWNER);
  await c.press("P:demo:reset:v1", OWNER, "console");
  assert.match(tg.calls.filter(x => x.method === "answerCallbackQuery").at(-1).params.text, /реальные записи/);
  assert.equal(c.app.state.bookings[0].status, "active");
});
