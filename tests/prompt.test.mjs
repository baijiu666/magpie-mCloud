import assert from "node:assert/strict"
import test from "node:test"

import { HISTORY_OMITTED_MARK, buildDialogue, buildPromptText, buildTurnPayload } from "../src/prompt.mjs"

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

test("历史进 prompt：只取最后一轮之前的消息", () => {
  const payload = buildTurnPayload([
    { role: "user", content: "第一问" },
    { role: "assistant", content: "第一答" },
    { role: "user", content: "第二问" },
  ])
  assert.equal(payload.historyText, "用户：第一问\n\n助手：第一答")
  assert.equal(payload.dialogueText, "用户：第二问")
})

test("历史进 prompt：最后一轮的工具链路留在 dialogue", () => {
  const payload = buildTurnPayload([
    { role: "user", content: "上一轮问题" },
    { role: "assistant", content: "上一轮回答" },
    { role: "user", content: "读 a.txt" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", name: "read", content: "内容是 hello" },
  ])
  assert.equal(payload.historyText, "用户：上一轮问题\n\n助手：上一轮回答")
  assert.match(payload.dialogueText, /读 a\.txt/)
  assert.match(payload.dialogueText, /【工具调用 id=c1 name=read】/)
  assert.match(payload.dialogueText, /内容是 hello/)
  assert.match(payload.dialogueText, /请根据上面的工具结果回答我。$/)
})

test("历史进 prompt：超预算时保留尾部并加省略标记", () => {
  const longHistory = Array.from({ length: 40 }, (_unusedValue, historyIndex) => ({
    role: historyIndex % 2 ? "assistant" : "user",
    content: `历史 ${historyIndex} `.repeat(20),
  }))
  const payload = buildTurnPayload([...longHistory, { role: "user", content: "最后一问" }], { historyBudget: 500 })
  assert.ok(payload.historyText.length <= 500)
  assert.ok(payload.historyText.startsWith(HISTORY_OMITTED_MARK))
  assert.ok(payload.historyText.includes("历史 39 "), "最近的几轮要留下")
  assert.equal(payload.dialogueText, "用户：最后一问")
})

test("历史进 prompt：只有一轮时历史为空", () => {
  const payload = buildTurnPayload([{ role: "user", content: "只有一个问题" }])
  assert.equal(payload.historyText, "")
  assert.equal(payload.dialogueText, "用户：只有一个问题")
})

test("历史进 prompt：预算比省略标记还短时，不返回整段历史", () => {
  const payload = buildTurnPayload(
    [
      { role: "user", content: "旧".repeat(4000) },
      { role: "assistant", content: "旧回答" },
      { role: "user", content: "最后一问" },
    ],
    { historyBudget: 5 },
  )
  assert.ok(payload.historyText.length <= 5)
  assert.equal(payload.historyText, HISTORY_OMITTED_MARK.slice(0, 5))
})

test("prompt 顺序：system 在最前，其次是历史，最后是提醒", () => {
  const promptText = buildPromptText({
    system: "系统提示",
    tools: [],
    historyText: "用户：旧问题",
    reminderText: "不要使用 DSML",
  })
  assert.equal(promptText, "系统提示\n\n用户：旧问题\n\n不要使用 DSML")
  assert.ok(promptText.indexOf("系统提示") < promptText.indexOf("用户：旧问题"))
  assert.ok(promptText.indexOf("用户：旧问题") < promptText.indexOf("不要使用 DSML"))
})

test("历史进 prompt：没有用户消息时，内容只进 dialogue，不重复", () => {
  const payload = buildTurnPayload([
    { role: "assistant", content: "上一条回答" },
    { role: "tool", tool_call_id: "c1", name: "read", content: "工具结果" },
  ])
  assert.equal(payload.historyText, "")
  assert.match(payload.dialogueText, /上一条回答/)
  assert.match(payload.dialogueText, /工具结果/)
})
