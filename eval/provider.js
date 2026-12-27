const { loadConfig } = require("../bot/config");
const { Llm } = require("../bot/llm");
const { CompatibleLlm } = require("../bot/compatible");

function provider(env, judging = false) {
  const cfg = loadConfig(env);
  if (!cfg.apiType && !cfg.anthropicApiKey) throw Error("Нужны настройки модели, см. eval/README.md");
  if (judging && env.EVAL_JUDGE_MODEL?.trim()) cfg.model = env.EVAL_JUDGE_MODEL.trim();
  const client = cfg.apiType ? new CompatibleLlm(cfg) : new Llm({
    apiKey: cfg.anthropicApiKey, baseURL: cfg.anthropicBaseUrl, model: cfg.model,
    fallbacks: false, log: { warn() {}, error() {} },
  });
  const stats = { model: cfg.model, requests: 0, errors: 0 };
  return {
    stats,
    async create(...args) {
      stats.requests++;
      try {
        return await client.create(...args);
      } catch (e) {
        stats.errors++;
        throw e;
      }
    },
  };
}

module.exports = { provider };
