const test = require("node:test");
const assert = require("node:assert/strict");
const { loadConfig } = require("../bot/config");
const { App } = require("../bot/app");
const { normalizeShop } = require("../bot/shop");
const { defaultState } = require("../bot/store");

// Проверяем локальный подбор, условия в шаблонах и состояние после отправки.
// Отдельные слова вроде «как раз» не определяют, насколько тепло звучит ответ.
function fixture() {
  const state = defaultState();
  const day = ["11:00", "16:00"];
  state.shop = normalizeShop({
    name: "Студия", demoBusy: false, timezone: "Europe/Moscow", slotMinutes: 30,
    staff: ["Ирина", "Анна"], hours: { fri: day, sat: day, sun: day, mon: day },
    services: [
      { name: "Педикюр без покрытия", slots: 2 },
      { name: "Педикюр с покрытием", slots: 3 },
      { name: "Педикюр с покрытием и снятием", slots: 4 },
      { name: "Массаж", slots: 2 },
    ],
  });
  const busy = (date, staffId, from, to) => state.bookings.push({
    date, staffId, start: from * 60, durationMin: (to - from) * 60, status: "active",
  });
  // В субботу помещаются только короткие варианты. Воскресенье свободно со второй половины дня.
  busy("2027-01-02", "m1", 11, 12);
  busy("2027-01-02", "m1", 13.5, 16);
  busy("2027-01-02", "m2", 11, 14.5);
  busy("2027-01-03", "m1", 11, 16);
  busy("2027-01-03", "m2", 11, 12);
  const sent = [], calls = [];
  let now = Date.parse("2027-01-01T10:00:00+03:00");
  const app = new App({
    cfg: { ...loadConfig({}), typing: { maxMs: 0 } },
    store: { state, save() {} },
    now: () => now,
    api: { async sendMessage(id, text) { return { message_id: sent.push(text) }; } },
    llm: { async create(req) {
      calls.push(req);
      const reply = { confidence: 1, reply: "Уточните, пожалуйста.", handoff: false, silent_handoff: false };
      return { content: [{ type: "text", text: JSON.stringify(reply) }] };
    } },
  });
  const conv = app.getConv({ kind: "direct", chatId: 71 });
  const say = async text => {
    const n = sent.length;
    app.pushMessage(conv, { text, role: "client" });
    await app.processConv(conv.id);
    assert.equal(sent.length, n + 1);
    return sent.at(-1);
  };
  return { say, calls, state, conv, busy, restart() { now += 3600000; conv.session.startedAt = now; } };
}

const start = "На завтра педикюр в 13-00";
const variant = "С покрытием";

test("подбор: проверяет желаемый час и уточняет различие вариантов до обещания", async () => {
  const f = fixture();
  const answer = await f.say(start);
  assert.match(answer, /завтра.*13:00.*не получит/iu);
  assert.match(answer, /с покрытием или без/iu);
  assert.equal(f.calls.length, 0);
});

test("подбор: короткие окна предлагает только с условием и уточнением длительности", async () => {
  const f = fixture();
  await f.say(start);
  const answer = await f.say(variant);
  assert.match(answer, /без снятия.*12:00/iu);
  assert.match(answer, /12:00.*Ирина.*14:30.*Анна/u);
  assert.match(answer, /снятие\?/iu);
  assert.doesNotMatch(answer, /13:00|записаны/iu);
  assert.equal(f.calls.length, 0);
});

for (const reply of ["Не удобно", "Может, другой день?", "Послезавтра"]) {
  test("подбор: «" + reply + "» сохраняет исходный час и предлагает доступное окно", async () => {
    const f = fixture();
    await f.say(start);
    await f.say(variant);
    const answer = await f.say(reply);
    assert.match(answer, /воскресенье, 3 января.*13:00.*Анна/iu);
    assert.doesNotMatch(answer, /14:30|12:00|на какой день|записаны/iu);
    assert.equal(f.state.bookings.length, 5);
    assert.equal(f.calls.length, 0);
  });
}

test("подбор: конкретная услуга без вариантов, другой день и повторная проверка изменившегося расписания", async () => {
  const f = fixture();
  const intro = await f.say("Массаж на завтра к 13:00");
  assert.match(intro, /12:30|12:00/);
  const day = await f.say("А в другой день?");
  assert.match(day, /13:00.*Анна.*записать вас\?/iu);
  assert.equal(f.conv.offer.date, "2027-01-03");
  assert.equal(f.conv.offer.time, 13 * 60);
  assert.equal(f.state.bookings.length, 5);
  f.busy("2027-01-03", "m2", 13, 14);
  const fresh = await f.say("Послезавтра");
  assert.doesNotMatch(fresh, /13:00/);
  assert.match(fresh, /12:00|14:00/);
  assert.equal(f.calls.length, 0);
});

test("подбор: явный отказ от записи и другие темы не запускают новый поиск", async () => {
  for (const text of ["Передумала, не нужно", "Не подходит, спасибо, я уже записалась", "Сколько стоит?"]) {
    const f = fixture();
    await f.say(start);
    const result = await f.say(text);
    assert.doesNotMatch(result, /\d+:\d+|записать вас/iu);
  }
});

test("подбор: не подменяет сложный запрос, чужой канал, недоступный график или YCLIENTS локальным календарём", async () => {
  for (const scenario of ["сложный", "без графика", "business", "yclients", "другой мастер"]) {
    const f = fixture();
    if (scenario === "без графика") f.state.shop.hours = {};
    if (scenario === "business") f.conv.kind = "business";
    if (scenario === "yclients") f.state.yclients = { mode: "test", companyId: 55 };
    if (scenario === "другой мастер") f.conv.selection = { staffId: "m2", serviceId: "s4", at: Date.parse("2027-01-01T10:00:00+03:00") };
    const result = await f.say(scenario === "сложный" ? start + " и сколько стоит?" : start);
    assert.doesNotMatch(result, /\d+:\d+/);
    assert.equal(f.calls.length, 1);
  }
});

test("подбор: при увеличении длительности исчезают окна, в которые услуга уже не поместится", async () => {
  const f = fixture();
  await f.say(start);
  await f.say(variant);
  const answer = await f.say("Со снятием");
  assert.doesNotMatch(answer, /12:00|14:30/);
  assert.match(answer, /3 января.*13:00.*Анна/u);
  assert.equal(f.state.bookings.length, 5);
  assert.equal(f.calls.length, 0);
});

test("подбор: желаемый час возможен только для части вариантов", async () => {
  const f = fixture();
  f.busy("2027-01-03", "m2", 14.5, 16);
  const a = await f.say("Педикюр послезавтра в 13:00");
  assert.match(a, /13:00.*не каждый вариант/iu);
  assert.match(a, /покрытием или без/iu);
  const b = await f.say("С покрытием");
  assert.match(b, /без снятия.*13:00.*Анна/iu);
  assert.equal(f.calls.length, 0);
});

test("подбор: граница записи, новая сессия и обновление каталога исключают старое предложение", async () => {
  for (const change of ["граница записи", "новая сессия", "каталог"]) {
    const f = fixture();
    await f.say(start);
    if (change === "новая сессия") f.restart();
    if (change === "каталог") f.state.shop.updatedAt++;
    if (change === "граница записи") f.state.shop.bookingDays = 2;
    const calls = f.calls.length;
    const answer = await f.say("В другой день?");
    assert.equal(f.calls.length, calls + 1);
    assert.doesNotMatch(answer, /\d+:\d+/);
  }
});

test("подбор: не подменяет ранее выбранного мастера и не нарушает ограничения по времени", async () => {
  for (const previous of ["Мне нужна только Анна", "Хочу к Ирине", "Смогу после 15:00"]) {
    const f = fixture();
    await f.say(previous);
    const answer = await f.say("Массаж завтра в 12:00");
    assert.equal(f.calls.length, 2, previous);
    assert.doesNotMatch(answer, /Ирина|Анна|\d+:\d+/u);
  }
});

test("подбор: не предлагает повторную запись, когда у клиента уже есть визит", async () => {
  const f = fixture();
  f.state.bookings.push({
    id: "B1", date: "2027-01-02", client: { key: f.conv.id },
    serviceId: "s4", serviceName: "Массаж", staffId: "m1", staffName: "Ирина",
    start: 720, durationMin: 60, status: "active",
  });
  const reply = await f.say("Массаж завтра в 12:00");
  assert.doesNotMatch(reply, /\d+:\d+|записать вас/iu);
  assert.equal(f.calls.length, 1);
});

test("подбор: полное название не смешивается со случайным упоминанием другой услуги в комплексе", async () => {
  const f = fixture();
  f.state.shop.services.push({ id: "s5", name: "Педикюр и массаж с покрытием", slots: 4 });
  const answer = await f.say("Массаж завтра в 12:00");
  assert.match(answer, /12:00.*Ирина/iu);
  assert.doesNotMatch(answer, /покрыти/iu);
  assert.equal(f.conv.selection.serviceId, "s4");
});

test("подбор: снятие старого покрытия и отсутствие гель-лака не означают новое покрытие", async () => {
  for (const variant of ["Педикюр со снятием старого покрытия", "Педикюр без гель-лака"]) {
    const f = fixture();
    f.state.shop.services = [f.state.shop.services[0], { id: "s2", name: variant, slots: 3 }];
    const a = await f.say(start);
    assert.doesNotMatch(a, /с покрытием или без/iu);
    const b = await f.say("С покрытием");
    assert.doesNotMatch(b, /записать вас|\d+:\d+/iu);
    assert.equal(f.conv.selection, undefined);
  }
});

test("подбор: старое покрытие не добавляет снятие в новый вариант", async () => {
  const f = fixture();
  f.state.shop.services[2].name = "Педикюр со снятием старого покрытия";
  await f.say(start);
  const a = await f.say("С покрытием");
  assert.doesNotMatch(a, /снятие/iu);
  assert.equal(f.conv.selection.serviceId, "s2");
});

test("подбор: новый день не сбрасывает уже согласованную длительность", async () => {
  const f = fixture();
  f.conv.selection = { serviceId: "s3", serviceName: f.state.shop.services[2].name, at: Date.parse("2027-01-01T10:00:00+03:00") };
  const reply = await f.say(start);
  assert.match(reply, /3 января.*13:00/iu);
  assert.doesNotMatch(reply, /12:00|14:30|с покрытием или без/iu);
  assert.equal(f.conv.selection.serviceId, "s3");
});

test("подбор: смена дня не повторяет уточнение о снятии, не предлагает забронировать без выбора", async () => {
  const f = fixture();
  await f.say(start);
  assert.match(await f.say(variant), /снятие/iu);
  for (const change of ["Неудобно", "Может, другой день?", "Послезавтра"]) {
    const answer = await f.say(change);
    assert.match(answer, /13:00/u);
    assert.doesNotMatch(answer, /снятие\?|записать|записаны/iu);
  }
  assert.equal(f.conv.selection, undefined);
  assert.equal(f.calls.length, 0);
});

test("подбор: ближайшие короткие окна с явным условием, даже когда поздно вечером есть длинное", async () => {
  const f = fixture();
  f.state.shop.hours.sat = ["11:00", "19:00"];
  const first = await f.say(start);
  assert.match(first, /завтра.*13:00/iu);
  assert.equal(f.conv.offer.date, "2027-01-02");
  const next = await f.say(variant);
  assert.match(next, /без снятия.*12:00.*14:30/iu);
  assert.match(next, /снятие\?/iu);
  assert.doesNotMatch(next, /записаны|записать вас/iu);
});

test("подбор: когда день и час выбраны, остаётся уточнить только состав услуги", async () => {
  const f = fixture();
  await f.say(start);
  await f.say(variant);
  const reply = await f.say("Послезавтра");
  assert.match(reply, /3 января.*13:00.*Анна/iu);
  assert.deepEqual(f.conv.offer.ids, ["s2", "s3"]);
  assert.equal(f.conv.selection, undefined);
  assert.match(reply, /со снятием или без/iu);
  assert.doesNotMatch(reply, /подходит|записаны|записать вас/iu);
  assert.equal(f.state.bookings.length, 5);
});

test("подбор: точные условия — спрашиваем согласие на конкретный визит без создания записи", async () => {
  const f = fixture();
  await f.say("Массаж на завтра к 13:00");
  const reply = await f.say("Послезавтра");
  assert.match(reply, /3 января.*13:00.*Анна.*записать вас\?/iu);
  assert.equal(f.conv.selection.serviceId, "s4");
  assert.equal(f.conv.selection.time, "13:00");
  assert.equal(f.conv.selection.date, "2027-01-03");
  assert.equal(f.state.bookings.length, 5);
});

test("подбор: когда возможны две допуслуги, явно оговариваем отсутствие обеих", async () => {
  const f = fixture();
  f.state.shop.services.push({ id: "s5", name: "Педикюр с покрытием и укреплением", slots: 5 });
  await f.say(start);
  const a = await f.say(variant);
  assert.match(a, /без снятия и укрепления.*12:00.*14:30/iu);
  assert.match(await f.say("Послезавтра"), /13:00.*включить снятие или укрепление\?/iu);
});

for (const [answer, serviceId] of [["И то и другое", "s6"], ["Ни то ни другое", "s2"]]) {
  test("подбор: ответ на вопрос о двух дополнениях — " + answer, async () => {
    const f = fixture();
    f.state.shop.services.push(
      { id: "s5", name: "Педикюр с покрытием и укреплением", slots: 4 },
      { id: "s6", name: "Педикюр с покрытием, снятием и укреплением", slots: 5 }
    );
    await f.say(start);
    await f.say(variant);
    const reply = await f.say(answer);
    assert.equal(f.conv.selection?.serviceId, serviceId);
    if (serviceId === "s6") assert.doesNotMatch(reply, /12:00|14:30/);
    else assert.match(reply, /12:00.*14:30/);
    assert.equal(f.state.bookings.length, 5);
  });
}


for (const [extra, omitted] of [["снятием", "снятия"], ["укреплением", "укрепления"]]) {
  test("подбор: условие короткого окна при единственном дополнении — без " + omitted, async () => {
    const f = fixture();
    f.state.shop.services[2].name = "Педикюр с покрытием и " + extra;
    await f.say(start);
    const text = await f.say(variant);
    const condition = text.toLowerCase().indexOf("без " + omitted);
    assert.ok(condition >= 0 && condition < text.indexOf("12:00"), text);
    assert.match(text, /12:00.*Ирина.*14:30.*Анна/u);
    assert.equal(f.state.bookings.length, 5);
  });
}

test("подбор: без повторного условия, когда дополнение уже исключено в названии", async () => {
  const f = fixture();
  f.state.shop.services[1].name = "Педикюр с покрытием без снятия";
  await f.say(start);
  assert.equal((await f.say(variant)).match(/без снятия/giu)?.length, 1);
});

test("подбор: для общего окна не исключаем доступное дополнение", async () => {
  const f = fixture();
  await f.say(start);
  await f.say(variant);
  const text = await f.say("Послезавтра");
  assert.doesNotMatch(text, /без снятия/iu);
  assert.match(text, /13:00/);
});
