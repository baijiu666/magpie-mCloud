// src/usage.mjs —— 读「本月 Token」额度（App 右上角那个「剩余 50万 T」）
//
// 证据来自 APK 13.4.1 的 ai-helper H5：
//   · `tokenBalance = benefitValue - benefitUsed`，`Xe()` 把 >=1e4 折成「万」（500000 → "50万"）
//   · 侧栏文案：「本月 Token 已消耗 {totalTokens}，剩余 {tokenBalance}」
//   · 数据来自权益平台：`POST https://ypqy.mcloud.139.com/isbo2/openApi/queryAvailableBenefitV2`
//     body `{ account: { userDomainId }, benefitNo: "RHR135" }`
//     → `userAvailableBenefitList[].{benefitNo, benefitValue, benefitUsed}`
//   · 月消耗：`.../queryMonthlyTokenConsumption` → `totalTokens`
//
// 这个 host 与对话网关（ai.yun.139.com）不是同一台，所以单独一套 base。

const CLIENT_INFO = "||9|7.18.1|shell|shellVs|visitorId||android 13||||||"

/** 权益平台（额度/会员/付费结果都在这一套 openApi 下） */
export function benefitBase() {
  return (process.env.MCLOUD_BENEFIT_BASE || "https://ypqy.mcloud.139.com").replace(/\/+$/, "")
}

/** App 里「5 万 / 50 万 / 2.5 亿」的写法，与 H5 的 `Xe()` 保持一致 */
export function formatTokens(n) {
  const v = Number(n)
  if (!Number.isFinite(v)) return "--"
  if (Math.abs(v) >= 1e8) {
    const x = v / 1e8
    return `${x > 9999 ? "9999+" : Math.round(x * 10) / 10}亿`
  }
  if (Math.abs(v) >= 1e4) return `${Math.round(Math.min(v / 1e4, 9999.9) * 10) / 10}万`
  return String(Math.round(v))
}

/** RHR135 = 灵犀 Token 额度；RHR070/078 是会员气泡与结果付费，与本插件无关 */
export const TOKEN_BENEFIT_NO = "RHR135"

async function postOpenApi(path, authorization, body, { fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(`${benefitBase()}/isbo2/openApi${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Authorization: authorization,
      "x-yun-api-version": "v1",
      "x-yun-app-channel": "101",
      "x-yun-client-info": CLIENT_INFO,
    },
    body: JSON.stringify(body),
    signal,
  })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* 保留原文 */
  }
  if (!res.ok || !json || json.success === false) {
    const err = new Error(json?.message || json?.msg || text.slice(0, 160) || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return json
}

/**
 * 读 Token 额度。
 *
 * 两项都是「读不到就算了」：额度是附加信息，不能因为权益接口抽风就让整个 usage 卡片崩掉。
 *
 * @returns {Promise<{granted:number, used:number, balance:number, monthly:number|null, source:string}>}
 */
export async function readTokenBenefit({ authorization, userId, fetchImpl = fetch, signal }) {
  const account = { userDomainId: userId }
  const out = { granted: 0, used: 0, balance: 0, monthly: null, source: "queryAvailableBenefitV2" }

  const benefit = await postOpenApi(
    "/queryAvailableBenefitV2",
    authorization,
    { account, benefitNo: TOKEN_BENEFIT_NO },
    { fetchImpl, signal },
  )
  const list = Array.isArray(benefit?.data?.userAvailableBenefitList)
    ? benefit.data.userAvailableBenefitList
    : Array.isArray(benefit?.userAvailableBenefitList)
      ? benefit.userAvailableBenefitList
      : []
  const hit = list.find((b) => String(b?.benefitNo || b?.benefitCode || "") === TOKEN_BENEFIT_NO) || list[0]
  if (!hit) throw new Error("权益接口没返回 RHR135 这一项")
  out.granted = Number(hit.benefitValue) || 0
  out.used = Number(hit.benefitUsed) || 0
  out.balance = Math.max(0, out.granted - out.used)

  // 月消耗是加分项：拿不到不影响主数字
  try {
    const monthly = await postOpenApi("/queryMonthlyTokenConsumption", authorization, { account }, { fetchImpl, signal })
    const n = Number(monthly?.data?.totalTokens ?? monthly?.totalTokens)
    if (Number.isFinite(n)) out.monthly = n
  } catch {
    /* 忽略 */
  }
  return out
}
