// Диагностика онлайн-записи по https://developers.yclients.com/ru/
// inspect и search-timeslots работают локально со stdin. Сетевые команды
// используют отдельный токен партнёра и никогда не создают запись.

const { YclientsApi, YclientsError, validToken, validId } = require("./yclients");

const help = `Без сети, ввод через stdin:
  node bot/yclients-check.js inspect   (токен)
  node bot/yclients-check.js search-timeslots [YYYY-MM-DD [HH:MM]] [--json]   (JSON ответа виджета)
С токеном партнёра в YCLIENTS_PARTNER_TOKEN:
  node bot/yclients-check.js services ФИЛИАЛ
  node bot/yclients-check.js staff ФИЛИАЛ УСЛУГА
  node bot/yclients-check.js slots ФИЛИАЛ УСЛУГА МАСТЕР YYYY-MM-DD [HH:MM]
Укажите числовые ID. Мастер 0 означает любого. Время местное для филиала.
Только команда slots с указанием времени выполняет book_check без создания записи.`;

function validDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0, 10) === value;
}

function validTime(value) {
  return typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function inspect(input, now = Date.now()) {
  const token = input.trim().replace(/^(?:Authorization:\s*)?Bearer\s+/i, "");
  if (!token) throw new Error("Пустой ввод.");
  const parts = token.split(".");
  let claims;
  try {
    if (parts.length === 3) claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
  } catch {
    // Непрозрачный токен не раскрывает срок действия.
  }
  if (!claims || typeof claims !== "object" || Array.isArray(claims)) {
    return "Токен непрозрачный или не удалось прочитать JWT. Узнать срок по строке нельзя. Постоянное значение не гарантирует бессрочный доступ.";
  }
  const lines = ["Локальное чтение JWT. Подпись и права доступа не проверялись."];
  const valid = (seconds) => Number.isFinite(seconds) && Math.abs(seconds) <= 8.64e12;
  const format = (seconds) => new Date(seconds * 1000).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" }) + " МСК";
  const { iat, exp } = claims;
  if (valid(iat)) lines.push("Выпущен (iat) " + format(iat));
  if (valid(exp)) {
    lines.push("Истекает (exp) " + format(exp));
    if (valid(iat) && iat <= exp) lines.push("Срок с момента выпуска " + (exp - iat) + " с.");
    lines.push(exp * 1000 <= now ? "Срок истёк." : "Осталось примерно " + Math.ceil((exp * 1000 - now) / 60000) + " мин.");
  } else {
    lines.push("Нет корректного exp. Срок неизвестен, токен может быть отозван.");
  }
  return lines.join("\n");
}

// Формат ответа виджета отличается от партнёрского book_times.
// Не переводим время филиала в часовой пояс машины, на которой запущен скрипт.
function parseTimeslots(input) {
  let response;
  try {
    response = JSON.parse(input);
  } catch {
    throw new Error("Нужен JSON из Response для search-timeslots.");
  }
  if (!Array.isArray(response?.data) || response.success === false || response.error
    || (response.errors && (!Array.isArray(response.errors) || response.errors.length))) {
    throw new Error("В ответе ошибка или отсутствует массив data.");
  }
  const slots = [];
  for (const item of response.data) {
    const { datetime, time, is_bookable } = item?.attributes ?? {};
    if (item?.type !== "booking_search_result_timeslots" || typeof is_bookable !== "boolean") {
      throw new Error("Неожиданный тип слота или отсутствует флаг is_bookable.");
    }
    if (!is_bookable) continue;
    const parts = typeof datetime === "string" && datetime.match(/^(\d{4}-\d\d-\d\d)T(\d\d:\d\d):\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/);
    if (!parts || !validDate(parts[1]) || !validTime(time) || parts[2] !== time || !Number.isFinite(Date.parse(datetime))) {
      throw new Error("Некорректные или несовпадающие datetime и time в доступном слоте.");
    }
    slots.push({ datetime, time });
  }
  return slots;
}

function timeslotReport(input, args) {
  const json = args.at(-1) === "--json";
  const filters = json ? args.slice(0, -1) : args;
  const [date, time] = filters;
  if (filters.length > 2 || (date !== undefined && !validDate(date)) || (time !== undefined && !validTime(time))) {
    throw new Error(help);
  }
  const slots = parseTimeslots(input).filter((s) => (!date || s.datetime.startsWith(date)) && (!time || s.time === time));
  if (json) return JSON.stringify(slots);
  if (!slots.length) return "В этом ответе нет подходящих свободных слотов.";
  return [`Свободных слотов в ответе — ${slots.length}`, ...slots.map((s) => s.datetime)].join("\n");
}

function apiError(status) {
  const hints = {
    401: "Проверьте токен партнёра и срок его действия.",
    403: "Нет доступа. Проверьте права партнёра и настройки филиала.",
    422: "Параметры отклонены. Проверьте услугу, мастера и доступность времени.",
    429: "Превышен лимит запросов. Повторите позже.",
  };
  return new Error(`YCLIENTS HTTP ${status}. ${hints[status] || "Неожиданный ответ API."}`);
}

async function check(args, token, fetchImpl = fetch) {
  const [command, company, service, staff, date, time] = args;
  const id = validId;
  const validArgs = (command === "services" && args.length === 2)
    || (command === "staff" && args.length === 3 && id(service))
    || (command === "slots" && id(service) && (id(staff) || staff === "0") && validDate(date)
      && (args.length === 5 || (args.length === 6 && validTime(time))));
  if (!id(company) || !validArgs) throw new Error(help);
  if (!validToken(token)) throw new Error("Задайте партнёрский токен YCLIENTS_PARTNER_TOKEN без префикса Bearer.");
  const api = new YclientsApi({ token, fetchImpl });
  try {
    return await report(api, { command, company, service, staff, date, time });
  } catch (e) {
    if (e instanceof YclientsError && e.status) throw apiError(e.status);
    throw e;
  }
}

async function report(api, { command, company, service, staff, date, time }) {
  if (command !== "slots") {
    const services = command === "services";
    const list = services ? await api.services(company) : await api.staff(company, service);
    return list.map((item) => `${item.id}  ${services ? item.title : item.name}`).join("\n") || "Список пуст.";
  }

  const slots = await api.times(company, service, staff, date);
  const summary = slots.length ? slots.map((slot) => slot.time).join(", ") : "Свободных сеансов нет.";
  if (!time) return date + "  " + summary;
  const slot = slots.find((s) => s.time === time);
  if (!slot) throw new Error(`${time} нет среди свободных сеансов. ${summary}`);
  await api.check(company, { id: 1, services: [Number(service)], staff_id: Number(staff), datetime: slot.datetime });
  return `${date} ${time} — YCLIENTS принял параметры. Слот не забронирован.`;
}

async function main(args) {
  if (!args.length || args[0] === "--help") return help;
  if (args[0] === "inspect" || args[0] === "search-timeslots") {
    if (args[0] === "inspect" && args.length !== 1) throw new Error(help);
    if (process.stdin.isTTY) throw new Error(`Передайте данные через stdin. На macOS используйте pbpaste | node bot/yclients-check.js ${args[0]}`);
    let input = "";
    for await (const chunk of process.stdin.setEncoding("utf8")) input += chunk;
    return args[0] === "inspect" ? inspect(input) : timeslotReport(input, args.slice(1));
  }
  return check(args, process.env.YCLIENTS_PARTNER_TOKEN);
}

if (require.main === module) {
  main(process.argv.slice(2)).then(console.log).catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}

module.exports = { inspect, check, parseTimeslots };
