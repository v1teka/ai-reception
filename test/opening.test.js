const test = require("node:test");
const assert = require("node:assert/strict");
const { findFreeSlots } = require("../bot/schedule");
const { demoShop } = require("../bot/shop");

const cases = [
  ["2026-11-23T12:00Z", "Europe/Moscow", 14, "2027-01-24", "2027-01-11", "2026-12-06"],
  ["2027-01-10T18:59Z", "Asia/Yekaterinburg", 14, "2027-01-24", "2027-01-11", "2027-01-23"],
  ["2027-01-10T19:00Z", "Asia/Yekaterinburg", 14, "2027-01-24", null, "2027-01-24"],
  ["2028-02-28T07:00Z", "Europe/Moscow", 2, "2028-03-01", "2028-02-29", "2028-02-29"],
  ["2028-02-28T07:00Z", "Europe/Moscow", 1, "2028-02-29", "2028-02-29", "2028-02-28"],
];
for (const [at, timezone, bookingDays, dateFrom, opens, last] of cases) {
  test(`горизонт • ${timezone} ${at} → ${dateFrom} (${bookingDays})`, () => {
    const shop = { ...demoShop(), demoBusy: false, timezone, bookingDays };
    const r = findFreeSlots({bookings:[]}, shop, {serviceId:"s1", days:1, dateFrom, now:Date.parse(at)});
    assert.equal(r.days[0].staff.length > 0, !opens);
    assert.equal(r.days[0].opensOn ?? null, opens);
    assert.equal(r.lastDate, last);
  });
}
test("горизонт • нет окна не означает, что запись ещё не открылась", () => {
  const shop = demoShop();
  const r = findFreeSlots({bookings:[]}, shop, {serviceId:"s1", days:1, dateFrom:"2027-01-11", now:Date.parse("2027-01-11T20:00Z")});
  assert.equal(r.days[0].staff.length, 0);
  assert.equal(r.days[0].opensOn, undefined);
});

const { generateReply } = require("../bot/assistant");
async function answer(text) {
  const shop = { ...demoShop(), demoBusy:false };
  const now = Date.parse("2026-11-23T12:00Z");
  const llm = { async create() {
    return { content: [{ type:"text", text: JSON.stringify({reply:"Проверим расписание.", confidence:1}) }] };
  } };
  return (await generateReply({ state:{bookings:[]}, shop, now, llm, cfg:{llmTimeoutMs:5000},
    conv: {kind:"direct", id:"1", messages:[{role:"client", text, at:now}]} })).text;
}
test("горизонт • до выбора услуги сразу называем точную дату открытия", async () => {
  const reply = await answer("Можно записаться на 24 января 2027 года?");
  assert.match(reply, /24 января.*11 января/s);
  assert.doesNotMatch(reply, /10 января|примерно/);
});
test("горизонт • не перехватываем вопрос с несколькими датами или о переносе", async () => {
  for (const text of ["Можно на 23 января или на 24 января?", "Перенесите на 24 января", "Отмените запись на 24 января"]) {
    assert.equal(await answer(text), "Проверим расписание.");
  }
});
