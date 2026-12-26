const test = require("node:test");
const assert = require("node:assert/strict");
const { App } = require("../bot/app");
const { defaultState } = require("../bot/store");
const { loadConfig } = require("../bot/config");
const { runTool } = require("../bot/assistant");
const { createBooking } = require("../bot/schedule");

const now = Date.parse("2026-09-11T08:00:00+03:00");
function fixture() {
  const state = defaultState();
  const shop = state.shop;
  shop.demoBusy = false;
  const app = new App({ cfg: loadConfig({}), store: { state, save() {} }, now: () => now,
    llm: { async create() { throw new Error("На простом исправлении контакта модель не нужна"); } },
    log: { error() {} } });
  const conv = app.getConv({ kind: "direct", chatId: 1 });
  app.pushMessage(conv, { role: "bot", text: "Записали вас. Оставите телефон для связи?" });
  function add(time, key = conv.id) {
    return createBooking(state, shop, { client: { key }, serviceId: "s1", staffId: "m1", date: "2026-09-12", time, now }).booking;
  }
  async function send(text) {
    app.pushMessage(conv, { role: "client", text });
    const output = await app.answerClient(conv, [conv.messages.at(-1)], {});
    if (output.text) app.pushMessage(conv, { role: "bot", text: output.text });
    return output;
  }
  return { app, state, shop, conv, add, send, now };
}

test("контакт • номер сохраняется в исходной брони без отмены и повторного создания", async () => {
  const { state, add, send } = fixture();
  const own = add("12:00"), other = add("13:00", "other");
  own.remindedAt = 123;
  const out = await send("+7 (900) 000-00-01");
  assert.equal(out.kind, "reply");
  assert.match(own.client.phone, /0001$/);
  assert.equal(other.client.phone, undefined);
  assert.deepEqual(state.bookings.map(b => [b.id,b.status]), [["B1","active"],["B2","active"]]);
  assert.equal(own.remindedAt, 123);
  assert.equal(out.effects.some(e => ["booked", "cancelled"].includes(e.type)), false);
});
test("контакт • короткий номер и повторная отправка", async () => {
  const { add, send, state } = fixture();
  const own = add("12:00");
  assert.match((await send("123456789")).text, /номер|телефон/);
  assert.equal(own.client.phone, undefined);
  await send("89000000001");
  assert.equal(own.client.phone, "+79000000001");
  assert.equal((await send("Мой телефон: +79000000001")).effects.length, 0);
  assert.equal(state.bookings.length, 1);
});
test("контакт • несколько визитов требуют выбора, чужая и внешняя записи недоступны", async () => {
  const { add, send } = fixture();
  const a = add("12:00"), b = add("13:00"), c = add("14:00", "other"), d = add("15:00");
  d.yc = { recordId: 123 };
  const out = await send("Мой телефон: +79000000002");
  assert.match(out.text, /B1.*B2/s);
  assert.doesNotMatch(out.text, /B[34]/);
  assert.ok([a,b,c,d].every(x => !x.client.phone));
  await send("B2");
  assert.equal(b.client.phone, "+79000000002");
  assert.ok([a,c,d].every(x => !x.client.phone));
});
test("контакт • модель не может отменить запись в ответ на телефон", () => {
  const f = fixture();
  const b = f.add("12:00");
  f.app.pushMessage(f.conv, { role: "client", text:"Вот правильный номер +7 900 000 00 04" });
  assert.equal(runTool("cancel_booking", { booking_id: b.id }, f).isError, true);
  assert.equal(b.status, "active");
});
test("контакт • явная отмена по просьбе клиента остаётся доступной", () => {
  const f = fixture();
  const b = f.add("12:00");
  f.app.pushMessage(f.conv, { role: "client", text:"Отмените запись на завтра" });
  assert.equal(runTool("cancel_booking", { booking_id: b.id }, f).effect.type, "cancelled");
});
