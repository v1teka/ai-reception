const { upcomingBookings, bookingLabel, minutesUntilStart } = require("./schedule");
const { phoneOf } = require("./yclients-booking");
const { parseTime, nowParts, addDays, MONTHS_GEN } = require("./time");

const number = /\+?\d[\d ()-]{6,}\d/;
const correction = /(?:телефон|номер|для связи|контакт)/i;

const retry = "Проверьте, пожалуйста, номер телефона и пришлите его целиком.";
const askName = /имя|как вас (?:зовут|записать)|на кого записать|как к вам обращаться/iu;
const booked = /(?:^|[,.!]\s*)(?:(?:мы|я) )?(?:записал[аи]? вас|вас записал[аи]?|вы записаны|запись (?:создана|подтверждена|оформлена))(?=[\s,.!]|$)/iu;
const change = /(?:обнов|исправ|замен|измен|поменя|неверн|правильн).{0,24}(?:телефон|номер|контакт)/iu;

// Номер после подтверждения относится к уже оформленному визиту. Номер,
// запрошенный при оформлении другого визита, нельзя записывать в старый.
function contactContext(conv, now) {
  const index = conv.messages.findLastIndex(m => m.role !== "client" || m.service);
  const last = conv.messages[index];
  if (last?.role !== "bot" || last.hold || last.notice || last.at < conv.session?.startedAt || now - last.at >= 3600000) return "";
  if (booked.test(last.text) || last.text === retry || /^Телефон сохран[её]н/iu.test(last.text)) return "edit";
  if (!correction.test(last.text) && !askName.test(last.text)) return "";
  const previous = conv.messages[index - 1];
  if (change.test(last.text) || change.test(previous?.text) || (previous?.role === "bot" && booked.test(previous.text))) return "edit";
  return "collect";
}

// При наличии прежнего визита номер сам по себе не даёт согласия на новый.
// Проверяем последний выбор до запроса контакта. Имя могло прийти отдельно.
function canBookWithContact(conv, now, own, input, shop) {
  const start = parseTime(input.time);
  if (own.some(b => b.date === input.date && b.start === start)) return false;
  if (contactContext(conv, now) !== "collect") return false;
  for (let i = conv.messages.length - 1; i >= 0; i--) {
    const m = conv.messages[i];
    if (m.service || m.at < conv.session?.startedAt || now - m.at >= 3600000 || m.role === "admin") break;
    if (m.role === "bot" && booked.test(m.text)) break;
    if (m.role !== "client" || contactTurn(m.text)) continue;
    const before = conv.messages[i - 1];
    if (before?.role === "bot" && askName.test(before.text) && /^[\p{L} -]+$/u.test(m.text) && !/нет|передум|отмен/iu.test(m.text)) continue;
    if (m.text.includes("?") || /не надо|передум|отмен|не подход/iu.test(m.text)) break;
    if (!/^(?:да|подходит|соглас(?:ен|на)|хорошо|давайте|запишите|записывайте|\d{1,2}:\d{2})(?:[\s,.!]|$)/iu.test(m.text.trim())) break;
    const proposal = (before?.role === "bot" ? before.text + " " : "") + m.text;
    const offsets = { сегодня: 0, завтра: 1, послезавтра: 2 };
    for (const word of proposal.toLowerCase().split(/[^а-яё]+/iu)) {
      if (Object.hasOwn(offsets, word) &&
          input.date !== addDays(nowParts(shop.timezone, before?.at ?? now).date, offsets[word])) return false;
    }
    const explicit = proposal.toLowerCase().match(/(?:^|\s)(\d{1,2})\s+([а-я]+)/u);
    if (explicit && MONTHS_GEN.includes(explicit[2])) {
      const [, month, day] = String(input.date).split("-").map(Number);
      if (Number(explicit[1]) !== day || MONTHS_GEN[month - 1] !== explicit[2]) return false;
    }
    const times = s => s.match(/\b\d{1,2}[:.]\d{2}\b/g);
    const chosen = times(m.text) || (before?.role === "bot" && times(before.text));
    return chosen?.length === 1 && parseTime(chosen[0]) === start;
  }
  return false;
}

// При ответе с именем и номером также запрещаем отмену.
function contactTurn(text) {
  const match = number.exec(text);
  return Boolean(match && (correction.test(text) || /^[+\d ().-]+$/.test(text) ||
    (phoneOf(match[0]) && /^[\p{L}\s,.-]*\+?\d[\d ()-]+\d[.!]?$/u.test(text))));
}

function editContact(state, conv, message, now) {
  const { shop } = state;
  const text = message.text.trim();
  const choice = conv.contactChoice;
  delete conv.contactChoice;
  const choosing = choice && choice.expires > now && message.seq === choice.after + 2 &&
    /^[bв]\d+$/i.test(text);
  if (!choosing) {
    const context = contactContext(conv, now);
    if (!contactTurn(text) || context === "collect" || (!correction.test(text) && context !== "edit")) return;
  }
  if (!choosing && (!/^(?:(?:вот |мой |новый |верный |правильный |измените |исправьте |обновите )*(?:телефон|номер(?: телефона)?|для связи|контакт)[: ,]*)?\+?\d[\d ()-]+\d[.!]?$/i.test(text))) return;
  const reply = (text, effects = []) => ({ kind: "reply", text, effects });
  const own = upcomingBookings(state, shop, { clientKey: conv.id, now })
    .filter(b => !b.yc && minutesUntilStart(b, shop, now) > 0);
  if (!choosing && !own.length) return;
  const digits = choosing ? choice.digits : phoneOf(text);
  if (!digits) return reply(retry);
  if (!choosing && own.length > 1) {
    const options = own.slice(0, 20);
    conv.contactChoice = { ids: options.map(b => b.id), digits, after: message.seq, expires: now + 900000 };
    return reply("К какой записи добавить телефон? Пришлите её код.\n" +
      options.map(b => b.id + " — " + bookingLabel(b) + ", " + b.serviceName).join("\n"));
  }
  const id = choosing ? text.toUpperCase().replace(/^В/, "B") : own[0]?.id;
  const booking = own.find(b => b.id === id && (!choosing || choice.ids.includes(id)));
  if (!booking) return reply("Не нашли такую предстоящую запись. Телефон не изменили.");
  const phone = "+" + digits;
  const changed = booking.client.phone !== phone;
  booking.client.phone = conv.phone = phone;
  return reply("Телефон сохранён для записи " + bookingLabel(booking) + ".",
    changed ? [{ type: "contact", booking }] : []);
}

module.exports = { editContact, contactTurn, canBookWithContact };
