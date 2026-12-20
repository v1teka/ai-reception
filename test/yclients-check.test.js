const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { inspect, check, parseTimeslots } = require("../bot/yclients-check");

const token = "test." + Buffer.from(JSON.stringify({ iat: 1000, exp: 4600, sub: "private" })).toString("base64url") + ".fake";
const args = ["slots", "123", "45", "67", "2027-01-15"];
const slot = { time: "15:30", datetime: "2027-01-15T15:30:00+05:00" };
const ok = (data) => Response.json({ success: true, data });

function widgetSlot(time, bookable = true, date = "2026-12-20") {
  return {
    type: "booking_search_result_timeslots",
    id: "private-id",
    attributes: { datetime: `${date}T${time}:00+03:00`, time, is_bookable: bookable },
  };
}

function runWidget(data, ...args) {
  return spawnSync(process.execPath, [require.resolve("../bot/yclients-check"), "search-timeslots", ...args], {
    input: JSON.stringify({ data }), encoding: "utf8", env: { TZ: "America/Los_Angeles" },
  });
}

test("search-timeslots разбирает пять слотов виджета и не выводит ID", () => {
  const times = ["14:00", "14:30", "15:00", "15:30", "16:00"];
  const result = runWidget(times.map((time) => widgetSlot(time)));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split("\n"), [
    "Свободных слотов в ответе — 5",
    ...times.map((time) => `2026-12-20T${time}:00+03:00`),
  ]);
});

test("search-timeslots фильтрует доступность и локальную дату без пересчёта времени", () => {
  const data = [widgetSlot("00:30"), widgetSlot("01:00", false), widgetSlot("00:30", true, "2026-12-21")];
  const result = runWidget(data, "2026-12-20", "--json");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [{ time: "00:30", datetime: "2026-12-20T00:30:00+03:00" }]);
  assert.equal(JSON.parse(runWidget(data, "2026-12-20", "00:30", "--json").stdout).length, 1);
  assert.deepEqual(JSON.parse(runWidget(data, "2026-12-20", "01:00", "--json").stdout), []);
  assert.match(runWidget([]).stdout, /нет подходящих/);
  assert.equal(runWidget(data, "2026-12-20", "25:00").status, 1);
});

test("ошибки виджета и неверные данные не превращаются в пустой список и не раскрывают вход", () => {
  assert.throws(() => parseTimeslots("private-data"), /Нужен JSON/);
  assert.throws(() => parseTimeslots('{"data":[],"errors":[{}]}'), /ошибка/);
  assert.throws(() => parseTimeslots('{"data":{}}'), /массив data/);
  const wrongTime = widgetSlot("14:30");
  wrongTime.attributes.time = "15:30";
  for (const invalid of [wrongTime, widgetSlot("10:00", "false"), widgetSlot("10:00", true, "2026-02-31"), {}]) {
    assert.throws(() => parseTimeslots(JSON.stringify({ data: [invalid] })), (e) => !e.message.includes("private-id"));
  }
});

test("inspect дожидается токена из конвейера без вывода секрета", async () => {
  const child = spawn(process.execPath, [require.resolve("../bot/yclients-check"), "inspect"]);
  const done = once(child, "close");
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  child.stdin.write("Bearer ");
  setTimeout(() => child.stdin.end(token), 150);
  assert.equal((await done)[0], 0);
  assert.match(output, /3600 с\./);
  assert.doesNotMatch(output, /private|test\.|fake/);
});

test("inspect показывает срок JWT и не печатает секрет или другие поля", () => {
  const result = inspect("Authorization: Bearer " + token + "\n", 1000000);
  assert.match(result, /3600 с\./);
  assert.match(result, /60 мин/);
  assert.doesNotMatch(result, /private|test\.|fake/);
  assert.match(inspect(token, 4600000), /истёк/);
  assert.match(inspect("a.e30.b"), /Срок неизвестен/);
  assert.match(inspect("opaque"), /нельзя/);
});

test("справочники услуг и мастеров выводят ID", async () => {
  const urls = [];
  const fake = async (url, opts) => {
    urls.push(url);
    assert.equal(opts.method, "GET");
    return urls.length === 1 ? ok({ services: [{ id: 45, title: "Стрижка" }] }) : ok([{ id: 67, name: "Макс" }]);
  };
  assert.match(await check(["services", "123"], token, fake), /45 +Стрижка/);
  assert.match(await check(["staff", "123", "45"], token, fake), /67 +Макс/);
  assert.deepEqual(urls, [
    "https://partner-api.yclients.ru/api/v1/book_services/123",
    "https://partner-api.yclients.ru/api/v1/book_staff/123?service_ids[]=45",
  ]);
});

test("слоты фильтруются по дате, услуге и мастеру, без брони", async () => {
  const result = await check(args, token, async (url, opts) => {
    assert.equal(url, "https://partner-api.yclients.ru/api/v1/book_times/123/67/2027-01-15?service_ids[]=45");
    assert.equal(opts.method, "GET");
    assert.equal(opts.redirect, "error");
    assert.equal(opts.headers.Authorization, "Bearer " + token);
    assert.equal(opts.headers.Accept, "application/vnd.yclients.v2+json");
    return ok([slot]);
  });
  assert.match(result, /15:30/);
  assert.match(await check(args, token, async () => ok([])), /сеансов нет/);
});

test("book_check передаёт исходный datetime без контактов, принимает оба вида HTTP 201", async () => {
  for (const datetime of [slot.datetime, 1799980200]) {
    const calls = [];
    const result = await check([...args, slot.time], token, async (url, opts) => {
      calls.push({ url, opts });
      if (calls.length === 1) return ok([{ ...slot, datetime }]);
      return new Response(typeof datetime === "string" ? null : '{"success":true}', { status: 201 });
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, "https://partner-api.yclients.ru/api/v1/book_check/123");
    assert.equal(calls[1].opts.method, "POST");
    assert.deepEqual(JSON.parse(calls[1].opts.body), { appointments: [{ id: 1, services: [45], staff_id: 67, datetime }] });
    assert.match(result, /не забронирован/);
  }
});

test("занятое время и ошибки не выдаются за успешную проверку", async () => {
  let calls = 0;
  await assert.rejects(check([...args, "15:00"], token, async () => { calls++; return ok([slot]); }), /нет среди/);
  assert.equal(calls, 1);
  await assert.rejects(check([...args, "15:30"], token, async (_, opts) =>
    opts.method === "GET" ? ok([slot]) : new Response(null, { status: 422 })), /422/);
  for (const status of [401, 403, 429]) {
    await assert.rejects(check(args, token, async () => new Response(token, { status })), (e) =>
      e.message.includes(String(status)) && !e.message.includes(token));
  }
  await assert.rejects(check(args, token, async () => Response.json({ success: false, data: [] })), /Неожиданный/);
});

test("непрозрачный ключ партнёра принимается наравне с JWT", async () => {
  const result = await check(["services", "123"], "test-partner-key", async (url, opts) => {
    assert.equal(url, "https://partner-api.yclients.ru/api/v1/book_services/123");
    assert.equal(opts.headers.Authorization, "Bearer test-partner-key");
    return ok({ services: [] });
  });
  assert.equal(result, "Список пуст.");
});

test("без токена или с ошибкой во входных параметрах запросы не уходят", async () => {
  let calls = 0;
  const fake = async () => { calls++; };
  for (const bad of [undefined, "", "Bearer key", "key\r\nX-Test: value", "key,User other"]) {
    await assert.rejects(check(args, bad, fake), /YCLIENTS_PARTNER_TOKEN/);
  }
  await assert.rejects(check([...args.slice(0, -1), "2027-02-29"], token, fake), /YYYY-MM-DD/);
  await assert.rejects(check([...args, "25:00"], token, fake), /HH:MM/);
  await assert.rejects(check(["services", "../1"], token, fake), /ФИЛИАЛ/);
  assert.equal(calls, 0);
});
