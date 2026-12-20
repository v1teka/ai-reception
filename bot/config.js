const path = require("path");

const num = (v, def) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : def);
const ids = (v) =>
  String(v || "")
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s))
    .map(Number);
const off = (v) => /^(0|off|false|no|нет)$/i.test(String(v || "").trim());

function loadConfig(env = process.env) {
  const apiType = env.LLM_API_TYPE?.trim().toLowerCase();
  const apiKey = env.LLM_API_KEY?.trim();
  const host = env.LLM_API_HOST?.trim();
  let endpoint;
  if (apiType || apiKey || host || env.LLM_MODEL) {
    if (!["anthropic", "openai"].includes(apiType) || !host || !apiKey || !env.LLM_MODEL?.trim())
      throw new Error("Нужны LLM_API_TYPE (openai/anthropic), LLM_API_HOST, LLM_API_KEY и LLM_MODEL");
    const url = new URL(host);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash)
      throw new Error("Неверный LLM_API_HOST");
    const suffix = apiType === "openai" ? "/chat/completions" : "/messages";
    const path = url.pathname.replace(/\/+$/, "") || "/v1";
    url.pathname = path.endsWith(suffix) ? path : path + suffix;
    endpoint = url.href;
  }
  const dataFile = env.DATA_FILE || path.join(env.DATA_DIR || path.join(__dirname, "..", "data"), "state.json");
  const dataDir = env.DATA_DIR || path.dirname(dataFile);
  return {
    telegramToken: env.TELEGRAM_BOT_TOKEN || "",
    // Необязательно: отдельный бот для панели мастера (удобно, когда один человек тестирует обе роли)
    adminBotToken: env.ADMIN_BOT_TOKEN || "",
    telegramApiBase: env.TELEGRAM_API_BASE || "https://api.telegram.org",
    ownerIds: ids(env.OWNER_IDS),
    adminIds: ids(env.ADMIN_IDS),
    yclientsToken: (env.YCLIENTS_PARTNER_TOKEN || "").trim(),
    yclientsAppToken: (env.YCLIENTS_APP_TOKEN || "").trim(),
    yclientsTimeoutMs: num(env.YCLIENTS_TIMEOUT_MS, 8000),

    apiType, apiKey, endpoint,
    reasoningEffort: env.LLM_REASONING_EFFORT?.trim(),
    completionLimit: env.LLM_TOKEN_PARAM === "max_completion_tokens",
    structured: !off(env.LLM_STRUCTURED_OUTPUT),
    anthropicApiKey: env.ANTHROPIC_API_KEY || undefined,
    anthropicBaseUrl: env.ANTHROPIC_BASE_URL || undefined,
    model: apiType ? env.LLM_MODEL.trim() : env.ANTHROPIC_MODEL || "claude-opus-5-5",
    effort: env.ANTHROPIC_EFFORT || "high", // чат: качество ответа важнее скорости; low — быстрее и дешевле
    setupEffort: env.ANTHROPIC_SETUP_EFFORT || "medium", // разбор карточки и прайса
    fallbacks: !off(env.ANTHROPIC_FALLBACKS),
    yandexWebFetch: !apiType && !off(env.YANDEX_WEB_FETCH), // запасной путь импорта: ИИ сам открывает карточку (и Яндекс.Карт, и 2ГИС)

    llmTimeoutMs: num(env.LLM_TIMEOUT_MS, 30000),
    setupTimeoutMs: num(env.SETUP_TIMEOUT_MS, 120000),
    maxSteps: num(env.LLM_MAX_STEPS, 6),
    llmCallsPerHour: num(env.LLM_CALLS_PER_HOUR, 40),
    confidenceThreshold: num(env.CONFIDENCE_THRESHOLD, 0.6),

    typing: {
      baseMs: num(env.TYPING_BASE_MS, 1000),
      perCharMs: num(env.TYPING_MS_PER_CHAR, 50),
      minMs: num(env.TYPING_MIN_MS, 2000),
      maxMs: num(env.TYPING_MAX_MS, 12000),
      pauseMs: num(env.TYPING_PAUSE_MS, 500), // пауза между «пузырями»
    },
    // Авито: клиенты пишут заведению в мессенджере Авито (avito.js). Ключ из личного кабинета Авито — у заведения
    // AVITO_VENUE (id или ссылка; по умолчанию основное). Другим заведениям — командой node bot/cli.js avito
    avitoClientId: env.AVITO_CLIENT_ID || "",
    avitoClientSecret: env.AVITO_CLIENT_SECRET || "",
    avitoVenue: env.AVITO_VENUE || "",
    avitoPollMs: num(env.AVITO_POLL_MS, 5000), // как часто смотреть новые сообщения
    avitoApiBase: env.AVITO_API_BASE || "https://api.avito.ru",

    debounceMs: num(env.DEBOUNCE_MS, 1500), // ждём, не допишет ли клиент ещё
    reminderMinutes: num(env.REMINDER_MINUTES, 120),
    // Данные: state.json — первое заведение (так было до нескольких заведений), platform.json — список заведений,
    // venues/<id>/state.json — остальные заведения
    dataFile,
    dataDir,
    // Заведения, подготовленные заранее (venues/<slug>.json в репозитории): создаются при запуске, каждое один раз.
    // VENUES_DIR=off — не создавать
    venuesDir: off(env.VENUES_DIR) ? "" : env.VENUES_DIR || path.join(__dirname, "..", "venues"),
    // Управление с сервера: node bot/cli.js … говорит с запущенным ботом через этот сокет. CONTROL_SOCKET=off — выключить
    controlSocket: off(env.CONTROL_SOCKET) ? "" : env.CONTROL_SOCKET || path.join(dataDir, "control.sock"),
  };
}

module.exports = { loadConfig };
