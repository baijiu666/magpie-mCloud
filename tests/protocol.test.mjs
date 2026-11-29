// tests/protocol.test.mjs —— 帧解析：上游给的是累计全文，必须自己切增量

import assert from "node:assert/strict"
import test from "node:test"

import { diffText, parseFrame, readSse } from "../src/protocol.mjs"

const frame = (outContent, extra = {}) =>
  JSON.stringify({ success: true, data: { flowResult: { outContent, ...extra }, sessionId: "s", dialogueId: "d" } })

test("正文帧与收尾帧", () => {
  assert.equal(parseFrame(frame("你好")).text, "你好")
  assert.equal(parseFrame(frame("你好")).done, false)
  assert.equal(parseFrame(frame("", { finishReason: "stop" })).done, true)
})

test("失败帧带原文与上游码", () => {
  const r = parseFrame(JSON.stringify({ success: false, code: "10030301", message: "文本输入内容已超最大字符限制" }))
  assert.equal(r.code, "10030301")
  assert.match(r.error, /超最大字符限制/)
})

test("心跳、空行、[DONE]、非 JSON 行都不炸", () => {
  assert.equal(parseFrame("[DONE]").done, true)
  assert.equal(parseFrame("").skip, true)
  assert.equal(parseFrame(": keep-alive").text, ": keep-alive") // readSse 里会被过滤，这里只要求不抛
})

test("真实模型名从帧里读（请求体里没有模型字段）", () => {
  assert.equal(parseFrame(frame("x", { modelType: "huoshan_glm_5_3" })).model, "huoshan_glm_5_3")
})

test("功能推荐卡片：正文与思考都空 + leadCopy", () => {
  const payload = JSON.stringify({
    success: true,
    data: { outputCommand: { command: "036" }, leadCopy: { promptCopy: "为您推荐以下功能" }, flowResult: { outContent: "" } },
  })
  assert.equal(parseFrame(payload).card, true)
})

test("带正文的 036 不算卡片", () => {
  const payload = JSON.stringify({
    success: true,
    data: { outputCommand: { command: "036" }, flowResult: { outContent: "图里是一只猫" } },
  })
  const r = parseFrame(payload)
  assert.equal(r.card, false)
  assert.equal(r.text, "图里是一只猫")
})

test("errorMessage 只在明显是失败时当错误（正常响应里也有状态描述）", () => {
  assert.equal(parseFrame(frame("x", { errorMessage: "请求成功" })).error, "")
  assert.match(parseFrame(frame("x", { errorMessage: "模型调用失败" })).error, /失败/)
})

test("累计 → 增量", () => {
  assert.deepEqual(diffText("", "你"), { delta: "你", prev: "你" })
  assert.deepEqual(diffText("你", "你好"), { delta: "好", prev: "你好" })
  assert.deepEqual(diffText("你好", "你好"), { delta: "", prev: "你好" })
  assert.deepEqual(diffText("你好", "嗨"), { delta: "嗨", prev: "嗨" })
})

test("readSse 跨包切帧、丢心跳", async () => {
  const enc = new TextEncoder()
  const chunks = ['data: {"a":1}\n\ndata: {"b"', ':2}\n\n: ping\ndata: [DONE]\n\n']
  const body = new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch))
      c.close()
    },
  })
  const got = []
  await readSse(body, (p) => got.push(p))
  assert.deepEqual(got, ['{"a":1}', '{"b":2}', "[DONE]"])
})
