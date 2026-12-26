const test = require("node:test");
const assert = require("node:assert/strict");
const { demoShop } = require("../bot/shop");
const { generateReply } = require("../bot/assistant");

// One free-slot result with a break at noon. Replay imperfect model replies
// through the same assistant as production, without contacting providers.
async function answer(reply, step = 30, full = false) {
  const shop = { ...demoShop(), demoBusy:false, slotMinutes:step };
  const now = Date.parse("2030-01-03T08:00:00+03:00");
  const bookings = [{status:"active", staffId:"m1", date:"2030-01-04", start:full ? 0 : 720, durationMin:full ? 1440 : 60}];
  let calls = 0;
  const llm = { async create() {
    return { content: [calls++ === 0 ? {
      type:"tool_use", id:"get", name:"get_free_slots", input:{service_id:"s1", staff_id:"m1", date_from:"2030-01-04", days:1}
    } : { type:"text", text:JSON.stringify({reply, confidence:1}) }] };
  } };
  return (await generateReply({state:{bookings}, shop, llm, now, cfg:{llmTimeoutMs:5000},
    conv:{id:"1",kind:"direct",messages:[{role:"client", text:"Когда можно на стрижку завтра?", at:now}]}
  })).text;
}

test("старты • не объявляем все остальные часы занятыми", async () => {
  const s = await answer("Можно в 10:00, остальное время в этот день уже занято.");
  assert.match(s, /10:00/);
  assert.doesNotMatch(s, /занят/i);
});
for (const step of [15,30]) {
  test("старты • фактический шаг " + step + ", интервал не захватывает перерыв", async () => {
    const s = await answer("Можно с 10:00 до 15:00 в любое время.", step);
    assert.match(s, new RegExp(step + " мин"));
    assert.doesNotMatch(s, /любое|10:00 до 15:00|12:00/);
    assert.match(s, /10:00/);
  });
}
test("старты • неверное начало не пройдёт при успешном вызове календаря", async () => {
  const s = await answer("У Артёма свободно в 12:00 и 13:15.");
  assert.doesNotMatch(s, /12:00|13:15/);
  assert.match(s, /10:00/);
});
test("старты • сохраняется корректное предложение", async () => {
  const ok = "Завтра есть 10:00 и 11:00. Как вам удобнее?";
  assert.equal(await answer(ok), ok);
});
test("старты • при пустом результате не обещаем окошко", async () => {
  const s = await answer("Можно завтра в 11:00.", 30, true);
  assert.doesNotMatch(s, /11:00/);
  assert.match(s, /нет|не нашли/);
});
test("старты • сохраняется ответ на другой вопрос клиента", async () => {
  const s = await answer("Статистики у нас нет. Есть время с 10:00 до 15:00.");
  assert.match(s, /Статистики у нас нет/);
  assert.doesNotMatch(s, /10:00 до 15:00/);
});
