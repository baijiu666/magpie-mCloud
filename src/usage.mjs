import { postJson } from "./api.mjs"

export const TOKEN_UNIT = "Token"

export function benefitBase() {
  return (process.env.MCLOUD_BENEFIT_BASE || "https://ypqy.mcloud.139.com").replace(/\/+$/, "")
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null
  const numericValue = Number(value)
  return Number.isFinite(numericValue) ? numericValue : null
}

function percentOf(amount, limit) {
  if (!(limit > 0)) return 0
  return Math.round(Math.max(0, (amount / limit) * 100) * 100) / 100
}

function textWindow(display) {
  return { name: TOKEN_UNIT, unit: TOKEN_UNIT, display }
}

function balanceWindow(balanceAmount) {
  return { name: TOKEN_UNIT, unit: TOKEN_UNIT, balance: balanceAmount, balanceText: String(balanceAmount) }
}

export function tokenWindowFromBenefit({ granted, used, balance }) {
  const grantedTotal = numberOrNull(granted)
  const usedAmount = numberOrNull(used)
  const balanceAmount = numberOrNull(balance)
  if (grantedTotal === null) {
    if (balanceAmount !== null && balanceAmount >= 0) return balanceWindow(balanceAmount)
    return textWindow("未提供额度数据")
  }
  if (grantedTotal < 0) return textWindow("未设上限")
  if (grantedTotal === 0) return textWindow(usedAmount !== null && usedAmount > 0 ? "已用尽" : "无可用额度")
  const usedPoints = usedAmount !== null
    ? Math.max(0, usedAmount)
    : balanceAmount !== null
      ? Math.max(0, grantedTotal - balanceAmount)
      : null
  if (usedPoints === null) return textWindow("未提供额度数据")
  return { name: TOKEN_UNIT, amount: usedPoints, limit: grantedTotal, used: percentOf(usedPoints, grantedTotal), unit: TOKEN_UNIT }
}

export const TOKEN_BENEFIT_NO = "RHR135"

export async function readTokenBenefit({ authorization, userId, fetchImpl = fetch, signal }) {
  const benefitResponse = await postJson(`${benefitBase()}/isbo2/openApi/queryAvailableBenefitV2`, {
    authorization,
    body: { account: { userDomainId: userId }, benefitNo: TOKEN_BENEFIT_NO },
    version: "v1",
    fetchImpl,
    signal,
  })

  const benefitItems = Array.isArray(benefitResponse?.data?.userAvailableBenefitList)
    ? benefitResponse.data.userAvailableBenefitList
    : Array.isArray(benefitResponse?.userAvailableBenefitList)
      ? benefitResponse.userAvailableBenefitList
      : []
  const matchingBenefit =
    benefitItems.find((benefitItem) => String(benefitItem?.benefitNo || benefitItem?.benefitCode || "") === TOKEN_BENEFIT_NO) ||
    benefitItems[0]
  if (!matchingBenefit) throw new Error("权益接口没返回 RHR135 这一项")

  const granted = numberOrNull(matchingBenefit.benefitValue)
  const used = numberOrNull(matchingBenefit.benefitUsed)
  const balance = granted !== null && used !== null ? Math.max(0, granted - used) : null
  return { granted, used, balance, source: "queryAvailableBenefitV2" }
}
