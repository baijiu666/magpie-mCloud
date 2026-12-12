import test from "node:test"
import assert from "node:assert/strict"

import { readTokenBenefit, tokenWindowFromBenefit } from "../src/usage.mjs"

test("有总量与已用时画填充条，不给 display 与 balance", () => {
  assert.deepEqual(tokenWindowFromBenefit({ granted: 600000, used: 100000, balance: 500000 }), {
    name: "Token",
    amount: 100000,
    limit: 600000,
    used: 16.67,
    unit: "Token",
  })
})

test("超支时 used 只 clamp 下限，不截断到 100", () => {
  const quotaWindow = tokenWindowFromBenefit({ granted: 100, used: 160, balance: 0 })
  assert.equal(quotaWindow.amount, 160)
  assert.equal(quotaWindow.used, 160)
})

test("缺已用量时由总量与剩余反推", () => {
  const quotaWindow = tokenWindowFromBenefit({ granted: 600000, used: null, balance: 500000 })
  assert.equal(quotaWindow.amount, 100000)
  assert.equal(quotaWindow.limit, 600000)
  assert.equal(quotaWindow.display, undefined)
})

test("总量与已用都缺时不伪造 0，给「未提供额度数据」", () => {
  assert.deepEqual(tokenWindowFromBenefit({ granted: 600000, used: null, balance: null }), {
    name: "Token",
    unit: "Token",
    display: "未提供额度数据",
  })
})

test("只有剩余时给余额窗口，balanceText 是纯数字文本", () => {
  assert.deepEqual(tokenWindowFromBenefit({ granted: null, used: null, balance: 11852 }), {
    name: "Token",
    unit: "Token",
    balance: 11852,
    balanceText: "11852",
  })
})

test("授予为 0、没有已用：给「无可用额度」文字窗口，不给 balance 0", () => {
  assert.deepEqual(tokenWindowFromBenefit({ granted: 0, used: 0, balance: 0 }), {
    name: "Token",
    unit: "Token",
    display: "无可用额度",
  })
  assert.deepEqual(tokenWindowFromBenefit({ granted: 0, used: null, balance: null }), {
    name: "Token",
    unit: "Token",
    display: "无可用额度",
  })
})

test("授予为 0、有已用：给「已用尽」文字窗口，不给 balance 0", () => {
  assert.deepEqual(tokenWindowFromBenefit({ granted: 0, used: 7, balance: 0 }), {
    name: "Token",
    unit: "Token",
    display: "已用尽",
  })
})

test("不变量：授予为 0 时只出文字窗口，永远不出余额窗口（500 组随机）", () => {
  let seed = 20261212
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed / 2147483648
  }
  const pickAmount = () => {
    const choice = Math.floor(random() * 4)
    if (choice === 0) return null
    if (choice === 1) return 0
    return Math.round(random() * 1000)
  }
  for (let index = 0; index < 500; index += 1) {
    const used = pickAmount()
    const balance = random() < 0.5 ? null : Math.max(0, Math.round(random() * 100))
    const quotaWindow = tokenWindowFromBenefit({ granted: 0, used, balance })
    assert.equal(quotaWindow.balance, undefined)
    assert.equal(quotaWindow.amount, undefined)
    assert.equal(quotaWindow.limit, undefined)
    assert.equal(quotaWindow.display, used !== null && used > 0 ? "已用尽" : "无可用额度")
  }
})

test("授予为负给「未设上限」，全缺给「未提供额度数据」", () => {
  assert.equal(tokenWindowFromBenefit({ granted: -1, used: null, balance: null }).display, "未设上限")
  assert.equal(tokenWindowFromBenefit({ granted: null, used: null, balance: null }).display, "未提供额度数据")
})

test("readTokenBenefit 保留缺失字段为 null，不写 0", async () => {
  const benefitResponse = {
    success: true,
    data: { userAvailableBenefitList: [{ benefitNo: "RHR135", benefitValue: "600000" }] },
  }
  const benefit = await readTokenBenefit({
    authorization: "Basic placeholder",
    userId: "user-1",
    fetchImpl: async () =>
      new Response(JSON.stringify(benefitResponse), { status: 200, headers: { "content-type": "application/json" } }),
  })
  assert.equal(benefit.granted, 600000)
  assert.equal(benefit.used, null)
  assert.equal(benefit.balance, null)
})
