// Один ход разговора или один просмотр расписания. Каталоги переиспользуем только
// внутри этого хода, доступность получаем заново даже при подтверждении.
const { YclientsError, validId, timestamp } = require("./yclients");
const { nextBookingId, bookingLabel, minutesUntilStart } = require("./schedule");
const { nowParts, addDays, isDate, parseTime, fmtTime, fmtDateRelative, fmtDate, fmtDuration } = require("./time");
const { clamp, oneLine, truncate } = require("./util");

const reply = (text, extra = {}) => ({ kind: "reply", text, effects: [], ...extra });
const handoff = (reason) => ({ kind: "handoff", yclients: true, reason, draft: "", hold: "", effects: [] });
const problem = (error) => ({ error });
const byId = (list, id) => list.find(item => item.id === String(id));
const clean = (s, n = 120) => truncate(oneLine(s), n);

function serviceInfo(s) {
  const min = Number(s.price_min);
  const max = Number(s.price_max);
  const price = min > 0 && max > min ? `${min}–${max} ₽` : min > 0 ? `${min} ₽` : max > 0 ? `до ${max} ₽` : "";
  return {
    id: String(s.id), name: clean(s.title), price,
    durationMin: s.seance_length > 0 ? Math.ceil(s.seance_length / 60) : undefined,
    description: s.comment ? clean(String(s.comment).replace(/<[^>]*>/g, " "), 250) : undefined,
  };
}

function phoneOf(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (digits.length === 10 && digits.startsWith("9")) digits = "7" + digits;
  if (digits.length === 11 && digits.startsWith("8")) digits = "7" + digits.slice(1);
  return /^[1-9]\d{9,14}$/.test(digits) ? digits : "";
}

// Перед удалением проверяем исходную запись в журнале. Изменённые вручную,
// оплаченные и групповые визиты должен разобрать администратор.
function cancellable(record, booking) {
  const flag = v => [1, "1", true].includes(v);
  return String(record.staff_id) === booking.staffId &&
    record.services?.length === 1 && String(record.services[0]?.id) === booking.serviceId &&
    timestamp(record.datetime) === timestamp(booking.datetime) &&
    phoneOf(record.client?.phone) === booking.client.phone && Boolean(booking.client.phone) &&
    [0, "0", false].includes(record.deleted) && [0, 2].includes(Number(record.attendance)) &&
    Number(record.clients_count) === 1 && !Number(record.activity_id) &&
    ![record.paid_full, record.prepaid, record.prepaid_confirmed, record.is_update_blocked].some(flag) &&
    !record.finance_transactions?.length && !record.goods_transactions?.length;
}

function slotDetails({ service, person, appointment, durationMin, date, time }) {
  return {
    service_id: service.id, staff_id: person.id, date, time, durationMin,
    serviceName: service.name, staffName: person.name, price: service.price, datetime: appointment.datetime,
  };
}

// Только переданные клиентом контакты. Не отправляем в CRM выдуманные адреса или телефоны точки.
function contactOf(conv, input) {
  const messages = conv.messages.filter(m => m.role === "client").map(m => m.text || "");
  const phone = phoneOf(input.phone || conv.phone);
  const email = String(input.email || "").trim().toLowerCase();
  const fullname = clean(input.client_name || conv.knownName || conv.client.name);
  if (!fullname || !phone || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return null;
  if (phoneOf(conv.phone) !== phone && !messages.some(m =>
    (m.replace(/\b\d{1,2}:\d{2}\b/g, "").match(/\+?\d[\d ()-]{8,}\d/g) || []).some(v => phoneOf(v) === phone))) return null;
  if (!messages.some(m => (m.toLowerCase().match(/[\w.+-]+@[\w.-]+\.[\w-]+/g) || []).includes(email))) return null;
  return { phone, fullname, email };
}

class YclientsBooking {
  constructor(app, conv = null) {
    this.app = app;
    this.api = app.yclients;
    this.link = app.state.yclients;
    this.company = this.link.companyId;
    this.conv = conv;
    this.seen = conv?.msgCount;
    this.today = nowParts(app.shop.timezone, app.now()).date;
    this.deadline = Date.now() + app.cfg.llmTimeoutMs;
    this.catalog = new Map();
  }

  async services(staffId) {
    const key = "services:" + (staffId || "");
    if (!this.catalog.has(key)) {
      const rows = await this.api.services(this.company, staffId, this.deadline);
      this.catalog.set(key, rows.map(serviceInfo));
    }
    return this.catalog.get(key);
  }

  async staff(serviceId) {
    const key = "staff:" + (serviceId || "");
    if (!this.catalog.has(key)) {
      const rows = await this.api.staff(this.company, serviceId, this.deadline);
      this.catalog.set(key, rows.map(s => ({
        id: String(s.id), name: clean(s.name), specialization: clean(s.specialization || "") || undefined,
      })));
    }
    return this.catalog.get(key);
  }

  async select(serviceId, staffId) {
    if (staffId && String(staffId) !== "0" && !validId(staffId)) return problem("Уточни мастера через get_staff.");
    const specific = validId(staffId) ? staffId : null;
    const service = byId(await this.services(specific), serviceId);
    if (!service) return problem("Такой услуги нет в YCLIENTS. Уточни услугу через get_services.");
    const staff = await this.staff(service.id);
    const chosen = specific ? byId(staff, specific) : null;
    if (specific && !chosen) return problem("Этот мастер недоступен для этой услуги. Уточни через get_staff.");
    return { service, staff: chosen ? [chosen] : staff };
  }

  async freeSlots({ service_id, staff_id, date_from, days }) {
    const selection = await this.select(service_id, staff_id);
    if (selection.error) return selection;
    const { service, staff } = selection;
    const from = isDate(date_from) && date_from >= this.today ? date_from : this.today;
    const count = clamp(Math.floor(Number(days) || 1), 1, 7);
    // В большой выборке просим расписание для любого мастера, не обрезая список мастеров.
    const all = staff.length * count > 12;
    const people = all ? [{ id: "0", name: "Любой свободный мастер" }] : staff;
    const result = [];
    for (let i = 0; i < count; i++) {
      const date = addDays(from, i);
      const day = { date, label: fmtDateRelative(date, this.today), staff: [] };
      for (const person of people) {
        const times = await this.api.times(this.company, service.id, person.id, date, this.deadline);
        if (!times.length) continue;
        const lengths = [...new Set(times.map(t => Number(t.seance_length)))];
        day.staff.push({
          staff_id: person.id, name: person.name, times: times.map(t => t.time),
          duration: lengths.length === 1 && lengths[0] > 0 ? fmtDuration(Math.ceil(lengths[0] / 60)) : undefined,
        });
      }
      result.push(day);
    }
    return { service, days: result };
  }

  async slot({ service_id, staff_id, date, time }) {
    if (!isDate(date) || date < this.today || parseTime(time) == null) return problem("Уточни дату и время.");
    const selection = await this.select(service_id, staff_id);
    if (selection.error) return selection;
    const { staff } = selection;
    // Даже при выборе «любой» до подтверждения фиксируем конкретного исполнителя и цену.
    for (const person of staff) {
      const times = await this.api.times(this.company, selection.service.id, person.id, date, this.deadline);
      const slot = times.find(s => s.time === time);
      if (!slot) continue;
      const service = byId(await this.services(person.id), service_id);
      if (!service) continue;
      const durationMin = Math.ceil(Number(slot.seance_length) / 60) || service.durationMin;
      const appointment = { id: 1, services: [Number(service.id)], staff_id: Number(person.id), datetime: slot.datetime };
      return { service, person, appointment, durationMin, date, time };
    }
    return problem("Указанное время недоступно. Запись не создана. Предложи другое время через get_free_slots.");
  }

  async tool(name, input) {
    switch (name) {
      case "get_services":
        if (input.staff_id && !validId(input.staff_id)) return problem("Нужен ID мастера из get_staff.");
        return { services: await this.services(input.staff_id) };
      case "get_staff":
        if (input.service_id && !validId(input.service_id)) return problem("Нужен ID услуги из get_services.");
        return { staff: await this.staff(input.service_id) };
      case "get_free_slots": return this.freeSlots(input);
      case "create_booking": return this.prepare(input);
      case "cancel_booking": return this.prepareChange("cancel", input);
      case "reschedule_booking": return this.prepareChange("move", input);
      default: return problem("Неизвестный инструмент.");
    }
  }

  // Финальный ответ о проверке/записи формирует код. Модель не может назвать проверку бронью.
  async prepare(input) {
    const { conv, app, link } = this;
    if (conv.ycAttempt) return { finish: handoff("Проверьте предыдущую попытку записи в YCLIENTS до повторной записи.") };
    const slot = await this.slot(input);
    if (slot.error) return slot;
    const { service, person, appointment, date, time } = slot;
    const what = `${service.name}, ${fmtDate(date)} в ${time}, мастер ${person.name}`;
    if (link.mode !== "live") {
      await this.api.check(this.company, appointment, this.deadline);
      return { finish: reply(`Время доступно. ${what}. Это тестовая проверка, запись не создана.`) };
    }
    const contact = contactOf(conv, input);
    if (!contact) return problem("Уточни у клиента имя, телефон и email для записи. Используй только его контакты.");
    if (!(slot.durationMin > 0)) return { finish: handoff("Для выбранного сеанса YCLIENTS не вернул длительность. Запись не создана.") };
    const proposal = {
      action: "create", revision: link.revision, ...slotDetails(slot), contact,
      comment: clean(input.comment || "", 300), expires: app.now() + 15 * 60000,
    };
    return { finish: reply(
      `${what}, ${fmtDuration(slot.durationMin)}${service.price ? ", " + service.price : ""}. Оформить запись на имя ${contact.fullname} и передать ваши контакты в YCLIENTS? Ответьте «Да» для подтверждения.`,
      { proposal }
    ) };
  }

  // ID записи YCLIENTS не принимаем от модели или клиента. Только локальный
  // номер из этого диалога, текущий филиал и ещё не начавшийся визит.
  ownedBooking(id) {
    const { app, conv } = this;
    const b = app.state.bookings.find(item => item.id === String(id).toUpperCase());
    if (!b || b.source !== "yclients" || b.status !== "active" || b.client?.key !== conv.id ||
        b.yc?.companyId !== this.company || !validId(b.yc.recordId) ||
        !validId(b.staffId) || !validId(b.serviceId) ||
        (b.client.tgId != null && String(b.client.tgId) !== String(conv.client.id))) return null;
    const upcoming = b.datetime ? timestamp(b.datetime) > app.now() : minutesUntilStart(b, app.shop, app.now()) > 0;
    return upcoming ? b : null;
  }

  async prepareChange(action, { booking_id, date, time }) {
    const { conv, app, link } = this;
    const b = this.ownedBooking(booking_id);
    if (conv.ycAttempt || !b || link.mode !== "live") {
      return { finish: handoff("Проверьте исходную запись и запрос клиента в YCLIENTS. Изменения не отправлены.") };
    }
    const original = `${b.serviceName}, ${bookingLabel(b, this.today)}, мастер ${b.staffName}`;
    const proposal = {
      action, revision: link.revision, expires: app.now() + 15 * 60000,
      bookingId: b.id, recordId: b.yc.recordId, oldDate: b.date, oldStart: b.start,
      service_id: b.serviceId, staff_id: b.staffId,
    };
    if (action === "cancel") {
      if (!this.api.canCancel) return { finish: handoff("Клиент просит отмену. В этом филиале её нужно оформить вручную в YCLIENTS.") };
      return { finish: reply(`Отменить запись? ${original}. Для отмены ответьте «Да».`, { proposal }) };
    }
    if (date === b.date && parseTime(time) === b.start) {
      return { finish: reply("Это время уже указано в записи. На какое другое время перенести?") };
    }
    const slot = await this.slot({ ...proposal, date, time });
    if (slot.error) return problem("Перенос не выполнен. Уточни другое время через get_free_slots у того же мастера.");
    if (slot.durationMin !== b.durationMin || slot.service.name !== b.serviceName || slot.person.name !== b.staffName) {
      return { finish: handoff("В YCLIENTS изменились условия визита. Проверьте перенос вручную.") };
    }
    const price = slot.service.price ? ", " + slot.service.price : "";
    return { finish: reply(
      `Сейчас у вас запись на ${original}. Перенести на ${fmtDate(date)} в ${time}${price}? Для переноса ответьте «Да».`,
      { proposal: { ...proposal, ...slotDetails(slot) } }
    ) };
  }

  async confirm(proposal) {
    const { app, conv, link } = this;
    const { action, bookingId, date, time } = proposal;
    const b = action === "create" ? null : this.ownedBooking(bookingId);
    const current = () => app.state.yclients === link && link.mode === "live" && proposal.revision === link.revision &&
      proposal.expires > app.now() && conv.msgCount === this.seen && app.botLeads(conv) && !app.store.closed &&
      app.conv(conv.id) === conv && !conv.ycAttempt &&
      (action === "create" || (b && ["move", "cancel"].includes(action) && this.ownedBooking(bookingId) === b &&
        b.yc.recordId === proposal.recordId && b.date === proposal.oldDate && b.start === proposal.oldStart &&
        b.serviceId === proposal.service_id && b.staffId === proposal.staff_id));
    const changed = () => reply(action === "create"
      ? "Условия записи изменились. Запись не создана. Подобрать время заново?"
      : "Условия изменились или подтверждение устарело. Запись осталась без изменений. Проверить ещё раз?");
    if (!current()) return changed();

    if (action === "cancel") {
      if (!this.api.canCancel) return handoff("Проверьте отмену в YCLIENTS вручную.");
      const record = await this.api.getRecord(this.company, b.yc.recordId, this.deadline);
      if (!cancellable(record, b)) return handoff("Параметры или статус визита в YCLIENTS требуют ручной проверки. Отмена не отправлена.");
    } else {
      const slot = await this.slot(proposal);
      if (slot.error) return reply(action === "move"
        ? "Новое время уже недоступно. Запись не переносилась. Подобрать другое время?"
        : "Это время уже недоступно. Запись не создана. Подобрать другое время?");
      if (Object.entries(slotDetails(slot)).some(([key, value]) => proposal[key] !== value)) return changed();
      const duplicate = app.state.bookings.find(other => other !== b && other.status === "active" &&
        other.yc?.companyId === this.company && other.client?.key === conv.id && other.date === date && other.start === parseTime(time));
      if (duplicate) return reply("У вас уже есть запись на это время.");
    }
    if (!current()) return changed();

    // Маркер записываем на диск непосредственно перед отправкой, после ожидания
    // очереди. При потере ответа ни повтор «Да», ни перезапуск не повторят вызов.
    const beforeSend = () => {
      if (!current()) throw new YclientsError("Изменились условия подтверждения", { code: "STALE" });
      conv.ycAttempt = {
        action, companyId: this.company, recordId: b?.yc.recordId, date: date ?? b.date, time: time ?? fmtTime(b.start),
        staffId: proposal.staff_id, serviceId: proposal.service_id, at: app.now(),
      };
      app.store.flush();
    };
    app.yclientsWriting.add(conv.id);
    try {
      const result = await this.applyChange(proposal, b, beforeSend);
      const attempt = conv.ycAttempt;
      delete conv.ycAttempt;
      try {
        app.store.flush();
      } catch (e) {
        conv.ycAttempt = attempt;
        throw e;
      }
      return result;
    } catch (e) {
      if (e.code === "STALE") return changed();
      if (e.status >= 400 && e.status < 500 && e.status !== 408) delete conv.ycAttempt;
      throw e;
    } finally {
      app.yclientsWriting.delete(conv.id);
    }
  }

  async applyChange(proposal, b, beforeSend) {
    const { app, conv } = this;
    const { action, date, time, durationMin, datetime, contact, comment } = proposal;
    if (action === "cancel") {
      await this.api.cancel(this.company, b.yc.recordId, this.deadline, beforeSend);
      Object.assign(b, { status: "cancelled", cancelledBy: "client", cancelledAt: app.now() });
      return reply(`Запись отменена. ${b.serviceName}, ${bookingLabel(b, this.today)}, мастер ${b.staffName}.`,
        { effects: [{ type: "cancelled", booking: b }] });
    }
    const details = {
      date, start: parseTime(time), datetime, durationMin, price: proposal.price,
      serviceId: proposal.service_id, serviceName: proposal.serviceName,
      staffId: proposal.staff_id, staffName: proposal.staffName,
    };
    if (action === "move") {
      const from = bookingLabel(b, this.today);
      await this.api.reschedule(this.company, b.yc.recordId, datetime, this.deadline, beforeSend);
      Object.assign(b, details, { rescheduledAt: app.now() });
      return reply(`Запись перенесена. ${b.serviceName}, ${bookingLabel(b, this.today)}, мастер ${b.staffName}.`,
        { effects: [{ type: "rescheduled", booking: b, from }] });
    }
    const appointment = { id: 1, services: [Number(details.serviceId)], staff_id: Number(details.staffId), datetime };
    const recordId = await this.api.record(this.company, appointment, { ...contact, comment }, this.deadline, beforeSend);
    const booking = {
      id: nextBookingId(app.state), status: "active", source: "yclients", createdAt: app.now(),
      yc: { companyId: this.company, recordId }, ...details,
      client: { key: conv.id, name: contact.fullname, phone: contact.phone, tgId: conv.client.id, username: conv.client.username },
      comment,
    };
    app.state.bookings.push(booking);
    conv.knownName = contact.fullname;
    conv.phone = contact.phone;
    const address = app.shop.demo ? "" : [app.shop.city, app.shop.address].filter(Boolean).join(", ");
    const confirmation = conv.kind === "direct" ? "Записали вас." : "Вы записаны.";
    return reply(`${confirmation} ${booking.serviceName}, ${bookingLabel(booking, this.today)}, мастер ${booking.staffName}.${address ? " " + address : ""}`,
      { effects: [{ type: "booked", booking }] });
  }
}

module.exports = { YclientsBooking, handoff, reply, phoneOf };
