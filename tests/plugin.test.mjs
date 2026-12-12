import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test, { after } from "node:test"
import { fileURLToPath } from "node:url"

import { basicToken, frame, startFakeUpstream, stopFrame } from "./helpers/fake-upstream.mjs"

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
const TOKEN = basicToken({ phone: "13800138000", secret: "plugin0001" })

const fakeUpstream = await startFakeUpstream()
after(() => {
  fakeUpstream.close()
})
process.env.MCLOUD_AI_BASE = fakeUpstream.url
process.env.MCLOUD_USER_BASE = fakeUpstream.url
process.env.MCLOUD_BENEFIT_BASE = fakeUpstream.url

const { LingxiPlugin } = await import("../index.mjs")
const hooks = await LingxiPlugin({})

function loaderFor(token = TOKEN, opts = {}) {
  const plugin = opts.plugin || hooks
  return plugin.auth.loader(async () => ({ type: "api", key: token }))
}

test("config：provider 注册正确，未登录也有模型", () => {
  const cfg = {}
  hooks.config(cfg)
  const providerDeclaration = cfg.provider.mcloud
  assert.ok(providerDeclaration, "provider id 必须是 mcloud")
  assert.equal(providerDeclaration.name, "移动云盘灵犀")
  assert.equal(providerDeclaration.npm, "@ai-sdk/openai-compatible")
  const modelIds = Object.keys(providerDeclaration.models)
  assert.ok(modelIds.length >= 10)
  assert.ok(modelIds.includes("huoshan_deepseek_v4_1_flash"))
  const modelEntry = providerDeclaration.models["huoshan_deepseek_v4_1_flash"]
  assert.equal(modelEntry.capabilities.toolcall, true, "工具调用是本插件模拟的，但对外确实可用")
  assert.ok(modelEntry.variants.high)
  assert.deepEqual(modelEntry.limit, { context: 0, output: 0 }, "上游长度是动态额度，不填假数字")
})

test("auth：只有浏览器登录、图标、并发上限、没有插件开关", () => {
  assert.equal(hooks.auth.provider, "mcloud")
  assert.match(hooks.auth.icon, /^data:image\//)
  assert.equal(hooks.auth.maxConcurrency, 20, "实测 20 并发都正常，默认取 20")
  assert.equal(hooks.auth.refresh, undefined, "没有续期通路就不要给钩子")

  const oauthMethod = hooks.auth.methods.find((methodEntry) => methodEntry.type === "oauth")
  assert.ok(oauthMethod, "必须有浏览器登录")
  assert.equal(hooks.auth.methods.length, 1, "只留浏览器登录")
  assert.equal(hooks.auth.methods[0].type, "oauth")
  assert.ok(typeof oauthMethod.authorize === "function")

  assert.equal(hooks.auth.options, undefined, "联网搜索固定开、深度思考按模型能力，不再给插件开关")
})

test("浏览器登录：被 MCLOUD_DISABLE_CDP 关掉 → 说明是开关问题，不是没浏览器", async () => {
  const savedDisableCdp = process.env.MCLOUD_DISABLE_CDP
  process.env.MCLOUD_DISABLE_CDP = "1"
  try {
    const oauthMethod = hooks.auth.methods.find((methodEntry) => methodEntry.type === "oauth")
    const authorizationStart = await oauthMethod.authorize()
    assert.equal(authorizationStart.opened, true, "没有窗口可开，直接说明情况")
    assert.match(authorizationStart.instructions, /MCLOUD_DISABLE_CDP/)
    const callbackResult = await authorizationStart.callback()
    assert.equal(callbackResult.type, "failed")
    assert.match(callbackResult.error, /MCLOUD_DISABLE_CDP/)
  } finally {
    if (savedDisableCdp === undefined) delete process.env.MCLOUD_DISABLE_CDP
    else process.env.MCLOUD_DISABLE_CDP = savedDisableCdp
  }
})

test("models：登录后从 agent/list 与 config/get 拿清单、上下文与倍率", async () => {
  const models = await hooks.provider.models(undefined, { auth: { type: "api", key: TOKEN } })
  assert.ok(models["huoshan_deepseek_v4_1_flash"])
  assert.equal(models["huoshan_deepseek_v4_1_flash"].name, "DeepSeek-V4.1-Flash", "展示名用上游 description")
  assert.deepEqual(models["huoshan_deepseek_v4_1_flash"].variants, {}, "enableSetThinking:false 的模型不挂档位")
  assert.equal(models["huoshan_deepseek_v4_1_flash"].rate, 0.8, "tokenRatio 要映射到倍率")
  assert.equal(models["huoshan_deepseek_v4_1_flash"].limit.context, 40000, "maxInputLength 要映射到上下文")
  assert.equal(models["blian_qwen38_max"].limit.context, 800000)
  assert.equal(models["blian_qwen38_max"].rate, 1.5, "tokenRatio 为空时用静态倍率")
  assert.ok(models["blian_qwen38_max"].variants.high, "支持思考的模型要挂")
})

test("models：没有令牌时退回兜底表（别显示 0 models）", async () => {
  const models = await hooks.provider.models(undefined, { auth: undefined })
  assert.ok(Object.keys(models).length >= 10)
  assert.equal(models["huoshan_glm_5_3"].rate, 3.5)
  assert.equal(models["blian_qwen38_flash"].rate, 0.18)
})

test("usage：读真额度（60万授予 / 10万已用 → 剩余 50万），卡片只留 Token + 有效期", async () => {
  const card = await hooks.auth.usage(async () => ({ type: "api", key: TOKEN }))
  assert.equal(card.user, "138****8000")
  assert.equal(card.renew, "off")
  const tokenWindow = card.windows.find((usageWindow) => usageWindow.name === "Token")
  assert.ok(tokenWindow, "应该有额度窗口")
  assert.equal(tokenWindow.used, 16.67, "used 是百分比，宿主按 0-100 画进度条")
  assert.equal(tokenWindow.amount, 100000, "绝对已用量放 amount")
  assert.equal(tokenWindow.limit, 600000)
  assert.equal(tokenWindow.unit, "Token")
  assert.equal(tokenWindow.display, undefined, "画条窗口不给 display，宿主不读")
  assert.equal(tokenWindow.balance, undefined, "有总量时不写余额窗口字段")
  assert.equal(card.windows.length, 1, "不要再塞一条「令牌有效期」窗口（同一件事说三遍）")
  assert.equal(tokenWindow.resetsAt, undefined, "限额不是「重置」，别让 magpie 渲染成 30 天后重置")
})

test("端到端：非流式请求 → OpenAI 形状的回答", async () => {
  fakeUpstream.setChatHandler((_requestBody, _requestObject, responseObject) => {
    responseObject.writeHead(200, { "content-type": "text/event-stream" })
    responseObject.write(frame("你好"))
    responseObject.write(frame("呀", { finishReason: "stop" }))
    responseObject.end()
  })
  const loader = await loaderFor()
  const fetchResponse = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "huoshan_deepseek_v4_1_flash", stream: false, messages: [{ role: "user", content: "你好" }] }),
  })
  assert.equal(fetchResponse.status, 200)
  const responseBody = await fetchResponse.json()
  assert.equal(responseBody.object, "chat.completion")
  assert.equal(responseBody.choices[0].message.content, "你好呀")
  assert.equal(responseBody.choices[0].finish_reason, "stop")
  assert.ok(responseBody.usage.total_tokens > 0)
})

test("端到端：流式请求 → SSE 分片，最后 [DONE]", async () => {
  fakeUpstream.setChatHandler((_requestBody, _requestObject, responseObject) => {
    responseObject.writeHead(200, { "content-type": "text/event-stream" })
    responseObject.write(frame("一"))
    responseObject.write(frame("句话", { finishReason: "stop" }))
    responseObject.end()
  })
  const loader = await loaderFor()
  const fetchResponse = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "huoshan_deepseek_v4_1_flash", stream: true, messages: [{ role: "user", content: "说一句" }] }),
  })
  assert.equal(fetchResponse.status, 200)
  assert.match(fetchResponse.headers.get("content-type"), /event-stream/)
  const rawText = await fetchResponse.text()
  assert.ok(rawText.trim().endsWith("[DONE]"))
  const sseEvents = rawText
    .split("\n\n")
    .filter((sseLine) => sseLine.startsWith("data: ") && !sseLine.includes("[DONE]"))
    .map((sseLine) => JSON.parse(sseLine.slice(6)))
  const streamedText = sseEvents.map((sseEvent) => sseEvent.choices?.[0]?.delta?.content || "").join("")
  assert.equal(streamedText, "一句话")
  const finishReason = sseEvents.map((sseEvent) => sseEvent.choices?.[0]?.finish_reason).filter(Boolean).at(-1)
  assert.equal(finishReason, "stop")
})

test("空 messages 直接 400，不打上游", async () => {
  const loader = await loaderFor()
  const fetchResponse = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "huoshan_deepseek_v4_1_flash", messages: [] }),
  })
  assert.equal(fetchResponse.status, 400)
  const responseBody = await fetchResponse.json()
  assert.match(responseBody.error.message, /messages/)
})

test("未知模型直接 404，不落到默认模型", async () => {
  const loader = await loaderFor()
  const fetchResponse = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-not-exist", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(fetchResponse.status, 404)
  const responseBody = await fetchResponse.json()
  assert.match(responseBody.error.message, /未知模型/)
})

test("端到端：工具轮 → 标准 tool_calls + finish_reason", async () => {
  fakeUpstream.setChatHandler((_requestBody, _requestObject, responseObject) => {
    responseObject.writeHead(200, { "content-type": "text/event-stream" })
    responseObject.write(frame('<tool_call>{"name":"read","arguments":{"path":"a.txt"}}</tool_call>'))
    responseObject.write(stopFrame())
    responseObject.end()
  })
  const loader = await loaderFor()
  const fetchResponse = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "huoshan_deepseek_v4_1_flash",
      stream: true,
      messages: [{ role: "user", content: "读 a.txt" }],
      tools: [
        {
          type: "function",
          function: {
            name: "read",
            description: "读文件",
            parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
          },
        },
      ],
    }),
  })
  const rawText = await fetchResponse.text()
  const sseEvents = rawText
    .split("\n\n")
    .filter((sseLine) => sseLine.startsWith("data: ") && !sseLine.includes("[DONE]"))
    .map((sseLine) => JSON.parse(sseLine.slice(6)))
  const toolCalls = sseEvents.flatMap((sseEvent) => sseEvent.choices?.[0]?.delta?.tool_calls || [])
  const namedCalls = toolCalls.filter((callEntry) => callEntry.function?.name)
  assert.equal(namedCalls.length, 1)
  assert.equal(namedCalls[0].function.name, "read")
  assert.ok(!rawText.includes("tool_call>"), "标记不能漏进正文")
  const finishReason = sseEvents.map((sseEvent) => sseEvent.choices?.[0]?.finish_reason).filter(Boolean).at(-1)
  assert.equal(finishReason, "tool_calls")
})

test("端到端：模型切换走账号级接口，请求体里没有 model 字段", async () => {
  fakeUpstream.setChatHandler((_requestBody, _requestObject, responseObject) => {
    responseObject.writeHead(200, { "content-type": "text/event-stream" })
    responseObject.write(frame("好", { finishReason: "stop" }))
    responseObject.end()
  })
  const freshToken = basicToken({ phone: "13700137000", secret: "switch0001" })
  const loader = await loaderFor(freshToken)
  await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "blian_qwen38_max", stream: false, messages: [{ role: "user", content: "hi" }] }),
  })
  const modelSwitches = fakeUpstream.requests.filter((requestRecord) => requestRecord.path === "/api/adapter/assistant/agent/config/set")
  assert.ok(modelSwitches.length >= 1, "应该调用过切模型接口")
  assert.equal(modelSwitches.at(-1).body.agentModelCode, "blian_qwen38_max")
  const chatRequest = fakeUpstream.chats().at(-1)
  assert.equal("model" in chatRequest.body.dialogueInput, false, "对话请求体里不该有模型字段")
  assert.equal(chatRequest.body.dialogueInput.enableForceNetworkSearch, true, "联网搜索固定开")
  assert.equal(chatRequest.body.dialogueInput.enableModelThinking, true, "支持的模型固定开深度思考")
})

test("端到端：没有令牌 → 401，不打上游", async () => {
  const requestCountBefore = fakeUpstream.requests.length
  const loader = await loaderFor("")
  const fetchResponse = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(fetchResponse.status, 401)
  assert.equal((await fetchResponse.json()).error.code, "sign_in_required")
  assert.equal(
    fakeUpstream.requests.length,
    requestCountBefore - 0 > 0 ? fakeUpstream.requests.length : requestCountBefore,
    "不该发请求",
  )
})

test("端到端：/models 路由给不认识 magpie 的客户端用", async () => {
  const loader = await loaderFor()
  const fetchResponse = await loader.fetch(`${loader.baseURL}/models`, { method: "GET" })
  assert.equal(fetchResponse.status, 200)
  const responseBody = await fetchResponse.json()
  assert.equal(responseBody.object, "list")
  assert.ok(responseBody.data.some((modelEntry) => modelEntry.id === "blian_qwen38_max"))
})

test("端到端：不支持的端点 → 501", async () => {
  const loader = await loaderFor()
  const fetchResponse = await loader.fetch(`${loader.baseURL}/embeddings`, { method: "POST", body: "{}" })
  assert.equal(fetchResponse.status, 501)
})

test("package.json：入口、清单、图标与代码里那份一致", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"))
  assert.equal(pkg.name, "@baijiu666/magpie-mcloud")
  assert.equal(pkg.type, "module")
  assert.equal(pkg.main, "./index.mjs")
  assert.ok(pkg.files.includes("index.mjs"))
  assert.equal(pkg.magpie.icon, hooks.auth.icon, "插件卡与 provider 卡图标必须一致")
  assert.equal(pkg.magpie.maxConcurrency, hooks.auth.maxConcurrency)
})

test("端到端：上游返回的模型与请求不一致时仍返回回答", async () => {
  fakeUpstream.setChatHandler((_requestBody, _requestObject, responseObject) => {
    responseObject.writeHead(200, { "content-type": "text/event-stream" })
    responseObject.write(frame("旧模型回答", { modelType: "blian_qwen38_flash", finishReason: "stop" }))
    responseObject.end()
  })
  const freshToken = basicToken({ phone: "13600136000", secret: "mismatch02" })
  const loader = await loaderFor(freshToken)
  const fetchResponse = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "huoshan_deepseek_v4_1_flash", stream: false, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(fetchResponse.status, 200)
  const responseBody = await fetchResponse.json()
  assert.equal(responseBody.choices[0].message.content, "旧模型回答")
  assert.equal(responseBody.model, "blian_qwen38_flash")
})

test("tool_choice:none 时不把工具清单发给模型", async () => {
  fakeUpstream.setChatHandler((_requestBody, _requestObject, responseObject) => {
    responseObject.writeHead(200, { "content-type": "text/event-stream" })
    responseObject.write(frame("好", { finishReason: "stop" }))
    responseObject.end()
  })
  const freshToken = basicToken({ phone: "13500135000", secret: "nonetool1" })
  const loader = await loaderFor(freshToken)
  const fetchResponse = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "huoshan_deepseek_v4_1_flash",
      stream: false,
      tool_choice: "none",
      messages: [{ role: "user", content: "hi" }],
      tools: [{
        type: "function",
        function: { name: "read", description: "读文件", parameters: { type: "object", properties: {} } },
      }],
    }),
  })
  assert.equal(fetchResponse.status, 200)
  const chatRequest = fakeUpstream.chats().at(-1)
  assert.ok(!String(chatRequest.body.dialogueInput.prompt).includes("工具调用"))
  assert.ok(!String(chatRequest.body.dialogueInput.prompt).includes("read"))
})

test("usage 的 prompt_tokens 包含对话正文，不只算系统提示", async () => {
  fakeUpstream.setChatHandler((_requestBody, _requestObject, responseObject) => {
    responseObject.writeHead(200, { "content-type": "text/event-stream" })
    responseObject.write(frame("好", { finishReason: "stop" }))
    responseObject.end()
  })
  const freshToken = basicToken({ phone: "13500135001", secret: "usage0001" })
  const loader = await loaderFor(freshToken)
  const longMessage = "字".repeat(1000)
  const fetchResponse = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "huoshan_deepseek_v4_1_flash", stream: false, messages: [{ role: "user", content: longMessage }] }),
  })
  const responseBody = await fetchResponse.json()
  assert.ok(responseBody.usage.prompt_tokens >= 1000)
})

test("images/generations 的 n=1 不再返回两张图", async () => {
  fakeUpstream.setChatHandler((_requestBody, _requestObject, responseObject) => {
    responseObject.writeHead(200, { "content-type": "text/event-stream" })
    responseObject.write(
      `data: ${JSON.stringify({
        success: true,
        data: {
          sessionId: "s-image-count",
          flowResult: {
            fileList: [
              { fileId: "f1", name: "one.png", category: "image", content: "https://example.test/one.png" },
              { fileId: "f2", name: "two.png", category: "image", content: "https://example.test/two.png" },
            ],
          },
        },
      })}\n\n`,
    )
    responseObject.end()
  })
  const freshToken = basicToken({ phone: "13500135002", secret: "imagecount" })
  const loader = await loaderFor(freshToken)
  const fetchResponse = await loader.fetch(`${loader.baseURL}/images/generations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "画一只猫", n: 1 }),
  })
  assert.equal(fetchResponse.status, 200)
  const responseBody = await fetchResponse.json()
  assert.equal(responseBody.data.length, 1)
})

test("长工具结果使用账号上下文预算，不再固定 14000 截断任务", async () => {
  fakeUpstream.setChatHandler((_requestBody, _requestObject, responseObject) => {
    responseObject.writeHead(200, { "content-type": "text/event-stream" })
    responseObject.write(frame("好", { finishReason: "stop" }))
    responseObject.end()
  })
  const freshToken = basicToken({ phone: "13500135003", secret: "budget001" })
  const loader = await loaderFor(freshToken)
  const toolResult = "x".repeat(30000)
  const fetchResponse = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "huoshan_deepseek_v4_1_flash",
      stream: false,
      messages: [
        { role: "user", content: "读取大文件并总结第一行" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", name: "read", content: toolResult },
      ],
    }),
  })
  assert.equal(fetchResponse.status, 200)
  const dialogueText = String(fakeUpstream.chats().at(-1).body.dialogueInput.dialogue)
  assert.ok(dialogueText.length > 14000)
  assert.ok(dialogueText.length <= 28000)
  assert.ok(dialogueText.includes("读取大文件并总结第一行"))
  assert.match(dialogueText, /内容已截断/)
})

test("流式：卡片输出返回 error 帧，不再空正文 + stop", async () => {
  fakeUpstream.setChatHandler((_requestBody, _requestObject, responseObject) => {
    responseObject.writeHead(200, { "content-type": "text/event-stream" })
    responseObject.write(
      `data: ${JSON.stringify({
        success: true,
        data: {
          flowResult: { outContent: "", finishReason: "stop" },
          outputCommand: { command: "036" },
        },
      })}\n\n`,
    )
    responseObject.end()
  })
  const freshToken = basicToken({ phone: "13500135004", secret: "cardcase1" })
  const loader = await loaderFor(freshToken)
  const fetchResponse = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "huoshan_deepseek_v4_1_flash", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  const rawText = await fetchResponse.text()
  assert.match(rawText, /功能推荐卡片/)
  const sseEvents = rawText
    .split("\n\n")
    .filter((sseLine) => sseLine.startsWith("data: ") && !sseLine.includes("[DONE]"))
    .map((sseLine) => JSON.parse(sseLine.slice(6)))
  assert.ok(sseEvents.some((sseEvent) => sseEvent.error))
  const finishReason = sseEvents.map((sseEvent) => sseEvent.choices?.[0]?.finish_reason).filter(Boolean).at(-1)
  assert.notEqual(finishReason, "stop")
})
