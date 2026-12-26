// Несколько заведений в одном боте: Platform с настоящими App, TelegramApi и Anthropic SDK против фейковых серверов.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { PassThrough } = require("stream");

const { FakeTelegram, FakeAnthropic, final, tmpDir } = require("./fakes");
const { loadConfig } = require("../bot/config");
const { Store } = require("../bot/store");
const { Llm } = require("../bot/llm");
const { Platform, parseVenueData } = require("../bot/platform");
const { startControl } = require("../bot/control");
const { runCli, parseArgs } = require("../bot/cli");
const { slugify } = require("../bot/util");
const { untag, tagMarkup } = require("../bot/telegram");
const dgis = require("./2gis-pages");

const OWNER = 100;
const quiet = { info() {}, warn() {}, error() {} };
let tg, an;
let clock;
let upd = 1;

test.before(async () => {
  tg = await new FakeTelegram().start();
  an = await new FakeAnthropic().start();
});
test.after(() => {
  tg.close();
  an.close();
});

const ORG_HTML = `<html><head><title>Барбершоп Тест — Яндекс Карты</title></head><body>
<h1>Барбершоп Тест</h1><div>Барбершоп · Мужская парикмахерская</div><div>Ул. Ленина, 5, Казань</div><div>Ежедневно, 10:00–20:00</div><div>+7 (843) 000-11-22</div><div>Оплата картой и наличными</div></body></html>`;
const PRICES_HTML = `<html><body><div>Мужская стрижка</div><div>1 500 ₽</div><div>1 ч</div><div>Борода</div><div>900 ₽</div><div>30 мин</div></body></html>`;

async function fakeYandexFetch(url) {
  const html = /prices/.test(url) ? PRICES_HTML : ORG_HTML;
  return { status: 200, url: url.replace("/maps/-/abc", "/maps/org/barbershop_test/1234567890/"), text: async () => html };
}

const importedShop = {
  name: "Барбершоп Тест",
  city: "Казань",
  address: "ул. Ленина, 5",
  phone: "+7 (843) 000-11-22",
  site: "",
  description: "",
  slot_minutes: 30,
  hours: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"].map((day) => ({ day, closed: false, open: "10:00", close: "20:00" })),
  staff: ["Руслан"],
  services: [
    { name: "Мужская стрижка", price: "1 500 ₽", duration_minutes: 60, slots: 2, description: "" },
    { name: "Борода", price: "900 ₽", duration_minutes: 30, slots: 1, description: "" },
  ],
  knowledge: ["Оплата картой и наличными"],
  changes: ["Заполнено по карточке"],
  doubts: ["Мастер в карточке не указан — проверьте имя"],
};

// Данные заведения так, как их кладёт в venues/<slug>.json Claude (формат импорта с Яндекс.Карт)
const seedData = (over = {}) => ({
  ...importedShop,
  name: "Барбершоп «Бородач»",
  city: "Москва",
  address: "Тверская, 1",
  source: "https://yandex.ru/maps/org/borodach/111/",
  changes: [],
  ...over,
});

async function makePlatform({ dir = tmpDir(), env = {}, adminBot = false, keep = false } = {}) {
  if (!keep) {
    tg.reset();
    an.reset();
    clock = Date.parse("2026-11-05T10:00:00Z"); // чт 13:00 МСК
  }
  const cfg = {
    ...loadConfig({ OWNER_IDS: String(OWNER), DATA_DIR: dir, VENUES_DIR: "off", CONTROL_SOCKET: "off", ...env }),
    telegramToken: "main-token",
    adminBotToken: adminBot ? "admin-token" : "",
    telegramApiBase: tg.url,
    anthropicBaseUrl: an.url,
    anthropicApiKey: "test-key",
    debounceMs: 30,
    llmTimeoutMs: 15000,
    setupTimeoutMs: 3000,
    typing: { baseMs: 0, perCharMs: 1, minMs: 20, maxMs: 100, pauseMs: 5 },
  };
  const llm = new Llm({ apiKey: "test-key", baseURL: an.url, model: cfg.model, fallbacks: true, log: quiet });
  const p = new Platform({ cfg, llm, log: quiet, now: () => clock, fetchImpl: fakeYandexFetch });
  p.dir = dir;
  await p.init();
  return p;
}

const user = (id, first_name = "Иван") => ({ id, is_bot: false, first_name });

async function says(p, id, text, { source = "main", name, ...extra } = {}) {
  const mid = ++upd;
  await p.handleShared({ update_id: mid, message: { message_id: mid, chat: { id, type: "private" }, from: user(id, name), date: 0, text, ...extra } }, source);
  return mid;
}

async function press(p, id, data, { source = "main", message_id = 1 } = {}) {
  await p.handleShared({ update_id: ++upd, callback_query: { id: `cq${upd}`, from: user(id), data, message: { message_id, chat: { id, type: "private" } } } }, source);
}

// Всё, что бот показал человеку: новые сообщения и отредактированные экраны
const shown = (id) => tg.calls.filter((c) => ["sendMessage", "editMessageText"].includes(c.method) && String(c.params.chat_id) === String(id)).map((c) => c.params);
const lastShown = (id) => shown(id).at(-1) || { text: "" };
const texts = (id) => tg.sentTo(id).map((m) => m.params.text);
const lastTo = (id) => tg.sentTo(id).at(-1)?.params.text || "";
const buttons = (params) => params.reply_markup?.inline_keyboard?.flat() || [];
const inviteIn = (text) => text.match(/https:\/\/t\.me\/\w+\?start=adm_[\w-]+/)?.[0];
const confident = (reply) => final({ reply, confidence: 0.95, handoff: false, handoff_reason: "" });
const needsMaster = () => final({ reply: "", confidence: 0.9, handoff: true, handoff_reason: "скидки решает мастер", hold: "Уточню и скоро отвечу" });
const cardsTo = (id) => tg.sentTo(id).filter((m) => /Нужен ответ мастера/.test(m.params.text));
// Сообщение заведения мастеру о переписке — на него отвечают реплаем
const refTo = (app, adminId, conv) =>
  Number(
    Object.entries(app.state.consoleRefs)
      .filter(([k, v]) => v === conv.id && k.startsWith(`${adminId}:`))
      .at(-1)[0]
      .split(":")[1]
  );
const convOf = (app, chatId) => app.convByKey(`d:${chatId}`);

// Владелец создаёт заведение по карточке → { rec, app, done (текст «Заведение создано»), invite }
async function createByUrl(p, shop = importedShop) {
  an.respond = () => final(shop);
  // Бот панели отдельный — заведения создаются в нём
  await says(p, OWNER, "/new https://yandex.ru/maps/-/abc", { source: p.sharedConsole ? "console" : "main" });
  await p.idle();
  const done = tg.sentTo(OWNER).filter((m) => /Заведение создано/.test(m.params.text)).at(-1);
  assert.ok(done, "владелец получил ссылки заведения");
  const rec = p.venueList().at(-1);
  return { rec, app: p.apps.get(rec.id), done: done.params, invite: inviteIn(done.params.text) };
}

async function join(p, invite, id, name = "Руслан") {
  await says(p, id, `/start ${invite.split("start=")[1]}`, { name });
  await p.idle();
}

// ---------- первый запуск после обновления ----------

test("данные прежней версии — первое заведение: файл на месте, владелец, offset и старые кнопки работают", async () => {
  const dir = tmpDir();
  // Так данные лежали до нескольких заведений: одна точка в state.json, владелец — по ссылке own_
  const old = new Store(path.join(dir, "state.json"), { log: quiet });
  old.load();
  Object.assign(old.state.shop, { name: "Барбершоп «Бородач»", city: "Москва", demo: false });
  old.state.admins[555] = { id: 555, role: "owner", name: "Олег", notify: true, mode: null };
  old.state.businessConnections.bc1 = { id: "bc1", userId: 555, userChatId: 555, rights: { can_reply: true }, enabled: true, allowed: true, name: "Олег", at: 0 };
  old.state.offsets = { main: 4242 };
  old.flush();

  const p = await makePlatform({ dir, env: { OWNER_IDS: "" } });
  const rec = p.state.venues.v1;
  assert.deepEqual([rec.legacy, rec.file, rec.slug], [true, "state.json", "borodach"]);
  assert.equal(p.state.defaultVenue, "v1");
  assert.deepEqual(p.ownerIds(), [555], "владелец прежней версии — владелец платформы");
  assert.equal(p.state.offsets.main, 4242, "общий бот продолжает с того же апдейта");
  assert.ok(fs.existsSync(path.join(dir, "platform.json")));
  assert.equal(p.apps.get("v1").shop.name, "Барбершоп «Бородач»");
  assert.ok(!p.state.ownerClaimCode, "владелец есть — ссылка «стать владельцем» не нужна");

  // Клиент без ссылки заведения попадает в первое — как раньше
  an.respond = () => confident("Здравствуйте! Чем помочь?");
  await says(p, 501, "Здравствуйте");
  await p.idle();
  assert.equal(lastTo(501), "Здравствуйте! Чем помочь?");
  assert.ok(convOf(p.apps.get("v1"), 501));

  // Ссылка с чужим параметром (реклама, старая метка) и просто /start — приветствие этой же точки, как раньше
  await says(p, 502, "/start promo");
  await says(p, 503, "/start");
  await p.idle();
  assert.match(lastTo(502), /Это Барбершоп «Бородач»/);
  assert.match(lastTo(503), /Это Барбершоп «Бородач»/);

  // Клиент пишет мастеру в личку, а отвечает бот через Telegram Business, подключённый прежней версией
  await p.handleShared({
    update_id: ++upd,
    business_message: { business_connection_id: "bc1", message_id: 7001, chat: { id: 607, type: "private", first_name: "Анна" }, from: user(607, "Анна"), date: 0, text: "Есть время завтра?" },
  });
  await p.idle();
  const biz = tg.of("sendMessage", (q) => q.business_connection_id === "bc1" && q.chat_id === 607).at(-1);
  assert.equal(biz?.params.text, "Здравствуйте! Чем помочь?");

  // Кнопка из сообщения, отправленного прежней версией (без пометки заведения), — тоже в первое заведение
  await press(p, 555, "m:panel");
  assert.match(lastShown(555).text, /Панель мастера<\/b> · Барбершоп «Бородач»/);
  // Новые кнопки помечены заведением
  assert.ok(buttons(lastShown(555)).filter((b) => b.callback_data && !b.callback_data.startsWith("P:")).every((b) => b.callback_data.startsWith("v1|")));

  // Данные по-прежнему в state.json: откат на прежнюю версию найдёт их там же
  await p.stop(1000);
  const raw = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  assert.equal(raw.shop.name, "Барбершоп «Бородач»");
  assert.ok(Object.values(raw.conversations).some((c) => c.chatId === 501));
});

test("без владельца: одна ссылка own_ на все заведения, владелец получает меню заведений", async () => {
  const p = await makePlatform({ env: { OWNER_IDS: "" } });
  const code = p.state.ownerClaimCode;
  assert.ok(code);
  await says(p, 300, "/start own_wrong");
  assert.equal(lastTo(300), "Ссылка владельца недействительна.");
  await says(p, 300, `/start own_${code}`);
  assert.match(lastTo(300), /вы владелец бота/);
  assert.deepEqual(p.ownerIds(), [300]);
  assert.equal(p.apps.get("v1").role(300), "owner");
  const menu = tg.of("setMyCommands", (q) => q.scope?.chat_id === 300).at(-1);
  assert.deepEqual(menu.params.commands.map((c) => c.command), ["panel", "chats", "bookings", "settings", "help", "venues", "new"]);
  // Ссылка одноразовая
  await says(p, 301, `/start own_${code}`);
  assert.equal(lastTo(301), "Ссылка владельца недействительна.");
});

// ---------- заведение по карточке ----------

test("владелец присылает карточку с Яндекс.Карт — заведение со своими данными и ссылками; клиент по ссылке попадает в него", async () => {
  const p = await makePlatform();
  const { rec, app, done, invite } = await createByUrl(p);
  assert.deepEqual([rec.id, rec.slug, app.shop.name], ["v2", "test", "Барбершоп Тест"]);
  assert.match(done.text, /Ссылка для клиентов<\/b> — её можно публиковать:\nhttps:\/\/t\.me\/test_bot\?start=test/);
  assert.ok(invite, "в сообщении есть одноразовая ссылка администратора");
  assert.match(done.text, /проверьте имя/, "что проверить после импорта");
  assert.ok(fs.existsSync(path.join(p.dir, "venues", "v2", "state.json")), "у заведения свой файл данных");
  assert.equal(p.apps.get("v1").shop.demo, true, "первое заведение не тронуто");

  // Клиент по ссылке: приветствие и ответы — от этого заведения
  await says(p, 501, "/start test");
  await p.idle();
  assert.match(lastTo(501), /Это Барбершоп Тест/);
  an.respond = () => confident("Мужская стрижка — 1 500 ₽");
  await says(p, 501, "Сколько стоит стрижка?");
  await p.idle();
  assert.equal(lastTo(501), "Мужская стрижка — 1 500 ₽");
  const prompt = JSON.stringify(an.requests.at(-1).body.system);
  assert.match(prompt, /Барбершоп Тест/);
  assert.doesNotMatch(prompt, /Бритва/, "в подсказке ИИ нет данных другого заведения");
  assert.ok(convOf(app, 501));
  assert.equal(convOf(p.apps.get("v1"), 501), null);

  // Не ссылка заведения — обычный /start там, где человек сейчас, а у нового человека — в основном заведении
  await says(p, 501, "/start nope");
  await says(p, 502, "/start nope");
  await p.idle();
  assert.equal(lastTo(501), "Чем можем помочь?");
  assert.equal(p.userVenue(501), app.venueId);
  assert.ok(texts(502).some((t) => /Это Демо-барбершоп «Бритва»/.test(t)));
  assert.equal(p.userVenue(502), "v1");
});

test("карточка без графика — владелец видит ❗ до ссылок, а ссылку для клиентов публикуют после правки", async () => {
  const p = await makePlatform();
  const allClosed = importedShop.hours.map((h) => ({ ...h, closed: true, open: "", close: "" }));
  const { done } = await createByUrl(p, { ...importedShop, hours: allClosed });
  const text = done.text;
  assert.ok(
    text.indexOf("❗ График работы не указан") < text.indexOf("<b>Барбершоп Тест</b>"),
    "что проверить — до данных и ссылок"
  );
  assert.match(text, /⚠️ <b>Проверьте, прежде чем отдавать ссылку клиентам<\/b>\n❗ График работы не указан[^\n]*\n• Мастер в карточке не указан — проверьте имя/);
  assert.match(text, /Ссылка для клиентов<\/b> — опубликуйте её, когда поправите то, что отмечено ❗:/);
  assert.doesNotMatch(text, /её можно публиковать/);

  // Администратор по приглашению видит то же самое
  await join(p, inviteIn(text), 300);
  assert.match(lastTo(300), /Данные вашей точки уже загружены[\s\S]*❗ График работы не указан/);
});

test("/new со ссылкой на 2ГИС — заведение по карточке 2ГИС: свой часовой пояс, что проверить — до ссылок", async () => {
  const p = await makePlatform();
  p.fetchImpl = dgis.fake2gisFetch();
  an.respond = () => final({ ...importedShop, city: "Алматы", address: "проспект Абая, 1" });
  // Ссылку можно прислать и после /new, отдельным сообщением
  await says(p, OWNER, "/new");
  assert.match(lastTo(OWNER), /ссылку на карточку заведения в Яндекс\.Картах или 2ГИС/);
  await says(p, OWNER, `вот: ${dgis.FIRM_URL}`);
  await p.idle();
  assert.ok(texts(OWNER).some((t) => /^⏳ Загружаю карточку из 2ГИС и создаю заведение/.test(t)));
  const done = texts(OWNER).find((t) => /Заведение создано/.test(t));
  assert.match(done, /Проверьте, прежде чем отдавать ссылку клиентам<\/b>\n• В карточке перерыв: пн–пт 14:00–15:00/);
  assert.match(done, /— её можно публиковать:/, "перерыв и ночь — проверить, но не ❗");
  const app = p.apps.get(p.venueList().at(-1).id);
  assert.equal(app.shop.timezone, "Asia/Almaty");
  assert.equal(app.shop.mapUrl, dgis.FIRM_URL);
  assert.deepEqual(app.shop.hours.sat, ["11:00", "24:00"]);
});

test("карточка не загрузилась — владелец видит причину и может создать пустое заведение", async () => {
  const p = await makePlatform();
  an.respond = () => ({ status: 500, error: "overloaded" });
  await says(p, OWNER, "/new https://yandex.ru/maps/-/abc");
  await p.idle();
  const msg = lastShown(OWNER);
  assert.match(msg.text, /Не получилось создать заведение по карточке/);
  assert.match(msg.text, /Причина:/);
  assert.deepEqual(buttons(msg).map((b) => b.callback_data), ["P:empty", "P:new"]);
  assert.equal(p.venueList().length, 1, "заведение не создано");
});

test("/new без ссылки ждёт карточку; описание словами — пустое заведение, после сохранения у него появляются ссылки", async () => {
  const p = await makePlatform();
  await says(p, OWNER, "/new");
  assert.match(lastTo(OWNER), /Новое заведение/);
  assert.equal(p.mode(OWNER), "await_venue");
  await says(p, OWNER, "привет");
  assert.match(lastTo(OWNER), /Пришлите ссылку на карточку/, "короткое сообщение — не описание");
  // Команда — владелец занялся другим: ссылку больше не ждём
  await says(p, OWNER, "/panel");
  assert.equal(p.mode(OWNER), null);
  assert.match(lastShown(OWNER).text, /Панель мастера/);
  await says(p, OWNER, "/new");

  // Описание словами: создаётся пустое заведение, а описание сразу разбирает его настройка точки
  an.respond = () => final({ ...importedShop, changes: ["Заполнено из описания"] });
  await says(p, OWNER, "Барбершоп Тест, Казань, ул. Ленина 5, каждый день 10–20, стрижка 1500, борода 900");
  await p.idle();
  const rec = p.state.venues.v2;
  assert.ok(rec.slugPending);
  assert.equal(rec.slug, "new-2");
  const preview = lastShown(OWNER);
  assert.match(preview.text, /Проверьте, что получилось/);
  const save = buttons(preview).find((b) => /s:save$/.test(b.callback_data || ""));
  assert.equal(save.callback_data, "v2|s:save");

  await press(p, OWNER, save.callback_data);
  await p.idle();
  assert.equal(p.apps.get("v2").shop.name, "Барбершоп Тест");
  assert.equal(rec.slug, "test", "ссылка — по названию");
  assert.equal(rec.slugPending, false);
  const ready = lastTo(OWNER);
  assert.match(ready, /Заведение готово/);
  assert.ok(ready.includes("https://t.me/test_bot?start=test"));
  assert.ok(inviteIn(ready));
});

// ---------- администратор заведения ----------

test("администратор по приглашению сразу видит свою точку, уведомления о её клиентах — ему, а не владельцу", async () => {
  const p = await makePlatform();
  const { app, invite } = await createByUrl(p);
  await join(p, invite, 700);

  const welcome = lastTo(700);
  assert.match(welcome, /Данные вашей точки уже загружены/);
  assert.match(welcome, /Барбершоп Тест/);
  assert.equal(app.role(700), "admin");
  assert.equal(p.apps.get("v1").role(700), null, "в другом заведении он никто");
  assert.equal(app.state.admins[700].mode, null, "настройка не открыта: точка уже загружена");
  assert.match(lastTo(OWNER), /Руслан принял приглашение и стал мастером/);
  assert.match(lastTo(OWNER), /теперь получает он/);
  assert.equal(app.state.admins[OWNER].notify, false);
  assert.ok(tg.of("setMyCommands", (q) => q.scope?.chat_id === 700).length, "мастеру — меню панели");

  // Ссылка одноразовая
  await join(p, invite, 701, "Пётр");
  assert.match(lastTo(701), /недействительна или уже использована/);
  assert.equal(app.role(701), null);

  // Клиент заведения ждёт мастера: карточка — администратору заведения, кнопки помечены заведением
  await says(p, 501, "/start test");
  an.respond = () => needsMaster();
  await says(p, 501, "Можно скидку?");
  await p.idle();
  const card = cardsTo(700).at(-1);
  assert.ok(card, "карточка мастеру заведения");
  assert.equal(cardsTo(OWNER).length, 0, "владельцу — нет");
  assert.ok(buttons(card.params).filter((b) => b.callback_data).every((b) => b.callback_data.startsWith("v2|")));

  // Ответ реплаем уходит клиенту этого заведения
  await says(p, 700, "Для вас — 10% 🙂", { reply_to_message: { message_id: refTo(app, 700, convOf(app, 501)) } });
  await p.idle();
  assert.equal(lastTo(501), "Для вас — 10% 🙂");

  // Его панель — про его заведение
  await says(p, 700, "/panel");
  assert.match(lastShown(700).text, /Панель мастера<\/b> · Барбершоп Тест/);
});

test("отдельный бот панели (ADMIN_BOT_TOKEN): приглашение и панель — в нём, даже когда мастер пишет другому заведению как клиент", async () => {
  const p = await makePlatform({ adminBot: true });
  const { app, invite } = await createByUrl(p);
  assert.match(invite, /^https:\/\/t\.me\/test_admin_bot\?start=adm_/);
  await says(p, 700, `/start ${invite.split("start=")[1]}`, { source: "console", name: "Руслан" });
  await p.idle();
  assert.equal(app.role(700), "admin");
  assert.match(lastTo(700), /Данные вашей точки уже загружены/);

  await says(p, 700, "/start demo");
  await p.idle();
  assert.equal(p.userVenue(700), "v1", "в клиентском боте он клиент первого заведения");
  await says(p, 700, "привет", { source: "console" });
  const reply = tg.of("sendMessage", (q) => q.chat_id === 700).at(-1);
  assert.equal(reply.token, "admin-token");
  assert.match(reply.params.text, /Сейчас вы не ведёте диалог/, "бот панели ответил как панель его заведения");
  assert.equal(p.state.users[700].admin, "v2");
  assert.equal(p.userVenue(700), "v1", "панель не сбила, кому он пишет как клиент");
});

// Бот панели, подключённый из Telegram (не ADMIN_BOT_TOKEN)
const PANEL_TOKEN = "555000:PANELtokenAAAAAAAAAAAAAAAAAAAAAA";
const PANEL_ME = { id: 555000, is_bot: true, first_name: "Test (admin)", username: "test_panel_bot" };
const lastFrom = (id, token) => tg.of("sendMessage", (q) => q.chat_id === id).filter((c) => !token || c.token === token).at(-1)?.params.text || "";

test("бот панели из Telegram: владелец присылает токен — панель, заведения и приглашения переезжают туда, в общем боте все клиенты", async () => {
  const p = await makePlatform();
  tg.bots[PANEL_TOKEN] = PANEL_ME;
  const { app, invite: before } = await createByUrl(p);
  assert.match(before, /^https:\/\/t\.me\/test_bot\?start=adm_/, "пока бота панели нет — приглашение в общий бот");
  await join(p, before, 700);
  assert.ok(p.state.commands["1:700"], "у мастера в общем боте — меню панели");

  await press(p, OWNER, "P:panel");
  assert.match(lastShown(OWNER).text, /🛠 <b>Бот панели<\/b>\n\nСейчас и клиентов, и мастеров обслуживает один бот — @test_bot\./);
  await press(p, OWNER, "P:ptok");
  assert.match(lastTo(OWNER), /Пришлите токен бота для панели[^\n]*«Test \(admin\)»/);
  const tokenMsg = await says(p, OWNER, PANEL_TOKEN);
  await p.idle();
  assert.ok(tg.of("deleteMessage", (q) => q.message_id === tokenMsg).length, "сообщение с токеном удалено");
  assert.match(lastTo(OWNER), /^✅ Бот панели @test_panel_bot подключён\.\n\nТеперь в @test_bot все — клиенты, и вы тоже/);
  assert.deepEqual([p.state.panelBot.username, app.separateConsole], ["test_panel_bot", true]);
  assert.ok(tg.of("setMyDescription").some((c) => c.token === PANEL_TOKEN), "у бота панели — описание");
  // Мастеру — что панель переехала: из общего бота, в боте панели он ещё не нажимал «Старт»
  const moved = tg.of("sendMessage", (q) => q.chat_id === 700 && /Панель мастера теперь в отдельном боте @test_panel_bot/.test(q.text));
  assert.deepEqual(moved.map((c) => c.token), ["main-token"]);
  // Меню панели в общем боте убрано, новые приглашения — в бот панели
  assert.ok(tg.of("deleteMyCommands", (q) => q.scope?.chat_id === 700).some((c) => c.token === "main-token"));
  assert.equal(p.state.commands["1:700"], undefined);
  assert.match(p.adminInvite(app.venueId, OWNER), /^https:\/\/t\.me\/test_panel_bot\?start=adm_/);

  // В общем боте владелец — клиент: экраны владельца и старые кнопки ведут в бот панели
  await says(p, OWNER, "/venues");
  assert.match(lastTo(OWNER), /^🛠 Панель мастера — в @test_panel_bot: переписки, записи, настройки и заведения\.\nЗдесь, в @test_bot, вы как клиент\./);
  await press(p, OWNER, "P:list");
  assert.match(tg.of("answerCallbackQuery").at(-1).params.text, /Заведения — в боте панели @test_panel_bot/);
  // Ввод, которого ждёт экран владельца, — только из бота панели: сообщение точке как клиент не стало заведением
  await press(p, OWNER, "P:new", { source: "console" });
  assert.match(lastFrom(OWNER, PANEL_TOKEN), /Новое заведение/);
  await says(p, OWNER, `/start ${p.state.venues[app.venueId].slug}`);
  await p.idle();
  an.respond = () => confident("Здравствуйте! Да, можно — на какое время?");
  await says(p, OWNER, "Здравствуйте, можно записаться на завтра к мастеру Руслану?");
  await p.idle();
  assert.equal(p.venueList().length, 2, "новое заведение не создано");
  assert.equal(lastFrom(OWNER, "main-token"), "Здравствуйте! Да, можно — на какое время?");
  assert.ok(convOf(app, OWNER), "владелец пишет точке как клиент");
  // А ссылка на карточку в боте панели — по-прежнему новое заведение: ожидание ввода никуда не делось
  assert.equal(p.mode(OWNER), "await_venue");
});

test("один человек — клиент и администратор своей точки: пишет в общий бот, карточка — в бот панели, его ответ — ему как клиенту", async () => {
  const p = await makePlatform({ adminBot: true });
  const { app, invite, done } = await createByUrl(p);
  assert.match(done.text, /сразу увидит данные своей точки в боте панели @test_admin_bot\./);
  assert.match(done.text, /Обе роли можно проверить и самому: по ссылке для клиентов в @test_bot вы — клиент/);
  const slug = p.state.venues[app.venueId].slug;

  // Демо будущему владельцу: сначала — что получат его клиенты
  await says(p, 700, `/start ${slug}`, { name: "Руслан" });
  await p.idle();
  assert.match(lastFrom(700, "main-token"), /Барбершоп Тест/);
  // Потом — как это выглядит для него: панель в боте панели, с подсказкой, как посмотреть на бота глазами клиента
  await says(p, 700, `/start ${invite.split("start=")[1]}`, { source: "console", name: "Руслан" });
  await p.idle();
  assert.equal(app.role(700), "admin");
  assert.match(lastFrom(700, "admin-token"), new RegExp(`👀 <b>Как это видят клиенты:</b> откройте https://t\\.me/test_bot\\?start=${slug} и напишите как клиент`));

  // Пишет своей точке как клиент — бот зовёт мастера, карточка приходит ему же, в бот панели
  an.respond = () => needsMaster();
  await says(p, 700, "Сделаете скидку 20%?");
  await p.idle();
  const conv = convOf(app, 700);
  assert.ok(conv, "в общем боте он клиент своей точки");
  assert.equal(lastFrom(700, "main-token"), "Уточню и скоро отвечу");
  assert.ok(tg.of("sendMessage", (q) => q.chat_id === 700 && /Нужен ответ мастера/.test(q.text)).every((c) => c.token === "admin-token"));
  // Отвечает реплаем на карточку в боте панели — ответ приходит ему как клиенту, в общий бот
  await says(p, 700, "Для вас — 10%", { source: "console", reply_to_message: { message_id: refTo(app, 700, conv) } });
  await p.idle();
  assert.equal(lastFrom(700, "main-token"), "Для вас — 10%");

  // В общем боте команды панели — подсказка, а не вопрос клиента для ИИ
  const asked = an.requests.length;
  await says(p, 700, "/panel");
  await p.idle();
  assert.match(lastFrom(700, "main-token"), /^🛠 Панель мастера — в @test_admin_bot: переписки, записи и настройки точки/);
  assert.equal(an.requests.length, asked);
});

test("бот панели: старые уведомления общего бота — не ответ клиенту, пока панель в боте панели; отключили — снова отвечают", async () => {
  const p = await makePlatform();
  tg.bots[PANEL_TOKEN] = PANEL_ME;
  const { app, invite } = await createByUrl(p);
  await join(p, invite, 700);
  await says(p, 501, `/start ${p.state.venues[app.venueId].slug}`);
  an.respond = () => needsMaster();
  await says(p, 501, "Скидку дадите?");
  await p.idle();
  const conv = convOf(app, 501);
  const oldCard = refTo(app, 700, conv);

  await p.attachPanelBot(PANEL_TOKEN, { creatorId: OWNER });
  assert.deepEqual(app.state.consoleRefs, {}, "номера сообщений общего бота отложены: в боте панели у сообщений свои номера");
  // Реплай в общем боте на карточку, пришедшую до переезда, — подсказка, клиенту ничего не уходит, ИИ не зовём
  const asked = an.requests.length;
  await says(p, 700, "Дадим 5%", { reply_to_message: { message_id: oldCard } });
  await p.idle();
  assert.match(lastFrom(700, "main-token"), /^Ответить клиенту можно из бота панели @test_panel_bot/);
  assert.equal(tg.of("sendMessage", (q) => q.chat_id === 501 && /5%/.test(q.text)).length, 0);
  assert.equal(an.requests.length, asked);

  // Вернули панель в общий бот — прежние уведомления снова ответ клиенту
  await p.detachPanelBot();
  assert.equal(app.separateConsole, false);
  assert.equal(app.state.consoleRefs[`700:${oldCard}`], conv.id);
  assert.match(lastFrom(700, PANEL_TOKEN), /Панель мастера снова в @test_bot/);
  await says(p, 700, "Дадим 5%", { reply_to_message: { message_id: oldCard } });
  await p.idle();
  assert.equal(lastFrom(501, "main-token"), "Дадим 5%");
  assert.match(p.adminInvite(app.venueId, OWNER), /^https:\/\/t\.me\/test_bot\?start=adm_/);
});

test("бот панели после перезапуска подключается сам; токен отозвали — бот работает без него, владелец видит почему", async () => {
  const dir = tmpDir();
  let p = await makePlatform({ dir });
  tg.bots[PANEL_TOKEN] = PANEL_ME;
  await p.attachPanelBot(PANEL_TOKEN, { creatorId: OWNER });
  await p.stop(1000);

  p = await makePlatform({ dir, keep: true });
  assert.equal(p.sharedConsoleMe.username, "test_panel_bot");
  assert.equal(p.apps.get("v1").separateConsole, true);
  await p.stop(1000);

  tg.fail = (method, params, token) => (token === PANEL_TOKEN && method === "getMe" ? { code: 401, description: "Unauthorized" } : null);
  p = await makePlatform({ dir, keep: true });
  assert.ok(!p.sharedConsole);
  assert.equal(p.apps.get("v1").separateConsole, false, "панель — снова в общем боте");
  await press(p, OWNER, "P:panel");
  assert.match(lastShown(OWNER).text, /⚠️ Бот панели @test_panel_bot недоступен: [^\n]*Unauthorized\. Пока панель мастера — в @test_bot\./);
  assert.ok(buttons(lastShown(OWNER)).some((b) => b.callback_data === "P:unpanel"));
  tg.fail = null;
});

test("бот панели одной кнопкой (Managed Bots): Telegram создаёт бота с подставленным именем, он сам становится ботом панели", async () => {
  tg.reset();
  tg.canManageBots = true;
  const p = await makePlatform({ keep: true });
  an.reset();
  await press(p, OWNER, "P:panel");
  const create = buttons(lastShown(OWNER)).find((b) => b.url?.includes("/newbot/"));
  assert.equal(create.url, `https://t.me/newbot/test_bot/test_admin_bot?name=${encodeURIComponent("Test (admin)")}`);

  const token = "5550009:MANAGEDpanelAAAAAAAAAAAAAAAAAAAA";
  tg.managedTokens[5550009] = token;
  tg.bots[token] = { id: 5550009, is_bot: true, first_name: "Test (admin)", username: "test_admin_bot" };
  await p.handleShared({ update_id: ++upd, managed_bot: { user: user(OWNER), bot: { id: 5550009, is_bot: true, first_name: "Test (admin)", username: "test_admin_bot" } } });
  await p.idle();
  assert.deepEqual([p.state.panelBot.username, p.state.panelBot.managed], ["test_admin_bot", true]);
  assert.match(lastFrom(OWNER, "main-token"), /^✅ Бот панели @test_admin_bot подключён/);
  // Бот панели — не бот заведения: подключить его к заведению нельзя
  await assert.rejects(p.attachBot("v1", token), /бота панели/);
});

test("бот панели с сервера: node bot/cli.js panelbot — какой сейчас, подключить по токену, отключить", async () => {
  const p = await makePlatform();
  tg.bots[PANEL_TOKEN] = PANEL_ME;
  const socket = path.join(p.dir, "control.sock");
  const server = startControl(p, socket, { log: quiet });
  try {
    let r = await cli(["panelbot"], { socket });
    assert.match(r.stdout, /Бота панели нет: панель мастера в @test_bot/);
    r = await cli(["panelbot", "-"], { socket, stdin: `${PANEL_TOKEN}\n` });
    assert.match(r.stdout, /Бот панели — @test_panel_bot: в @test_bot теперь все клиенты/);
    assert.equal(p.apps.get("v1").separateConsole, true);
    r = await cli(["panelbot", "off"], { socket });
    assert.match(r.stdout, /Бот панели @test_panel_bot отключён/);
    assert.equal(p.apps.get("v1").separateConsole, false);
  } finally {
    server.close();
  }
});

test("владелец не тратит ссылку администратора, если открыл её сам", async () => {
  const p = await makePlatform();
  const { app, invite } = await createByUrl(p);
  await join(p, invite, OWNER);
  assert.match(lastTo(OWNER), /перешлите её ему/);
  const code = invite.split("adm_")[1];
  assert.ok(!app.state.invites[code].usedBy);
  await join(p, invite, 700);
  assert.equal(app.role(700), "admin");
});

test("мастер пишет другому заведению как клиент, а команды панели — по-прежнему про его заведение", async () => {
  const p = await makePlatform();
  const { app, invite } = await createByUrl(p);
  await join(p, invite, 700);

  await says(p, 700, "/start demo");
  await p.idle();
  assert.ok(texts(700).some((t) => /Это Демо-барбершоп/.test(t)), "в первом заведении он клиент");
  an.respond = () => confident("Да, работаем");
  await says(p, 700, "Вы работаете сегодня?");
  await p.idle();
  assert.equal(lastTo(700), "Да, работаем");
  assert.ok(convOf(p.apps.get("v1"), 700));

  await says(p, 700, "/panel");
  assert.match(lastShown(700).text, /Панель мастера<\/b> · Барбершоп Тест/);
  assert.equal(p.userVenue(700), app.venueId);
});

test("владелец в нескольких заведениях: над уведомлением — заведение, реплай уходит туда, откуда уведомление", async () => {
  const p = await makePlatform();
  const { app } = await createByUrl(p);
  const first = p.apps.get("v1");
  an.respond = () => needsMaster();
  await says(p, 501, "/start test");
  await says(p, 501, "Можно скидку?");
  await p.idle();
  await says(p, 502, "А скидки бывают?"); // без ссылки — первое заведение
  await p.idle();

  const [c1, c2] = cardsTo(OWNER);
  assert.match(c1.params.text, /^🏪 <b>Барбершоп Тест<\/b>\n/);
  assert.match(c2.params.text, /^🏪 <b>Демо-барбершоп «Бритва»<\/b>\n/);

  // Сейчас владелец «в» первом заведении (последнее нажатие — там), а отвечает на карточку второго
  p.enter(OWNER, "v1");
  await says(p, OWNER, "Да, 10%", { reply_to_message: { message_id: refTo(app, OWNER, convOf(app, 501)) } });
  await p.idle();
  assert.equal(lastTo(501), "Да, 10%");
  assert.equal(texts(502).includes("Да, 10%"), false);
  await says(p, OWNER, "Бывают по будням", { reply_to_message: { message_id: refTo(first, OWNER, convOf(first, 502)) } });
  await p.idle();
  assert.equal(lastTo(502), "Бывают по будням");
});

// ---------- экраны владельца ----------

test("/venues: список заведений и карточка заведения с ссылками; убрать администратора", async () => {
  const p = await makePlatform();
  const { app, invite } = await createByUrl(p);
  await join(p, invite, 700);

  await says(p, OWNER, "/venues");
  const list = lastShown(OWNER);
  assert.match(list.text, /Заведения<\/b> · 2/);
  assert.match(list.text, /Барбершоп Тест<\/b> · \?start=test · админов: 1/);
  assert.match(list.text, /Демо-барбершоп «Бритва»<\/b> · основное/);
  assert.ok(buttons(list).some((b) => b.callback_data === "P:v:v2"));

  await press(p, OWNER, "P:v:v2");
  const card = lastShown(OWNER);
  assert.match(card.text, /Администраторы: Руслан/);
  assert.match(card.text, /Для клиентов: https:\/\/t\.me\/test_bot\?start=test/);

  await press(p, OWNER, "P:inv:v2");
  const fresh = inviteIn(lastTo(OWNER));
  assert.ok(fresh && fresh !== invite, "новая ссылка администратора");

  await press(p, OWNER, "P:rm:v2:700");
  assert.match(lastShown(OWNER).text, /Убрать <b>Руслан<\/b>/);
  await press(p, OWNER, "P:rm2:v2:700");
  await p.idle();
  assert.equal(app.role(700), null);
  assert.match(lastTo(700), /больше не администратор <b>Барбершоп Тест<\/b>/);
  assert.ok(tg.of("deleteMyCommands", (q) => q.scope?.chat_id === 700).length, "меню панели убрано");

  // Не владелец этих экранов не видит: /venues для него — обычное сообщение заведению
  an.respond = () => confident("Чем помочь?");
  await press(p, 700, "P:list");
  assert.equal(tg.of("answerCallbackQuery").at(-1).params.text, "Нет доступа");
});

test("удалённое заведение: клиенты узнают, что оно больше не работает, данные — в архиве", async () => {
  const p = await makePlatform();
  const { app } = await createByUrl(p);
  an.respond = () => confident("Здравствуйте!");
  await says(p, 501, "/start test");
  await says(p, 501, "Добрый день");
  await p.idle();
  const oldButton = "v2|c:open:1";

  await press(p, OWNER, "P:del:v2");
  assert.match(lastShown(OWNER).text, /Удалить Барбершоп Тест\?/);
  await press(p, OWNER, "P:del2:v2");
  await p.idle();
  assert.equal(p.state.venues.v2, undefined);
  assert.ok(!fs.existsSync(path.join(p.dir, "venues", "v2")));
  const archived = fs.readdirSync(path.join(p.dir, "venues", "_deleted"));
  assert.equal(archived.length, 1);
  assert.ok(JSON.parse(fs.readFileSync(path.join(p.dir, "venues", "_deleted", archived[0], "state.json"), "utf8")).conversations);
  assert.ok(app.store.closed, "файл удалённого заведения больше не пишется");

  await says(p, 501, "Ау?");
  assert.match(lastTo(501), /больше не работает в этом боте/);
  await press(p, 501, oldButton);
  assert.match(tg.of("answerCallbackQuery").at(-1).params.text, /больше не работает/);
  // Дальше он, как и все без ссылки, пишет основному заведению — без ответа не остаётся
  an.respond = () => confident("Здравствуйте, это «Бритва»!");
  await says(p, 501, "Ау?");
  await p.idle();
  assert.equal(lastTo(501), "Здравствуйте, это «Бритва»!");
  // Ссылка удалённого заведения ведёт в основное
  await says(p, 503, "/start test");
  await p.idle();
  assert.ok(texts(503).some((t) => /Это Демо-барбершоп «Бритва»/.test(t)));

  // Основное заведение удалить нельзя
  await press(p, OWNER, "P:del2:v1");
  assert.match(tg.of("answerCallbackQuery").at(-1).params.text, /основное заведение/);
});

// ---------- свой бот у заведения ----------

const OWN_TOKEN = `5550001:${"A".repeat(35)}`;

test("свой бот по токену: клиенты пишут в него, общий бот подсказывает новый адрес; вернуть в общий — бот в запас", async () => {
  const p = await makePlatform();
  const { rec, app, invite } = await createByUrl(p);
  await join(p, invite, 700);
  an.respond = () => confident("Здравствуйте!");
  await says(p, 501, "/start test");
  await p.idle();

  await press(p, OWNER, "P:bot:v2");
  assert.match(lastShown(OWNER).text, /Отдельный бот для Барбершоп Тест/);
  assert.ok(!buttons(lastShown(OWNER)).some((b) => b.url?.includes("/newbot/")), "Managed Bots выключены — кнопки «создать» нет");
  await press(p, OWNER, "P:tok:v2");
  const tokenMsg = await says(p, OWNER, OWN_TOKEN);
  await p.idle();
  assert.ok(tg.of("deleteMessage", (q) => q.message_id === tokenMsg).length, "сообщение с токеном удалено");
  assert.match(lastTo(OWNER), /Бот @venue5550001_bot подключён к <b>Барбершоп Тест<\/b>/);
  assert.equal(rec.bot.mode, "own");
  assert.equal(p.clientLink(rec), "https://t.me/venue5550001_bot");
  assert.ok(tg.of("setMyDescription", (q) => /Барбершоп Тест/.test(q.description)).length, "описание бота — про заведение");
  const moved = tg.sentTo(700).at(-1);
  assert.match(moved.params.text, /теперь свой бот @venue5550001_bot/, "мастеру сказали, куда переехала панель");
  assert.equal(moved.token, "main-token");
  assert.equal(buttons(moved.params)[0].url, "https://t.me/venue5550001_bot?start=panel");

  // Клиент пишет в общий бот — ему подсказывают новый адрес
  await says(p, 501, "Есть время завтра?");
  assert.match(lastTo(501), /теперь отвечает в своём боте: @venue5550001_bot/);
  // А в своём боте ему отвечает заведение — с той же перепиской
  an.respond = () => confident("Есть, в 12:00");
  await p.handleOwn("v2", { update_id: ++upd, message: { message_id: upd, chat: { id: 501, type: "private" }, from: user(501), date: 0, text: "Есть время завтра?" } });
  await p.idle();
  const reply = tg.of("sendMessage", (q) => q.chat_id === 501).at(-1);
  assert.equal(reply.params.text, "Есть, в 12:00");
  assert.equal(reply.token, OWN_TOKEN, "ответ ушёл из своего бота");
  assert.deepEqual(convOf(app, 501).messages.filter((m) => m.role === "client").map((m) => m.text), ["/start", "Есть время завтра?"]);

  // Тот же бот другому заведению не подключить
  await assert.rejects(p.attachBot("v1", OWN_TOKEN), /уже работает у заведения v2/);

  await press(p, OWNER, "P:unbot2:v2");
  await p.idle();
  assert.equal(rec.bot.mode, "shared");
  const back = tg.sentTo(700).at(-1);
  assert.match(back.params.text, /снова в общем боте @test_bot/);
  assert.equal(back.token, OWN_TOKEN, "сказал его прежний бот — там мастер сейчас");
  assert.deepEqual(p.state.pool.map((b) => b.username), ["venue5550001_bot"]);
  assert.equal(p.clientLink(rec), "https://t.me/test_bot?start=test");

  // Из запаса бот подключается другому заведению и получает его название
  await p.assignFromPool("v1");
  assert.equal(p.state.venues.v1.bot.username, "venue5550001_bot");
  assert.equal(p.state.pool.length, 0);
  assert.ok(tg.of("setMyName", (q) => q.name === "Демо-барбершоп «Бритва»").length);
});

test("свой бот переживает перезапуск; недоступный бот — заведение работает через общий", async () => {
  const dir = tmpDir();
  let p = await makePlatform({ dir });
  await createByUrl(p);
  await p.attachBot("v2", OWN_TOKEN);
  await p.stop(1000);

  p = await makePlatform({ dir, keep: true });
  assert.ok(p.ownBots.has("v2"), "свой бот снова подключён");
  assert.equal(p.apps.get("v2").me.username, "venue5550001_bot");
  await p.stop(1000);

  // Токен отозвали — заведение не пропадает, а работает через общий бот
  tg.fail = (method, params, token) => (method === "getMe" && token === OWN_TOKEN ? { code: 401, description: "Unauthorized" } : null);
  p = await makePlatform({ dir, keep: true });
  assert.ok(!p.ownBots.has("v2"));
  assert.match(p.state.venues.v2.bot.error, /401/);
  assert.equal(p.clientLink(p.state.venues.v2), "https://t.me/test_bot?start=test");
  an.respond = () => confident("Здравствуйте!");
  await says(p, 501, "/start test");
  await p.idle();
  assert.match(lastTo(501), /Это Барбершоп Тест/);
  tg.fail = null;
});

test("Managed Bots: кнопка «создать бота» с подставленными именем и адресом, созданный бот подключается к заведению сам", async () => {
  const dir = tmpDir();
  tg.reset();
  tg.canManageBots = true;
  const p = await makePlatform({ dir, keep: true });
  an.reset();
  clock = Date.parse("2026-11-05T10:00:00Z");
  const { rec } = await createByUrl(p);

  await press(p, OWNER, "P:bot:v2");
  const create = buttons(lastShown(OWNER)).find((b) => b.url?.includes("/newbot/"));
  assert.equal(create.url, `https://t.me/newbot/test_bot/test_zapis_bot?name=${encodeURIComponent("Барбершоп Тест")}`);

  // Владелец создал бота по ссылке: Telegram присылает общему боту managed_bot, токен бот берёт сам
  const token = `5550002:${"B".repeat(35)}`;
  tg.managedTokens[5550002] = token;
  tg.bots[token] = { id: 5550002, is_bot: true, first_name: "Барбершоп Тест", username: "test_zapis_bot" };
  await p.handleShared({ update_id: ++upd, managed_bot: { user: user(OWNER), bot: { id: 5550002, is_bot: true, first_name: "Барбершоп Тест", username: "test_zapis_bot" } } });
  await p.idle();
  assert.equal(rec.bot.mode, "own");
  assert.equal(rec.bot.managed, true);
  assert.equal(p.clientLink(rec), "https://t.me/test_zapis_bot");
  assert.match(lastTo(OWNER), /Бот @test_zapis_bot подключён к <b>Барбершоп Тест<\/b>/);

  // Telegram сменил токен (replaceManagedBotToken) — бот переподключается с новым
  const token2 = `5550002:${"C".repeat(35)}`;
  tg.managedTokens[5550002] = token2;
  tg.bots[token2] = tg.bots[token];
  await p.handleShared({ update_id: ++upd, managed_bot: { user: user(OWNER), bot: { id: 5550002, is_bot: true, first_name: "Барбершоп Тест", username: "test_zapis_bot" } } });
  await p.idle();
  assert.equal(rec.bot.token, token2);

  // Бот, созданный не владельцем, к заведениям не подключается
  tg.managedTokens[5550003] = `5550003:${"D".repeat(35)}`;
  await p.handleShared({ update_id: ++upd, managed_bot: { user: user(999), bot: { id: 5550003, is_bot: true, first_name: "X", username: "x_bot" } } });
  await p.idle();
  assert.equal(p.state.pool.length, 0);
  assert.ok(!p.venueList().some((v) => v.bot?.id === 5550003));
});

// ---------- заведения из папки venues/ и управление с сервера ----------

test("файлы venues/*.json: заведение создаётся при запуске один раз, ссылки приходят владельцу", async () => {
  const dir = tmpDir();
  const seeds = tmpDir();
  fs.writeFileSync(path.join(seeds, "borodach.json"), JSON.stringify(seedData()));
  fs.writeFileSync(path.join(seeds, "broken.json"), "{ не json");
  let p = await makePlatform({ dir, env: { VENUES_DIR: seeds } });
  const rec = p.venueBySlug("borodach");
  assert.ok(rec, "ссылка — по имени файла");
  assert.equal(p.apps.get(rec.id).shop.name, "Барбершоп «Бородач»");
  assert.equal(p.apps.get(rec.id).shop.mapUrl, "https://yandex.ru/maps/org/borodach/111/");
  const note = tg.sentTo(OWNER).find((m) => /Заведение создано/.test(m.params.text));
  assert.match(note.params.text, /файл venues\/borodach\.json/);
  assert.ok(note.params.text.includes("https://t.me/test_bot?start=borodach"));
  assert.ok(inviteIn(note.params.text));
  assert.equal(p.venueList().length, 2, "сломанный файл пропущен");
  await p.stop(1000);

  // Перезапуск — второго «Бородача» нет; удалили — по тому же файлу не вернётся
  p = await makePlatform({ dir, env: { VENUES_DIR: seeds } });
  assert.equal(p.venueList().length, 2);
  await p.deleteVenue(rec.id);
  await p.stop(1000);
  p = await makePlatform({ dir, env: { VENUES_DIR: seeds } });
  assert.equal(p.venueList().length, 1);
  await p.stop(1000);
});

// Вывод команды CLI
async function cli(argv, { socket, stdin = "" } = {}) {
  const out = new PassThrough();
  const err = new PassThrough();
  let stdout = "";
  let stderr = "";
  out.on("data", (c) => (stdout += c));
  err.on("data", (c) => (stderr += c));
  const input = new PassThrough();
  input.end(stdin);
  const code = await runCli(socket ? [...argv, "--socket", socket] : argv, { env: {}, stdout: out, stderr: err, stdin: input });
  return { code, stdout, stderr };
}

test("управление с сервера: добавить заведение из файла, ссылки, администратор, удалить", async () => {
  const p = await makePlatform();
  const socket = path.join(p.dir, "control.sock");
  const server = startControl(p, socket, { log: quiet });
  await new Promise((r) => (server.listening ? r() : server.once("listening", r)));
  try {
    assert.equal(fs.statSync(socket).mode & 0o777, 0o600, "сокет — только владельцу");
    const file = path.join(p.dir, "borodach.json");
    fs.writeFileSync(file, JSON.stringify(seedData({ slug: "borodach" })));

    // Проверка файла — без бота
    let r = await cli(["check", file]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Файл в порядке: Барбершоп «Бородач»/);
    assert.match(r.stdout, /\?start=borodach/);

    r = await cli(["add", file], { socket });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Заведение создано: v2 · Барбершоп «Бородач»/);
    assert.match(r.stdout, /Ссылка для клиентов: https:\/\/t\.me\/test_bot\?start=borodach/);
    const invite = inviteIn(r.stdout);
    assert.ok(invite);
    // Ссылки пришли и владельцу в Telegram — та же ссылка администратора
    assert.ok(lastTo(OWNER).includes(invite));

    r = await cli(["list", "--json"], { socket });
    const list = JSON.parse(r.stdout);
    assert.deepEqual(list.map((v) => [v.id, v.slug]), [["v1", "demo"], ["v2", "borodach"]]);

    r = await cli(["admin", "бородач", "800", "Пётр"], { socket });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(p.apps.get("v2").role(800), "admin");
    assert.match(lastTo(800), /Вас назначили мастером <b>Барбершоп «Бородач»<\/b>/);

    r = await cli(["invite", "borodach"], { socket });
    assert.ok(inviteIn(r.stdout) && inviteIn(r.stdout) !== invite);

    r = await cli(["slug", "v2", "Borodach-Msk"], { socket });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(p.state.venues.v2.slug, "borodach-msk");
    r = await cli(["slug", "v2", "venues"], { socket });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /занимает сам бот/);

    r = await cli(["show", "нет такого"], { socket });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Нет заведения «нет такого»/);

    r = await cli(["delete", "v2"], { socket });
    assert.match(r.stdout, /Повторите с --yes/);
    assert.ok(p.state.venues.v2);
    r = await cli(["delete", "v2", "--yes"], { socket });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(p.state.venues.v2, undefined);

    // Токен — со стандартного ввода, в аргументах его нет
    r = await cli(["bot", "v1", "-"], { socket, stdin: `${OWN_TOKEN}\n` });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /теперь в своём боте @venue5550001_bot/);

    r = await cli(["status"], { socket });
    assert.match(r.stdout, /Общий бот: @test_bot/);
    assert.match(r.stdout, /Managed Bots\): выключено/);
  } finally {
    server.close();
  }
  assert.ok(!fs.existsSync(socket), "сокет убран");
  const down = await cli(["list"], { socket });
  assert.equal(down.code, 1);
  assert.match(down.stderr, /Бот не запущен/);
});

test("управление с сервера: заведение по ссылке на карточку", async () => {
  const p = await makePlatform();
  const socket = path.join(p.dir, "control.sock");
  const server = startControl(p, socket, { log: quiet });
  await new Promise((r) => (server.listening ? r() : server.once("listening", r)));
  try {
    an.respond = () => final(importedShop);
    let r = await cli(["add", "https://yandex.ru/maps/-/abc", "--slug", "kazan-test", "--quiet"], { socket });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /https:\/\/t\.me\/test_bot\?start=kazan-test/);
    assert.match(r.stdout, /проверьте имя/);
    assert.ok(!tg.sentTo(OWNER).some((m) => /Заведение создано/.test(m.params.text)), "--quiet: владельцу не пишем");

    an.respond = () => ({ status: 500, error: "overloaded" });
    r = await cli(["add", "https://yandex.ru/maps/-/abc"], { socket });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Не получилось загрузить карточку/);
  } finally {
    server.close();
  }
});

// ---------- мелочи ----------

test("ссылки заведений: латиница из названия, без «барбершоп», одинаковые различаются", async () => {
  assert.equal(slugify("Барбершоп «Бородач»"), "borodach");
  assert.equal(slugify("Chop-Chop Barbershop"), "chop-chop");
  assert.equal(slugify("Салон красоты «Ёлка»"), "elka");
  assert.equal(slugify("Барбершоп"), "barbershop");
  assert.equal(slugify("ОченьДлинноеНазваниеЗаведенияКотороеНеВлезает"), "ochendlinnoenazvaniezave");
  const p = await makePlatform();
  await p.createVenue({ shop: parseVenueData(seedData()).shop });
  await p.createVenue({ shop: parseVenueData(seedData()).shop });
  await p.createVenue({ shop: parseVenueData(seedData({ city: "" })).shop });
  assert.deepEqual(p.venueList().map((v) => v.slug), ["demo", "borodach", "borodach-moskva", "borodach-2"]);
  assert.throws(() => p.checkSlug("new"), /занимает сам бот/);
  assert.throws(() => p.checkSlug("Плохая"), /только латиница/);
});

test("данные заведения из файла: понятные ошибки", () => {
  assert.throws(() => parseVenueData([]), /не объект/);
  assert.throws(() => parseVenueData({ services: [] }), /Нет названия/);
  assert.throws(() => parseVenueData({ name: "X", slug: "Bad Slug" }), /slug/);
  const { shop, checks } = parseVenueData({ name: "Пустой", notes: ["Телефон с сайта, в карточке другой"] });
  assert.equal(shop.name, "Пустой");
  assert.equal(shop.demo, false);
  // Сначала то, без чего бот не работает, потом сомнения — и пометки из файла
  assert.deepEqual(
    checks.map((c) => [c.level, c.text.split(/[:—]/)[0].trim()]),
    [
      ["error", "График работы не указан"],
      ["error", "Нет ни одной услуги"],
      ["warn", "Имена мастеров не указаны"],
      ["warn", "Телефон с сайта, в карточке другой"],
    ]
  );
});

test("пометка заведения в кнопках: дописывается один раз и снимается", () => {
  const kb = { inline_keyboard: [[{ text: "a", callback_data: "c:open:5" }, { text: "u", url: "https://x" }], [{ text: "b", callback_data: "v3|m:panel" }]] };
  const tagged = tagMarkup(kb, "v2");
  assert.deepEqual(tagged.inline_keyboard.flat().map((b) => b.callback_data), ["v2|c:open:5", undefined, "v3|m:panel"]);
  assert.deepEqual(untag("v2|c:open:5"), { venue: "v2", data: "c:open:5" });
  assert.deepEqual(untag("m:panel"), { venue: null, data: "m:panel" });
  assert.deepEqual(parseArgs(["add", "x.json", "--slug", "s", "--quiet", "--json"]), { args: ["add", "x.json"], opts: { slug: "s", quiet: true, json: true } });
});

test("Telegram Business у владельца двух заведений: подключение — к заведению из панели, там и режим секретаря; права и отключение его не переносят", async () => {
  const p = await makePlatform({ adminBot: true });
  const { app } = await createByUrl(p);
  const demo = p.apps.get("v1");
  // Как клиент владелец пишет демо-точке, а в боте панели открыл вторую и включил там режим секретаря
  await says(p, OWNER, "/start demo");
  await p.idle();
  await press(p, OWNER, `${app.venueId}|m:settings`, { source: "console" });
  await press(p, OWNER, `${app.venueId}|s:secon`, { source: "console" });
  assert.equal(p.userVenue(OWNER), "v1");
  assert.equal(p.state.users[OWNER].admin, app.venueId);
  assert.equal(app.state.admins[OWNER].secretary.on, true);

  const connect = (extra = {}, source = "main") =>
    p.handleShared(
      {
        update_id: ++upd,
        business_connection: { id: "bcV", user: user(OWNER, "Виктор"), user_chat_id: OWNER, date: 1000, rights: { can_reply: true, can_read_messages: true }, is_enabled: true, ...extra },
      },
      source
    );

  // Бот панели подключить нельзя: он скажет, кого подключить, и ничего не запомнит
  await connect({ id: "bcPanel" }, "console");
  assert.match(lastFrom(OWNER, "admin-token"), /^Этот бот — только панель мастера[\s\S]*Подключите вместо него @test_bot/);
  assert.equal(p.state.business.bcPanel, undefined);
  assert.ok(p.sharedApps().every((a) => !a.state.businessConnections.bcPanel));

  await connect();
  assert.equal(p.state.business.bcV, app.venueId);
  assert.ok(app.state.businessConnections.bcV);
  assert.equal(demo.state.businessConnections.bcV, undefined);
  const hello = tg.of("sendMessage", (q) => q.chat_id === OWNER && /Бот подключён/.test(q.text)).at(-1);
  assert.equal(hello.token, "main-token");
  assert.match(hello.params.text, /^🏪 <b>Барбершоп Тест<\/b>\n✅ <b>Бот подключён к вашему Telegram\.<\/b>/);
  assert.match(hello.params.text, /Клиентам бот отвечает от точки «Барбершоп Тест» — той, чью панель вы открывали последней\./);

  // Клиент пишет владельцу в личку — отвечает секретарь второй точки
  an.respond = () => final({ reply: "Стрижка — 1 500 ₽.", confidence: 0.95, handoff: false, handoff_reason: "", hold: "", personal: false });
  await p.handleShared({
    update_id: ++upd,
    business_message: { business_connection_id: "bcV", message_id: 7002, chat: { id: 611, type: "private", first_name: "Анна" }, from: user(611, "Анна"), date: 0, text: "Сколько стоит стрижка?" },
  });
  await p.idle();
  assert.match(an.requests.at(-1).body.system[0].text, /^Ты ведёшь переписку с клиентами точки «Барбершоп Тест» в личном Telegram её администратора/);
  assert.equal(tg.of("sendMessage", (q) => q.business_connection_id === "bcV" && q.chat_id === 611).at(-1)?.params.text, "Стрижка — 1 500 ₽.");

  // Открыл панель демо-точки и поменял права, потом отключил бота — подключение там же, где было
  await press(p, OWNER, "v1|m:settings", { source: "console" });
  await press(p, OWNER, "v1|m:settings", { source: "console" });
  assert.equal(p.state.users[OWNER].admin, "v1");
  await connect({ rights: { can_reply: true } });
  assert.equal(p.state.business.bcV, app.venueId);
  assert.equal(app.state.businessConnections.bcV.rights.can_read_messages, undefined);
  await connect({ is_enabled: false });
  assert.equal(p.state.business.bcV, app.venueId);
  assert.equal(app.state.businessConnections.bcV.enabled, false);
  // Подключил снова — подключение у демо-точки, а из второй ушло: её панель не скажет, что бот подключён
  await connect({ date: 2000 });
  assert.equal(p.state.business.bcV, "v1");
  assert.ok(demo.state.businessConnections.bcV);
  assert.equal(app.state.businessConnections.bcV, undefined);
  assert.match(lastFrom(OWNER, "main-token"), /^🏪 <b>Демо-барбершоп «Бритва»<\/b>\n✅ <b>Бот подключён/);
});

test("Telegram Business у владельцев точек: приглашение закрепляет за человеком заведение — бот отвечает его клиентам от его имени, в каком порядке ни подключай", async () => {
  const p = await makePlatform({ adminBot: true });
  const { app } = await createByUrl(p);
  const demo = p.apps.get("v1");
  const connect = (uid, name, id) =>
    p.handleShared({
      update_id: ++upd,
      business_connection: { id, user: user(uid, name), user_chat_id: uid, date: 1000, rights: { can_reply: true, can_read_messages: true }, is_enabled: true },
    });
  const clientWrites = (connId, chat, text) =>
    p.handleShared({
      update_id: ++upd,
      business_message: { business_connection_id: connId, message_id: ++upd, chat: { id: chat, type: "private", first_name: "Анна" }, from: user(chat, "Анна"), date: 0, text },
    });
  const accept = async (invite, uid, name) => {
    await says(p, uid, `/start ${invite.split("start=")[1]}`, { source: "console", name });
    await p.idle();
  };

  // Ольга подключила «Ваш мастер» как секретаря, ещё не открыв приглашение: бот не знает, от какой точки отвечать, и молчит
  await connect(820, "Ольга", "bcO");
  assert.match(lastFrom(820, "main-token"), /^Бот подключён к вашему Telegram, но пока молчит: вы ещё не администратор ни одной точки в нём/);
  assert.equal(p.state.business.bcO, "v1");
  assert.equal(demo.state.businessConnections.bcO.allowed, false);
  await clientWrites("bcO", 821, "Здравствуйте, есть время завтра?");
  await p.idle();
  assert.equal(an.requests.length, 1, "только разбор карточки при создании заведения");
  assert.equal(tg.of("sendMessage", (q) => q.chat_id === 821).length, 0, "за «Бритву» бот не ответил");

  // Открыла приглашение — подключение само переехало в её точку: переподключать не нужно
  await accept(p.adminInvite(app.venueId, OWNER), 820, "Ольга");
  const welcome = tg.of("sendMessage", (q) => q.chat_id === 820 && /Добро пожаловать/.test(q.text)).at(-1);
  assert.equal(welcome.token, "admin-token");
  assert.doesNotMatch(welcome.params.text, /Ответы в вашем Telegram/, "уже подключила — как подключить, не объясняем");
  assert.equal(p.state.business.bcO, app.venueId);
  assert.equal(app.state.businessConnections.bcO.allowed, true);
  assert.equal(demo.state.businessConnections.bcO, undefined);
  assert.match(lastFrom(820, "main-token"), /^✅ <b>Бот подключён к вашему Telegram\.<\/b>/, "одна точка — без названия и «как сменить»");
  assert.match(lastFrom(820, "admin-token"), /🗣 <b>Режим секретаря<\/b> · выключен[\s\S]*👤 Имя: <b>Ольга<\/b>/);

  // Включила режим секретаря — клиентам в её личке бот отвечает от её имени, за её точку
  await press(p, 820, `${app.venueId}|s:secon`, { source: "console" });
  an.respond = () => final({ reply: "Здравствуйте! Завтра есть 12:00 и 16:00.", confidence: 0.95, handoff: false, handoff_reason: "", hold: "", personal: false });
  await clientWrites("bcO", 821, "А на завтра запишете?");
  await p.idle();
  const sys = an.requests.at(-1).body.system[0].text;
  assert.match(sys, /^Ты ведёшь переписку с клиентами точки «Барбершоп Тест» в личном Telegram её администратора/);
  assert.match(sys, /Администратора зовут Ольга/);
  assert.equal(tg.of("sendMessage", (q) => q.business_connection_id === "bcO" && q.chat_id === 821).at(-1)?.params.text, "Здравствуйте! Завтра есть 12:00 и 16:00.");

  // Ирина — в обычном порядке: приглашение подсказывает, какого бота подключить; подключение — сразу в её точку
  await accept(p.adminInvite(app.venueId, OWNER), 822, "Ирина");
  assert.match(lastFrom(822, "admin-token"), /📱 <b>Ответы в вашем Telegram:<\/b> чтобы бот отвечал и клиентам, которые пишут вам в личные сообщения, — от вашего имени, — подключите @test_bot к своему аккаунту/);
  await connect(822, "Ирина", "bcI");
  assert.equal(p.state.business.bcI, app.venueId);
  assert.equal(app.state.businessConnections.bcI.allowed, true);
  assert.match(lastFrom(822, "main-token"), /^✅ <b>Бот подключён к вашему Telegram\.<\/b>/);
});

// ---------- Клиент и панель в нескольких заведениях ----------

const panel = { source: "console" };
const startInvite = (p, uid, link) => says(p, uid, "/start@test_admin_bot " + link.split("start=")[1], panel);
const choices = (p, uid) => [p.state.users[uid]?.venue, p.state.users[uid]?.admin];

test("каждое принятое приглашение выбирает точку в обоих ботах, переход по панели и отказы — нет", async () => {
  const p = await makePlatform({ adminBot: true });
  const a = await createByUrl(p);
  const b = await createByUrl(p, { ...importedShop, name: "Студия Б" });
  const first = p.adminInvite("v1", OWNER);
  await startInvite(p, 700, first);
  assert.deepEqual(choices(p, 700), ["v1", "v1"], "явно выбрана даже первая (legacy) точка");
  assert.notEqual(p.apps.get("v1").state.admins[OWNER].notify, false);

  await startInvite(p, 700, a.invite);
  assert.deepEqual(choices(p, 700), [a.rec.id, a.rec.id]);
  assert.match(lastTo(700), /В клиентском боте теперь выбрана эта же точка/);
  await startInvite(p, 700, b.invite);
  assert.deepEqual(choices(p, 700), [b.rec.id, b.rec.id]);
  assert.equal(lastFrom(700, "main-token"), "", "без сообщений в личный клиентский чат");
  assert.equal(a.app.role(700), "admin");
  assert.equal(b.app.role(700), "admin");

  const expired = p.adminInvite(a.rec.id, OWNER);
  clock += 8 * 86400000;
  for (const link of [a.invite, expired, a.invite + "-missing"]) {
    await startInvite(p, 700, link);
    assert.match(lastTo(700), /недействительна/);
    assert.deepEqual(choices(p, 700), [b.rec.id, b.rec.id]);
  }
  await press(p, 700, a.rec.id + "|m:panel", panel);
  assert.deepEqual(choices(p, 700), [b.rec.id, a.rec.id]);
  await p.stop();

  const q = await makePlatform({ adminBot: true, dir: p.dir, keep: true });
  assert.deepEqual(choices(q, 700), [b.rec.id, a.rec.id]);
  an.respond = () => confident("Работаем");
  await says(q, 700, "Открыто?");
  await q.idle();
  assert.ok(convOf(q.apps.get(b.rec.id), 700));
  assert.equal(convOf(q.apps.get(a.rec.id), 700), null);
});

test("в одном боте использованная и просроченная ссылки не уводят клиента из другого заведения", async () => {
  const p = await makePlatform();
  const { invite, rec, app } = await createByUrl(p);
  await join(p, invite, 700);
  assert.deepEqual(choices(p, 700), [rec.id, rec.id]);
  await says(p, 501, "/start demo");
  const expired = p.adminInvite(rec.id, OWNER);
  clock += 8 * 86400000;
  for (const link of [invite, expired]) {
    await join(p, link, 501);
    assert.equal(p.userVenue(501), "v1");
    assert.equal(app.role(501), null);
  }
});

test("два действующих клиента — явный выбор и основная точка — переживают чужие приглашения и перезапуск", async () => {
  const p = await makePlatform({ adminBot: true });
  const a = await createByUrl(p);
  const b = await createByUrl(p, { ...importedShop, name: "Студия Б" });
  p.setDefault(b.rec.id);
  await says(p, 501, "/start " + a.rec.slug);
  await says(p, 502, "/start");
  await p.idle();
  await startInvite(p, 700, a.invite);
  await startInvite(p, 700, b.invite);
  await p.stop();
  const q = await makePlatform({ adminBot: true, dir: p.dir, keep: true });
  assert.equal(q.state.defaultVenue, b.rec.id);
  assert.equal(q.state.users[501].venue, a.rec.id);
  assert.equal(q.state.users[502]?.venue, undefined);
  assert.deepEqual(choices(q, 700), [b.rec.id, b.rec.id]);
  an.respond = () => confident("Открыто");
  for (const [uid, target, other] of [[501, a, b], [502, b, a]]) {
    assert.equal(q.userVenue(uid), target.rec.id);
    await says(q, uid, "Вы работаете?");
    await q.idle();
    const app = q.apps.get(target.rec.id);
    assert.equal(app.role(uid), null);
    assert.equal(convOf(app, uid).id, convOf(target.app, uid).id);
    assert.equal(convOf(q.apps.get(other.rec.id), uid), null);
    assert.ok(JSON.stringify(an.requests.at(-1).body.system).includes(app.shop.name));
  }
});

const demo = (p, action) => press(p, OWNER, "P:demo:" + action, panel);
const answerText = () => tg.of("answerCallbackQuery").at(-1)?.params.text;
const confirmButton = () => {
  const button = buttons(lastShown(OWNER)).find((b) => b.callback_data?.startsWith("P:demo:confirm:"));
  assert.ok(button, "владельцу показано подтверждение");
  return button.callback_data;
};

test("демо — та же клиентская ссылка без приглашения, прав или изменения выбора", async () => {
  const p = await makePlatform({ adminBot: true });
  const { app, rec } = await createByUrl(p, { ...importedShop, name: "Тест & <Зал>" });
  await says(p, OWNER, "/start demo");
  await p.idle();
  const before = choices(p, OWNER);
  const invites = structuredClone(app.state.invites);
  await press(p, OWNER, "P:v:" + rec.id, panel);
  const card = lastShown(OWNER);
  assert.equal(buttons(card).find((b) => /Открыть как клиент/.test(b.text)).url, p.clientLink(rec));
  assert.ok(buttons(card).some((b) => b.callback_data === "P:inv:" + rec.id));
  const share = buttons(card).find((b) => /Поделиться демо/.test(b.text));
  await press(p, OWNER, share.callback_data, panel);
  const message = lastShown(OWNER);
  assert.match(message.text, /Тест &amp; &lt;Зал&gt;/);
  assert.deepEqual(message.text.match(/https:\/\/\S+/g), [p.clientLink(rec)]);
  assert.doesNotMatch(message.text, /adm_|own_|приглашен|Проверьте/);
  assert.equal(buttons(message).length, 0);
  assert.deepEqual(app.state.invites, invites);
  assert.deepEqual(choices(p, OWNER), before);
  await says(p, 501, "/start " + rec.slug);
  await p.idle();
  assert.equal(app.role(501), null);
  await says(p, 501, "/settings", panel);
  assert.match(lastTo(501), /Доступ выдаёт/);
  app.shop.name = "Студия https://example.com";
  await press(p, OWNER, share.callback_data, panel);
  assert.match(answerText(), /название/);
  assert.deepEqual(lastShown(OWNER), message);
});

test("диагностика видит прямой чат без ссылки, поиск и страницы без Business и Авито", async () => {
  const p = await makePlatform({ adminBot: true });
  const app = p.apps.get("v1");
  await says(p, 501, "/start", { name: "Иван & <Пётр>" });
  await p.idle();
  assert.equal(p.state.users[501], undefined);
  app.getConv({ kind: "business", connId: "bc1", chatId: 881 }, user(881));
  app.getConv({ kind: "avito", chatId: 882 }, user(882));
  for (let i = 601; i <= 612; i++) p.enter(i, "v1");
  await says(p, OWNER, "/venues", panel);
  const entry = buttons(lastShown(OWNER)).find((b) => /Пользователи/.test(b.text));
  await press(p, OWNER, entry.callback_data, panel);
  assert.match(lastShown(OWNER).text, /1\/2/);
  const pages = [lastShown(OWNER)];
  await demo(p, "users:1");
  pages.push(lastShown(OWNER));
  const links = pages.flatMap(buttons).map((b) => b.callback_data);
  assert.ok(links.includes("P:demo:user:501"));
  assert.ok(links.includes("P:demo:user:612"));
  assert.ok(!links.some((l) => /:88[12]$/.test(l)));
  await demo(p, "find");
  await says(p, OWNER, "иван", panel);
  assert.ok(buttons(lastShown(OWNER)).some((b) => b.callback_data === "P:demo:user:501"));
  await demo(p, "user:501");
  assert.match(lastShown(OWNER).text, /Иван &amp; &lt;Пётр&gt;/);
  assert.match(lastShown(OWNER).text, /основная, без выбора/);
  assert.equal(p.state.users[501], undefined);
  assert.equal(app.role(501), null);
  for (const screen of [...pages, lastShown(OWNER)]) {
    assert.ok(buttons(screen).every((b) => !b.callback_data || Buffer.byteLength(b.callback_data) <= 64));
  }
});

test("ручная смена по подтверждению сохраняет роль, режим, панель, историю и Business без отправки клиенту", async () => {
  const p = await makePlatform({ adminBot: true });
  const { rec, app, invite } = await createByUrl(p);
  await startInvite(p, 700, invite);
  await says(p, 700, "/start");
  await p.idle();
  p.setMode(700, "test-mode");
  p.state.business.bc = rec.id;
  app.state.businessConnections.bc = { id: "bc", userId: 700, enabled: true, allowed: true, rights: { can_reply: true } };
  const before = JSON.stringify(app.state);
  const count = tg.sentTo(700).length;
  await demo(p, "user:700");
  assert.match(lastShown(OWNER).text, /может отвечать/);
  await demo(p, "pick:700");
  assert.ok(buttons(lastShown(OWNER)).some((b) => b.callback_data === "P:demo:move:700:v1"));
  await demo(p, "move:700:v1");
  assert.equal(p.userVenue(700), rec.id);
  const ok = confirmButton();
  await press(p, OWNER, ok, panel);
  assert.deepEqual(choices(p, 700), ["v1", rec.id]);
  assert.equal(p.mode(700), "test-mode");
  assert.equal(JSON.stringify(app.state), before);
  assert.equal(p.state.business.bc, rec.id);
  assert.equal(app.role(700), "admin");
  assert.equal(p.apps.get("v1").role(700), null);
  assert.equal(convOf(p.apps.get("v1"), 700), null);
  assert.equal(tg.sentTo(700).length, count);
  await press(p, OWNER, ok, panel);
  assert.match(answerText(), /устарело/);
  await says(p, 700, "/start " + rec.slug);
  await p.idle();
  assert.equal(p.userVenue(700), rec.id);
});

test("можно явно выбрать текущую основную, а чужая, просроченная и устаревшая кнопки не меняют маршрут", async () => {
  const p = await makePlatform({ adminBot: true, env: { OWNER_IDS: OWNER + ",101" } });
  const { rec } = await createByUrl(p);
  await says(p, 501, "/start");
  await p.idle();
  await demo(p, "move:501:v1");
  const ok = confirmButton();
  await press(p, 101, ok, panel);
  assert.match(answerText(), /устарело/);
  await press(p, 501, ok, panel);
  assert.equal(answerText(), "Нет доступа");
  await press(p, OWNER, ok);
  assert.match(answerText(), /в боте панели/);
  assert.equal(p.state.users[501], undefined);
  await press(p, OWNER, ok, panel);
  p.setDefault(rec.id);
  assert.equal(p.userVenue(501), "v1");
  await demo(p, "move:501:" + rec.id);
  const later = confirmButton();
  clock += 6 * 60000;
  await press(p, OWNER, later, panel);
  assert.match(answerText(), /устарело/);
  assert.equal(p.userVenue(501), "v1");
  await demo(p, "move:501:" + rec.id);
  const stale = confirmButton();
  await says(p, 501, "/start " + rec.slug);
  await p.idle();
  await press(p, OWNER, stale, panel);
  assert.match(answerText(), /устарело/);
  await demo(p, "move:501:v1");
  const cancel = confirmButton();
  await demo(p, "user:501");
  await press(p, OWNER, cancel, panel);
  assert.match(answerText(), /устарело/);
  assert.equal(p.userVenue(501), rec.id);
});

test("смена и сброс закрыты без отдельной панели, на чужих экранах, в своём боте точки и после её удаления", async () => {
  const p = await makePlatform();
  const { rec } = await createByUrl(p);
  await says(p, 501, "/start demo");
  await p.idle();
  const change = "P:demo:move:501:" + rec.id;
  await press(p, OWNER, change);
  assert.match(answerText(), /отдельного бота панели/);
  await press(p, OWNER, "P:demo:reset:v1");
  assert.match(answerText(), /отдельного бота панели/);
  tg.bots[PANEL_TOKEN] = PANEL_ME;
  await p.attachPanelBot(PANEL_TOKEN);
  const before = choices(p, 501);
  await p.handleShared({ callback_query: { id: "bad", from: user(OWNER), data: change,
    message: { message_id: 3, chat: { id: 501, type: "private" } } } }, "console");
  assert.match(answerText(), /личном чате/);
  await press(p, OWNER, change, panel);
  const confirm = confirmButton();
  await p.attachBot(rec.id, OWN_TOKEN);
  await press(p, OWNER, confirm, panel);
  assert.match(answerText(), /устарело/);
  await press(p, OWNER, change, panel);
  assert.match(answerText(), /недоступна/);
  await p.deleteVenue(rec.id);
  await demo(p, "share:" + rec.id);
  assert.match(answerText(), /недоступно/);
  assert.deepEqual(choices(p, 501), before);
});

test("приглашение обрабатывается один раз до ожидания Telegram, новый выбор остаётся в силе", async () => {
  const p = await makePlatform({ adminBot: true });
  const { app, rec, invite } = await createByUrl(p);
  const code = invite.split("adm_")[1];
  for (const bad of [invite + " ещё", invite + "?bad"]) {
    await startInvite(p, 503, bad);
    assert.equal(p.state.users[503], undefined);
  }
  await says(p, 503, "/start@other_bot adm_" + code, panel);
  await says(p, 503, "/start adm_constructor", panel);
  assert.equal(p.state.users[503], undefined);
  await join(p, invite, 503);
  assert.match(lastTo(503), /Панель мастера теперь/);
  assert.equal(app.state.invites[code].usedBy, undefined);
  const expired = p.adminInvite(rec.id, OWNER);
  clock += 7 * 86400000;
  let release;
  app.setCommands = () => new Promise((resolve) => { release = resolve; });
  const accepting = startInvite(p, 503, invite);
  assert.deepEqual(choices(p, 503), [rec.id, rec.id]);
  assert.equal(app.state.invites[code].usedBy, 503, "ровно на границе срока");
  assert.equal(convOf(app, 503), null);
  clock++;
  await startInvite(p, 504, expired);
  await startInvite(p, 505, invite);
  for (const uid of [504, 505]) {
    assert.equal(app.role(uid), null);
    assert.equal(p.state.users[uid], undefined);
  }
  await says(p, 503, "/start demo");
  release();
  await accepting;
  await p.idle();
  assert.deepEqual(choices(p, 503), ["v1", rec.id]);
  assert.doesNotMatch(lastFrom(503, "admin-token"), /теперь выбрана эта же точка/);
});

const { createBooking, freeStarts } = require("../bot/schedule");

function demoBooking(app, c, time) {
  const result = createBooking(app.state, app.shop, {
    date: "2026-11-06", time, serviceId: app.shop.services[0].id, now: clock,
    client: { key: c.id, tgId: c.client.id, name: "Иван" },
  });
  assert.equal(result.ok, true, result.error);
  return result.booking;
}

test("сброс своего демо удаляет только прямой чат и все его записи, старые кнопки и ответы безопасны после рестарта", async () => {
  const p = await makePlatform({ adminBot: true });
  const { app, rec, invite } = await createByUrl(p);
  app.shop.demoBusy = false;
  await startInvite(p, 700, invite);
  await says(p, OWNER, "/start " + rec.slug);
  await says(p, OWNER, "/start demo");
  await says(p, 501, "/start " + rec.slug);
  await p.idle();
  const me = convOf(app, OWNER);
  const other = convOf(app, 501);
  const legacy = p.apps.get("v1");
  assert.equal(convOf(legacy, OWNER).id, me.id, "одинаковые локальные ID в разных точках");
  const biz = app.getConv({ kind: "business", connId: "bc", chatId: OWNER }, user(OWNER));
  const avito = app.getConv({ kind: "avito", chatId: OWNER }, user(OWNER));
  me.phone = "old-phone";
  app.pushMessage(me, { role: "client", text: "Старый вопрос про бороду" });
  me.unsent = { text: "Старый ответ" };
  me.status = "admin";
  me.handledBy = 700;
  Object.assign(app.state.admins[700], { relayTo: me.id, mode: "await_edit", focus: "dialog" });
  app.state.admins[OWNER].relayTo = other.id;
  other.status = "admin";
  other.handledBy = OWNER;
  app.state.consoleRefs = { [OWNER + ":300"]: me.id, [OWNER + ":301"]: other.id };
  app.state.refsStash = { 9: { "700:11": me.id, "700:12": other.id } };
  const b = demoBooking(app, me, "10:00");
  const cancelled = demoBooking(app, me, "11:00");
  cancelled.status = "cancelled";
  const past = demoBooking(app, me, "12:00");
  past.date = "2026-10-25";
  demoBooking(app, other, "13:00");
  demoBooking(app, biz, "14:00");
  demoBooking(app, avito, "15:00");
  const times = () => freeStarts(app.state, app.shop, { date: b.date, staffId: b.staffId, slots: b.slots, now: clock });
  assert.ok(!times().includes(b.start));

  const before = structuredClone(app.state);
  const adjacent = structuredClone(legacy.state);
  const selection = structuredClone(p.state.users);
  const sent = tg.of("sendMessage").length;
  await demo(p, "reset:" + rec.id);
  const preview = lastShown(OWNER).text;
  assert.match(preview, /Ваши записи — 3/);
  assert.match(preview, /активна/);
  assert.match(preview, /отменена/);
  assert.match(preview, /прошла/);
  assert.doesNotMatch(preview, /B4|B5|B6/);
  assert.deepEqual(app.state, before, "предпросмотр без изменений");
  const ok = confirmButton();
  await press(p, OWNER, ok, panel);
  assert.match(answerText(), /сброшено/);
  assert.equal(tg.of("sendMessage").length, sent, "нет уведомлений об отмене");
  assert.equal(app.keyIndex.has(me.key), false);
  assert.equal(app.conv(me.id), null);
  assert.ok(times().includes(b.start));
  assert.deepEqual(p.state.users, selection);
  assert.deepEqual(legacy.state, adjacent);
  delete before.conversations[me.id];
  before.bookings = before.bookings.slice(3);
  before.admins[700].relayTo = null;
  before.admins[700].focus = "setup";
  before.consoleRefs[OWNER + ":300"] = "deleted";
  before.refsStash[9]["700:11"] = "deleted";
  assert.deepEqual(app.state, before, "остальные записи, разговоры, роли и настройки не изменились");
  await p.stop();

  const q = await makePlatform({ adminBot: true, dir: p.dir, keep: true });
  const clean = q.apps.get(rec.id);
  assert.equal(convOf(clean, OWNER), null);
  assert.equal(clean.state.bookings.length, 3);
  assert.ok(convOf(q.apps.get("v1"), OWNER));
  const recipientCount = tg.sentTo(501).length;
  await says(q, OWNER, "Ответ на стёртое уведомление", { ...panel, reply_to_message: { message_id: 300 } });
  assert.match(lastTo(OWNER), /переписка удалена/);
  assert.equal(tg.sentTo(501).length, recipientCount);
  await says(q, OWNER, "/start " + rec.slug);
  await q.idle();
  an.respond = () => confident("Работаем");
  await says(q, OWNER, "Открыто?");
  await q.idle();
  const fresh = convOf(clean, OWNER);
  assert.notEqual(fresh.id, me.id);
  assert.equal(fresh.status, "bot");
  assert.doesNotMatch(JSON.stringify(an.requests.at(-1).body), /old-phone|Старый вопрос|Старый ответ/);
  await press(q, OWNER, "v1|m:panel", panel);
  q.setMode(OWNER, "await_venue");
  const active = structuredClone(q.state.users[OWNER]);
  await press(q, OWNER, rec.id + "|c:take:" + me.id, panel);
  assert.match(answerText(), /Переписка не найдена/);
  await press(q, OWNER, rec.id + "|b:cx2:" + b.id, panel);
  assert.match(answerText(), /не найдена/);
  assert.deepEqual(q.state.users[OWNER], active, "старые кнопки не переключают панель и не прерывают ввод");
  await press(q, OWNER, ok, panel);
  assert.match(answerText(), /устарело/);
  assert.deepEqual(q.state.users[OWNER], active);
  assert.equal(convOf(clean, OWNER), fresh);
});

test("сброс требует свежего подтверждения, проверяет владельца, диалог и записи, откатывает ошибку сохранения", async () => {
  const p = await makePlatform({ adminBot: true });
  const { app, rec } = await createByUrl(p);
  const reset = "reset:" + rec.id;
  await demo(p, reset);
  assert.match(answerText(), /нет демо/);
  assert.equal(convOf(app, OWNER), null);
  await says(p, OWNER, "/start " + rec.slug);
  await p.idle();
  const me = convOf(app, OWNER);
  app.shop.demoBusy = false;
  await demo(p, reset);
  const old = confirmButton();
  const b = demoBooking(app, me, "12:00");
  await press(p, OWNER, old, panel);
  assert.match(answerText(), /изменились/);
  b.client.tgId = 777;
  await demo(p, reset);
  assert.match(answerText(), /однозначно/);
  b.client.tgId = OWNER;

  await demo(p, reset);
  const before = confirmButton();
  app.pushMessage(me, { role: "client", text: "Другой вопрос" });
  await press(p, OWNER, before, panel);
  assert.match(answerText(), /изменились/);
  await demo(p, reset);
  const ok = confirmButton();
  await press(p, 501, ok, panel);
  assert.equal(answerText(), "Нет доступа");
  const flush = app.store.flush;
  app.store.flush = () => { throw new Error("нет места"); };
  await press(p, OWNER, ok, panel);
  app.store.flush = flush;
  assert.match(answerText(), /Не удалось сохранить/);
  assert.equal(convOf(app, OWNER), me);
  assert.deepEqual(app.state.bookings, [b]);
  await press(p, OWNER, ok, panel);
  assert.match(answerText(), /устарело/);
  await demo(p, reset + ":501");
  assert.match(answerText(), /Некорректная/);
});

test("сброс не опережает приветствие, ответ бота, операцию мастера и напоминание", async () => {
  const p = await makePlatform({ adminBot: true });
  const { app, rec } = await createByUrl(p);
  const reset = "reset:" + rec.id;
  await says(p, OWNER, "/start " + rec.slug);
  await p.idle();
  const c = convOf(app, OWNER);
  await demo(p, reset);
  const ok = confirmButton();
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  app.run(() => wait);
  await press(p, OWNER, ok, panel);
  assert.match(answerText(), /обрабатывает/);
  release();
  await p.idle();
  for (const set of [app.busy, app.rerun, app.holding]) {
    set.add(c.id);
    await demo(p, reset);
    assert.match(answerText(), /обрабатывает/);
    set.delete(c.id);
  }
  app.schedule(c.id, 60000);
  await demo(p, reset);
  assert.match(answerText(), /обрабатывает/);
  app.cancelScheduled(c.id);
  const original = app.onMessage;
  app.onMessage = () => new Promise((resolve) => { release = resolve; });
  const incoming = app.handleUpdate({ message: {} }, "console");
  await demo(p, reset);
  assert.match(answerText(), /обрабатывает/);
  release();
  await incoming;
  app.onMessage = original;
  assert.equal(convOf(app, OWNER), c);
  await demo(p, reset);
  await press(p, OWNER, confirmButton(), panel);
  assert.equal(convOf(app, OWNER), null);
});

test("карточка различает автора последней реплики по времени, ведущего и историю другой точки", async () => {
  const p = await makePlatform({ adminBot: true });
  const { rec, app } = await createByUrl(p);
  const c = app.getConv({ kind: "direct", chatId: 501 }, user(501));
  p.enter(501, rec.id);
  app.pushMessage(c, { role: "client", text: "Есть время?" });
  app.pushMessage(c, { role: "client", text: "Позже", at: clock + 1 });
  clock += 60000;
  app.pushMessage(c, { role: "bot", text: "Можно в <пятницу>" }, { after: 1 });
  assert.equal(c.messages.at(-1).text, "Позже");
  c.status = "waiting";
  c.handoff = { draft: "Не для показа" };
  await demo(p, "user:501");
  assert.match(lastShown(OWNER).text, /вопрос ждёт мастера, на остальное отвечает бот/);
  assert.match(lastShown(OWNER).text, /2026-11-05 в 13:01 МСК · бот · «Можно в &lt;пятницу&gt;»/);
  assert.doesNotMatch(lastShown(OWNER).text, /Не для показа|Позже/);
  c.status = "admin";
  c.handledBy = OWNER;
  app.pushMessage(c, { role: "client", text: "Мой телефон 123-45-67" });
  await demo(p, "user:501");
  assert.match(lastShown(OWNER).text, /ведёт мастер/);
  assert.match(lastShown(OWNER).text, /13:01 МСК · клиент/);
  assert.doesNotMatch(lastShown(OWNER).text, /123-45-67|пятницу/);
  c.session.closed = true;
  await demo(p, "user:501");
  assert.match(lastShown(OWNER).text, /завершён/);
  p.enter(501, "v1");
  await demo(p, "user:501");
  assert.match(lastShown(OWNER).text, /нет прямой переписки/);
  assert.match(lastShown(OWNER).text, /Последнее сообщение — Барбершоп Тест/);
  assert.doesNotMatch(lastShown(OWNER).text, /завершён/);
});

test("ошибка записи маршрута не меняет неявный выбор и не расходует чужие данные", async () => {
  const p = await makePlatform({ adminBot: true });
  const { rec } = await createByUrl(p);
  await says(p, 501, "/start");
  await p.idle();
  await demo(p, "move:501:" + rec.id);
  const ok = confirmButton();
  const flush = p.store.flush;
  p.store.flush = () => { throw new Error("нет места"); };
  try {
    await press(p, OWNER, ok, panel);
  } finally {
    p.store.flush = flush;
  }
  assert.match(answerText(), /Не удалось сохранить/);
  assert.equal(p.state.users[501], undefined);
  assert.equal(p.userVenue(501), "v1");
  await press(p, OWNER, ok, panel);
  assert.match(answerText(), /устарело/);
});

test("все записи видны до подтверждения многостраничного сброса, отмена сохраняет весь список", async () => {
  const p = await makePlatform({ adminBot: true });
  const app = p.apps.get("v1");
  const c = app.getConv({ kind: "direct", chatId: OWNER }, user(OWNER));
  app.state.bookings = Array.from({ length: 95 }, (_, i) => ({
    id: "B" + (i + 1), client: { key: c.id, tgId: OWNER }, date: "2026-10-25", start: 600,
    serviceName: "Стрижка & укладка", staffName: "Мастер", status: "cancelled",
  }));
  const before = shown(OWNER).length;
  await demo(p, "reset:v1");
  const preview = shown(OWNER).slice(before);
  assert.ok(preview.length > 1);
  assert.ok(preview.every((m) => m.text.length <= 4096));
  assert.ok(preview.slice(0, -1).every((m) => !buttons(m).length));
  const ok = confirmButton();
  assert.deepEqual(preview.map((m) => m.text).join(" ").match(/B\d+/g), app.state.bookings.map((b) => b.id));
  await press(p, OWNER, buttons(preview.at(-1)).find((b) => b.text === "Отмена").callback_data, panel);
  await press(p, OWNER, ok, panel);
  assert.match(answerText(), /устарело/);
  assert.equal(convOf(app, OWNER), c);
  assert.equal(app.state.bookings.length, 95);
});

test("действующий Business не переезжает при втором приглашении, свой бот не меняет общие маршруты", async () => {
  const p = await makePlatform({ adminBot: true });
  const first = await createByUrl(p);
  await startInvite(p, 700, first.invite);
  await p.handleShared({ update_id: ++upd, business_connection: {
    id: "bcA", user: user(700), user_chat_id: 700, date: 1000, rights: { can_reply: true }, is_enabled: true,
  } });
  assert.equal(p.state.business.bcA, first.rec.id);
  await startInvite(p, 700, p.adminInvite("v1", OWNER));
  await p.idle();
  assert.deepEqual(choices(p, 700), ["v1", "v1"]);
  assert.equal(p.state.business.bcA, first.rec.id);
  assert.equal(first.app.state.businessConnections.bcA.allowed, true);
  const other = await createByUrl(p, { ...importedShop, name: "Отдельный бот" });
  await p.attachBot(other.rec.id, OWN_TOKEN);
  const payload = p.adminInvite(other.rec.id, OWNER).split("start=")[1];
  await p.handleOwn(other.rec.id, { update_id: ++upd, message: {
    message_id: upd, chat: { id: 700, type: "private" }, from: user(700), date: 0, text: "/start " + payload,
  } });
  await p.idle();
  assert.equal(p.apps.get(other.rec.id).role(700), "admin");
  assert.deepEqual(choices(p, 700), ["v1", "v1"]);
  assert.equal(p.state.business.bcA, first.rec.id);
});

test("сброс заблокирован во время рассылки, после сброса свои напоминания исчезают, чужие доходят", async () => {
  const p = await makePlatform({ adminBot: true });
  const { rec, app } = await createByUrl(p);
  app.shop.demoBusy = false;
  const me = app.getConv({ kind: "direct", chatId: OWNER }, user(OWNER));
  const other = app.getConv({ kind: "direct", chatId: 503 }, user(503));
  const first = demoBooking(app, me, "10:00");
  demoBooking(app, me, "13:00");
  demoBooking(app, other, "14:00");
  const reset = "reset:" + rec.id;
  clock = Date.parse("2026-11-06T06:00:00Z");
  await demo(p, reset);
  const old = confirmButton();
  const deliver = app.deliver.bind(app);
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  app.deliver = async (...args) => {
    await hold;
    return deliver(...args);
  };
  p.checkReminders();
  await Promise.resolve();
  try {
    assert.ok(first.remindedAt);
    await press(p, OWNER, old, panel);
    assert.match(answerText(), /обрабатывает/);
    await demo(p, reset);
    assert.match(answerText(), /обрабатывает/);
  } finally {
    release();
    app.deliver = deliver;
  }
  await p.idle();
  await demo(p, reset);
  await press(p, OWNER, confirmButton(), panel);
  assert.equal(convOf(app, OWNER), null);
  const count = tg.sentTo(OWNER).length;
  clock = Date.parse("2026-11-06T09:30:00Z");
  p.checkReminders();
  await p.idle();
  assert.equal(tg.sentTo(OWNER).length, count);
  assert.match(lastTo(503), /Напоминаем/);
});
