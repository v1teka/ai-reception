const { parseTime } = require("./time");

// Календарь знает время начала конкретной услуги, а не занятость всех мастеров.
// Никогда не склеиваем разные дни и мастеров или разрыв внутри одной сетки.
function formatStarts(times, step) {
  const ranges = [];
  for (let i = 0; i < times.length;) {
    let j = i;
    while (j + 1 < times.length && parseTime(times[j + 1]) - parseTime(times[j]) === step) j++;
    if (j - i >= 3) ranges.push(`с ${times[i]} до ${times[j]} каждые ${step} мин`);
    else ranges.push(...times.slice(i, j + 1));
    i = j + 1;
  }
  return ranges.join(", ");
}

function checkedSlots(text, calendar) {
  if (!calendar) return text;
  const { service, days, stepMinutes } = calendar;
  const options = days.flatMap(day => day.staff.map(st => ({ day, st })));
  const claimsDayFull = /(?:остальн|вс[её] друг|вс[её] врем)[^.!?]{0,60}занят|остальных (?:мест|окон) нет/i.test(text);
  const claimsRange = /любое время|\d\d?:\d\d\s*(?:до|[–—-])\s*\d\d?:\d\d/i.test(text);
  const times = text.match(/\b\d{1,2}:\d{2}\b/g) || [];
  const invalid = /свобод|есть|можно|предлага|доступн|окошк/i.test(text) &&
    !/не (?:свобод|получ|подход)|занят|недоступ|нет (?:окон|мест)/i.test(text) &&
    times.some(t => !options.some(({st}) => st.times.includes(t.padStart(5, "0"))));
  if (!(claimsDayFull || claimsRange || invalid)) return text;
  const intro = [];
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    if (/\d{1,2}:\d{2}|врем|свобод|занят|остальн|окон|доступн|окошк/i.test(sentence)) break;
    intro.push(sentence);
  }
  const prefix = intro.length ? intro.join(" ") + " " : "";
  if (!options.length) return prefix + "Для этой услуги свободного времени на выбранные даты нет. Посмотрим другой день?";
  const list = options.slice(0, 3).map(({day, st}) =>
    `${day.label}, ${st.name} — ${formatStarts(st.times, stepMinutes)}`);
  return prefix + `Для услуги «${service.name}» можно начать в такое время.\n${list.join("\n")}`;
}

module.exports = { checkedSlots };
