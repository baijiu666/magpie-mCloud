import assert from "node:assert/strict"
import test from "node:test"

import { ensureModel, modelSwitchNeeded, resetAccountCaches, runAccountExclusive } from "../src/account.mjs"

test("并发：同一账号的任务按提交顺序执行，不交叉", async () => {
  const order = []
  const task = (name, delay) => async () => {
    order.push(`${name}:开始`)
    await new Promise((resolve) => setTimeout(resolve, delay))
    order.push(`${name}:结束`)
    return name
  }
  const results = await Promise.all([
    runAccountExclusive("Basic token-a", task("甲", 30)),
    runAccountExclusive("Basic token-a", task("乙", 5)),
    runAccountExclusive("Basic token-a", task("丙", 1)),
  ])
  assert.deepEqual(results, ["甲", "乙", "丙"])
  assert.deepEqual(order, ["甲:开始", "甲:结束", "乙:开始", "乙:结束", "丙:开始", "丙:结束"])
})

test("并发：不同账号互不排队", async () => {
  const order = []
  const slowTask = async () => {
    order.push("甲:开始")
    await new Promise((resolve) => setTimeout(resolve, 40))
    order.push("甲:结束")
  }
  const fastTask = async () => {
    order.push("乙:开始")
    order.push("乙:结束")
  }
  await Promise.all([runAccountExclusive("Basic token-a", slowTask), runAccountExclusive("Basic token-b", fastTask)])
  assert.ok(order.indexOf("乙:结束") < order.indexOf("甲:结束"), "不同账号不该互相等")
})

test("切模型：没切过算需要切，切完算不需要，空模型不排队", async () => {
  resetAccountCaches()
  const fetchImpl = async (url) => {
    if (String(url).includes("/user/getUser")) {
      return new Response(JSON.stringify({ success: true, data: { userDomainId: "user-1" } }), { status: 200 })
    }
    return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 })
  }
  const authorization = "Basic token-switch-test"
  assert.equal(modelSwitchNeeded({ authorization, modelType: "blian_deepseek_v4_pro" }), true)
  await ensureModel({ authorization, modelType: "blian_deepseek_v4_pro", fetchImpl })
  assert.equal(modelSwitchNeeded({ authorization, modelType: "blian_deepseek_v4_pro" }), false)
  assert.equal(modelSwitchNeeded({ authorization, modelType: "blian_qwen38_max" }), true)
  assert.equal(modelSwitchNeeded({ authorization, modelType: "" }), false)
})
