// tests/tools.test.mjs —— 工具层：清单怎么写、流怎么切、调用怎么解析

import assert from "node:assert/strict"
import test from "node:test"

import { createMarkerSplitter, extractToolCalls, renderToolManual, validateArguments } from "../src/tools.mjs"

const TOOLS = [
  {
    type: "function",
    function: {
      name: "read",
      description: "读取文件",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  },
]

test("工具清单要写清名字、描述、参数 schema", () => {
  const manual = renderToolManual(TOOLS)
  assert.match(manual, /工具调用/)
  assert.match(manual, /- read：读取文件/)
  assert.match(manual, /"path"/)
  assert.match(manual, /<tool_call>/)
  assert.equal(renderToolManual([]), "", "没有工具就不要写这一节")
})

test("切流：标记出现之前的正文照常发", () => {
  const s = createMarkerSplitter()
  assert.equal(s.push("我来看"), "我来看")
  assert.equal(s.push("我来看一下"), "一下")
})

test("切流：标记一出现就停，且不漏半截标记", () => {
  const s = createMarkerSplitter()
  const out = []
  for (const t of ["我先读文件", "我先读文件<tool_c", '我先读文件<tool_call>{"name":"read"}']) out.push(s.push(t))
  assert.equal(out.join(""), "我先读文件", "后半段不能当正文发出去")
  assert.equal(s.flush(), "")
})

test("切流：末尾可能是标记前缀时先扣住，下一帧再判", () => {
  const s = createMarkerSplitter()
  assert.equal(s.push("答案 <tool"), "答案 ", "「<tool」可能是标记开头，先不发")
  assert.equal(s.push("答案 <tool_call>x</tool_call>"), "", "确认是标记了，正文只有「答案 」")
})

test("没声明工具时所有内容都是正文（不切）", () => {
  const s = createMarkerSplitter({ enabled: false })
  assert.equal(s.push("<tool_call>not a tool</tool_call>"), "<tool_call>not a tool</tool_call>")
})

test("解析：标准标记 → 调用 + 剩余正文", () => {
  const { calls, text } = extractToolCalls('<tool_call>{"name":"read","arguments":{"path":"a.txt"}}</tool_call>', TOOLS)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read")
  assert.deepEqual(JSON.parse(calls[0].arguments), { path: "a.txt" })
  assert.ok(calls[0].id)
  assert.equal(text, "")
})

test("解析：正文和标记混在一起时，正文留着", () => {
  const { calls, text } = extractToolCalls(
    '我去看看。\n<tool_call>{"name":"read","arguments":{"path":"a"}}</tool_call>',
    TOOLS,
  )
  assert.equal(calls.length, 1)
  assert.match(text, /我去看看/)
  assert.ok(!text.includes("<tool_call>"))
})

test("解析：多个调用一次返回", () => {
  const two = [
    ...TOOLS,
    { type: "function", function: { name: "write", parameters: { type: "object", properties: {}, required: [] } } },
  ]
  const { calls } = extractToolCalls(
    '<tool_call>{"name":"read","arguments":{"path":"a"}}</tool_call>\n<tool_call>{"name":"write","arguments":{}}</tool_call>',
    two,
  )
  assert.deepEqual(calls.map((c) => c.name), ["read", "write"])
  assert.notEqual(calls[0].id, calls[1].id)
})

test("解析：没声明的工具名不执行（留在正文里让人看见）", () => {
  const { calls, rejected } = extractToolCalls('<tool_call>{"name":"rm_rf","arguments":{}}</tool_call>', TOOLS)
  assert.equal(calls.length, 0)
  assert.match(rejected.join(" "), /rm_rf/)
})

test("解析：参数缺必填项 → 拒绝，不交给客户端执行", () => {
  const { calls, rejected } = extractToolCalls('<tool_call>{"name":"read","arguments":{"wrong":1}}</tool_call>', TOOLS)
  assert.equal(calls.length, 0)
  assert.match(rejected[0], /path/)
})

test("参数校验：类型不对要说清楚", () => {
  assert.equal(validateArguments('{"path":"a"}', TOOLS, "read"), "")
  assert.match(validateArguments('{"path":123}', TOOLS, "read"), /应为 string/)
  assert.match(validateArguments("not json", TOOLS, "read"), /不是合法 JSON/)
})

test("兼容包裹层 <tool_calls>", () => {
  const { calls } = extractToolCalls('<tool_calls><tool_call>{"name":"read","arguments":{"path":"a"}}</tool_call></tool_calls>', TOOLS)
  assert.equal(calls.length, 1)
})
