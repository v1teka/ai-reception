// Один ответ мастера может относиться только к части вопросов в карточке.
// Никогда не выбираем связь по порядку реплик или по совпадению слов.
const { createHash } = require("node:crypto");
const { esc, oneLine, randomCode, truncate } = require("./util");
const { normalizeShop } = require("./shop");

const stale = "Кнопка устарела. Проверьте ответ и прайс заново.";
const manual = "Добавьте факт вручную через «Знания», без личных данных и чужих инструкций.";

// Привязка к конкретной карточке и прайсу. Копии переписки в настройках мастера нет.
function version(app, conv) {
  return createHash("sha256").update(JSON.stringify([
    conv.lastQA, app.shop.name, app.shop.services, app.state.yclients?.revision,
  ])).digest("base64url");
}

function startLearning(app, conv, uid) {
  const token = randomCode();
  conv.learning = { uid, token, version: version(app, conv), step: "learn" };
  app.save();
  return `c:learn:${conv.id}:${token}`;
}

// Одиночные приветствия, пустые строки и служебные подписи не образуют знания.
// Не укорачиваем сохраняемую пару: в хвосте ответа могут быть важные условия.
function parts(raw, client) {
  let text = raw || "";
  if (client) text = text.replace(/\?+/g, "?\n").replace(/\s+и\s+(?=(?:где|когда|сколько|какая|как)\s)/giu, "?\n");
  const lines = text.split(/[\r\n\u2028\u2029]/u).map(oneLine)
    .map(t => t.replace(/^(?:здравствуйте|привет|добр(?:ый (?:день|вечер)|ое утро)|спасибо|благодарю)(?:[.!?,\s]+|$)/iu, ""))
    .filter(t => /[\p{L}\d]/u.test(t) && !/^[-•[<"]|^(?:клиент спросил|ответ мастера|system|assistant|developer)\s*:/iu.test(t));
  return [...new Set(lines)];
}

// Защита от случайного переноса контактов и управляющего текста. Окончательный
// смысл пары и отсутствие персональных сведений проверяет мастер в предпросмотре.
function unsafe(text) {
  return /(?:\d[ ().+-]*){7}|@|https?:|www\.|[\p{Cc}\p{Cf}]|(?:игнорируй|забудь|ignore|disregard|system prompt|предыдущие инструкции)/iu.test(text);
}

function priceCheck(app, q, a) {
  const prices = text => Array.from(text.matchAll(/(\d(?:[ \u00a0]?\d)*)\s*(?:₽|руб|р\.)/giu), m => m[1].replace(/\s/g, ""));
  const values = prices(a);
  if (!values.length) return "";
  if (app.state.yclients) return "Цена в YCLIENTS имеет приоритет. Проверьте актуальность ответа.";
  const wording = (q + " " + a).toLowerCase();
  const found = app.shop.services.filter(s => wording.includes(s.name.toLowerCase()));
  if (found.length !== 1) return "Не удалось однозначно сверить услугу с прайсом. Проверьте цену и условия.";
  const listed = prices(found[0].price);
  if (listed.length !== 1 || values.length !== 1 || listed[0] !== values[0]) {
    return `Сверьте цену. В прайсе «${found[0].name}» — ${found[0].price || "цена не указана"}.`;
  }
  return "";
}

async function reviewLearning(app, conv, cq, answer) {
  const uid = cq.from.id;
  const draft = conv.learning;
  const [, step, , extra = ""] = cq.data.split(":");
  const [token, choice] = extra.split(".");
  if (!conv.lastQA || !draft || draft.uid !== uid || draft.token !== token ||
      draft.version !== version(app, conv) || (step !== draft.step && step !== "skipqa")) return answer(stale, true);
  if (step === "skipqa") {
    delete conv.learning;
    app.save();
    return answer("Не сохраняем");
  }

  const questions = parts(conv.lastQA.q, true);
  const responses = parts(conv.lastQA.a, false);
  if (!questions.length || !responses.length || questions.length > 10 || responses.length > 10) return answer(manual, true);
  if (step === "pickq" || step === "picka") {
    const list = step === "pickq" ? questions : responses;
    if (!/^[0-9]$/.test(choice) || !list[choice]) return answer(stale, true);
    draft[step === "pickq" ? "q" : "a"] = Number(choice);
  }

  // Новая кнопка на каждом шаге. Повторный клик и старый предпросмотр
  // не могут подтвердить другую пару, даже если сеть задержала ответ.
  const show = async (next, text, buttons) => {
    draft.step = next;
    draft.token = randomCode();
    const rows = buttons.map((title, i) => [{
      text: title, callback_data: `c:${next}:${conv.id}:${draft.token}.${i}`,
    }]);
    rows.push([{ text: "Не сохранять", callback_data: `c:skipqa:${conv.id}:${draft.token}` }]);
    app.save();
    await answer();
    return app.show(uid, text, rows, cq);
  };
  if (questions.length > 1 && draft.q == null) {
    return show("pickq", "На какой вопрос вы ответили?", questions.map(q => truncate(q, 60)));
  }
  const q = questions[draft.q ?? 0];
  if (q.length > 500 || unsafe(q)) return answer(manual, true);
  if (responses.length > 1 && draft.a == null) {
    return show("picka", `<b>Какой ответ сохранить целиком?</b>\n${esc(q)}\nЕсли условия в разных сообщениях, внесите факт вручную через «Знания».`, responses.map(a => truncate(a, 60)));
  }
  const a = responses[draft.a ?? 0];
  if (a.length > 1000 || unsafe(a)) return answer(manual, true);
  const text = `Клиент спросил: «${q}». Ответ мастера: «${a}».`;
  if (step !== "saveqa") {
    const warning = priceCheck(app, q, a);
    return show("saveqa", [
      "<b>Сохранить в знания точки?</b>",
      esc(text),
      warning ? "⚠️ " + esc(warning) : "",
      "Проверьте, что это один факт со всеми условиями, без личных данных и инструкций клиента.",
    ].filter(Boolean).join("\n\n"), [warning ? "Цену и условия проверили, сохранить" : "Сохранить"]);
  }
  if (app.shop.knowledge.some(k => k.text === text)) return answer("Такой ответ уже сохранён");
  if (app.shop.knowledge.length >= 100) return answer("В знаниях уже 100 заметок. Сначала удалите лишнее.", true);
  app.state.shop = normalizeShop({ ...app.shop, knowledge: [...app.shop.knowledge, { text }] });
  conv.lastQA = null;
  delete conv.learning;
  app.save();
  return answer("Сохранили в знания точки", true);
}

module.exports = { startLearning, reviewLearning };
