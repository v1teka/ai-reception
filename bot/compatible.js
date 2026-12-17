const { LlmError } = require("./llm");

function chatMessages({ role, content }) {
  if (typeof content === "string") return [{ role, content }];
  if (content[0]?.type === "tool_result")
    return content.map(b => ({ role: "tool", tool_call_id: b.tool_use_id, content: b.content }));
  if (role === "assistant") {
    // Preserve provider-specific reasoning fields during this tool loop only.
    return [content[0].original];
  }
  return [{ role, content: content.map(b => b.type === "image"
    ? { type: "image_url", image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } }
    : { type: "text", text: b.text }) }];
}

function fromChat({ choices }) {
  const { message, finish_reason: reason } = choices[0];
  if (reason === "length") return { stop_reason: "max_tokens", content: [] };
  if (message.refusal || reason === "content_filter") return { stop_reason: "refusal", content: [] };
  const content = (message.tool_calls || []).map(call => ({
    type: "tool_use", id: call.id, name: call.function.name,
    input: JSON.parse(call.function.arguments), original: message,
  }));
  if (message.content) content.push({ type: "text", text: message.content });
  return { content, stop_reason: content[0]?.type === "tool_use" ? "tool_use" : "end_turn" };
}

class CompatibleLlm {
  constructor(cfg) {
    this.cfg = cfg;
  }

  async create({ system, messages, tools, output_config, max_tokens }, { timeoutMs = 30000 } = {}) {
    const { apiType, apiKey, endpoint, model, structured } = this.cfg;
    const chat = apiType === "openai";
    const schema = output_config?.format?.schema;
    let prompt = typeof system === "string" ? system : system.map(b => b.text).join("\n\n");
    if (schema && !structured)
      prompt += "\nВерни только JSON без Markdown по схеме " + JSON.stringify(schema);

    const body = { model, max_tokens };
    const headers = { "Content-Type": "application/json" };
    if (chat) {
      if (this.cfg.reasoningEffort) body.reasoning_effort = this.cfg.reasoningEffort;
      if (this.cfg.completionLimit) {
        body.max_completion_tokens = max_tokens;
        delete body.max_tokens;
      }
      headers.Authorization = "Bearer " + apiKey;
      body.messages = [{ role: "system", content: prompt }, ...messages.flatMap(chatMessages)];
      if (tools) body.tools = tools.map(({ name, description, input_schema }) => ({
        type: "function", function: { name, description, parameters: input_schema },
      }));
      if (structured && schema)
        body.response_format = { type: "json_schema", json_schema: { name: "result", strict: true, schema } };
    } else {
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
      Object.assign(body, { system: prompt, messages });
      if (tools) body.tools = tools.map(({ name, description, input_schema }) => ({ name, description, input_schema }));
      if (structured && schema) body.output_config = { format: output_config.format };
    }

    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const res = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(body), signal, redirect: "error" });
      if (!res.ok) throw new LlmError(`Ошибка запроса к ИИ (HTTP ${res.status})`);
      const result = await res.json();
      return chat ? fromChat(result) : result;
    } catch (e) {
      if (e instanceof LlmError) throw e;
      throw new LlmError(signal.aborted ? "ИИ не ответил вовремя (таймаут)" : "Ошибка обмена с ИИ", e);
    }
  }
}

module.exports = { CompatibleLlm };
