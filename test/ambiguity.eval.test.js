// Измеряем распознавание коротких вопросов и границы быстрых ответов.
// Для всей остальной переписки модель подменена наблюдаемым ответом.
const test = require("node:test");
const assert = require("node:assert/strict");
const { generateReply } = require("../bot/assistant");
const { defaultState } = require("../bot/store");

const client = text => ({ role: "client", text });
const bot = text => ({ role: "bot", text });

async function run(messages, options = {}) {
  const state = defaultState();
  const calls = [];
  const llm = {
    async create(req) {
      calls.push(req);
      const text = JSON.stringify({ reply: "Обычная обработка", confidence: 1 });
      return { content: [{ type: "text", text }] };
    },
  };
  const conv = { id: "1", status: "bot", kind: "direct", messages };
  const result = await generateReply({ llm, state, shop: state.shop, conv,
    cfg: { llmTimeoutMs: 2000, confidenceThreshold: 0.6 }, now: Date.UTC(2026, 8, 2), ...options });
  assert.equal(result.kind, "reply");
  assert.deepEqual(result.effects, []);
  return { text: result.text, calls };
}

for (const input of ["Есть женский мастер?", "Подскажите, у вас есть женский парикмахер?", "А к женскому мастеру можно?", "Нужен женский мастер", "Ищу женского мастера"]) {
  test("уточняет специализацию или предпочтение — " + input, async () => {
    const { text, calls } = await run([client(input)]);
    assert.match(text, /женск.{1,4} стрижк/iu);
    assert.match(text, /женщин/iu);
    assert.equal(text.match(/\?/g)?.length, 1);
    assert.equal(calls.length, 0);
  });
}
for (const input of ["Каковы ваши оценки?", "Какой у вас рейтинг?", "А какие оценки?", "Подскажите, ваш рейтинг", "КАКИЕ\tОЦЕНКИ?"]) {
  test("уточняет предмет рейтинга — " + input, async () => {
    const { text, calls } = await run([client(input)]);
    assert.match(text, /заведени|салон/iu);
    assert.match(text, /мастер/iu);
    assert.equal(text.match(/\?/g)?.length, 1);
    assert.equal(calls.length, 0);
  });
}
for (const input of [
  "Хочу именно к женщине-мастеру", "У вас есть женские стрижки?", "Какой рейтинг у салона?",
  "Какой рейтинг у мастера?", "Какой у вас рейтинг и сколько стоит стрижка?",
  "Есть женский мастер? И где парковка?", "Оценка стоимости окрашивания",
]) {
  test("оставляет целиком обычной обработке — " + input, async () => {
    const { calls } = await run([client(input)]);
    assert.equal(calls[0].messages.at(-1).content, input);
  });
}
test("после уточнения о рейтинге мастера не зацикливается", async () => {
  const first = client("А оценки?");
  const { text } = await run([first]);
  const { calls } = await run([first, bot(text), client("Именно мастера")]);
  assert.match(calls[0].messages.at(-1).content, /Именно мастера/);
  assert.match(calls[0].messages.at(-2).content, /рейтинг.*мастер/iu);
});
test("не теряет другие сообщения, черновик или переписку секретаря", async () => {
  const input = client("Есть женский мастер?");
  const batch = await run([client("Где вход?"), input]);
  assert.match(batch.calls[0].messages.at(-1).content, /^Где вход\?\nЕсть женский мастер\?/);
  assert.equal((await run([input], { draft: { text: "Старый ответ", after: 0 } })).calls.length, 1);
  assert.equal((await run([input], { persona: { name: "Тест" } })).calls.length, 1);
});

test("после уточнения о женской стрижке использует контекст", async () => {
  const first = client("Есть женский мастер?");
  const { text } = await run([first]);
  const { calls } = await run([first, bot(text), client("Стрижка, сколько будет стоить?")]);
  assert.match(calls[0].messages.at(-1).content, /сколько будет стоить/);
  assert.match(calls[0].messages.at(-2).content, /женск.*стрижк/iu);
});
test("при повторе того же вопроса передаёт историю модели", async () => {
  const first = client("Какие оценки?");
  const { text } = await run([first]);
  const { calls } = await run([first, bot("Сейчас посмотрю."), bot(text), client("Какие оценки?")]);
  assert.equal(calls[0].messages.at(-1).content, "Какие оценки?");
});
