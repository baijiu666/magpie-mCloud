import assert from "node:assert/strict"
import test, { after } from "node:test"

import { basicToken, frame, startFakeUpstream, stopFrame } from "./helpers/fake-upstream.mjs"

const TOKEN = basicToken({ phone: "13800138000", secret: "chat00001" })

const fakeUpstream = await startFakeUpstream()
after(() => fakeUpstream.close())
process.env.MCLOUD_AI_BASE = fakeUpstream.url
process.env.MCLOUD_USER_BASE = fakeUpstream.url
process.env.MCLOUD_BENEFIT_BASE = fakeUpstream.url

const { runTurn } = await import("../src/chat.mjs")
const { buildDialogue } = await import("../src/prompt.mjs")
const { UpstreamError } = await import("../src/api.mjs")

const USER_MESSAGES = [{ role: "user", content: "你好" }]

function sse(sseHandler) {
  fakeUpstream.setChatHandler((requestBody, requestObject, responseObject) => {
    responseObject.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
    sseHandler(requestBody, requestObject, responseObject)
    responseObject.end()
  })
}

test("流式：正文按增量回调，累计全文在 text 里", async () => {
  sse((_requestBody, _requestObject, responseObject) => {
    responseObject.write(frame("你"))
    responseObject.write(frame("好"))
    responseObject.write(frame("！", { finishReason: "stop" }))
  })
  const deltaTexts = []
  const turnResult = await runTurn({
    authorization: TOKEN,
    userId: "u1",
    messages: USER_MESSAGES,
    onDelta: (deltaText) => deltaTexts.push(deltaText),
  })
  assert.deepEqual(deltaTexts, ["你", "好", "！"])
  assert.equal(turnResult.text, "你好！")
  assert.equal(turnResult.error, "")
})

test("流式：思考内容走 onReasoning，不进正文", async () => {
  sse((_requestBody, _requestObject, responseObject) => {
    responseObject.write(frame("", { reasoningContent: "先想" }))
    responseObject.write(frame("", { reasoningContent: "一想" }))
    responseObject.write(frame("答案", { finishReason: "stop" }))
  })
  const reasoningTexts = []
  const bodyTexts = []
  const turnResult = await runTurn({
    authorization: TOKEN,
    userId: "u1",
    messages: USER_MESSAGES,
    onReasoning: (reasoningText) => reasoningTexts.push(reasoningText),
    onDelta: (deltaText) => bodyTexts.push(deltaText),
  })
  assert.deepEqual(reasoningTexts, ["先想", "一想"])
  assert.deepEqual(bodyTexts, ["答案"])
  assert.equal(turnResult.reasoning, "先想一想")
})

test("请求体：账号、渠道、思考/搜索布尔位、h5 版本都写全", async () => {
  sse((_requestBody, _requestObject, responseObject) => {
    responseObject.write(frame("好", { finishReason: "stop" }))
  })
  await runTurn({ authorization: TOKEN, userId: "u-42", messages: USER_MESSAGES, thinking: true, webSearch: true })
  const sentRequest = fakeUpstream.chats().at(-1)
  assert.equal(sentRequest.body.userId, "u-42")
  assert.equal(sentRequest.body.applicationType, "chat")
  assert.equal(sentRequest.body.dialogueInput.enableModelThinking, true)
  assert.equal(sentRequest.body.dialogueInput.enableForceNetworkSearch, true)
  assert.equal(sentRequest.body.dialogueInput.enableAllNetworkSearch, false)
  assert.ok(sentRequest.body.dialogueInput.versionInfo.h5Version)
  assert.match(sentRequest.body.dialogueInput.inputTime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/)
  assert.equal(sentRequest.headers["x-yun-api-version"], "v1")
  assert.equal(sentRequest.headers.authorization, TOKEN)
})

test("历史会压进 dialogue：用户/助手/工具结果都带标记", async () => {
  sse((_requestBody, _requestObject, responseObject) => {
    responseObject.write(frame("好", { finishReason: "stop" }))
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
  const dialoguePrompt = fakeUpstream.chats().at(-1).body.dialogueInput.dialogue
  assert.match(dialoguePrompt, /读 a.txt/)
  assert.match(dialoguePrompt, /【工具调用 id=c1 name=read】/)
  assert.match(dialoguePrompt, /内容是 hello/)
  assert.match(dialoguePrompt, /那它写了什么$/)
})

test("最后一条是工具结果时补一句让模型回答", () => {
  const dialogueText = buildDialogue([
    { role: "user", content: "读 a.txt" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "read", arguments: '{"path":"a"}' } }] },
    { role: "tool", tool_call_id: "c1", name: "read", content: "内容是 hello" },
  ])
  assert.match(dialogueText, /内容是 hello/)
  assert.match(dialogueText, /请根据上面的工具结果回答我。$/)
})

test("超长：上游报 10030301 → 缩预算重试，客户端无感", async () => {
  let attemptCount = 0
  sse((_requestBody, _requestObject, responseObject) => {
    attemptCount++
    if (attemptCount === 1) {
      responseObject.write(`data: ${JSON.stringify({ success: false, code: "10030301", message: "文本输入内容已超最大字符限制" })}\n\n`)
      return
    }
    responseObject.write(frame("这次可以了", { finishReason: "stop" }))
  })
  const deltaTexts = []
  const turnResult = await runTurn({
    authorization: TOKEN,
    userId: "u1",
    messages: USER_MESSAGES,
    onDelta: (deltaText) => deltaTexts.push(deltaText),
  })
  assert.equal(attemptCount, 2, "应该重试一次")
  assert.equal(turnResult.error, "")
  assert.equal(turnResult.text, "这次可以了")
  assert.ok(turnResult.budget < 14000, "重试时预算要变小")
})

test("超长：重试两次还不行就把错误交给上层翻译", async () => {
  sse((_requestBody, _requestObject, responseObject) => {
    responseObject.write(`data: ${JSON.stringify({ success: false, code: "10030301", message: "文本输入内容已超最大字符限制" })}\n\n`)
  })
  const turnResult = await runTurn({ authorization: TOKEN, userId: "u1", messages: USER_MESSAGES })
  assert.equal(turnResult.code, "10030301")
  assert.match(turnResult.error, /超/)
})

test("非 SSE 响应（JSON 错误体）抛 UpstreamError，带 status 与 code", async () => {
  fakeUpstream.setChatHandler((_requestBody, _requestObject, responseObject) => {
    responseObject.writeHead(406, { "content-type": "application/json" })
    responseObject.end(JSON.stringify({ success: false, code: "01000002", message: "鉴权失败" }))
  })
  await assert.rejects(
    () => runTurn({ authorization: TOKEN, userId: "u1", messages: USER_MESSAGES }),
    (caughtError) => caughtError instanceof UpstreamError && caughtError.status === 406 && caughtError.code === "01000002",
  )
})

test("工具轮：模型先给出不可解析的输出 → 追一次并成功", async () => {
  const toolDeclarations = [
    {
      type: "function",
      function: {
        name: "read",
        description: "读文件",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    },
  ]
  let attemptCount = 0
  sse((_requestBody, _requestObject, responseObject) => {
    attemptCount++
    if (attemptCount === 1) {
      responseObject.write(frame("</arg_value>"))
      responseObject.write(stopFrame())
      return
    }
    responseObject.write(frame('<tool_call>{"name":"read","arguments":{"path":"a.txt"}}</tool_call>'))
    responseObject.write(stopFrame())
  })
  const turnResult = await runTurn({
    authorization: TOKEN,
    userId: "u1",
    messages: USER_MESSAGES,
    tools: toolDeclarations,
  })
  assert.equal(attemptCount, 2, "第一次没有可用调用时，要追一次")
  assert.equal(turnResult.toolCalls.length, 1)
  assert.equal(turnResult.toolCalls[0].name, "read")
  const sentPrompts = fakeUpstream.chats().slice(-2).map((requestRecord) => requestRecord.body.dialogueInput.prompt)
  assert.match(sentPrompts[1], /不要使用 DSML|只输出/, "追的那次要带明确提醒")
})

test("空响应：上游给空正文时追一次，不让用户看到空白回答", async () => {
  let attemptCount = 0
  sse((_requestBody, _requestObject, responseObject) => {
    attemptCount++
    if (attemptCount === 1) return
    responseObject.write(frame("第二次有内容"))
  })
  const turnResult = await runTurn({ authorization: TOKEN, userId: "u1", messages: USER_MESSAGES })
  assert.equal(attemptCount, 2, "空正文要追一次")
  assert.equal(turnResult.text, "第二次有内容")
})

test("工具往返：第一轮吐调用，第二轮拿结果给答案", async () => {
  const toolDeclarations = [
    {
      type: "function",
      function: {
        name: "read",
        description: "读文件",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    },
  ]
  sse((_requestBody, _requestObject, responseObject) => {
    responseObject.write(frame('<tool_call>{"name":"read","arguments":{"path":"a.txt"}}</tool_call>'))
    responseObject.write(stopFrame())
  })
  const firstTurnResult = await runTurn({ authorization: TOKEN, userId: "u1", messages: USER_MESSAGES, tools: toolDeclarations })
  assert.equal(firstTurnResult.toolCalls.length, 1)
  assert.equal(firstTurnResult.toolCalls[0].name, "read")
  assert.equal(firstTurnResult.text, "", "工具轮不该有正文")

  const firstSentDialogueInput = fakeUpstream.chats().at(-1).body.dialogueInput
  assert.match(firstSentDialogueInput.prompt, /- read：读文件/)
  assert.match(firstSentDialogueInput.prompt, /<tool_call>/)

  sse((_requestBody, _requestObject, responseObject) => {
    responseObject.write(frame("a.txt 里是 hello", { finishReason: "stop" }))
  })
  const secondTurnResult = await runTurn({
    authorization: TOKEN,
    userId: "u1",
    tools: toolDeclarations,
    messages: [
      ...USER_MESSAGES,
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: firstTurnResult.toolCalls[0].id, function: { name: "read", arguments: '{"path":"a.txt"}' } }],
      },
      { role: "tool", tool_call_id: firstTurnResult.toolCalls[0].id, content: "hello" },
    ],
  })
  assert.equal(secondTurnResult.text, "a.txt 里是 hello")
  assert.match(fakeUpstream.chats().at(-1).body.dialogueInput.dialogue, /hello/)
})

test("取消：AbortSignal 一 abort，请求就断", async () => {
  fakeUpstream.setChatHandler(async (_requestBody, _requestObject, responseObject) => {
    responseObject.writeHead(200, { "content-type": "text/event-stream" })
    responseObject.write(frame("慢"))
    await new Promise((resolve) => setTimeout(resolve, 200))
    responseObject.write(frame("慢一点", { finishReason: "stop" }))
    responseObject.end()
  })
  const abortController = new AbortController()
  const turnPromise = runTurn({ authorization: TOKEN, userId: "u1", messages: USER_MESSAGES, signal: abortController.signal })
  setTimeout(() => abortController.abort(), 30)
  await assert.rejects(turnPromise)
})

test("功能推荐卡片：不再返回空正文 + stop，改为明确错误", async () => {
  let requestCount = 0
  sse((_requestBody, _requestObject, responseObject) => {
    requestCount++
    responseObject.write(
      `data: ${JSON.stringify({
        success: true,
        data: {
          flowResult: { outContent: "", finishReason: "stop" },
          outputCommand: { command: "036" },
        },
      })}\n\n`,
    )
  })
  const turnResult = await runTurn({ authorization: TOKEN, userId: "u1", messages: USER_MESSAGES })
  assert.equal(requestCount, 1, "卡片不重试")
  assert.equal(turnResult.error, "上游返回功能推荐卡片，没有回答正文")
  assert.equal(turnResult.card, true)
})

test("只有思考没有正文：直接报错，不重试", async () => {
  let requestCount = 0
  sse((_requestBody, _requestObject, responseObject) => {
    requestCount++
    responseObject.write(frame("", { reasoningContent: "想" }))
    responseObject.write(stopFrame())
  })
  const turnResult = await runTurn({ authorization: TOKEN, userId: "u1", messages: USER_MESSAGES })
  assert.equal(requestCount, 1, "思考内容不触发空流重试")
  assert.equal(turnResult.error, "上游只返回了思考内容，没有回答正文")
})

test("tool_choice=none：工具标记不进流式正文", async () => {
  sse((_requestBody, _requestObject, responseObject) => {
    responseObject.write(frame("先看"))
    responseObject.write(frame('<tool_call>{"name":"read","arguments":{"path":"a"}}</tool_call>'))
    responseObject.write(frame("后看", { finishReason: "stop" }))
  })
  const deltaTexts = []
  const turnResult = await runTurn({
    authorization: TOKEN,
    userId: "u1",
    messages: USER_MESSAGES,
    tools: [],
    stripToolMarkers: true,
    onDelta: (deltaText) => deltaTexts.push(deltaText),
  })
  assert.equal(deltaTexts.join("").includes("<tool_call"), false)
  assert.match(turnResult.text, /先看/)
  assert.match(turnResult.text, /后看/)
  assert.equal(turnResult.error, "")
})

test("空流：只重试一次，最终返回明确错误", async () => {
  let requestCount = 0
  sse((_requestBody, _requestObject, responseObject) => {
    requestCount++
    responseObject.write(frame("", { finishReason: "stop" }))
  })
  const turnResult = await runTurn({ authorization: TOKEN, userId: "u1", messages: USER_MESSAGES })
  assert.equal(requestCount, 2, "初次请求 + 1 次重试")
  assert.equal(turnResult.error, "上游没有返回正文")
})

test("工具参数被拒：回灌一次原因，仍失败就报错", async () => {
  const toolDeclarations = [
    {
      type: "function",
      function: {
        name: "read",
        description: "读文件",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    },
  ]
  let requestCount = 0
  sse((_requestBody, _requestObject, responseObject) => {
    requestCount++
    responseObject.write(
      frame('<tool_call>{"name":"read","arguments":{"path":123}}</tool_call>', { finishReason: "stop" }),
    )
  })
  const turnResult = await runTurn({
    authorization: TOKEN,
    userId: "u1",
    messages: USER_MESSAGES,
    tools: toolDeclarations,
  })
  assert.equal(requestCount, 2, "只回灌一次，不无限重试")
  assert.match(turnResult.error, /工具调用被拒绝/)
  assert.match(turnResult.error, /path/)
})

test("多个工具调用里有一个被拒：回灌一次，仍失败就报错", async () => {
  const multiToolDeclarations = [
    {
      type: "function",
      function: {
        name: "read",
        description: "读文件",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    },
    {
      type: "function",
      function: {
        name: "write",
        description: "写文件",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    },
  ]
  let requestCount = 0
  sse((_requestBody, _requestObject, responseObject) => {
    requestCount++
    responseObject.write(
      frame(
        '<tool_call>{"name":"read","arguments":{"path":"a"}}</tool_call>\n<tool_call>{"name":"write","arguments":{}}</tool_call>',
        { finishReason: "stop" },
      ),
    )
  })
  const turnResult = await runTurn({
    authorization: TOKEN,
    userId: "u1",
    messages: USER_MESSAGES,
    tools: multiToolDeclarations,
  })
  assert.equal(requestCount, 2, "只回灌一次")
  assert.match(turnResult.error, /工具调用被拒绝/)
  assert.match(turnResult.error, /write/)
  assert.equal(turnResult.toolCalls.length, 0, "有拒绝项时不返回部分工具调用")
})
