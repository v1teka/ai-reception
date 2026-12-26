const { upcomingBookings, bookingLabel, minutesUntilStart } = require("./schedule");
const { phoneOf } = require("./yclients-booking");

const number = /\+?\d[\d ()-]{6,}\d/;
const correction = /(?:телефон|номер|для связи|контакт)/i;

// A phone turn must never be treated as a request to release and rebook a slot.
function contactTurn(text) {
  return number.test(text) && (correction.test(text) || /^[+\d ().-]+$/.test(text));
}

function editContact(state, conv, message, now) {
  const { shop } = state;
  const text = message.text.trim();
  const choice = conv.contactChoice;
  delete conv.contactChoice;
  const choosing = choice && choice.expires > now && message.seq === choice.after + 2 &&
    /^[bв]\d+$/i.test(text);
  const prev = conv.messages.at(-2);
  if (!choosing && !(contactTurn(text) && (correction.test(text) ||
    (prev?.role === "bot" && correction.test(prev.text) && now - prev.at < 3600000)))) return;
  if (!choosing && (!/^(?:(?:вот |мой |новый |верный |правильный |измените |исправьте |обновите )*(?:телефон|номер(?: телефона)?|для связи|контакт)[: ,]*)?\+?\d[\d ()-]+\d[.!]?$/i.test(text))) return;
  const reply = (text, effects = []) => ({ kind: "reply", text, effects });
  const own = upcomingBookings(state, shop, { clientKey: conv.id, now })
    .filter(b => !b.yc && minutesUntilStart(b, shop, now) > 0);
  if (!choosing && !own.length) return;
  const digits = choosing ? choice.digits : phoneOf(text);
  if (!digits) return reply("Проверьте, пожалуйста, номер телефона и пришлите его целиком.");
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

module.exports = { editContact, contactTurn };
