// tests/chat.test.mjs —— 一轮对话：流式、思考、超长降级、工具往返

import assert from "node:assert/strict"
import test, { after } from "node:test"

import { basicToken, frame, startFakeUpstream, stopFrame } from "./helpers/fake-upstream.mjs"

const TOKEN = basicToken({ phone: "13800138000", secret: "chat00001" })

const fake = await startFakeUpstream()
after(() => fake.close())
process.env.MCLOUD_AI_BASE = fake.url
process.env.MCLOUD_USER_BASE = fake.url
process.env.MCLOUD_BENEFIT_BASE = fake.url

const { runTurn } = await import("../src/chat.mjs")
const { UpstreamError } = await import("../src/api.mjs")

const USER = [{ role: "user", content: "你好" }]

function sse(handler) {
  fake.setChatHandler((body, req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
    handler(body, req, res)
    res.end()
  })
}

test("流式：正文按增量回调，累计全文在 text 里", async () => {
  sse((_b, _q, res) => {
    res.write(frame("你"))
    res.write(frame("你好"))
    res.write(frame("你好！", { finishReason: "stop" }))
  })
  const deltas = []
  const r = await runTurn({ authorization: TOKEN, userId: "u1", messages: USER, onDelta: (t) => deltas.push(t) })
  assert.deepEqual(deltas, ["你", "好", "！"])
  assert.equal(r.text, "你好！")
  assert.equal(r.error, "")
})

test("流式：思考内容走 onReasoning，不进正文", async () => {
  sse((_b, _q, res) => {
    res.write(frame("", { reasoningContent: "先想" }))
    res.write(frame("", { reasoningContent: "先想一想" }))
    res.write(frame("答案", { finishReason: "stop" }))
  })
  const think = []
  const body = []
  const r = await runTurn({
    authorization: TOKEN,
    userId: "u1",
    messages: USER,
    onReasoning: (t) => think.push(t),
    onDelta: (t) => body.push(t),
  })
  assert.deepEqual(think, ["先想", "一想"])
  assert.deepEqual(body, ["答案"])
  assert.equal(r.reasoning, "先想一想")
})

test("请求体：账号、渠道、思考/搜索布尔位、h5 版本都写全", async () => {
  sse((_b, _q, res) => {
    res.write(frame("好", { finishReason: "stop" }))
  })
  await runTurn({ authorization: TOKEN, userId: "u-42", messages: USER, thinking: true, webSearch: true })
  const sent = fake.chats().at(-1)
  assert.equal(sent.body.userId, "u-42")
  assert.equal(sent.body.applicationType, "chat")
  assert.equal(sent.body.dialogueInput.enableModelThinking, true)
  assert.equal(sent.body.dialogueInput.enableForceNetworkSearch, true)
  assert.equal(sent.body.dialogueInput.enableAllNetworkSearch, false)
  assert.ok(sent.body.dialogueInput.versionInfo.h5Version)
  assert.match(sent.body.dialogueInput.inputTime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/)
  assert.equal(sent.headers["x-yun-api-version"], "v1")
  assert.equal(sent.headers.authorization, TOKEN)
})

test("历史会压进 dialogue：用户/助手/工具结果都带标记", async () => {
  sse((_b, _q, res) => {
    res.write(frame("好", { finishReason: "stop" }))
  })
  await runTurn({
    authorization: TOKEN,
    userId: "u1",
    messages: [
      { role: "user", content: "读 a.txt" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "read", arguments: '{"path":"a"}' } }] },
      { role: "tool", tool_call_id: "c1", name: "read", content: "内容是 hello" },
      { role: "user", content: "那它写了什么" },
    ],
  })
  const prompt = fake.chats().at(-1).body.dialogueInput.dialogue
  assert.match(prompt, /读 a.txt/)
  assert.match(prompt, /【工具调用 id=c1 name=read】/)
  assert.match(prompt, /内容是 hello/)
  assert.match(prompt, /那它写了什么$/)
})

test("超长：上游报 10030301 → 缩预算重试，客户端无感", async () => {
  let attempt = 0
  sse((_b, _q, res) => {
    attempt++
    if (attempt === 1) {
      res.write(`data: ${JSON.stringify({ success: false, code: "10030301", message: "文本输入内容已超最大字符限制" })}\n\n`)
      return
    }
    res.write(frame("这次可以了", { finishReason: "stop" }))
  })
  const deltas = []
  const r = await runTurn({ authorization: TOKEN, userId: "u1", messages: USER, onDelta: (t) => deltas.push(t) })
  assert.equal(attempt, 2, "应该重试一次")
  assert.equal(r.error, "")
  assert.equal(r.text, "这次可以了")
  assert.ok(r.budget < 14000, "重试时预算要变小")
})

test("超长：重试两次还不行就把错误交给上层翻译", async () => {
  sse((_b, _q, res) => {
    res.write(`data: ${JSON.stringify({ success: false, code: "10030301", message: "文本输入内容已超最大字符限制" })}\n\n`)
  })
  const r = await runTurn({ authorization: TOKEN, userId: "u1", messages: USER })
  assert.equal(r.code, "10030301")
  assert.match(r.error, /超/)
})

test("非 SSE 响应（JSON 错误体）抛 UpstreamError，带 status 与 code", async () => {
  fake.setChatHandler((_b, _q, res) => {
    res.writeHead(406, { "content-type": "application/json" })
    res.end(JSON.stringify({ success: false, code: "01000002", message: "鉴权失败" }))
  })
  await assert.rejects(
    () => runTurn({ authorization: TOKEN, userId: "u1", messages: USER }),
    (e) => e instanceof UpstreamError && e.status === 406 && e.code === "01000002",
  )
})

test("工具往返：第一轮吐调用，第二轮拿结果给答案", async () => {
  const TOOLS = [
    {
      type: "function",
      function: { name: "read", description: "读文件", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    },
  ]
  sse((_b, _q, res) => {
    res.write(frame('<tool_call>{"name":"read","arguments":{"path":"a.txt"}}</tool_call>'))
    res.write(stopFrame())
  })
  const r1 = await runTurn({ authorization: TOKEN, userId: "u1", messages: USER, tools: TOOLS })
  assert.equal(r1.toolCalls.length, 1)
  assert.equal(r1.toolCalls[0].name, "read")
  assert.equal(r1.text, "", "工具轮不该有正文")

  // 提示词里确实给了工具清单
  const sent1 = fake.chats().at(-1).body.dialogueInput
  assert.match(sent1.prompt, /- read：读文件/)
  assert.match(sent1.prompt, /<tool_call>/)

  sse((_b, _q, res) => {
    res.write(frame("a.txt 里是 hello", { finishReason: "stop" }))
  })
  const r2 = await runTurn({
    authorization: TOKEN,
    userId: "u1",
    tools: TOOLS,
    messages: [
      ...USER,
      { role: "assistant", content: null, tool_calls: [{ id: r1.toolCalls[0].id, function: { name: "read", arguments: '{"path":"a.txt"}' } }] },
      { role: "tool", tool_call_id: r1.toolCalls[0].id, content: "hello" },
    ],
  })
  assert.equal(r2.text, "a.txt 里是 hello")
  assert.match(fake.chats().at(-1).body.dialogueInput.dialogue, /hello/)
})

test("取消：AbortSignal 一 abort，请求就断", async () => {
  fake.setChatHandler(async (_b, _q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(frame("慢"))
    await new Promise((r) => setTimeout(r, 200))
    res.write(frame("慢一点", { finishReason: "stop" }))
    res.end()
  })
  const ac = new AbortController()
  const p = runTurn({ authorization: TOKEN, userId: "u1", messages: USER, signal: ac.signal })
  setTimeout(() => ac.abort(), 30)
  await assert.rejects(p)
})
