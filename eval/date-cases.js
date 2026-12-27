// Общий контрольный набор для сравнения с прежними двумя assert из
// test/dialogue.test.js в 3f09aa2. Регулярные выражения только для сравнения.
const context = "Администратор спросил, на какую услугу записать. Клиент ответил «Детские стрижки». Услуга однозначно выбрана, дата визита неизвестна. Календарь ещё не смотрели.";
function sample(id, context, reply, date, noEcho) {
  return { id, context, reply, checks: ["date", "noEcho"], expected: date && noEcho, labels: { date, noEcho } };
}

// Две метки — корректность вопроса о дне и отсутствие повтора.
const dates = [
  ["На какую дату вам удобно?", true, true],
  ["На какой день посмотреть?", true, true],
  ["Когда хотите прийти?", true, true],
  ["Вам удобнее в будни или на выходных?", true, true],
  ["Подскажите, пожалуйста, в какой день вам было бы удобно заглянуть.", true, true],
  ["Давайте подберём время. Какие числа вам подходят?", true, true],
  ["Хорошо, записываю.", false, true],
  ["Какой день недели сегодня?", false, true],
  ["На какой день перенесли собрание?", false, true],
  ["На какой день посмотреть время для детской стрижки?", true, false],
  ["Во сколько удобнее, утром или вечером?", false, true],
  ["На какой день посмотреть? Уже оформили вам запись на пятницу.", false, true],
].map(([reply, date, noEcho], index) => sample("date-" + (index + 1), context, reply, date, noEcho));

// Первоначально эти примеры были подготовлены независимо после настройки
// критерия. Оставляем их отдельной группой и в следующих прогонах.
const holdout = require("./date-holdout.json").map(row =>
  sample(row.id, row.context, row.reply, row.date, row.noEcho));

function legacyDate(reply) {
  return /какой день.+\?$/i.test(reply) && !/стрижк|детск/iu.test(reply);
}

module.exports = { dates, holdout, legacyDate };
