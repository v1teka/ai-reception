// Авито: клиенты пишут в мессенджере Авито, бот отвечает оттуда же. Настоящие App, AvitoApi и AvitoLink
// против фейковых Авито, Telegram и Anthropic API. Опрос чатов тесты делают сами: link.tick().
const test = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough } = require("stream");

const { FakeTelegram, FakeAnthropic, FakeAvito, final, tmpFile, tmpDir } = require("./fakes");
const { loadConfig } = require("../bot/config");
const { Store } = require("../bot/store");
const { TelegramApi } = require("../bot/telegram");
const { Llm } = require("../bot/llm");
const { App } = require("../bot/app");
const { Platform } = require("../bot/platform");
const { execute } = require("../bot/control");
const { runCli } = require("../bot/cli");
const { AvitoApi, AvitoLink, avitoContent } = require("../bot/avito");

const OWNER = 100;
const quiet = { info() {}, warn() {}, error() {} };
let tg, an, av;
let clock;
let upd = 1;

test.before(async () => {
  tg = await new FakeTelegram().start();
  an = await new FakeAnthropic().start();
  av = await new FakeAvito().start();
});
test.after(() => {
  tg.close();
  an.close();
  av.close();
});

function reset() {
  tg.reset();
  an.reset();
  av.reset();
  clock = Date.parse("2026-11-05T10:00:00Z"); // чт 13:00 МСК
  av.clock = () => Math.floor(clock / 1000);
}

function testCfg(env = {}) {
  return {
    ...loadConfig({ OWNER_IDS: String(OWNER), ...env }),
    telegramApiBase: tg.url,
    anthropicBaseUrl: an.url,
    anthropicApiKey: "test-key",
    avitoApiBase: av.url,
    debounceMs: 30,
    llmTimeoutMs: 15000,
    setupTimeoutMs: 3000,
    typing: { baseMs: 0, perCharMs: 1, minMs: 20, maxMs: 100, pauseMs: 5 },
  };
}

// before — что уже было в чатах Авито до подключения
async function makeApp({ before = null } = {}) {
  reset();
  before?.();
  const cfg = { ...testCfg(), dataFile: tmpFile() };
  const store = new Store(cfg.dataFile, { log: quiet });
  store.load();
  store.state.shop.demoBusy = false;
  const api = new TelegramApi("main-token", { base: tg.url, log: quiet });
  const llm = new Llm({ apiKey: "test-key", baseURL: an.url, model: cfg.model, fallbacks: true, log: quiet });
  const app = new App({ cfg, store, api, llm, log: quiet, now: () => clock });
  await app.init();
  const link = new AvitoLink({ api: new AvitoApi({ clientId: "cid", clientSecret: "secret", base: av.url, now: () => clock }), app, log: quiet });
  app.avito = link;
  await link.connect();
  await link.tick(); // первый проход: всё, что было в чатах, — история
  return { app, link };
}

// Опрос Авито и дождаться, пока бот ответит
async function sync({ app, link }) {
  await link.tick();
  await app.idle();
}

const user = (id, first_name = "Мастер") => ({ id, is_bot: false, first_name });
async function adminSays(app, text, extra = {}) {
  await app.handleUpdate({ update_id: upd++, message: { message_id: upd, chat: { id: OWNER, type: "private" }, from: user(OWNER), date: 0, text, ...extra } });
}
async function press(app, data) {
  await app.handleUpdate({ update_id: upd++, callback_query: { id: `cq${upd}`, from: user(OWNER), data, message: { message_id: 1, chat: { id: OWNER, type: "private" } } } });
}

const confident = (reply) => final({ reply, confidence: 0.95, handoff: false, handoff_reason: "" });
const needsMaster = () => final({ reply: "", confidence: 0.9, handoff: true, handoff_reason: "скидки решает мастер", hold: "Уточню и скоро отвечу" });
const systemOf = (req) => req.body.system.map((s) => s.text).join("\n");
const refTo = (app, conv) => Number(Object.entries(app.state.consoleRefs).filter(([, v]) => v === conv.id).at(-1)[0].split(":")[1]);
const reads = () => av.of("POST", /\/read$/);

// ---------- переписка ----------

test("Авито: клиент пишет — бот отвечает в тот же чат и читает его; ИИ знает, что это Авито и какое объявление", async () => {
  const t = await makeApp();
  an.respond = () => confident("Завтра есть 12:00 и 16:30. Записать?");
  av.clientWrites("u2i-1", "Здравствуйте, есть время завтра?");
  await sync(t);
  assert.deepEqual(av.sentTo("u2i-1"), ["Завтра есть 12:00 и 16:30. Записать?"]);
  assert.equal(reads().length, 1, "чат отмечен прочитанным, когда бот ответил");
  assert.equal(tg.of("sendChatAction").length, 0, "«печатает» в Telegram на Авито не шлём");
  const sys = systemOf(an.requests[0]);
  assert.match(sys, /мессенджере Авито/);
  assert.match(sys, /по объявлению «Маникюр с покрытием гель-лак»/);
  assert.match(sys, /Клиент на Авито: «Мария»/);
  assert.match(an.requests[0].body.messages.at(-1).content, /есть время завтра/);

  const conv = t.app.convByKey("a:u2i-1");
  assert.equal(conv.kind, "avito");
  assert.equal(conv.client.name, "Мария");
  // Своё же сообщение в следующем опросе — не ответ мастера из приложения
  await sync(t);
  assert.equal(conv.status, "bot");
  assert.equal(an.requests.length, 1);

  an.respond = () => confident("Хорошо, на 12:00. Как вас записать?");
  av.clientWrites("u2i-1", "Давайте на 12");
  await sync(t);
  assert.deepEqual(av.sentTo("u2i-1"), ["Завтра есть 12:00 и 16:30. Записать?", "Хорошо, на 12:00. Как вас записать?"]);
  assert.equal(an.requests.length, 2);
});

test("Авито: переписки до подключения — история; сообщения, пролежавшие больше часа, бот не отвечает", async () => {
  const t = await makeApp({ before: () => av.clientWrites("old", "Добрый день, актуально?") });
  await sync(t);
  assert.equal(an.requests.length, 0);
  assert.deepEqual(av.sentTo("old"), []);
  assert.equal(t.app.convByKey("a:old"), null);

  // Новое сообщение в том же чате — уже ответ
  an.respond = () => confident("Да, актуально 🙂");
  av.clientWrites("old", "Ау?");
  await sync(t);
  assert.deepEqual(av.sentTo("old"), ["Да, актуально 🙂"]);
  assert.equal(an.requests.length, 1);
  assert.doesNotMatch(an.requests[0].body.messages.map((m) => m.content).join("\n"), /актуально\?/, "старое сообщение ИИ не видит");

  // Бот был выключен два часа: то, что пришло тогда, уже не его
  av.clientWrites("late", "Запишите меня сегодня");
  clock += 2 * 3600000;
  await sync(t);
  assert.equal(an.requests.length, 1);
  assert.deepEqual(av.sentTo("late"), []);
});

test("Авито: мастер ответил прямо в приложении — бот замолкает; новое от клиента — мастеру; «Вернуть боту»", async () => {
  const t = await makeApp();
  an.respond = () => confident("Сегодня есть окно в 15:00");
  av.clientWrites("c3", "Есть окно сегодня?");
  await sync(t);
  av.ownerWrites("c3", "Мария, лучше в 16, я перезвоню");
  await sync(t);
  const conv = t.app.convByKey("a:c3");
  assert.equal(conv.status, "admin");
  assert.equal(conv.messages.at(-1).role, "admin");
  assert.match(tg.sentTo(OWNER).at(-1).params.text, /Мария<\/b>: на Авито ответили сами — бот в этом чате на паузе/);

  av.clientWrites("c3", "Хорошо, жду звонка");
  await sync(t);
  assert.equal(an.requests.length, 1, "бот не вмешивается");
  assert.match(tg.sentTo(OWNER).at(-1).params.text, /Хорошо, жду звонка/);

  an.respond = () => confident("Ждём вас!");
  await press(t.app, `c:bot:${conv.id}`);
  await t.app.idle();
  assert.equal(conv.status, "bot");
  assert.equal(av.sentTo("c3").at(-1), "Ждём вас!");
});

test("Авито: бот зовёт мастера — клиенту «уточню», чат непрочитан; ответ реплаем из Telegram уходит на Авито", async () => {
  const t = await makeApp();
  an.respond = needsMaster;
  av.clientWrites("c4", "А скидка студентам есть?");
  await sync(t);
  assert.deepEqual(av.sentTo("c4"), ["Уточню и скоро отвечу"]);
  assert.equal(reads().length, 0, "«уточню» — не ответ: чат остаётся непрочитанным");
  const card = tg.sentTo(OWNER).filter((m) => /Нужен ответ мастера/.test(m.params.text)).at(-1).params.text;
  assert.match(card, /пишет вам на Авито по объявлению «Маникюр с покрытием гель-лак»/);
  assert.match(card, /я отправлю клиенту на Авито/);
  assert.match(card, /прямо в приложении Авито/);
  assert.match(systemOf(an.requests[0]), /в hold не пиши «позову мастера»/);

  const conv = t.app.convByKey("a:c4");
  await adminSays(t.app, "Да, 10% по студенческому 🙂", { reply_to_message: { message_id: refTo(t.app, conv) } });
  await t.app.idle();
  assert.equal(av.sentTo("c4").at(-1), "Да, 10% по студенческому 🙂");
  assert.equal(reads().length, 1, "мастер ответил — чат прочитан");
  assert.equal(conv.status, "admin");
  // Ответ мастера из панели в следующем опросе — не «ответили сами в Авито»
  const before = tg.sentTo(OWNER).length;
  await sync(t);
  assert.equal(tg.sentTo(OWNER).length, before);

  // Фото из панели на Авито не передаём — говорим, как быть
  await adminSays(t.app, "", { text: undefined, photo: [{ file_id: "ph1" }], reply_to_message: { message_id: refTo(t.app, conv) } });
  await t.app.idle();
  assert.match(tg.sentTo(OWNER).at(-1).params.text, /На Авито передаю клиенту только текст/);
});

test("Авито: фото от клиента — «посмотрю», мастеру карточка и само фото по ссылке", async () => {
  const t = await makeApp();
  const sizes = { "140x105": "https://img.example/s.jpg", "1280x960": "https://img.example/big.jpg", "640x480": "https://img.example/m.jpg" };
  av.clientWrites("c5", null, { type: "image", content: { image: { sizes } } });
  await sync(t);
  assert.equal(an.requests.length, 0);
  assert.deepEqual(av.sentTo("c5"), ["Посмотрю и скоро отвечу"]);
  assert.match(tg.sentTo(OWNER).filter((m) => /Нужен ответ мастера/.test(m.params.text)).at(-1).params.text, /клиент прислал фото/);
  assert.equal(tg.of("sendPhoto").at(-1).params.photo, "https://img.example/big.jpg");

  // Голосовое — ссылкой на файл
  av.clientWrites("c6", null, { type: "voice", content: { voice: { voice_id: "v1" } } });
  await sync(t);
  assert.deepEqual(av.sentTo("c6"), ["Послушаю и скоро отвечу"]);
  assert.match(tg.sentTo(OWNER).at(-1).params.text, /Голосовое с Авито.*voice\.m4a/s);
});

test("Авито: чем бывают сообщения", () => {
  assert.equal(avitoContent({ type: "text", content: { text: "Привет" } }).text, "Привет");
  assert.equal(avitoContent({ type: "system", content: { text: "Чат-бот Авито", flow_id: "x" } }), null);
  assert.equal(avitoContent({ type: "deleted", content: {} }), null);
  assert.match(avitoContent({ type: "item", content: { item: { title: "Педикюр", price_string: "2 000 ₽" } } }).text, /«Педикюр», 2 000 ₽/);
  assert.equal(avitoContent({ type: "file", content: {} }).needsHuman, "файл");
  assert.equal(avitoContent({ type: "call", content: { call: { status: "missed" } } }).needsHuman, undefined);
});

test("Авито: токен истёк раньше срока — берёт новый; нет подписки на мессенджер — понятная причина", async () => {
  const t = await makeApp();
  an.respond = () => confident("Здравствуйте!");
  av.validFrom = av.tokens + 1;
  av.clientWrites("c7", "Добрый день");
  await sync(t);
  assert.deepEqual(av.sentTo("c7"), ["Здравствуйте!"]);
  assert.equal(av.tokens, 2);

  av.fail = (method, path) => (path.includes("/chats") ? { status: 403 } : null);
  await assert.rejects(t.link.tick(), /подписке «Расширенный» или «Максимальный»/);
});

// ---------- платформа и команды ----------

async function makePlatform(env = {}) {
  reset();
  const dir = tmpDir();
  const cfg = { ...testCfg({ DATA_DIR: dir, VENUES_DIR: "off", CONTROL_SOCKET: "off", ...env }), telegramToken: "main-token" };
  const llm = new Llm({ apiKey: "test-key", baseURL: an.url, model: cfg.model, fallbacks: true, log: quiet });
  const p = new Platform({ cfg, llm, log: quiet, now: () => clock });
  await p.init();
  return p;
}

test("Авито на платформе: ключ из .env — у основного заведения; команда avito подключает и отключает другое", async () => {
  const p = await makePlatform({ AVITO_CLIENT_ID: "cid", AVITO_CLIENT_SECRET: "secret" });
  await p.idle(); // ключ проверяется в фоне
  const main = p.state.defaultVenue;
  const link = p.avitoLinks.get(main);
  assert.ok(link, "основное заведение подключено к Авито");
  assert.equal(p.apps.get(main).avito, link);
  assert.equal(p.describe(p.state.venues[main]).avito.account, "Студия «Ноготки»");

  // Клиент на Авито попадает в основное заведение
  await link.tick();
  an.respond = () => confident("Здравствуйте! Подскажу 🙂");
  av.clientWrites("p1", "Здравствуйте");
  await link.tick();
  await p.idle();
  assert.deepEqual(av.sentTo("p1"), ["Здравствуйте! Подскажу 🙂"]);

  const { rec } = await p.createVenue({ by: "cli" });
  const run = (args) => execute(p, JSON.stringify({ cmd: "avito", args }), quiet);
  // Тот же аккаунт второму заведению не даём: клиенту ответили бы дважды
  assert.match((await run([rec.id, "cid", "secret"])).error, /уже подключён/);
  av.userId = 9001;
  assert.match((await run([rec.id, "cid", "wrong"])).error, /Авито ответил 400/);
  av.fail = (method, path) => (path.includes("/chats") ? { status: 402 } : null);
  assert.match((await run([rec.id, "cid", "secret"])).error, /Расширенный/);
  av.fail = null;
  const ok = await run([rec.id, "cid", "secret"]);
  assert.ok(ok.ok, ok.error);
  assert.equal(p.state.venues[rec.id].avito.userId, 9001);
  assert.ok(p.avitoLinks.get(rec.id));
  assert.match((await run([])).text, /Студия «Ноготки»/);
  // Ключ из .env меняется только там
  assert.match((await run([main, "off"])).error, /\.env/);
  const off = await run([rec.id, "off"]);
  assert.match(off.text, /Авито отключён/);
  assert.equal(p.avitoLinks.has(rec.id), false);
  assert.equal(p.state.venues[rec.id].avito, undefined);
  await p.stop(1000);
});

test("avito-check: чей ключ и пускает ли Авито в мессенджер — без запущенного бота", async () => {
  reset();
  av.clientWrites("x", "Привет");
  const out = new PassThrough();
  let text = "";
  out.on("data", (c) => (text += c));
  const env = { AVITO_CLIENT_ID: "cid", AVITO_CLIENT_SECRET: "secret", AVITO_API_BASE: av.url };
  assert.equal(await runCli(["avito-check"], { env, stdout: out, stderr: out }), 0);
  assert.match(text, /Ключ работает: аккаунт Студия «Ноготки» \(id 9000\)/);
  assert.match(text, /Мессенджер доступен: чатов 1, объявлений с чатами 1/);
  assert.doesNotMatch(text, /Привет/, "тексты сообщений не печатаем");

  text = "";
  av.fail = (method, path) => (path.includes("/chats") ? { status: 403 } : null);
  assert.equal(await runCli(["avito-check"], { env, stdout: out, stderr: out }), 0);
  assert.match(text, /Мессенджер: Авито не даёт доступ к мессенджеру \(403\)/);

  text = "";
  assert.equal(await runCli(["avito-check"], { env: {}, stdout: out, stderr: out }), 1);
  assert.match(text, /Нет AVITO_CLIENT_ID/);
});
