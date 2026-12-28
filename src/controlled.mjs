// 方式④：受控浏览器登录（不动日常浏览器）
// 用插件自己的持久 profile（win32 %LOCALAPPDATA%\magpie-vyceai，其它 ~/.cache/magpie-vyceai）：
//   - 已有 Network\Cookies 就先无头静默读，命中就建 Key（不开窗）；
//   - 没有命中就开一个独立的可见小窗让用户登录一次，轮询 CDP 拿 vyce_session → 建 Key → Browser.close。
// 复用 browser.mjs 的读完逻辑与收尾，绝不碰用户日常浏览器的 profile。
import { spawn as nodeSpawn } from "node:child_process"
import { existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { SITE } from "./provider.mjs"
import { failedOf } from "./auth.mjs"
import { successItem, me, createApiKey, KEY_NAME } from "./console.mjs"
import { pickPort, aliveOf, openCdp, defaultSleep, START_TIMEOUT_MS, KILL_TIMEOUT_MS, stopChild } from "./cdp.mjs"
import { browserSpecs, expandEnv, readProfile, closeInstance, vyceCookieHeader } from "./browser.mjs"

export const CONTROLLED_LOGIN_TIMEOUT_MS = 5 * 60_000
export const CONTROLLED_POLL_MS = 800
export const CONTROLLED_PROFILE_NAME = "magpie-vyceai"

// 持久 profile 目录（跨次复用；浏览器里一旦登录过，之后通常直接静默读取成功）
export function controlledProfileDir({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path.join(env.USERPROFILE || home, "AppData", "Local")
    return path.join(base, CONTROLLED_PROFILE_NAME)
  }
  const base = env.HOME || home
  return path.join(base, ".cache", CONTROLLED_PROFILE_NAME)
}

// 找可用浏览器程序（Chrome → Edge → Brave → Chromium；支持 CHROME_PATH / EDGE_PATH 覆盖）
export function findControlledExe({ env = process.env, platform = process.platform, exists = existsSync } = {}) {
  for (const spec of browserSpecs(platform)) {
    const custom = spec.envExe ? String(env[spec.envExe] ?? "").trim() : ""
    const exes = [custom, ...spec.exe.map((s) => expandEnv(s, env))].filter(Boolean)
    const found = exes.find((p) => exists(p))
    if (found) return found
  }
  return ""
}

// 可见小窗：独立 profile，不加自动化标记
export function spawnControlledWindow({ exe, profileDir, port, spawnImpl = nodeSpawn, warn = () => {}, site = SITE } = {}) {
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    "--remote-allow-origins=*",
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1000,780",
    "--disable-blink-features=AutomationControlled",
    `${site}/dashboard`,
  ]
  try {
    const child = spawnImpl(exe, args, { stdio: "ignore", windowsHide: false, detached: false })
    child?.on?.("error", (error) => warn(`受控浏览器窗口启动失败：${error?.message ?? error}`))
    return child
  } catch (error) {
    warn(`受控浏览器窗口启动失败：${error?.message ?? error}`)
    return null
  }
}

// 轮询一个可见窗口直到拿到 vyce_session 并建 Key；窗口被关/取消/超时立即失败
export async function waitForWindowSession({ cdp, isAlive, signal, deps }) {
  const { fetchImpl, sleep, now = Date.now, pollMs = CONTROLLED_POLL_MS, timeoutMs = CONTROLLED_LOGIN_TIMEOUT_MS, onSession } = deps
  const deadline = now() + timeoutMs
  while (true) {
    if (signal?.aborted) return { state: "aborted" }
    if (isAlive && !isAlive()) return { state: "closed" }
    let cookies
    try { cookies = await cdp.cookies() } catch { return { state: "closed" } }
    const header = vyceCookieHeader(cookies)
    if (header) {
      let user = null
      try { user = (await me(header, { fetchImpl })).user } catch {}
      if (user) {
        try {
          const { secret, id } = await createApiKey(header, KEY_NAME, { fetchImpl })
          return { state: "logged_in", user, header, secret, id }
        } catch (error) {
          return { state: "failed", error: String(error?.message ?? error) }
        }
      }
    }
    if (now() >= deadline) return { state: "timeout" }
    await sleep(pollMs)
  }
}

        // 方式④主入口
        export async function controlledBrowserLogin({ signal, deps = {} } = {}) {
          const {
            env = process.env, platform = process.platform, exists = existsSync, spawnImpl = nodeSpawn,
            fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket, sleep = defaultSleep, warn = () => {},
            createServer, startTimeoutMs = START_TIMEOUT_MS, killTimeoutMs = KILL_TIMEOUT_MS,
            timeoutMs = CONTROLLED_LOGIN_TIMEOUT_MS, pollMs = CONTROLLED_POLL_MS, now = Date.now, profileDir: profileDirIn,
          } = deps
          if (signal?.aborted) return failedOf("登录已取消")
          const profileDir = profileDirIn ?? controlledProfileDir({ env, platform })
          const exe = findControlledExe({ env, platform, exists })
          if (!exe) return failedOf("找不到可用的浏览器程序（Chrome / Edge 等）；请先安装，或设置 CHROME_PATH / EDGE_PATH 后重试")

          // 1) 已有 Cookies：先无头静默复用，成功就完全不开窗
          const cookieFile = path.join(profileDir, "Default", "Network", "Cookies")
          if (exists(cookieFile)) {
            const cand = { exe, userDataRoot: profileDir, profile: "Default" }
            const reused = await readProfile(cand, { spawnImpl, fetchImpl, WebSocketImpl, sleep, warn, createServer, startTimeoutMs, killTimeoutMs }, signal)
            if (reused.secret) {
              return successItem({
                secret: reused.secret, id: reused.id, user: reused.user, cookieHeader: reused.header,
                source: "controlled-browser", extra: { profileDir },
              })
            }
            if (signal?.aborted) return failedOf("登录已取消")
          }

          // 2) 没有可复用登录态：开可见小窗让用户登录一次
          let child = null
          let cdp = null
          try {
            const port = await pickPort({ createServer })
            child = spawnControlledWindow({ exe, profileDir, port, spawnImpl, warn })
            if (!child?.pid) return failedOf("受控浏览器窗口启动失败")
            const isAlive = aliveOf(child)
            const opened = await openCdp({ port, WebSocketImpl, fetchImpl, sleep, isAlive, timeoutMs: startTimeoutMs })
            if (!opened) return failedOf("受控浏览器窗口没有就绪，请重试")
            cdp = opened.cdp
            await cdp.call("Network.enable")
            const result = await waitForWindowSession({ cdp, isAlive, signal, deps: { fetchImpl, sleep, now, pollMs, timeoutMs } })
            if (result.state === "aborted") return failedOf("登录已取消")
            if (result.state === "closed") return failedOf("登录窗口已关闭")
            if (result.state === "timeout") return failedOf("登录超时：请在小窗口里完成 vyceai 登录后再试")
            if (result.state === "failed") return failedOf(result.error)
            return successItem({
              secret: result.secret, id: result.id, user: result.user, cookieHeader: result.header,
              source: "controlled-browser", extra: { profileDir },
            })
          } catch (error) {
            return failedOf(error)
          } finally {
            await closeInstance({ cdp, child, spawnImpl, sleep, warn, killTimeoutMs })
          }
        }
