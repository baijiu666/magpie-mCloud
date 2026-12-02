import assert from "node:assert/strict"
import test from "node:test"

import { buildDialogue } from "../src/prompt.mjs"

test("预算内：历史按原顺序拼，system 不进对话", () => {
  const dialogueText = buildDialogue([
    { role: "system", content: "系统提示" },
    { role: "user", content: "第一问" },
    { role: "assistant", content: "第一答" },
    { role: "user", content: "第二问" },
  ])
  assert.equal(dialogueText, "用户：第一问\n\n助手：第一答\n\n用户：第二问")
})

test("超预算：保留最早任务与最后提问，丢掉中间历史", () => {
  const longHistory = Array.from({ length: 20 }, (_unusedValue, historyIndex) => ({
    role: historyIndex % 2 ? "assistant" : "user",
    content: `历史 ${historyIndex} `.repeat(20),
  }))
  const lastQuestion = "最后这个问题不能被截断"
  const dialogueText = buildDialogue([...longHistory, { role: "user", content: lastQuestion }], { budget: 400 })
  assert.ok(dialogueText.length <= 400)
  assert.ok(dialogueText.includes("历史 0 "), "最早的任务不能丢")
  assert.ok(dialogueText.endsWith(`用户：${lastQuestion}`))
  assert.ok(!dialogueText.includes("历史 10 "), "中间历史应被丢掉")
})

test("超预算：最后一条用户提问本身很长时按预算截断", () => {
  const longQuestion = "问".repeat(500)
  const dialogueText = buildDialogue(
    [
      { role: "user", content: "旧问题" },
      { role: "assistant", content: "旧回答" },
      { role: "user", content: longQuestion },
    ],
    { budget: 300 },
  )
  assert.ok(dialogueText.length <= 300)
  assert.match(dialogueText, /内容已截断/)
  assert.ok(dialogueText.endsWith("问"))
})

test("超预算：任务与最新工具结果都保留，工具结果中间截断", () => {
  const toolResult = "x".repeat(18000)
  const dialogueText = buildDialogue(
    [
      { role: "user", content: "读取大文件并总结第一行" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", name: "read", content: toolResult },
    ],
    { budget: 3000 },
  )
  assert.ok(dialogueText.length <= 3000)
  assert.ok(dialogueText.includes("读取大文件并总结第一行"))
  assert.ok(dialogueText.includes("【工具结果"))
  assert.match(dialogueText, /内容已截断/)
  assert.ok(!dialogueText.startsWith("xxxx"))
})
