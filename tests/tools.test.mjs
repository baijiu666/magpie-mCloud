import assert from "node:assert/strict"
import test from "node:test"

import { createMarkerSplitter, extractToolCalls, renderToolManual, validateArguments } from "../src/tools.mjs"

const toolDeclarations = [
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
  const manualText = renderToolManual(toolDeclarations)
  assert.match(manualText, /工具调用/)
  assert.match(manualText, /- read：读取文件/)
  assert.match(manualText, /"path"/)
  assert.match(manualText, /<tool_call>/)
  assert.equal(renderToolManual([]), "", "没有工具就不要写这一节")
})

test("切流：标记出现之前的正文照常发", () => {
  const markerSplitter = createMarkerSplitter()
  assert.equal(markerSplitter.push("我来看"), "我来看")
  assert.equal(markerSplitter.push("我来看一下"), "一下")
})

test("切流：标记一出现就停，且不漏半截标记", () => {
  const markerSplitter = createMarkerSplitter()
  const emittedTexts = []
  for (const cumulativeText of ["我先读文件", "我先读文件<tool_c", '我先读文件<tool_call>{"name":"read"}'])
    emittedTexts.push(markerSplitter.push(cumulativeText))
  assert.equal(emittedTexts.join(""), "我先读文件", "后半段不能当正文发出去")
  assert.equal(markerSplitter.flush(), "")
})

test("切流：末尾可能是标记前缀时先扣住，下一帧再判", () => {
  const markerSplitter = createMarkerSplitter()
  assert.equal(markerSplitter.push("答案 <tool"), "答案 ", "「<tool」可能是标记开头，先不发")
  assert.equal(markerSplitter.push("答案 <tool_call>x</tool_call>"), "", "确认是标记了，正文只有「答案 」")
})

test("没声明工具时所有内容都是正文（不切）", () => {
  const markerSplitter = createMarkerSplitter({ enabled: false })
  assert.equal(markerSplitter.push("<tool_call>not a tool</tool_call>"), "<tool_call>not a tool</tool_call>")
})

test("解析：标准标记 → 调用 + 剩余正文", () => {
  const { calls, text } = extractToolCalls('<tool_call>{"name":"read","arguments":{"path":"a.txt"}}</tool_call>', toolDeclarations)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read")
  assert.deepEqual(JSON.parse(calls[0].arguments), { path: "a.txt" })
  assert.ok(calls[0].id)
  assert.equal(text, "")
})

test("解析：正文和标记混在一起时，正文留着", () => {
  const { calls, text } = extractToolCalls(
    '我去看看。\n<tool_call>{"name":"read","arguments":{"path":"a"}}</tool_call>',
    toolDeclarations,
  )
  assert.equal(calls.length, 1)
  assert.match(text, /我去看看/)
  assert.ok(!text.includes("<tool_call>"))
})

test("解析：多个调用一次返回", () => {
  const twoToolDeclarations = [
    ...toolDeclarations,
    { type: "function", function: { name: "write", parameters: { type: "object", properties: {}, required: [] } } },
  ]
  const { calls } = extractToolCalls(
    '<tool_call>{"name":"read","arguments":{"path":"a"}}</tool_call>\n<tool_call>{"name":"write","arguments":{}}</tool_call>',
    twoToolDeclarations,
  )
  assert.deepEqual(calls.map((callRecord) => callRecord.name), ["read", "write"])
  assert.notEqual(calls[0].id, calls[1].id)
})

test("解析：没声明的工具名不执行（留在正文里让人看见）", () => {
  const { calls, rejected } = extractToolCalls('<tool_call>{"name":"rm_rf","arguments":{}}</tool_call>', toolDeclarations)
  assert.equal(calls.length, 0)
  assert.match(rejected.join(" "), /rm_rf/)
})

test("解析：参数缺必填项 → 拒绝，不交给客户端执行", () => {
  const { calls, rejected } = extractToolCalls('<tool_call>{"name":"read","arguments":{"wrong":1}}</tool_call>', toolDeclarations)
  assert.equal(calls.length, 0)
  assert.match(rejected[0], /path/)
})

test("参数校验：类型不对要说清楚", () => {
  assert.equal(validateArguments('{"path":"a"}', toolDeclarations, "read"), "")
  assert.match(validateArguments('{"path":123}', toolDeclarations, "read"), /应为 string/)
  assert.match(validateArguments("not json", toolDeclarations, "read"), /不是合法 JSON/)
})

test("兼容包裹层 <tool_calls>", () => {
  const { calls } = extractToolCalls('<tool_calls><tool_call>{"name":"read","arguments":{"path":"a"}}</tool_call></tool_calls>', toolDeclarations)
  assert.equal(calls.length, 1)
})

test("参数校验：嵌套对象与数组的必填/类型也要查", () => {
  const nestedTools = [
    {
      type: "function",
      function: {
        name: "update",
        parameters: {
          type: "object",
          properties: {
            config: {
              type: "object",
              properties: {
                timeout: { type: "number" },
                tags: { type: "array", items: { type: "string" } },
              },
              required: ["timeout"],
            },
          },
          required: ["config"],
        },
      },
    },
  ]
  assert.match(validateArguments('{"config":{}}', nestedTools, "update"), /config\.timeout/)
  assert.match(validateArguments('{"config":{"timeout":"1"}}', nestedTools, "update"), /config\.timeout/)
  assert.match(validateArguments('{"config":{"timeout":1,"tags":[1]}}', nestedTools, "update"), /tags\[0\]/)
  assert.equal(validateArguments('{"config":{"timeout":1,"tags":["a"]}}', nestedTools, "update"), "")
})

test("兼容：tool_call 里的 invoke/parameter 标签", () => {
  const { calls, text, rejected } = extractToolCalls(
    '<tool_call><invoke name="read"><parameter name="path">a.txt</parameter></invoke></tool_call>',
    toolDeclarations,
  )
  assert.equal(rejected.length, 0)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read")
  assert.deepEqual(JSON.parse(calls[0].arguments), { path: "a.txt" })
  assert.equal(text, "")
})

test("兼容：裸 invoke 标签与 tool_call 属性名", () => {
  const directInvoke = extractToolCalls(
    '先读文件\n<invoke name="read"><parameter name="path">b.txt</parameter></invoke>',
    toolDeclarations,
  )
  assert.equal(directInvoke.calls.length, 1)
  assert.equal(directInvoke.text, "先读文件")
  const attributedCall = extractToolCalls('<tool_call name="read">{"path":"c.txt"}</tool_call>', toolDeclarations)
  assert.equal(attributedCall.calls.length, 1)
  assert.deepEqual(JSON.parse(attributedCall.calls[0].arguments), { path: "c.txt" })
})

test("属性式 tool_call 不把标签当正文", () => {
  const { calls, text } = extractToolCalls(
    '<tool_call name="read">{"path":"a.txt"}</tool_call>',
    toolDeclarations,
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read")
  assert.equal(text, "")
})

test("切流：属性式 tool_call 也整段扣住", () => {
  const splitter = createMarkerSplitter()
  assert.equal(splitter.push('前文<tool_call name="read">'), "前文")
})

test("tool_choice=none 时工具标记不留在正文", () => {
  const { calls, text } = extractToolCalls(
    '先看\n<tool_call>{"name":"read","arguments":{"path":"a"}}</tool_call>\n后看',
    [],
  )
  assert.equal(calls.length, 0)
  assert.equal(text.includes("<tool_call"), false)
  assert.match(text, /先看/)
  assert.match(text, /后看/)
})

test("围栏里的 tool_call 解析后不留围栏", () => {
  const { calls, text } = extractToolCalls(
    '计划\n```xml\n<tool_call>{"name":"read","arguments":{"path":"a"}}</tool_call>\n```',
    toolDeclarations,
  )
  assert.equal(calls.length, 1)
  assert.equal(text, "计划")
})
