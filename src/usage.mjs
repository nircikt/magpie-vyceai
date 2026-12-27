// 额度卡片 —— 读 vyceai.com/api/dashboard（需控制台 Cookie），不伪造签到/领奖
import { DASHBOARD } from "./provider.mjs"
import { cookieOf, tokenOf } from "./auth.mjs"

export const USAGE_TIMEOUT_MS = 10_000
// 卡片按钮最多 4 个；这里只给 1 个带邀请码的注册入口
export const SIGNUP_ACTIONS = [{ id: "signup", label: "注册新账号（邀请码已带入）" }]

export function fmtTokens(n) {
  if (!Number.isFinite(n)) return "—"
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(2))}M`
  if (n >= 1_000) return `${Math.round(n / 1000)}K`
  return String(n)
}

export function usageOfDashboard(d) {
  const lim = d?.limits
  if (!lim || !Number.isFinite(lim.daily)) return null
  const daily = Number(lim.daily)
  const extra = Number.isFinite(lim.extra) ? Math.max(0, Number(lim.extra)) : 0
  const used = Number.isFinite(lim.used) ? Math.max(0, Number(lim.used)) : 0
  const total = daily + extra
  const pct = total > 0 ? Math.min(100, Math.max(0, (used / total) * 100)) : undefined
  const windows = [{
    name: "今日额度",
    ...(pct !== undefined ? { used: pct } : {}),
    display: `${fmtTokens(used)} / ${fmtTokens(total)} tokens`,
    ...(Number.isFinite(lim.resetsAt) ? { resetsAt: lim.resetsAt } : {}),
  }]
  if (Number.isFinite(lim.perMinute) || Number.isFinite(lim.parallel)) {
    windows.push({
      name: "速率",
      display: `${lim.perMinute ?? "?"} req/min · ${lim.parallel ?? "?"} 并发 · 上限 ${fmtTokens(lim.maxReply ?? 32_000)}`,
      aside: true,
    })
  }
  return {
    ...(d?.user?.name ? { user: d.user.name } : {}),
    windows,
    actions: SIGNUP_ACTIONS,
  }
}

export async function readUsage(getAuth, fetchImpl, { signal, getHeaders = () => ({}) } = {}) {
  const auth = await getAuth()
  if (!tokenOf(auth)) return { windows: [], signIn: "kept", actions: SIGNUP_ACTIONS }
  const cookie = cookieOf(auth)
  // 无 Cookie 时对话照常可用；只给提示窗口，绝不标记登录失效
  if (!cookie) return { windows: [{ name: "今日额度", display: "未绑定控制台 Cookie", aside: true }], actions: SIGNUP_ACTIONS }

  const ctrl = new AbortController()
  const merged = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { ctrl.abort(new Error("usage timeout")); reject(new Error("usage timeout")) }, USAGE_TIMEOUT_MS)
  })
  const work = (async () => {
    const res = await fetchImpl(DASHBOARD, {
      headers: { cookie, ...getHeaders() }, signal: merged,
    })
    // 控制台 Cookie 失效 ≠ API key 失效：只提示更新 Cookie，signIn kept
    if (res.status === 401 || res.status === 403) {
      return { windows: [{ name: "今日额度", display: "控制台 Cookie 已失效，请重新粘贴", aside: true }], signIn: "kept", actions: SIGNUP_ACTIONS }
    }
    if (!res.ok) return { error: `Vyce AI ${res.status}`, windows: [], actions: SIGNUP_ACTIONS }
    const out = usageOfDashboard(await res.json())
    if (!out) return { error: "额度字段缺失", windows: [], actions: SIGNUP_ACTIONS }
    return out
  })()
  try { return await Promise.race([work, timeout]) }
  catch (error) { return { error: String(error?.message ?? error), windows: [], actions: SIGNUP_ACTIONS } }
  finally { clearTimeout(timer) }
}
