const test = require("node:test");
const assert = require("node:assert/strict");
const { loadConfig } = require("../bot/config");
const { CompatibleLlm } = require("../bot/compatible");
const { TOOLS, REPLY_SCHEMA } = require("../bot/assistant");

const env = { LLM_API_KEY: "test", LLM_MODEL: "custom", LLM_API_HOST: "http://localhost/gateway/v1/" };
const params = { system: "prompt", messages: [{ role: "user", content: "Свободные окна?" }],
  tools: TOOLS, max_tokens: 512, output_config: { format: { type: "json_schema", schema: REPLY_SCHEMA } } };

test("chat tool roundtrip keeps IDs and sends the selected model and schema", async t => {
  const llm = new CompatibleLlm(loadConfig({ ...env, LLM_API_TYPE: "openai", LLM_REASONING_EFFORT: "none", LLM_TOKEN_PARAM: "max_completion_tokens" }));
  const requests = [];
  t.mock.method(global, "fetch", async (url, opts) => {
    assert.equal(url, "http://localhost/gateway/v1/chat/completions");
    assert.equal(opts.headers.Authorization, "Bearer test");
    requests.push(JSON.parse(opts.body));
    const message = requests.length === 1 ? { role: "assistant", tool_calls: [
      { id: "c", type: "function", function: { name: TOOLS[0].name, arguments: '{"days":2}' } },
    ] } : { content: "ok" };
    return Response.json({ choices: [{ message }] });
  });
  const result = await llm.create(params);
  assert.equal(result.content[0].input.days, 2);
  const next = await llm.create({ ...params, messages: [...params.messages,
    { role: "assistant", content: result.content },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c", content: "slots" }] }] });
  assert.equal(next.content[0].text, "ok");
  assert.equal(requests[0].reasoning_effort, "none");
  assert.equal(requests[0].max_completion_tokens, 512);
  assert.equal(requests[0].max_tokens, undefined);
  assert.equal(requests[0].model, "custom");
  assert.deepEqual(requests[0].response_format.json_schema.schema, REPLY_SCHEMA);
  assert.equal(requests[1].messages.at(-2).tool_calls[0].id, "c");
  assert.equal(requests[1].messages.at(-1).tool_call_id, "c");
});

test("messages endpoint accepts exact URL and prompt-only JSON", async t => {
  const cfg = loadConfig({ ...env, LLM_API_TYPE: "anthropic", LLM_API_HOST: "https://example.org/v1/messages",
    LLM_STRUCTURED_OUTPUT: "false" });
  t.mock.method(global, "fetch", async (url, opts) => {
    assert.equal(url, cfg.endpoint);
    assert.equal(opts.headers["x-api-key"], "test");
    const body = JSON.parse(opts.body);
    assert.match(body.system, /silent_handoff/);
    assert.equal(body.output_config, undefined);
    return Response.json({ content: [] });
  });
  await new CompatibleLlm(cfg).create(params);
  assert.equal(cfg.endpoint, "https://example.org/v1/messages");
  assert.throws(() => loadConfig({ ...env, LLM_API_TYPE: "openai", LLM_API_KEY: "", ANTHROPIC_API_KEY: "old" }));
});
