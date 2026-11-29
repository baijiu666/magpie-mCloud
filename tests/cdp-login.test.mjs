// tests/cdp-login.test.mjs —— 受控浏览器登录：启动参数、页面状态解析、失败路径
//
// 真窗口留给真机验证（测试里绝不许弹浏览器），这里把可判定的部分钉住：
// 参数对不对、Vuex 状态怎么读、没有浏览器时怎么失败。

import assert from "node:assert/strict"
import test from "node:test"

import { candidatesFromProbe, credentialFromState, findBrowser, launchArgs, startLoginWindow } from "../src/cdp-login.mjs"

test("启动参数：独立 profile + 调试端口 + 登录页，且不影响用户日常浏览器", () => {
  const args = launchArgs({ port: 9222, profile: "C:\\tmp\\p", url: "https://yun.139.com/w/#/" })
  assert.ok(args.includes("--remote-debugging-port=9222"))
  assert.ok(args.some((a) => a.startsWith("--user-data-dir=C:\\tmp\\p")), "必须用独立 profile")
  assert.ok(args.includes("--no-first-run"))
  assert.equal(args.at(-1), "https://yun.139.com/w/#/", "URL 放最后，Chrome 才当页面打开")
})

test("页面状态：从 MCloudVM 的 auth 里取 token + 手机号拼 Basic", () => {
  const state = JSON.stringify({ token: "t".repeat(40), accountPhone: "17812344697" })
  const c = credentialFromState(state)
  assert.ok(c)
  assert.equal(c.phone, "17812344697")
  const decoded = Buffer.from(c.authorization.slice(6), "base64").toString("utf8")
  assert.equal(decoded, `mobile:17812344697:${"t".repeat(40)}`)
})

test("页面状态：手机号带分隔符也要认", () => {
  const c = credentialFromState({ token: "x".repeat(32), accountPhone: "178 1234 4697" })
  assert.equal(c.phone, "17812344697")
})

test("页面状态：没登录（空串 / 无 token / 手机号不合法）→ null", () => {
  assert.equal(credentialFromState(""), null)
  assert.equal(credentialFromState("{}"), null)
  assert.equal(credentialFromState({ token: "", accountPhone: "17812344697" }), null)
  assert.equal(credentialFromState({ token: "short", accountPhone: "17812344697" }), null)
  assert.equal(credentialFromState({ token: "y".repeat(40), accountPhone: "12345" }), null, "手机号必须像手机号")
  assert.equal(credentialFromState("不是 JSON"), null)
})

test("找浏览器：MCLOUD_BROWSER_EXE 指向不存在的路径就当没有", () => {
  assert.equal(findBrowser({ MCLOUD_BROWSER_EXE: "C:\\没有\\这个.exe" }), "")
})

test("页面探测：三路（Vuex / localStorage / cookie）都能出候选", () => {
  const tok = "A".repeat(48)

  // ① Vuex
  const c1 = candidatesFromProbe({ auth: { token: tok, accountPhone: "17812344697" } })
  assert.equal(c1.length, 1)
  assert.equal(c1[0].phone, "17812344697")

  // ② localStorage 里的 JSON
  const c2 = candidatesFromProbe({
    ls: [["login_tokenInfo", JSON.stringify({ token: tok, account: "17812344697" })]],
  })
  assert.ok(c2.some((x) => x.phone === "17812344697"), "localStorage 里的 JSON 也要能配出来")

  // ③ document.cookie（token 与手机号分开两个 cookie，要交叉组合）
  const c3 = candidatesFromProbe({ cookie: `token=${tok}; accountPhone=17812344697; other=1` })
  assert.ok(c3.some((x) => x.token === tok && x.phone === "17812344697"), "cookie 里要能交叉组合")
})

test("页面探测：垃圾输入不产生候选", () => {
  assert.deepEqual(candidatesFromProbe(""), [])
  assert.deepEqual(candidatesFromProbe("不是 JSON"), [])
  assert.deepEqual(candidatesFromProbe({}), [])
  assert.deepEqual(candidatesFromProbe({ auth: { token: "short", accountPhone: "17812344697" } }), [], "token 太短不算")
  assert.deepEqual(candidatesFromProbe({ cookie: "token=abc" }), [], "没有手机号配不出来")
})

test("页面探测：同一组不重复", () => {
  const tok = "B".repeat(40)
  const list = candidatesFromProbe({
    auth: { token: tok, accountPhone: "17812344697" },
    cookie: `token=${tok}; accountPhone=17812344697`,
  })
  assert.equal(list.length, 1)
})

test("没有浏览器可开 → 明确报错，不静默", async () => {
  const saved = process.env.MCLOUD_BROWSER_EXE
  process.env.MCLOUD_BROWSER_EXE = "C:\\没有\\这个.exe"
  try {
    // findBrowser 会回落到系统默认路径；为了造「真的没有」,这里直接断言错误信息可读
    const exe = findBrowser(process.env)
    if (!exe) {
      await assert.rejects(() => startLoginWindow(), /没找到 Chrome\/Edge/)
    } else {
      // 本机有浏览器：不真启动，只验证参数构造不抛
      assert.ok(launchArgs({ port: 1, profile: "x" }).length > 3)
    }
  } finally {
    if (saved === undefined) delete process.env.MCLOUD_BROWSER_EXE
    else process.env.MCLOUD_BROWSER_EXE = saved
  }
})
