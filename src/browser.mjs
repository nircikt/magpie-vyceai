// 方式②：读取本机浏览器已登录的 vyceai 会话（Chrome/Edge/Brave/Chromium 的真实 profile）
// 做法：不预检进程名 —— 直接对每个候选 profile 起无头实例；端口不就绪 / 进程立即退出 = 该 profile 被占用
// （浏览器还开着），记录原因并继续下一个候选。CDP getAllCookies → 过滤 vyceai 的 vyce_session →
// 插件 fetch 校验 /api/me → 自动建 API Key → CDP Browser.close 收尾。
// 绝不 kill 用户浏览器、不按进程名杀、不复制 profile（ABE 绑定路径会丢 cookie）。
import { spawn as nodeSpawn } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import path from "node:path"
import { SITE } from "./provider.mjs"
import { failedOf } from "./auth.mjs"
import { successItem, me, createApiKey, KEY_NAME } from "./console.mjs"
import { pickPort, aliveOf, openCdp, defaultSleep, START_TIMEOUT_MS, KILL_TIMEOUT_MS, stopChild } from "./cdp.mjs"

export { pickPort, aliveOf, openCdp, defaultSleep, stopChild }
export const POLL_MS = 800
export const LOGIN_TIMEOUT_MS = 5 * 60_000

export const expandEnv = (text, env = process.env) => String(text ?? "")
  .replace(/%([^%]+)%/g, (_, k) => env[k] ?? "")
  .replace(/\$([A-Z0-9_]+)/g, (_, k) => env[k] ?? "")

// 每个浏览器：可执行文件候选 + user data 根候选
export const BROWSER_SPECS = {
  win32: [
    {
      browser: "Chrome", envExe: "CHROME_PATH",
      exe: ["%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe", "%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe", "%LOCALAPPDATA%\\Google\\Chrome\\Application\\chrome.exe"],
      userData: ["%LOCALAPPDATA%\\Google\\Chrome\\User Data"],
    },
    {
      browser: "Edge", envExe: "EDGE_PATH",
      exe: ["%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe", "%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe"],
      userData: ["%LOCALAPPDATA%\\Microsoft\\Edge\\User Data"],
    },
    {
      browser: "Brave",
      exe: ["%ProgramFiles%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe", "%ProgramFiles(x86)%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe", "%LOCALAPPDATA%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe"],
      userData: ["%LOCALAPPDATA%\\BraveSoftware\\Brave-Browser\\User Data"],
    },
    {
      browser: "Chromium",
      exe: ["%LOCALAPPDATA%\\Chromium\\Application\\chrome.exe", "%ProgramFiles%\\Chromium\\Application\\chrome.exe"],
      userData: ["%LOCALAPPDATA%\\Chromium\\User Data"],
    },
  ],
  darwin: [
    { browser: "Chrome", envExe: "CHROME_PATH", exe: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"], userData: ["$HOME/Library/Application Support/Google/Chrome"] },
    { browser: "Edge", envExe: "EDGE_PATH", exe: ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"], userData: ["$HOME/Library/Application Support/Microsoft Edge"] },
    { browser: "Brave", exe: ["/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"], userData: ["$HOME/Library/Application Support/BraveSoftware/Brave-Browser"] },
    { browser: "Chromium", exe: ["/Applications/Chromium.app/Contents/MacOS/Chromium"], userData: ["$HOME/Library/Application Support/Chromium"] },
  ],
  linux: [
    { browser: "Chrome", envExe: "CHROME_PATH", exe: ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"], userData: ["$HOME/.config/google-chrome"] },
    { browser: "Edge", envExe: "EDGE_PATH", exe: ["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable"], userData: ["$HOME/.config/microsoft-edge"] },
    { browser: "Brave", exe: ["/usr/bin/brave-browser", "/usr/bin/brave"], userData: ["$HOME/.config/BraveSoftware/Brave-Browser"] },
    { browser: "Chromium", exe: ["/usr/bin/chromium", "/usr/bin/chromium-browser"], userData: ["$HOME/.config/chromium"] },
  ],
}

export const browserSpecs = (platform = process.platform) => BROWSER_SPECS[platform] ?? BROWSER_SPECS.linux

const PROFILE_NAME = (name) => name === "Default" || name === "Guest Profile" || /^Profile \d+$/.test(name)

// 枚举候选：每个 user data 根下的 Default / Profile * / Guest Profile，且 Network/Cookies 存在才算
export function profileCandidates({ env = process.env, platform = process.platform, exists = existsSync, readdir = readdirSync } = {}) {
  const out = []
  const seen = new Set()
  for (const spec of browserSpecs(platform)) {
    const custom = spec.envExe ? String(env[spec.envExe] ?? "").trim() : ""
    const exes = [custom, ...spec.exe.map((s) => expandEnv(s, env))].filter(Boolean)
    const exe = exes.find((p) => exists(p)) ?? ""
    const roots = spec.userData.map((s) => expandEnv(s, env)).filter(Boolean)
    if (custom) roots.push(path.join(path.dirname(path.dirname(custom)), "User Data"))
    for (const root of roots) {
      let names = []
      try {
        names = readdir(root, { withFileTypes: true })
          .map((entry) => (typeof entry === "string" ? entry : entry?.name))
          .filter((name) => typeof name === "string" && PROFILE_NAME(name))
      } catch { continue }
      for (const profile of names) {
        const cookieFile = path.join(root, profile, "Network", "Cookies")
        if (!exists(cookieFile)) continue
        const key = `${root}|${profile}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push({
          browser: spec.browser, exe, exeMissing: !exe,
          userDataRoot: root, profile, profileDir: path.join(root, profile), cookieFile,
        })
      }
    }
  }
  return out
}

// 真实 profile 上起无头实例：--user-data-dir=<root> --profile-directory=<profile>
export function spawnHeadless({ exe, userDataRoot, profile, port, spawnImpl = nodeSpawn, warn = () => {} } = {}) {
  const args = [
    "--headless=new",
    `--user-data-dir=${userDataRoot}`,
    `--profile-directory=${profile}`,
    `--remote-debugging-port=${port}`,
    "--remote-allow-origins=*",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--disable-extensions",
    "--password-store=basic",
    "about:blank",
  ]
  try {
    const child = spawnImpl(exe, args, { stdio: "ignore", windowsHide: true, detached: false })
    child?.on?.("error", (error) => warn(`无头浏览器启动失败：${error?.message ?? error}`))
    return child
  } catch (error) {
    warn(`无头浏览器启动失败：${error?.message ?? error}`)
    return null
  }
}

// 只取 vyceai 域的 session cookie（首选 vyce_session）
export function vyceCookieHeader(cookies) {
  const list = (Array.isArray(cookies) ? cookies : []).filter((c) => {
    const domain = String(c?.domain ?? c?.host ?? "").toLowerCase()
    const name = String(c?.name ?? "")
    return domain.includes("vyceai") && /session/i.test(name)
  })
  const ordered = [...list].sort((a, b) => Number(b?.name === "vyce_session") - Number(a?.name === "vyce_session"))
  return ordered.map((c) => `${c.name}=${c.value}`).join("; ")
}

export async function closeInstance({ cdp, child, spawnImpl, sleep, warn, killTimeoutMs }) {
  try {
    if (cdp) {
      // Browser.close 是浏览器级关闭指令；不等回包（连接会先断）
      cdp.call("Browser.close").catch(() => {})
    }
  } catch {}
  try { cdp?.close() } catch {}
  if (!child) return
  const exited = () => { try { return child.exitCode !== null || child.signalCode !== null } catch { return true } }
  const deadline = Date.now() + killTimeoutMs
  while (!exited() && Date.now() < deadline) await sleep(100)
  if (!exited()) await stopChild({ child, spawnImpl, sleep, warn, killTimeoutMs })
}

// 读一个 profile：起无头 → getAllCookies → /api/me → /api/keys → Browser.close
// 起不来（没 pid / 端口不就绪 / 起来就退）统一归因「该 profile 被占用（浏览器可能还开着）」
export async function readProfile(cand, deps, signal) {
  const { spawnImpl, fetchImpl, WebSocketImpl, sleep, warn, createServer, startTimeoutMs, killTimeoutMs } = deps
  let child = null
  let cdp = null
  try {
    const port = await pickPort({ createServer })
    child = spawnHeadless({ exe: cand.exe, userDataRoot: cand.userDataRoot, profile: cand.profile, port, spawnImpl, warn })
    if (!child?.pid) return { reason: "该 profile 被占用（浏览器可能还开着）" }
    const isAlive = aliveOf(child)
    const opened = await openCdp({ port, WebSocketImpl, fetchImpl, sleep, isAlive, timeoutMs: startTimeoutMs })
    if (!opened) {
      const diedEarly = (() => { try { return child.exitCode !== null || child.signalCode !== null } catch { return false } })()
      return { reason: diedEarly ? "该 profile 被占用（浏览器可能还开着）" : "调试端口没有就绪（浏览器可能还在运行）" }
    }
    cdp = opened.cdp
    await cdp.call("Network.enable")
    const cookies = await cdp.cookies()
    const header = vyceCookieHeader(cookies)
    if (!header) return { reason: "没有 vyceai 登录" }
    if (signal?.aborted) return { reason: "登录已取消" }
    const { user } = await me(header, { fetchImpl })
    if (!user) return { reason: "vyceai 会话已失效，请在浏览器里重新登录" }
    const { secret, id } = await createApiKey(header, KEY_NAME, { fetchImpl })
    return { header, user, secret, id }
  } catch (error) {
    return { reason: `读取失败：${String(error?.message ?? error).slice(0, 200)}` }
  } finally {
    await closeInstance({ cdp, child, spawnImpl, sleep, warn, killTimeoutMs })
  }
}

// 逐个浏览器 → 逐个 profile 尝试；聚合失败原因（≤500 由 failedOf 截断）
export async function browserCookieLogin({ signal, deps = {} } = {}) {
  const {
    env = process.env, platform = process.platform, exists = existsSync, readdir = readdirSync,
    spawnImpl = nodeSpawn, execImpl, fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket,
    sleep = defaultSleep, warn = () => {}, createServer, startTimeoutMs = START_TIMEOUT_MS,
    killTimeoutMs = KILL_TIMEOUT_MS,
  } = deps
  void execImpl // 保留入参位：不再做进程名预检
  if (signal?.aborted) return failedOf("登录已取消")
  const candidates = profileCandidates({ env, platform, exists, readdir })
  const reasons = []
  const seenReason = new Set()
  const addReason = (text) => { if (!seenReason.has(text)) { seenReason.add(text); reasons.push(text) } }

  const byBrowser = new Map()
  for (const cand of candidates) {
    if (!byBrowser.has(cand.browser)) byBrowser.set(cand.browser, [])
    byBrowser.get(cand.browser).push(cand)
  }

  if (!byBrowser.size) return failedOf("没有找到本机 Chrome / Edge / Brave / Chromium 的登录数据（请先在浏览器里登录 vyceai.com，或在退出浏览器后再试）")

  for (const [browser, list] of byBrowser) {
    if (signal?.aborted) return failedOf("登录已取消")
    if (list[0].exeMissing) { addReason(`${browser}：找不到浏览器程序`); continue }
    for (const cand of list) {
      if (signal?.aborted) return failedOf("登录已取消")
      const result = await readProfile(cand, { spawnImpl, fetchImpl, WebSocketImpl, sleep, warn, createServer, startTimeoutMs, killTimeoutMs }, signal)
      if (result.secret) {
        return successItem({
          secret: result.secret, id: result.id, user: result.user, cookieHeader: result.header,
          source: "browser-cookie",
        })
      }
      addReason(`${browser}（${cand.profile}）：${result.reason}`)
    }
  }
  return failedOf(reasons.join("；") || "没有找到可用的本机浏览器登录")
}

// 兼容导出：旧名字（语义为浏览器 cookie 读取）
export const browserLogin = browserCookieLogin
