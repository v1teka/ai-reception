const test = require("node:test");
const assert = require("node:assert/strict");
const { App } = require("../bot/app");
const { defaultState } = require("../bot/store");
const { loadConfig } = require("../bot/config");
const { createBooking } = require("../bot/schedule");
const { final, toolUse } = require("./fakes");

const now = Date.parse("2030-01-03T08:00:00+03:00");
const phone = "+79000000011";
const next = { service_id: "s1", staff_id: "m1", date: "2030-01-04", time: "15:00",
  client_name: "Тест", phone, comment: null };

function fixture() {
  const state = defaultState();
  state.shop.demoBusy = false;
  const queue = [];
  const llm = { async create() { return queue.shift(); } };
  const app = new App({ cfg: loadConfig({}), store: { state, save() {} }, llm, now: () => now, log: { error() {} } });
  const conv = app.getConv({ kind: "direct", chatId: 7 });
  const first = createBooking(state, state.shop, {
    client: { key: conv.id, name: "Тест", phone: "+79000000010" }, serviceId: "s1", staffId: "m1",
    date: next.date, time: "12:00", now,
  }).booking;
  const original = structuredClone(first);
  const push = (role, text) => app.pushMessage(conv, { role, text });
  function collecting(question = "Как вас зовут и какой номер телефона оставить для связи?") {
    push("client", "Нужна ещё одна запись");
    push("bot", "На завтра в 15:00 вам подойдёт?");
    push("client", "Да, запишите");
    push("bot", question);
  }
  async function send(text, ...tools) {
    push("client", text);
    queue.push(...tools, final({ reply: "Проверим детали.", confidence: 1, handoff: false, hold: "", handoff_reason: "", silent_handoff: false }));
    return app.answerClient(conv, [conv.messages.at(-1)], {});
  }
  return { state, first, original, push, collecting, send };
}

test("номер без текста после подтверждения без вопроса обновляет единственную бронь", async () => {
  const f = fixture();
  f.push("bot", "Записали вас на завтра в 12:00.");
  const out = await f.send(phone);
  assert.deepEqual(out.effects.map(e => e.type), ["contact"]);
  f.original.client.phone = phone;
  assert.deepEqual(f.state.bookings, [f.original]);
});

test("клиент согласился на второй визит и прислал запрошенный номер", async () => {
  const f = fixture();
  f.collecting("Оставите телефон для связи?");
  const out = await f.send(phone, toolUse("create_booking", next));
  assert.deepEqual(f.first, f.original);
  assert.deepEqual(out.effects.map(e => e.type), ["booked"]);
  assert.equal(f.state.bookings.length, 2);
  assert.equal(f.state.bookings[1].client.phone, phone);
});

test("контакт Telegram при новой записи не переписывает старую", async () => {
  const f = fixture();
  f.collecting();
  const out = await f.send("Мой телефон: " + phone);
  assert.deepEqual(f.state.bookings, [f.original]);
  assert.equal(out.effects.length, 0);
});

test("после согласия один номер допускает одно создание и ни одной отмены", async () => {
  const f = fixture();
  f.collecting();
  const out = await f.send("Тест, " + phone, toolUse("cancel_booking", { booking_id: f.first.id }),
    toolUse("create_booking", next), toolUse("create_booking", { ...next, time: "16:00" }));
  assert.deepEqual(f.first, f.original);
  assert.deepEqual(out.effects.map(e => e.type), ["booked"]);
  assert.equal(f.state.bookings.length, 2);
});

test("нельзя сделать дубль старой записи с другим мастером", async () => {
  const f = fixture();
  f.collecting();
  const out = await f.send(phone, toolUse("create_booking", { ...next, staff_id: "m2", time: "12:00" }));
  assert.deepEqual(f.state.bookings, [f.original]);
  assert.equal(out.effects.length, 0);
});

test("уточнение контакта после записи не разрешает создание другой брони", async () => {
  const f = fixture();
  f.push("bot", "Записали вас на пятницу. Подскажите номер телефона?");
  await f.send("Вот правильный номер " + phone, toolUse("create_booking", next));
  f.original.client.phone = phone;
  assert.deepEqual(f.state.bookings, [f.original]);
});

test("сам номер после вопроса о контактах не даёт согласия на новый сеанс", async () => {
  const f = fixture();
  f.push("client", "Пока просто смотрю");
  f.push("bot", "Оставите имя и телефон?");
  await f.send(phone, toolUse("create_booking", next));
  assert.deepEqual(f.state.bookings, [f.original]);
});

test("явное исправление по запросу сотрудника не превращается в новую запись", async () => {
  const f = fixture();
  f.push("client", "Хочу изменить номер в записи");
  f.push("bot", "Какой телефон указать?");
  await f.send(phone, toolUse("create_booking", next));
  f.original.client.phone = phone;
  assert.deepEqual(f.state.bookings, [f.original]);
});

test("имя и номер разными сообщениями после выбора второго визита", async () => {
  const f = fixture();
  f.collecting("Как вас зовут?");
  f.push("client", "Тест");
  f.push("bot", "И ваш телефон?");
  await f.send(phone, toolUse("create_booking", next));
  assert.deepEqual(f.first, f.original);
  assert.equal(f.state.bookings[1]?.start, 15 * 60);
});

test("согласие на конкретное время не разрешает создание на другой час", async () => {
  const f = fixture();
  f.collecting();
  await f.send(phone, toolUse("create_booking", { ...next, time: "16:00" }));
  assert.deepEqual(f.state.bookings, [f.original]);
});

test("согласие на другой вопрос не подтверждает время записи", async () => {
  const f = fixture();
  f.push("bot", "Вы уже были у нас?");
  f.push("client", "Да");
  f.push("bot", "Подскажите телефон?");
  await f.send(phone, toolUse("create_booking", next));
  assert.deepEqual(f.state.bookings, [f.original]);
});

test("подтверждение после «Готово» тоже позволяет исправить номер", async () => {
  const f = fixture();
  f.push("bot", "Готово, вы записаны на завтра в 12:00.");
  await f.send(phone);
  f.original.client.phone = phone;
  assert.deepEqual(f.state.bookings, [f.original]);
});

test("подтверждение на завтра не разрешает создание на послезавтра", async () => {
  const f = fixture();
  f.collecting();
  await f.send(phone, toolUse("create_booking", { ...next, date: "2030-01-05" }));
  assert.deepEqual(f.state.bookings, [f.original]);
});
