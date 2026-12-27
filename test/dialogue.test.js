const test = require("node:test");
const assert = require("node:assert/strict");
const { App } = require("../bot/app");
const { defaultState } = require("../bot/store");
const { loadConfig } = require("../bot/config");
const { final, toolUse } = require("./fakes");

// Модель отдаёт фиксированные реплики. Проверяем преобразования и доставку,
// переходы диалога и запись. Смысл свободного ответа оценивается отдельно.
function fixture(transport = { chatId: 7, kind: "direct" }) {
  const state = defaultState();
  Object.assign(state.shop, { name: "Студия Облако", demo: false, demoBusy: false });
  const sent = [], calls = [], queue = [], errors = [];
  const api = { async sendMessage(id, text) { return { message_id: sent.push({ id, text }) }; } };
  const llm = { async create(req) { calls.push(req); return queue.shift(); } };
  const cfg = { ...loadConfig({}), debounceMs: 0, typing: { maxMs: 0, minMs: 0, pauseMs: 0 } };
  const log = { info() {}, warn() {}, error(...args) { errors.push(args); } };
  const now = () => Date.parse("2030-01-03T11:00:00Z");
  const app = new App({ cfg, store: { state, save() {} }, now, api, llm, log });
  const conv = app.getConv(transport);
  async function say(text, ...responses) {
    const before = sent.length;
    queue.splice(0, queue.length, ...responses);
    await app.onClientMessage({ text }, transport);
    await app.idle();
    assert.deepEqual(errors, []);
    return sent.slice(before).filter((m) => m.id === transport.chatId).map((m) => m.text).join(" ");
  }
  return { app, state, calls, conv, say, sent };
}

const answer = (reply, hold = "") => final({
  reply, confidence: 0.95, handoff: Boolean(hold), hold, silent_handoff: false,
  handoff_reason: hold ? "нужно проверить" : "", yclients_facts: "none",
});

test("после входа вопрос об услуге без второго предупреждения о тесте", async () => {
  const c = fixture();
  c.state.yclients = { mode: "test", companyId: "11" };
  assert.match(await c.say("/start"), /без бронирования/);
  const text = await c.say("Можно записаться?", answer("В тестовом режиме можно только проверить время. Какая услуга вам нужна?"));
  assert.match(text, /услуг.+\?$/i);
  assert.doesNotMatch(text, /тест|бронирован|только проверить/iu);
  assert.equal(c.state.bookings.length, 0);
});

test("если входа не было, ограничение нужно показать", async () => {
  const c = fixture();
  c.state.yclients = { mode: "test", companyId: "11" };
  const text = await c.say("Хочу записаться", answer("Какая услуга вас интересует?"));
  assert.match(text, /без бронирования/);
  assert.match(text, /услуг.+\?$/i);
  assert.equal(c.state.bookings.length, 0);
});

test("в отдельном вопросе о дне удаляется только повтор выбранной услуги", async () => {
  for (const prefix of ["На какой день посмотреть", "На какую дату проверить"]) {
    const c = fixture();
    const text = await c.say("Детские стрижки", answer(prefix + " время для детской стрижки?"));
    assert.equal(text, prefix + "?");
    assert.equal(c.state.bookings.length, 0);
  }
});

test("вопрос о дне без повтора услуги доставляется в исходной формулировке", async () => {
  for (const question of ["На какую дату вам удобно?", "Когда хотите прийти?", "На какой день посмотреть?"]) {
    const c = fixture();
    assert.equal(await c.say("Детские стрижки", answer(question)), question);
    assert.equal(c.calls.length, 1);
    assert.equal(c.conv.status, "bot");
    assert.equal(c.state.bookings.length, 0);
  }
});

test("не теряем различия услуг или мастера в вопросе о дне", async () => {
  const c = fixture();
  const question = "На какой день посмотреть время для укладки у Ирины?";
  assert.equal(await c.say("Укладка", answer(question)), question);
  const options = "На какую дату проверить время для стрижки или укладки?";
  assert.equal(await c.say("Стрижки или укладки", answer(options)), options);
});

test("обещание проверить без выдуманного посредника, вопрос передан", async () => {
  const c = fixture();
  const text = await c.say("У вас работает Нина?", answer("", "Сейчас уточню у администратора, работает ли Нина."));
  assert.equal(c.conv.status, "waiting");
  assert.match(c.conv.handoff.question, /Нина/);
  assert.match(text, /уточним/iu);
  assert.doesNotMatch(text, /Нина|администратор|мастер/iu);
});

test("обещание без посредника доставляется без подмены текста, вопрос остаётся сотруднику", async () => {
  const c = fixture();
  const hold = "Проверим расписание и напишем вам.";
  assert.equal(await c.say("У вас работает Нина?", answer("", hold)), hold);
  assert.equal(c.conv.status, "waiting");
  assert.match(c.conv.handoff.question, /Нина/);
});

test("подтверждение ожидания без ответа, нового вызова модели или второй карточки", async () => {
  const c = fixture();
  c.state.admins[4] = { id: 4, role: "owner" };
  await c.say("Сможете открыть зал?", answer("", "Проверим и напишем."));
  assert.equal(c.sent.filter((m) => m.id === 4).length, 1);
  const before = structuredClone(c.conv.handoff);
  assert.equal(c.conv.status, "waiting");
  assert.equal(await c.say("Хорошо, жду!", answer("Уточняем.")), "");
  assert.equal(await c.say("Спасибо", answer("Пожалуйста!")), "");
  assert.deepEqual(c.app.pendingClientMessages(c.conv), []);
  c.app.resumePending();
  await c.app.idle();
  assert.equal(c.calls.length, 1);
  assert.equal(c.conv.status, "waiting");
  assert.deepEqual(c.conv.handoff, before);
  assert.equal(c.sent.filter((m) => m.id === 4).length, 1);
});

test("дополнительный вопрос обрабатывается, ожидание сотрудника сохраняется", async () => {
  const c = fixture();
  await c.say("Можно с котом?", answer("", "Уточним и ответим."));
  const extra = "Да, завтра открыты.";
  assert.equal(await c.say("Хорошо, жду. А завтра вы открыты?", answer(extra)), extra);
  assert.equal(c.conv.status, "waiting");
});

test("согласие после встречного вопроса во время ожидания не пропадает", async () => {
  const c = fixture();
  await c.say("Можно с котом?", answer("", "Уточним и ответим."));
  await c.say("Ещё нужна стрижка", answer("Подобрать время на утро?"));
  assert.equal(await c.say("Хорошо", answer("Смотрите, есть 11:00.")), "Смотрите, есть 11:00.");
  assert.equal(c.calls.length, 3);
});

function createBooking() {
  return toolUse("create_booking", {
    service_id: "s1", staff_id: "m1", date: "2030-01-04", time: "15:00",
    client_name: "Тест", phone: null, comment: null,
  });
}

test("после фактической записи в локальный календарь бот говорит от команды", async () => {
  const c = fixture();
  const text = await c.say("Да, на стрижку в три, Тест", createBooking(), answer("Записала вас на стрижку в 15:00."));
  assert.equal(c.state.bookings.length, 1);
  assert.match(text, /Записали вас.+стрижку.+15:00/);
});

test("секретарь Telegram Business сохраняет выбранную форму", async () => {
  const c = fixture({ chatId: 9, kind: "business", connId: "test" });
  c.state.businessConnections.test = { userId: 4, enabled: true, allowed: true };
  c.state.admins[4] = { id: 4, secretary: { on: true, name: "Ира", gender: "f" } };
  const expected = "Записала вас на стрижку в 15:00.";
  const text = await c.say("Да, на стрижку в три, Тест", createBooking(), answer(expected));
  assert.equal(c.state.bookings.length, 1);
  assert.equal(text, expected);
});

test("модель не может сама подтвердить создание записи в тесте YCLIENTS", async () => {
  const c = fixture();
  c.state.yclients = { mode: "test", companyId: "11" };
  const falseClaim = answer("Записали вас на 15:00.");
  const text = await c.say("Запишите на три", falseClaim, falseClaim);
  assert.doesNotMatch(text, /записали вас/iu);
  assert.equal(c.state.bookings.length, 0);
  assert.equal(c.conv.status, "waiting");
});

test("уточнение с темой в начале фразы тоже не назначает посредника", async () => {
  const c = fixture();
  const text = await c.say("В пятницу Вера работает?", answer("", "Про Веру и пятницу уточню у мастера."));
  assert.equal(c.conv.status, "waiting");
  assert.doesNotMatch(text, /у мастера|у администратора/iu);
  assert.match(text, /уточним/iu);
});

test("в отсутствие текста модели стандартное обещание звучит от команды", async () => {
  const c = fixture();
  const text = await c.say("Есть где оставить самокат?", final({ reply: "", confidence: 1, handoff: true, hold: "" }));
  assert.equal(c.conv.status, "waiting");
  assert.match(text, /уточним.*напишем/iu);
});
