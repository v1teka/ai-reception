// Партнёрский API онлайн-записи. https://developers.yclients.com/ru/
// Один клиент на процесс. Токен не попадает в состояние, сообщения ИИ и диагностику.
const { sleep, oneLine, truncate } = require("./util");

const BASE = "https://partner-api.yclients.ru/api/v1/";
const validId = (v) => (typeof v === "string" || typeof v === "number") && /^[1-9]\d*$/.test(String(v)) && Number.isSafeInteger(Number(v));
const validToken = (v) => typeof v === "string" && /^[a-zA-Z0-9._~+\/-]+=*$/.test(v);
const paths = {
  GET: /^(?:book_services\/\d+(?:\?staff_id=\d+)?|book_staff\/\d+(?:\?service_ids\[\]=\d+)?|book_times\/\d+\/\d+\/\d{4}-\d\d-\d\d\?service_ids\[\]=\d+|record\/\d+\/\d+)$/,
  POST: /^book_(?:check|record)\/\d+$/,
  PUT: /^book_record\/\d+\/\d+$/,
  DELETE: /^record\/\d+\/\d+$/,
};

// В ответах встречаются Unix-секунды и ISO 8601 со смещением филиала.
const timestamp = v => typeof v === "number" ? v * 1000 : Date.parse(v);

class YclientsError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "YclientsError";
    Object.assign(this, details);
  }

  diagnostic() {
    return [
      [this.method, this.path, this.status && "HTTP " + this.status, this.code && "код " + this.code].filter(Boolean).join(" · "),
      this.message, this.context, this.requestId && "Request ID " + this.requestId,
      this.retryAfter && "Retry-After " + this.retryAfter, this.elapsed != null && this.elapsed + " мс",
    ].filter(Boolean).join("\n");
  }
}

// Только поля ошибок. Ни весь ответ, ни исходный запрос (в нём контакты) не пересылаются.
function apiProblem(json) {
  const sources = [json?.meta?.errors, json?.errors, json?.error, json?.meta, json?.data, json];
  const parts = [];
  let code;
  for (const src of sources) {
    for (const obj of Array.isArray(src) ? src.slice(0, 5) : [src]) {
      if (!code && /^\d{1,6}$/.test(obj?.code)) code = Number(obj.code);
      const msg = typeof obj === "string" ? obj : obj?.message;
      if (typeof msg === "string") parts.push(msg);
      if (obj && typeof obj === "object" && (src === json?.meta?.errors || src === json?.errors)) {
        for (const [field, value] of Object.entries(obj)) {
          if (["appointments", "services", "datetime", "staff_id", "phone", "email", "fullname"].includes(field)) {
            for (const problem of [value].flat()) if (typeof problem === "string") parts.push(field + " — " + problem);
          }
        }
      }
    }
  }
  return { code, message: [...new Set(parts)].join(" · ") };
}

function redact(value, secrets) {
  let s = String(value || "");
  for (const secret of secrets) if (secret) s = s.replaceAll(String(secret), "[скрыто]");
  return truncate(oneLine(s)
    .replace(/Bearer\s+\S+|[\w.+-]+@[\w.-]+|\+?\d(?:[ ().-]*\d){9,14}/gi, "[скрыто]"), 700);
}

class YclientsApi {
  constructor({ token, appToken, fetchImpl = fetch, timeoutMs = 8000, intervalMs = 310 }) {
    this.token = token;
    this.appToken = appToken;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.intervalMs = intervalMs;
    this.nextAt = 0;
  }

  get canCancel() {
    return validToken(this.appToken);
  }

  async request(path, { body, method = body ? "POST" : "GET", deadline, beforeSend, valid = () => true } = {}) {
    const start = Date.now();
    const application = path.startsWith("record/");
    const token = application ? this.appToken : this.token;
    const secrets = [this.token, this.appToken, body?.phone, body?.fullname, body?.email, body?.comment];
    const clean = (s) => redact(s, secrets);
    const appointment = body?.appointments?.[0];
    const info = {
      method, path,
      context: appointment ? `Услуга ${appointment.services[0]}, мастер ${appointment.staff_id}, ${appointment.datetime}` : body?.datetime ? "Новое время " + body.datetime : "",
    };
    const fail = (message, code) => new YclientsError(clean(message), { ...info, code, elapsed: Date.now() - start });
    if (!Object.hasOwn(paths, method) || !paths[method].test(path)) {
      throw fail("Некорректные параметры запроса", "PARAMS");
    }
    if (!validToken(token)) throw fail(application ? "Не настроен YCLIENTS_APP_TOKEN" : "Не настроен YCLIENTS_PARTNER_TOKEN", "NO_TOKEN");

    // Лимиты на IP действуют сразу на все заведения. В очередь длиннее бюджета хода не встаём.
    const until = Math.min(deadline ?? Infinity, start + this.timeoutMs);
    const at = Math.max(start, this.nextAt);
    if (at >= until) throw fail("Запрос не отправлен, истекло время ожидания очереди", "QUEUE_TIMEOUT");
    this.nextAt = at + this.intervalMs;
    if (at > start) await sleep(at - start);
    const left = until - Date.now();
    if (left <= 0) throw fail("Истекло время ожидания очереди", "QUEUE_TIMEOUT");
    const signal = AbortSignal.timeout(left);
    // В последний момент, после ожидания очереди, проверяем режим и фиксируем попытку на диске.
    beforeSend?.();
    let raw;
    try {
      const r = await this.fetchImpl(BASE + path, {
        method, headers: {
          Authorization: "Bearer " + token,
          Accept: "application/vnd.yclients.v2+json", "Content-Type": "application/json",
        },
        redirect: "error", signal, body: JSON.stringify(body),
      });
      info.status = r.status;
      info.requestId = clean(r.headers?.get?.("x-request-id") || r.headers?.get?.("x-correlation-id"));
      info.retryAfter = clean(r.headers?.get?.("retry-after"));
      raw = await r.text();
    } catch (e) {
      const timeout = signal.aborted || ["AbortError", "TimeoutError"].includes(e.name);
      const cause = e.cause || e;
      throw fail(timeout ? "Превышено время ожидания YCLIENTS" : cause.message || "Нет связи с YCLIENTS",
        timeout ? "TIMEOUT" : clean(cause.code || "NETWORK"));
    }
    const expected = method === "POST" ? 201 : method === "DELETE" ? 204 : 200;
    if (method === "DELETE" && info.status === 204 && !raw.trim()) return;
    if (path.startsWith("book_check/") && info.status === 201 && !raw.trim()) return;
    let json;
    try { json = JSON.parse(raw); }
    catch { throw fail("YCLIENTS вернул пустой ответ или не JSON", "INVALID_RESPONSE"); }
    if (method === "DELETE" || info.status !== expected || json?.success !== true) {
      const { message, code } = apiProblem(json);
      const reason = { 401: "Ключ отклонён", 403: "Нет доступа", 404: "Филиал или метод не найден", 429: "Превышен лимит запросов" };
      throw fail(message || reason[info.status] || "YCLIENTS отклонил запрос", code || "API_ERROR");
    }
    if (!valid(json.data)) throw fail("Неожиданный формат данных YCLIENTS", "INVALID_RESPONSE");
    return json.data;
  }

  async services(company, staffId, deadline) {
    const path = "book_services/" + company + (staffId ? "?staff_id=" + staffId : "");
    const data = await this.request(path, { deadline, valid: (d) => Array.isArray(d?.services)
      && d.services.every(s => validId(s?.id) && typeof s.title === "string" && s.title.trim()) });
    return data.services.filter(s => ![0, "0", false].includes(s.active));
  }

  async staff(company, serviceId, deadline) {
    const path = "book_staff/" + company + (serviceId ? "?service_ids[]=" + serviceId : "");
    const data = await this.request(path, { deadline, valid: (d) => Array.isArray(d)
      && d.every(s => validId(s?.id) && typeof s.name === "string" && s.name.trim()) });
    return data.filter(s => ![0, "0", false].includes(s.bookable) && ![1, "1", true].includes(s.fired) && ![1, "1", true].includes(s.hidden));
  }

  async times(company, service, staff, date, deadline) {
    const data = await this.request(`book_times/${company}/${staff || 0}/${date}?service_ids[]=${service}`, {
      deadline, valid: (d) => Array.isArray(d) && d.every(s => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s?.time)
        && ((Number.isSafeInteger(s.datetime) && s.datetime > 0) ||
          (typeof s.datetime === "string" && s.datetime.startsWith(date + "T" + s.time) && Number.isFinite(Date.parse(s.datetime))))),
    });
    return data.filter(s => ![0, "0", false].includes(s.is_bookable));
  }

  check(company, appointment, deadline) {
    return this.request("book_check/" + company, { body: { appointments: [appointment] }, deadline });
  }

  async record(company, appointment, contact, deadline, beforeSend) {
    const data = await this.request("book_record/" + company, {
      body: { ...contact, appointments: [appointment] }, deadline, beforeSend,
      valid: (d) => Array.isArray(d) && d.length === 1 && validId(d[0]?.record_id),
    });
    return String(data[0].record_id);
  }

  reschedule(company, id, datetime, deadline, beforeSend) {
    // PUT меняет время существующей записи, сохраняя услугу и сотрудника.
    return this.request("book_record/" + company + "/" + id, {
      method: "PUT", body: { datetime }, deadline, beforeSend,
      valid: d => String(d?.id) === String(id) && ![true, 1, "1"].includes(d.deleted)
        && timestamp(d.datetime ?? d.date) === timestamp(datetime),
    });
  }

  getRecord(company, id, deadline) {
    return this.request("record/" + company + "/" + id, {
      deadline, valid: d => String(d?.id) === String(id) && String(d.company_id) === String(company),
    });
  }

  cancel(company, id, deadline, beforeSend) {
    return this.request("record/" + company + "/" + id, { method: "DELETE", deadline, beforeSend });
  }
}

module.exports = { YclientsApi, YclientsError, validId, validToken, timestamp };
