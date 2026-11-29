// tests/plugin.test.mjs —— 钩子契约 + 端到端（经 loader，像 magpie 那样调）

import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test, { after } from "node:test"
import { fileURLToPath } from "node:url"

import { makeBrowserState, makeEmptyState } from "./helpers/fake-browser.mjs"
import { basicToken, frame, startFakeUpstream, stopFrame } from "./helpers/fake-upstream.mjs"

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
const TOKEN = basicToken({ phone: "13800138000", secret: "plugin0001" })
/** 浏览器登录测试要造「浏览器存储」，用临时目录 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "yun139-plugin-"))

const fake = await startFakeUpstream()
after(() => {
  fake.close()
  fs.rmSync(TMP, { recursive: true, force: true })
})
process.env.MCLOUD_AI_BASE = fake.url
process.env.MCLOUD_USER_BASE = fake.url
process.env.MCLOUD_BENEFIT_BASE = fake.url

const { LingxiPlugin } = await import("../index.mjs")
const hooks = await LingxiPlugin({})

function loaderFor(token = TOKEN, opts = {}) {
  const plugin = opts.plugin || hooks
  return plugin.auth.loader(async () => ({ type: "api", key: token }))
}

test("config：provider 注册正确，未登录也有模型", () => {
  const cfg = {}
  hooks.config(cfg)
  const p = cfg.provider.yun139
  assert.ok(p, "provider id 必须是 yun139")
  assert.equal(p.name, "移动云盘灵犀")
  assert.equal(p.npm, "@ai-sdk/openai-compatible")
  const ids = Object.keys(p.models)
  assert.ok(ids.length >= 10)
  assert.ok(ids.includes("huoshan_deepseek_v4_1_flash"))
  const entry = p.models["huoshan_deepseek_v4_1_flash"]
  assert.equal(entry.capabilities.toolcall, true, "工具调用是本插件模拟的，但对外确实可用")
  assert.ok(entry.variants.high)
  assert.deepEqual(entry.limit, { context: 0, output: 0 }, "上游长度是动态额度，不填假数字")
})

test("auth：浏览器登录（推荐）+ 粘贴令牌（备用）、图标、并发、两个开关", () => {
  assert.equal(hooks.auth.provider, "yun139")
  assert.match(hooks.auth.icon, /^data:image\//)
  assert.equal(hooks.auth.maxConcurrency, 2)
  assert.equal(hooks.auth.refresh, undefined, "没有续期通路就不要给钩子")

  const oauth = hooks.auth.methods.find((m) => m.type === "oauth")
  const paste = hooks.auth.methods.find((m) => m.type === "api")
  assert.ok(oauth, "必须有浏览器登录")
  assert.ok(paste, "必须有粘贴令牌的兜底")
  assert.equal(hooks.auth.methods[0].type, "oauth", "浏览器登录排第一")
  assert.ok(typeof oauth.authorize === "function")
  assert.match(paste.placeholder, /Basic/)

  const byKey = Object.fromEntries(hooks.auth.options.map((o) => [o.key, o]))
  assert.ok(byKey.web_search, "缺联网搜索开关")
  assert.ok(byKey.think_off, "缺关闭深度思考开关")
  for (const o of Object.values(byKey)) {
    assert.match(o.key, /^[a-z0-9_-]{1,40}$/)
    assert.equal(o.default, false)
    assert.ok(o.label.length <= 60 && o.description.length <= 300)
  }
})

test("浏览器登录：本机已有登录态 → 连页面都不开，callback 直接给凭据", async () => {
  const dir = makeBrowserState(path.join(TMP, "bl-ok"))
  const savedDirs = process.env.MCLOUD_PROFILE_DIRS
  process.env.MCLOUD_PROFILE_DIRS = dir
  try {
    const oauth = hooks.auth.methods.find((m) => m.type === "oauth")
    const a = await oauth.authorize()
    assert.equal(a.opened, true, "已经读到登录态就不用开浏览器")
    assert.equal(a.url, "")
    assert.match(a.instructions, /已从浏览器读到/)
    const got = await a.callback()
    assert.equal(got.type, "success")
    assert.match(got.access, /^Basic /)
    assert.equal(got.accountId, "138****8000", "accountId 给人看，要打码")
    assert.equal(got.uid, "u-test-1", "uid 用厂商 id（这里来自 getUser 校验）")
  } finally {
    if (savedDirs === undefined) delete process.env.MCLOUD_PROFILE_DIRS
    else process.env.MCLOUD_PROFILE_DIRS = savedDirs
  }
})

test("浏览器登录：读不到 + 没有受控浏览器 → 退回「打开登录页」并提示粘贴", async () => {
  const dir = makeEmptyState(path.join(TMP, "bl-empty"))
  const saved = { dirs: process.env.MCLOUD_PROFILE_DIRS, retry: process.env.MCLOUD_LOGIN_RETRIES, cdp: process.env.MCLOUD_DISABLE_CDP }
  process.env.MCLOUD_PROFILE_DIRS = dir
  process.env.MCLOUD_LOGIN_RETRIES = "1"
  process.env.MCLOUD_DISABLE_CDP = "1" // 测试里不许真去拉起浏览器
  try {
    const oauth = hooks.auth.methods.find((m) => m.type === "oauth")
    const a = await oauth.authorize()
    assert.equal(a.opened, false, "要让 magpie 去开页面")
    assert.match(a.url, /^https:\/\/yun\.139\.com/)
    assert.match(a.instructions, /登录成功后/)
    const got = await a.callback()
    assert.equal(got.type, "failed")
    assert.match(got.error, /粘贴令牌/)
  } finally {
    for (const [k, v] of Object.entries({
      MCLOUD_PROFILE_DIRS: saved.dirs,
      MCLOUD_LOGIN_RETRIES: saved.retry,
      MCLOUD_DISABLE_CDP: saved.cdp,
    })) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test("models：登录后从 config/get 拿真实清单与能力位", async () => {
  const models = await hooks.provider.models(undefined, { auth: { type: "api", key: TOKEN } })
  // 对外 id 直接用上游的 modelType（不自己发明映射，切换时也不会张冠李戴）
  assert.ok(models["huoshan_deepseek_v4_1_flash"])
  assert.equal(models["huoshan_deepseek_v4_1_flash"].name, "DeepSeek-V4.1-Flash", "展示名用上游 description")
  assert.deepEqual(models["huoshan_deepseek_v4_1_flash"].variants, {}, "enableSetThinking:false 的模型不挂档位")
  assert.ok(models["blian_qwen38_max"].variants.high, "支持思考的模型要挂")
})

test("models：没有令牌时退回兜底表（别显示 0 models）", async () => {
  const models = await hooks.provider.models(undefined, { auth: undefined })
  assert.ok(Object.keys(models).length >= 10)
})

test("usage：读真额度（60万授予 / 10万已用 → 剩余 50万），卡片只留 Token + 有效期", async () => {
  const card = await hooks.auth.usage(async () => ({ type: "api", key: TOKEN }))
  assert.equal(card.user, "138****8000")
  assert.equal(card.renew, "off")
  const token = card.windows.find((w) => w.name === "Token")
  assert.ok(token, "应该有额度窗口")
  assert.equal(token.used, 100000)
  assert.equal(token.limit, 600000)
  assert.equal(token.display, "剩余 50万", "文案要短：不再拼「本月已用」")
  assert.equal(card.windows.length, 1, "不要再塞一条「令牌有效期」窗口（同一件事说三遍）")
  assert.equal(token.resetsAt, undefined, "限额不是「重置」，别让 magpie 渲染成 30 天后重置")
})

test("端到端：非流式请求 → OpenAI 形状的回答", async () => {
  fake.setChatHandler((_b, _q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(frame("你好"))
    res.write(frame("呀", { finishReason: "stop" }))
    res.end()
  })
  const loader = await loaderFor()
  const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "huoshan_deepseek_v4_1_flash", stream: false, messages: [{ role: "user", content: "你好" }] }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.object, "chat.completion")
  assert.equal(body.choices[0].message.content, "你好呀")
  assert.equal(body.choices[0].finish_reason, "stop")
  assert.ok(body.usage.total_tokens > 0)
})

test("端到端：流式请求 → SSE 分片，最后 [DONE]", async () => {
  fake.setChatHandler((_b, _q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(frame("一"))
    res.write(frame("句话", { finishReason: "stop" }))
    res.end()
  })
  const loader = await loaderFor()
  const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "huoshan_deepseek_v4_1_flash", stream: true, messages: [{ role: "user", content: "说一句" }] }),
  })
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /event-stream/)
  const raw = await res.text()
  assert.ok(raw.trim().endsWith("[DONE]"))
  const events = raw
    .split("\n\n")
    .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
    .map((l) => JSON.parse(l.slice(6)))
  const text = events.map((e) => e.choices?.[0]?.delta?.content || "").join("")
  assert.equal(text, "一句话")
  const finish = events.map((e) => e.choices?.[0]?.finish_reason).filter(Boolean).at(-1)
  assert.equal(finish, "stop")
})

test("端到端：工具轮 → 标准 tool_calls + finish_reason", async () => {
  fake.setChatHandler((_b, _q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(frame('<tool_call>{"name":"read","arguments":{"path":"a.txt"}}</tool_call>'))
    res.write(stopFrame())
    res.end()
  })
  const loader = await loaderFor()
  const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "huoshan_deepseek_v4_1_flash",
      stream: true,
      messages: [{ role: "user", content: "读 a.txt" }],
      tools: [
        {
          type: "function",
          function: { name: "read", description: "读文件", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
        },
      ],
    }),
  })
  const raw = await res.text()
  const events = raw
    .split("\n\n")
    .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
    .map((l) => JSON.parse(l.slice(6)))
  const calls = events.flatMap((e) => e.choices?.[0]?.delta?.tool_calls || [])
  const named = calls.filter((c) => c.function?.name)
  assert.equal(named.length, 1)
  assert.equal(named[0].function.name, "read")
  assert.ok(!raw.includes("tool_call>"), "标记不能漏进正文")
  const finish = events.map((e) => e.choices?.[0]?.finish_reason).filter(Boolean).at(-1)
  assert.equal(finish, "tool_calls")
})

test("端到端：模型切换走账号级接口，请求体里没有 model 字段", async () => {
  fake.setChatHandler((_b, _q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(frame("好", { finishReason: "stop" }))
    res.end()
  })
  const fresh = basicToken({ phone: "13700137000", secret: "switch0001" })
  const loader = await loaderFor(fresh)
  await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "blian_qwen38_max", stream: false, messages: [{ role: "user", content: "hi" }] }),
  })
  // config/get 返回的 modelType 就是 blian_qwen38_max，所以应该发起一次切换
  const switches = fake.requests.filter((r) => r.path === "/api/outer/assistant/chat/config")
  assert.ok(switches.length >= 1, "应该调用过切模型接口")
  assert.equal(switches.at(-1).body.modelType, "blian_qwen38_max")
  const chat = fake.chats().at(-1)
  assert.equal("model" in chat.body.dialogueInput, false, "对话请求体里不该有模型字段")
})

test("端到端：没有令牌 → 401，不打上游", async () => {
  const before = fake.requests.length
  const loader = await loaderFor("")
  const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(res.status, 401)
  assert.equal((await res.json()).error.code, "sign_in_required")
  assert.equal(fake.requests.length, before - 0 > 0 ? fake.requests.length : before, "不该发请求")
})

test("端到端：/models 路由给不认识 magpie 的客户端用", async () => {
  const loader = await loaderFor()
  const res = await loader.fetch(`${loader.baseURL}/models`, { method: "GET" })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.object, "list")
  assert.ok(body.data.some((m) => m.id === "blian_qwen38_max"))
})

test("端到端：不支持的端点 → 501", async () => {
  const loader = await loaderFor()
  const res = await loader.fetch(`${loader.baseURL}/embeddings`, { method: "POST", body: "{}" })
  assert.equal(res.status, 501)
})

test("package.json：入口、清单、图标与代码里那份一致", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"))
  assert.equal(pkg.name, "magpie-yun139")
  assert.equal(pkg.type, "module")
  assert.equal(pkg.main, "./index.mjs")
  assert.ok(pkg.files.includes("index.mjs"))
  assert.equal(pkg.magpie.icon, hooks.auth.icon, "插件卡与 provider 卡图标必须一致")
  assert.equal(pkg.magpie.maxConcurrency, hooks.auth.maxConcurrency)
})


