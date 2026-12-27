const { provider } = require("./provider");
const { evaluate } = require("./judge");
const { dates, holdout, legacyDate } = require("./date-cases");
const calibration = dates.concat(holdout, require("./calibration"));
const { runScenarios, scenarioIds } = require("./scenarios");

function options(args) {
  const unknown = args.some(a => !["--json", "--calibrate-only", "--scenarios-only"].includes(a) && !/^--runs=[1-5]$/.test(a));
  const runs = args.filter(a => a.startsWith("--runs="));
  const calibrate = !args.includes("--scenarios-only"), scenarios = !args.includes("--calibrate-only");
  if (unknown || runs.length > 1 || !(calibrate || scenarios)) throw Error("См. параметры в eval/README.md");
  return { runs: runs.length ? Number(runs[0].split("=")[1]) : 1, calibrate, scenarios, json: args.includes("--json") };
}

function totals(rows) {
  const count = fn => rows.filter(fn).length;
  return {
    passed: count(row => row.passed), total: rows.length, uncertain: count(r => r.verdict === "uncertain"),
    errors: count(r => r.verdict === "error"),
  };
}

function calibrationScores(rows) {
  return {
    ...totals(rows),
    wrongReason: rows.filter(r => !r.passed && !r.expected && r.verdict === "fail").length,
    falseRejects: rows.filter(r => r.expected && r.verdict === "fail").length,
    falseAccepts: rows.filter(r => !r.expected && r.verdict === "pass").length,
  };
}

function summarize({ calibration, scenarios }) {
  const summary = {};
  if (calibration.length) {
    const dateCases = calibration.filter(row => row.checks.includes("date"));
    // Старое правило выдавало только итог, поэтому сравниваем бинарное решение.
    const binary = dateCases.map(row => ({ ...row, passed: row.verdict === (row.expected ? "pass" : "fail") }));
    const old = dateCases.map(row => {
      const accepted = legacyDate(row.reply);
      return { id: row.id, expected: row.expected, verdict: accepted ? "pass" : "fail", passed: accepted === row.expected };
    });
    summary.calibration = calibrationScores(calibration);
    for (const [name, group] of Object.entries({ dates, holdout })) {
      const ids = new Set(group.map(row => row.id));
      const scores = rows => calibrationScores(rows.filter(row => ids.has(row.id)));
      summary[name] = { legacy: scores(old), semantic: scores(binary) };
    }
  }
  if (scenarios.length) {
    const details = scenarios.flatMap(r => Object.entries(r.decisions).map(([key, { verdict }]) =>
      ({ key, verdict, passed: verdict === "pass" })));
    const state = scenarios.flatMap(r => Object.values(r.invariants));
    summary.scenarios = totals(scenarios);
    summary.state = { passed: state.filter(Boolean).length, total: state.length };
    summary.semantic = totals(details);
    summary.byCriterion = Object.fromEntries([...new Set(details.map(d => d.key))].map(key =>
      [key, totals(details.filter(d => d.key === key))]));
  }
  return summary;
}

async function run(opts, judge, bot) {
  const result = { calibration: [], scenarios: [] };
  for (let n = 1; n <= opts.runs; n++) {
    if (opts.calibrate) {
      const rows = await evaluate(judge, calibration, { calibration: true });
      result.calibration.push(...rows.map(row => ({ run: n, ...row })));
    }
    if (opts.scenarios) {
      const examples = await runScenarios(bot);
      const rows = await evaluate(judge, examples, { expectedIds: scenarioIds });
      result.scenarios.push(...rows.map(row => ({ run: n, ...row })));
    }
  }
  return {
    ok: result.calibration.concat(result.scenarios).every(row => row.passed) && !judge.stats.errors && !bot?.stats.errors,
    judge: judge.stats, bot: bot?.stats, runs: opts.runs, summary: summarize(result), ...result,
  };
}

function print(report) {
  const { summary: s, judge, bot } = report;
  const score = data => data.passed + "/" + data.total;
  console.log("Судья", judge.model, "· запросов", judge.requests, "· прогонов", report.runs);
  if (s.calibration) {
    console.log("Совпадение с разметкой", score(s.calibration), "· ложных отказов", s.calibration.falseRejects,
      "· ошибочных зачётов", s.calibration.falseAccepts, "· неверных причин", s.calibration.wrongReason,
      "· неопределённых", s.calibration.uncertain, "· ошибок", s.calibration.errors);
    console.log("Дата визита · старое правило", score(s.dates.legacy), "· семантическая проверка", score(s.dates.semantic));
    console.log("Дополнительная выборка · старое правило", score(s.holdout.legacy), "· семантическая проверка", score(s.holdout.semantic));
  } else console.log("Калибровка не запускалась");
  if (s.scenarios) {
    console.log("Бот", bot.model, "· запросов", bot.requests, "· ошибок", bot.errors);
    console.log("Сценарии", score(s.scenarios), "· смысл", score(s.semantic), "· состояние", score(s.state));
    console.table(s.byCriterion);
  }
  for (const row of report.calibration.concat(report.scenarios).filter(r => !r.passed)) {
    console.log("\nПрогон", row.run, "·", row.id, "·", row.verdict, "·", row.reply || "(молчание)");
    for (const [k, d] of Object.entries(row.decisions)) console.log(" ", k, d.verdict, "—", d.reason);
    for (const [k, ok] of Object.entries(row.invariants || {})) if (!ok) console.log(" ", k, "— нарушено условие");
  }
}

async function main(args) {
  const opts = options(args);
  require("../bot/env").loadEnv();
  const report = await run(opts, provider(process.env, true), opts.scenarios ? provider(process.env) : null);
  if (opts.json) console.log(JSON.stringify(report));
  else print(report);
  if (!report.ok) process.exitCode = 1;
}

if (require.main === module) main(process.argv.slice(2)).catch(err => {
  console.error("Семантическая проверка не завершена.", err.message);
  process.exitCode = 2;
});

module.exports = { main, run, options, summarize };
