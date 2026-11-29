import { postJson } from "./api.mjs"

export function benefitBase() {
  return (process.env.MCLOUD_BENEFIT_BASE || "https://ypqy.mcloud.139.com").replace(/\/+$/, "")
}

export function formatTokens(tokenCount) {
  const numericValue = Number(tokenCount)
  if (!Number.isFinite(numericValue)) return "--"
  if (Math.abs(numericValue) >= 1e8) {
    const hundredMillionUnits = numericValue / 1e8
    return `${hundredMillionUnits > 9999 ? "9999+" : Math.round(hundredMillionUnits * 10) / 10}亿`
  }
  if (Math.abs(numericValue) >= 1e4) return `${Math.round(Math.min(numericValue / 1e4, 9999.9) * 10) / 10}万`
  return String(Math.round(numericValue))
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

  const granted = Number(matchingBenefit.benefitValue) || 0
  const used = Number(matchingBenefit.benefitUsed) || 0
  return { granted, used, balance: Math.max(0, granted - used), source: "queryAvailableBenefitV2" }
}
