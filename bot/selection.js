// Последний запрос к локальному расписанию. Не переносим текст сообщений,
// найденные окна и согласие клиента в новый запрос.
const { addDays, fmtTime, isDate, MONTHS_GEN, nowParts } = require("./time");

const HISTORY = 30;
const KEEP_MS = 48 * 3600000;
const offsets = { сегодня: 0, завтра: 1, послезавтра: 2 };
const words = s => (s || "").toLowerCase().replaceAll("ё", "е").match(/[\p{L}\d]+/gu) || [];
const normalized = s => words(s).join(" ");
function reset(text) {
  const request = normalized(text).replace(/^(?:спасибо |давай(?:те)? |хочу )/u, "").replace(/ спасибо$/u, "");
  return /^(?:(?:начать|начнем) (?:все )?(?:заново|сначала)|заново|сбросить подбор)$/u.test(request) ||
    /^(?:передумала?|не надо|не нужно|записываться не буду|не буду записываться|уже записал(?:ся|ась))$/u.test(request);
}

// Сохраняем только если услуга в инструменте соответствует словам самого клиента.
// При пересечении названий «массаж» и «массаж + уход» ищем целиком длинное.
function mentioned(shop, text) {
  const keyOf = s => words(s).filter(w => w !== "и").join(" ")
    .replace(/(^| )голов[ау](?= бород[ау]( |$))/u, "$1стрижка")
    .replace(/(^| )стрижку(?= |$)/u, "$1стрижка").replace(/(^| )бороду(?= |$)/u, "$1борода");
  const phrase = " " + keyOf(text) + " ";
  const matches = [];
  for (const service of shop.services) {
    const key = keyOf(service.name);
    if (key && phrase.includes(" " + key + " ")) matches.push({ service, key });
  }
  if (!matches.length) return;
  const full = matches.filter(x => matches.every(y => (" " + x.key + " ").includes(" " + y.key + " ")));
  if (full.length !== 1 || / (?:или|не) /u.test(phrase)) return null;
  return full[0].service;
}

function clearSelection(conv) {
  delete conv.selection;
  delete conv.offer;
}

function currentSelection(conv, shop, now) {
  const s = conv.selection;
  if (!s || conv.session?.closed || conv.session?.booked || s.updatedAt !== shop.updatedAt) return;
  if (!Number.isFinite(s.at) || s.at > now || now - s.at >= KEEP_MS) return;
  if (shop.services.some(x => x.id === s.serviceId && x.name === s.serviceName)) return s;
}

function onSelectionMessage(conv, shop, now, text) {
  if (!conv.selection && !conv.offer) return;
  if (conv.session?.closed || reset(text)) return clearSelection(conv);
  if (!conv.selection) return;
  const current = currentSelection(conv, shop, now);
  const next = mentioned(shop, text);
  if (!current || (next !== undefined && next?.id !== current.serviceId)) clearSelection(conv);
}

function requestedDate(text, today, candidate) {
  const rel = text.match(/(?:^| )(сегодня|завтра|послезавтра)(?: |$)/u);
  if (rel) return addDays(today, offsets[rel[1]]);
  if (!isDate(candidate)) return;
  const day = Number(candidate.slice(-2));
  const month = MONTHS_GEN[Number(candidate.slice(5, 7)) - 1];
  const phrase = " " + text + " ";
  if (phrase.includes(" " + day + " " + month + " ") || phrase.includes(" " + day + " число ")) return candidate;
}

// Принимаем имя только в явном пожелании и только если ему соответствует один мастер.
function requestedStaff(shop, text) {
  const phrase = " " + text + " ";
  const matches = shop.staff.filter(p => {
    const name = normalized(p.name);
    if (text === name || phrase.includes(" мастер " + name + " ")) return true;
    const dative = /[ая]$/u.test(name) ? name.slice(0, -1) + "е" :
      /[йь]$/u.test(name) ? name.slice(0, -1) + "ю" : name + "у";
    return phrase.includes(" к " + dative + " ");
  });
  return matches.length === 1 ? matches[0].id : undefined;
}

function rememberSearch(conv, shop, now, service, input, offer = null) {
  if (conv.kind !== "direct" || !conv.messages?.length || conv.session?.closed || conv.session?.booked) return;
  const recent = conv.messages.filter(m => !m.service && m.role === "client").slice(-3).reverse();
  if (!recent.length) return;
  const previous = currentSelection(conv, shop, now);
  const same = previous?.serviceId === service.id;
  let seq = same ? previous.seq : undefined;
  for (const m of recent) {
    if (reset(m.text) || now - m.at >= KEEP_MS || m.at < conv.session?.startedAt) break;
    const named = mentioned(shop, m.text);
    if (named === undefined) continue;
    if (named?.id === service.id) seq = m.seq;
    break;
  }
  // При подборе без модели вариант уже выбран однозначно из каталога.
  if (offer) seq = recent[0].seq;
  if (!seq) return;
  const evidence = recent.filter(m => m.seq >= seq && m.text && Number.isFinite(m.at));
  const text = evidence.map(m => normalized(m.text)).join(" ");
  const date = evidence.map(m => requestedDate(normalized(m.text), nowParts(shop.timezone, m.at).date, input.date_from))
    .find(Boolean) ?? (same ? previous.date : undefined);
  const time = evidence.map(m => m.text.match(/(?:^|\s)([01]?\d|2[0-3])[:-]([0-5]\d)(?=$|[\s,.!?])/u)).find(Boolean);
  const requestedTime = offer ? fmtTime(offer.time) : time ? fmtTime(Number(time[1]) * 60 + Number(time[2])) : undefined;
  const staffId = / (?:не|кроме|или) /u.test(" " + text + " ") ? undefined :
    requestedStaff(shop, text) ?? (same ? previous.staffId : undefined);
  conv.selection = {
    serviceId: service.id, serviceName: service.name, seq, updatedAt: shop.updatedAt,
    at: same && previous.seq === seq ? previous.at : now,
    date: date === input.date_from ? date : undefined,
    time: requestedTime ?? (same ? previous.time : undefined),
    staffId: staffId === input.staff_id ? staffId : undefined,
  };
}

function resumeSelection(conv, shop, now) {
  const s = currentSelection(conv, shop, now);
  if (!s || conv.kind !== "direct" || conv.status !== "bot") return;
  const recent = conv.messages.filter(m => !m.service).slice(-HISTORY);
  const last = recent.at(-1);
  if (last?.role !== "client" || recent.some(m => m.seq === s.seq)) return;
  if (recent.some(m => m.role === "bot" && m.text?.includes("«" + s.serviceName + "»"))) return;
  const day = normalized(last.text).replace(/^(?:тогда |а )?(?:на )?/u, "");
  const [, unit] = day.split(" ");
  const ordinal = /^(?:0?[1-9]|[12]\d|3[01]) (?:число|\p{L}+)$/u.test(day) && (unit === "число" || MONTHS_GEN.includes(unit));
  if (!ordinal && !Object.hasOwn(offsets, day)) return;
  return { kind: "reply", text: "Смотрим «" + s.serviceName + "» на " + day + ", верно?", confidence: 1, effects: [] };
}

module.exports = { HISTORY, clearSelection, currentSelection, onSelectionMessage, rememberSearch, resumeSelection };
