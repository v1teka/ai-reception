// Один ход разговора или один просмотр расписания. Каталоги переиспользуем только
// внутри этого хода, доступность получаем заново даже при подтверждении.
const { YclientsError, validId } = require("./yclients");
const { nextBookingId, bookingLabel } = require("./schedule");
const { nowParts, addDays, isDate, parseTime, fmtDateRelative, fmtDate, fmtDuration } = require("./time");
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
      case "cancel_booking": return { finish: handoff("Отмена или перенос — проверьте запись и измените её в YCLIENTS.") };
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
      revision: link.revision, service_id: service.id, staff_id: person.id, date, time, contact,
      serviceName: service.name, staffName: person.name, price: service.price, datetime: appointment.datetime, durationMin: slot.durationMin,
      comment: clean(input.comment || "", 300), expires: app.now() + 15 * 60000,
    };
    return { finish: reply(
      `${what}, ${fmtDuration(slot.durationMin)}${service.price ? ", " + service.price : ""}. Оформить запись на имя ${contact.fullname} и передать ваши контакты в YCLIENTS? Ответьте «Да» для подтверждения.`,
      { proposal }
    ) };
  }

  async confirm(proposal) {
    const { app, conv, link } = this;
    const current = () => app.state.yclients === link && link.mode === "live" && proposal.revision === link.revision &&
      proposal.expires > app.now() && conv.msgCount === this.seen && app.botLeads(conv) && !app.store.closed &&
      app.conv(conv.id) === conv && !conv.ycAttempt;
    const changed = () => reply("Условия записи изменились. Запись не создана. Подобрать время заново?");
    if (!current()) return changed();
    const slot = await this.slot(proposal);
    if (slot.error) return reply("Это время уже недоступно. Запись не создана. Подобрать другое время?");
    const { service, person, appointment, date, time, durationMin } = slot;
    if (service.name !== proposal.serviceName || service.price !== proposal.price || person.name !== proposal.staffName ||
        durationMin !== proposal.durationMin || appointment.datetime !== proposal.datetime || !current()) return changed();
    const duplicate = app.state.bookings.find(b => b.status === "active" && b.yc?.companyId === this.company &&
      b.client?.key === conv.id && b.date === date && b.start === parseTime(time));
    if (duplicate) return reply("У вас уже есть запись на это время.");
    const { contact, comment } = proposal;
    let recordId;
    app.yclientsWriting.add(conv.id);
    try {
      recordId = await this.api.record(this.company, appointment, { ...contact, comment }, this.deadline, () => {
        if (!current()) throw new YclientsError("Изменились условия подтверждения", { code: "STALE" });
        // До POST сохраняем маркер. После потери ответа или перезапуска не повторяем запрос автоматически.
        conv.ycAttempt = { companyId: this.company, date, time, staffId: person.id, serviceId: service.id, at: app.now() };
        app.store.flush();
      });
    } catch (e) {
      if (e.code === "STALE") return changed();
      if (e.status >= 400 && e.status < 500 && e.status !== 408) delete conv.ycAttempt;
      throw e;
    } finally {
      app.yclientsWriting.delete(conv.id);
    }
    const booking = {
      id: nextBookingId(app.state), status: "active", source: "yclients", createdAt: app.now(),
      yc: { companyId: this.company, recordId }, date, start: parseTime(time), durationMin,
      staffId: person.id, staffName: person.name, serviceId: service.id, serviceName: service.name, price: service.price,
      client: { key: conv.id, name: contact.fullname, phone: contact.phone, tgId: conv.client.id, username: conv.client.username },
      comment,
    };
    app.state.bookings.push(booking);
    delete conv.ycAttempt;
    conv.knownName = contact.fullname;
    conv.phone = contact.phone;
    app.store.flush();
    const address = app.shop.demo ? "" : [app.shop.city, app.shop.address].filter(Boolean).join(", ");
    return reply(`Вы записаны. ${service.name}, ${bookingLabel(booking, this.today)}, мастер ${person.name}.${address ? " " + address : ""}`,
      { effects: [{ type: "booked", booking }] });
  }
}

module.exports = { YclientsBooking, handoff, reply };
