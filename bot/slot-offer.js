// Простой запрос с днём и временем можно проверить до первого ответа.
// В этой ветке нет операций записи. Непонятные и составные запросы остаются ассистенту.
const { addDays, fmtTime, nowParts, parseTime, weekdayOf, MONTHS_GEN } = require("./time");
const { hoursKnown } = require("./shop");
const { freeStarts, upcomingBookings } = require("./schedule");
const { rememberSearch } = require("./selection");

const offsets = { сегодня: 0, завтра: 1, послезавтра: 2 };
const weekdays = { mon: "в понедельник", tue: "во вторник", wed: "в среду", thu: "в четверг", fri: "в пятницу", sat: "в субботу", sun: "в воскресенье" };
const clean = s => s.toLowerCase().replaceAll("ё", "е").replace(/[.!?,]/gu, " ").trim().replace(/\s+/gu, " ");
const label = (day, today) => day === today ? "сегодня" : day === addDays(today, 1) ? "завтра" :
  weekdays[weekdayOf(day)] + ", " + Number(day.slice(-2)) + " " + MONTHS_GEN[Number(day.slice(5, 7)) - 1];
const coverage = s => {
  // Упоминание прежнего покрытия в названии снятия ничего не говорит о новом.
  const positive = s.replace(/(?:без|сняти\p{L}*) (?:старого |прежнего )?(?:покрыти\p{L}*|гель[\s-]*лак\p{L}*|шеллак\p{L}*)/gu, "");
  return /покрыти|гель[\s-]*лак|шеллак/u.test(positive);
};
const removal = s => /сняти/u.test(s) && !/без снятия/u.test(s);
const strength = s => /укреплен/u.test(s) && !/без (?:снятия и )?укрепления/u.test(s);

function initial(text, shop, today) {
  const match = text.match(/(?:^| )(сегодня|завтра|послезавтра)(?= |$)/u);
  const clock = text.match(/(?:^| )(\d{1,2})[:-](\d\d)(?= |$)/u);
  if (!match || !clock) return;
  const time = parseTime(clock[1] + ":" + clock[2]);
  if (time == null || time >= 1440) return;
  const key = text.replace(match[0], " ").replace(clock[0], " ").split(" ")
    .filter(w => w && !/^(?:в|к|на|можно|хочу|записаться|пожалуйста|мне|есть|окошко|окна|время)$/u.test(w)).join(" ");
  if (!key || key.length < 3) return;
  const same = shop.services.filter(s => clean(s.name) === key);
  // Ищем семью услуг по полному слову из каталога, не по подстроке или сходству цены.
  const variants = shop.services.filter(s => {
    const words = clean(s.name).split(/[^\p{L}\p{N}]+/u);
    return same.length ? words[0] === key : words.includes(key);
  });
  if (!same.length && variants.length < 2) return;
  const options = same.length && !variants.some(s => coverage(clean(s.name))) ? same : variants;
  return { options, date: addDays(today, offsets[match[1]]), time };
}

function clarify(options, text, previous) {
  // «Оба» уточняет состав услуги только после вопроса о двух дополнениях.
  if (/снятие или укрепление\?$/iu.test(previous)) {
    if (/^(?:и то и другое|оба|обе)$/u.test(text)) text = "со снятием и укреплением";
    if (/^(?:ни то ни другое|без обоих)$/u.test(text)) text = "без снятия и укрепления";
  }
  const yes = /^(?:с покрытием|с гель[- ]лаком)$/u.test(text);
  if (yes || /^(?:без покрытия|без)$/u.test(text)) return options.filter(s => coverage(clean(s.name)) === yes);
  if (!/^(?:без снятия и укрепления|со снятием|с укреплением|без снятия|без укрепления|со снятием и укреплением)$/u.test(text)) return [];
  return options.filter(s => {
    const name = clean(s.name);
    if (/сняти/u.test(text) && removal(name) !== removal(text)) return false;
    if (/укреплен/u.test(text) && strength(name) !== strength(text)) return false;
    return true;
  });
}

function question(options, timeChosen = false) {
  const varies = f => new Set(options.map(s => f(clean(s.name)))).size > 1;
  if (varies(coverage)) return "Вам с покрытием или без?";
  const extra = [varies(removal) && "снятие", varies(strength) && "укрепление"].filter(Boolean);
  if (timeChosen && extra.length === 2) return "Включить снятие или укрепление?";
  if (timeChosen && extra.length) return varies(removal) ? "Вам со снятием или без?" : "Вам с укреплением или без?";
  if (extra.length) return "Понадобится " + extra.join(" или ") + "?";
  if (options.length === 2) return "Какой вариант вам подходит, «" + options[0].name + "» или «" + options[1].name + "»?";
}

// У всех вариантов одинаковый шаг и набор мастеров. Для общей доступности
// проверяем самый длинный вариант, для условной — самый короткий.
function starts(state, shop, plan, date, service, now) {
  const times = new Map();
  for (const person of shop.staff) {
    for (const time of freeStarts(state, shop, { date, staffId: person.id, slots: service.slots, now })) {
      if (!times.has(time)) times.set(time, { time, person });
    }
  }
  return [...times.values()].sort((a, b) => Math.abs(a.time - plan.time) - Math.abs(b.time - plan.time) || a.time - b.time);
}

// При уже согласованных ограничениях по времени или мастеру весь диалог нужен модели.
function constrained(conv, shop) {
  const previous = conv.messages.slice(0, -1).filter(m => m.role === "client" && !m.service).slice(-15);
  return previous.some(m => {
    if (m.at < conv.session?.startedAt || !m.text) return false;
    const text = clean(m.text);
    if (/(?:^| )(?:только|после|до|кроме|позже|раньше|не|к|у|мастер\p{L}*)(?: |$)/u.test(text)) return true;
    return shop.staff.some(person => (" " + text + " ").includes(" " + clean(person.name) + " "));
  });
}

function localOffer({ state, shop, conv, now }) {
  if (state.yclients || conv.kind !== "direct" || conv.status !== "bot" || !hoursKnown(shop) || conv.session?.booked) return;
  const last = conv.messages.at(-1), before = conv.messages.at(-2);
  if (last?.role !== "client" || last.service || before?.role === "client" || !last.text) return;
  const text = clean(last.text);
  const today = nowParts(shop.timezone, now).date;
  let plan = initial(text, shop, today);
  let another = false, changeDay = false;
  if (plan && (conv.selection?.staffId || constrained(conv, shop))) return;
  if (plan && conv.selection && plan.options.length > 1) {
    const chosen = plan.options.find(s => s.id === conv.selection.serviceId && s.name === conv.selection.serviceName);
    if (!chosen || (conv.selection.updatedAt && conv.selection.updatedAt !== shop.updatedAt)) return;
    plan.options = [chosen];
  }
  if (!plan) {
    const prev = conv.offer;
    if (!prev || prev.after !== before?.seq || before?.role !== "bot" || prev.at < conv.session?.startedAt) return;
    if (nowParts(shop.timezone, prev.at).date !== today) return;
    let options = prev.ids.map(id => shop.services.find(s => s.id === id));
    if (options.some(x => !x) || prev.updatedAt !== shop.updatedAt) return;
    let date = prev.date;
    const relative = text.match(/^(?:а )?(?:на )?(сегодня|завтра|послезавтра)$/u);
    if (relative) date = addDays(today, offsets[relative[1]]);
    else if (/^(?:не ?удобно|не подходит|не подходят|не получится|(?:а |может |можно )?(?:на |в )?другой день)$/u.test(text)) {
      date = addDays(date, 1);
      another = true;
    } else {
      const narrowed = clarify(options, text, before.text);
      if (!narrowed.length || narrowed.length === options.length) return;
      options = narrowed;
    }
    changeDay = Boolean(relative || another);
    plan = { date, time: prev.time, options };
  }

  if (upcomingBookings(state, shop, { clientKey: conv.id, now }).length) return;
  const { date, time, options } = plan;
  const ask = options.length > 1 ? question(options) : null;
  if (!ask && options.length > 1) return;
  const sorted = [...options].sort((a, b) => a.slots - b.slots);
  const brief = sorted[0], long = sorted.at(-1);
  // При полном дне сразу подбираем альтернативу. При смене дня сохраняем желаемый час.
  const limit = addDays(today, shop.bookingDays);
  const choices = [];
  for (let i = 0; i < 7; i++) {
    const day = addDays(date, i);
    if (day >= limit) break;
    const all = starts(state, shop, plan, day, long, now);
    const some = long.slots === brief.slots ? all : starts(state, shop, plan, day, brief, now);
    if (!some.length) continue;
    choices.push({ day, all, some });
    if ((!another && i === 0) || all[0]?.time === time) break;
  }
  const picked = choices.find(x => x.all[0]?.time === time) || choices.find(x => x.all.length) || choices[0];
  if (!picked) return;
  const { day, all, some } = picked;
  const when = label(day, today);
  const preferred = fmtTime(time);
  let reply;
  if (ask && !changeDay && options.some(s => coverage(clean(s.name))) && options.some(s => !coverage(clean(s.name)))) {
    const exact = all[0]?.time === time;
    const hint = exact ? " в " + preferred : some[0].time === time ?
      ". На " + preferred + " подходит не каждый вариант" : ", но к " + preferred + " уже не получится";
    const lead = day === date ? "Да, " + when : when[0].toUpperCase() + when.slice(1);
    reply = lead + " есть окошки" + hint + ". " + ask;
  } else {
    // Первым показываем ближайшее начало. Если оно подходит только
    // короткой услуге, называем этот вариант до перечисления времени.
    const common = all.length && all[0].time === some[0].time;
    const open = common ? all : some;
    const [a, b] = open;
    let condition = "";
    if (!common) {
      const name = clean(brief.name);
      const conditions = [];
      if (!removal(name) && !strength(name) && options.every(s => coverage(clean(s.name)))) {
        if (options.some(s => removal(clean(s.name)))) conditions.push("снятия");
        if (options.some(s => strength(clean(s.name)))) conditions.push("укрепления");
      }
      const excluded = conditions.join(" и ");
      condition = excluded && !name.includes("без " + excluded)
        ? "Если без " + excluded + ", "
        : "Для варианта «" + brief.name + "» ";
    }
    const lead = a.time === time ? "как раз " : "";
    const second = b && a.time !== time;
    const same = second && b.person.id === a.person.id;
    const first = (when.includes(",") ? ", в " : " в ") + fmtTime(a.time) + (same ? " или в " + fmtTime(b.time) : "") + " вас может принять " + a.person.name;
    const other = second && !same ? ", а в " + fmtTime(b.time) + " — " + b.person.name : "";
    const intro = condition + lead + when + first + other;
    let next = ask || (second ? "Какое время удобнее?" : "Записать вас?");
    if (ask && changeDay) next = second ? "Какое время удобнее?" : "Это время вам подходит?";
    if (ask && changeDay && !another && day === date && a.time === time) {
      // День и час клиент назвал сам. Уточняем только недостающие условия.
      next = question(options, true);
    }
    if (ask && changeDay && before.text?.endsWith(next)) next = "";
    reply = intro[0].toUpperCase() + intro.slice(1) + "." + (next ? " " + next : "");
  }
  if (!another && day !== date) {
    const requested = label(date, today);
    reply = requested[0].toUpperCase() + requested.slice(1) + " подходящих окошек нет. " + reply;
  }
  return {
    kind: "reply", text: reply, confidence: 1, effects: [],
    offer: { ids: options.map(s => s.id), date: day, time, at: now, updatedAt: shop.updatedAt },
  };
}

// Варианты пригодятся только после доставки. Предложенное окно ещё не выбрано.
function rememberOffer(conv, shop, offer) {
  if (shop.updatedAt !== offer.updatedAt) return;
  conv.offer = { ...offer, after: conv.msgCount };
  const service = offer.ids.length === 1 && shop.services.find(s => s.id === offer.ids[0]);
  if (service) {
    rememberSearch(conv, shop, offer.at, service, { date_from: offer.date }, offer);
  } else {
    delete conv.selection;
  }
}

module.exports = { localOffer, rememberOffer };
