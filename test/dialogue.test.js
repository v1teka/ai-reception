const test = require("node:test");
const assert = require("node:assert/strict");
const { App } = require("../bot/app");
const { defaultState } = require("../bot/store");
const { loadConfig } = require("../bot/config");
const { final, toolUse } = require("./fakes");

// Одинаковые ответы модели на обеих версиях. Проверяем, что увидит клиент,
// что записано в журнале и остаётся ли открытым вопрос сотруднику.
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
