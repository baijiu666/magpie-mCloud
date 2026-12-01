import assert from "node:assert/strict"
import test from "node:test"

import { appendDelta, parseFrame, readSse } from "../src/protocol.mjs"

const upstreamFrame = (outContent, extra = {}) =>
  JSON.stringify({ success: true, data: { flowResult: { outContent, ...extra }, sessionId: "s", dialogueId: "d" } })

test("正文帧与收尾帧", () => {
  assert.equal(parseFrame(upstreamFrame("你好")).text, "你好")
  assert.equal(parseFrame(upstreamFrame("你好")).done, false)
  assert.equal(parseFrame(upstreamFrame("", { finishReason: "stop" })).done, true)
})

test("失败帧带原文与上游码", () => {
  const parsedErrorFrame = parseFrame(JSON.stringify({ success: false, code: "10030301", message: "文本输入内容已超最大字符限制" }))
  assert.equal(parsedErrorFrame.code, "10030301")
  assert.match(parsedErrorFrame.error, /超最大字符限制/)
})

test("心跳、空行、[DONE]、非 JSON 行都不炸", () => {
  assert.equal(parseFrame("[DONE]").done, true)
  assert.equal(parseFrame("").skip, true)
  assert.equal(parseFrame(": keep-alive").text, ": keep-alive")
})

test("真实模型名从帧里读（请求体里没有模型字段）", () => {
  assert.equal(parseFrame(upstreamFrame("x", { modelType: "huoshan_glm_5_3" })).model, "huoshan_glm_5_3")
})

test("功能推荐卡片：正文与思考都空 + leadCopy", () => {
  const cardPayload = JSON.stringify({
    success: true,
    data: { outputCommand: { command: "036" }, leadCopy: { promptCopy: "为您推荐以下功能" }, flowResult: { outContent: "" } },
  })
  assert.equal(parseFrame(cardPayload).card, true)
})

test("带正文的 036 不算卡片", () => {
  const textPayload = JSON.stringify({
    success: true,
    data: { outputCommand: { command: "036" }, flowResult: { outContent: "图里是一只猫" } },
  })
  const parsedTextFrame = parseFrame(textPayload)
  assert.equal(parsedTextFrame.card, false)
  assert.equal(parsedTextFrame.text, "图里是一只猫")
})

test("errorMessage 保留上游原文，只忽略明确表示成功的内容", () => {
  assert.equal(parseFrame(upstreamFrame("x", { errorMessage: "请求成功" })).error, "")
  assert.equal(parseFrame(upstreamFrame("x", { errorMessage: "quota exceeded" })).error, "quota exceeded")
  assert.match(parseFrame(upstreamFrame("x", { errorMessage: "模型调用失败" })).error, /失败/)
})

test("增量拼接：上游每帧只带一小段，拼起来才是全文", () => {
  let accumulatedText = ""
  for (const chunkText of ["天空", "呈现", "蓝色"]) accumulatedText = appendDelta(accumulatedText, chunkText)
  assert.equal(accumulatedText, "天空呈现蓝色")
  assert.equal(appendDelta("已有", ""), "已有", "空帧不影响")
  assert.equal(appendDelta("已有", null), "已有")
})

test("readSse 跨包切帧、丢心跳", async () => {
  const textEncoder = new TextEncoder()
  const sseChunks = ['data: {"a":1}\n\ndata: {"b"', ':2}\n\n: ping\ndata: [DONE]\n\n']
  const responseBody = new ReadableStream({
    start(controller) {
      for (const chunkText of sseChunks) controller.enqueue(textEncoder.encode(chunkText))
      controller.close()
    },
  })
  const receivedPayloads = []
  await readSse(responseBody, (ssePayload) => receivedPayloads.push(ssePayload))
  assert.deepEqual(receivedPayloads, ['{"a":1}', '{"b":2}', "[DONE]"])
})
