const test = require("node:test");
const assert = require("node:assert/strict");
const { App } = require("../bot/app");
const { defaultState } = require("../bot/store");
const { loadConfig } = require("../bot/config");
const { YclientsBooking } = require("../bot/yclients-booking");

function fixture() {
  const state = defaultState();
  Object.assign(state.shop, { name: "Студия Облако", demo: false, timezone: "Asia/Yekaterinburg" });
  const messages = [];
  let now = Date.parse("2030-01-03T11:00:00Z");
  const api = { async sendMessage(id, text) { return { message_id: messages.push(text) }; } };
  const cfg = { ...loadConfig({}), debounceMs: 0, typing: { maxMs: 0, minMs: 0, pauseMs: 0 } };
  const app = new App({ cfg, store: { state, save() {} }, now: () => now, api, log: { error() {} } });
  const transport = { chatId: 7, kind: "direct" };
  const conv = app.getConv(transport);
  async function start(extra = {}) {
    const before = messages.length;
    await app.onClientMessage({ text: "/start", ...extra }, transport);
    await app.idle();
    return messages.slice(before).join(" ");
  }
  return { app, conv, state, api, messages, start, setTime(t) { now = Date.parse(t); } };
}

test("новая студия — короткое приглашение без отраслевого шаблона", async () => {
  const text = await fixture().start();
  assert.match(text, /Студия Облако/);
  assert.match(text, /\?$/);
  assert.doesNotMatch(text, /💈|барбершоп|подскажу|запишу/iu);
});

test("повторный вход в тот же день не дублирует приветствие и тестовый режим", async () => {
  const c = fixture();
  c.state.yclients = { mode: "test", companyId: "11" };
  assert.match(await c.start(), /без бронирования/);
  c.setTime("2030-01-03T18:59:00Z");
  const reply = await c.start();
  assert.doesNotMatch(reply, /здравствуйте|тест|бронирован|студия/iu);
  assert.match(reply, /помочь\?/i);
  c.setTime("2030-01-03T19:00:00Z"); // полночь в точке, в Москве всё ещё тот же день
  assert.match(await c.start(), /Студия Облако.+без бронирования/);
});

test("смена режима, филиала или точки по ссылке заново обозначает условия", async () => {
  const c = fixture();
  await c.start();
  c.state.yclients = { mode: "test", companyId: "11" };
  assert.match(await c.start(), /без бронирования/);
  c.state.yclients.companyId = "22";
  assert.match(await c.start(), /без бронирования/);
  c.state.yclients.mode = "live";
  const live = await c.start();
  assert.match(live, /Студия Облако/);
  assert.doesNotMatch(live, /без бронирования/);
  assert.match(await c.start({ venueChanged: true }), /Студия Облако/);
});

test("приветствие владельца сохраняется, неудачная отправка не считается показом", async () => {
  const c = fixture();
  c.state.shop.greeting = "Рады вам!";
  const original = c.api.sendMessage;
  c.api.sendMessage = async () => { throw Error("offline"); };
  assert.equal(await c.start(), "");
  c.api.sendMessage = original;
  assert.equal(await c.start(), c.state.shop.greeting);
});

test("напоминание от команды с именем в именительном падеже", async () => {
  const c = fixture();
  c.state.bookings.push({
    date: "2030-01-03", start: 17 * 60, durationMin: 30, createdAt: c.app.now() - 3 * 3600000,
    serviceName: "Стайлинг", staffName: "Илья", status: "active", client: { key: c.conv.id },
  });
  await c.app.checkReminders();
  const [text] = c.messages;
  assert.match(text, /Напоминаем.*Стайлинг.*17:00.*мастер — Илья/);
  assert.doesNotMatch(text, /💈|у мастера Илья/);
});

test("после успешной записи в YCLIENTS общий бот подтверждает от команды", async () => {
  const c = fixture();
  c.state.yclients = { mode: "live", companyId: "11" };
  c.app.yclients = { async record() { return "99"; } };
  const result = await new YclientsBooking(c.app, c.conv).applyChange({
    action: "create", date: "2030-01-04", time: "16:00", service_id: "1", serviceName: "Стайлинг",
    staff_id: "2", staffName: "Илья", durationMin: 30, contact: { fullname: "Тест" },
  });
  assert.equal(c.state.bookings[0].yc.recordId, "99");
  assert.match(result.text, /Записали вас.*Стайлинг.*16:00.*Илья/);
});

test("два запуска до завершения отправки дают только одно приветствие", async () => {
  const c = fixture();
  await Promise.all([c.start(), c.start()]);
  assert.equal(c.messages.length, 1);
  assert.match(c.messages[0], /Студия Облако/);
});

test("запрос вместе с запуском не теряется и не дублирует предупреждение", async () => {
  const c = fixture();
  c.state.yclients = { mode: "test", companyId: "11" };
  await Promise.all([
    c.start(),
    c.app.onClientMessage({ text: "Хочу записаться!" }, { chatId: 7, kind: "direct" }),
  ]);
  assert.equal(c.messages.length, 2);
  assert.match(c.messages[0], /без бронирования/);
  assert.match(c.messages[1], /услуг.+\?/i);
  assert.doesNotMatch(c.messages[1], /без бронирования/);
});

test("если первая отправка не удалась, второй одновременный запуск не пропадает", async () => {
  const c = fixture();
  const original = c.api.sendMessage;
  c.api.sendMessage = async () => {
    c.api.sendMessage = original;
    throw Error("offline");
  };
  await Promise.all([c.start(), c.start()]);
  assert.equal(c.messages.length, 1);
  assert.match(c.messages[0], /Студия Облако/);
});
