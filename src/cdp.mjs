// CDP / 本地调试端口 与 子进程收尾 —— 全部可注入依赖，便于单测（绝不按进程名杀）
import { spawn as nodeSpawn } from "node:child_process"
import net from "node:net"

export const START_TIMEOUT_MS = 40_000
export const CDP_TIMEOUT_MS = 15_000
export const KILL_TIMEOUT_MS = 5_000
export const POLL_MS = 1_000

export const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function pickPort({ createServer = net.createServer } = {}) {
  return new Promise((resolve, reject) => {
    let server
    try { server = createServer() } catch (error) { reject(error); return }
    const fail = (error) => reject(new Error(`找不到可用端口：${error?.message ?? error}`))
    server.once("error", fail)
    server.listen(0, "127.0.0.1", () => {
      const port = server.address()?.port
      server.close(() => (port ? resolve(port) : reject(new Error("找不到可用端口"))))
    })
  })
}

export function aliveOf(child) {
  return () => {
    try { return !!child && child.exitCode === null && child.signalCode === null } catch { return false }
  }
}

export async function waitForEndpoint(port, { fetchImpl = globalThis.fetch, timeoutMs = START_TIMEOUT_MS, pollMs = 250, sleep = defaultSleep, isAlive } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (isAlive && !isAlive()) return null
    try {
      const res = await fetchImpl(`http://127.0.0.1:${port}/json/list`, { headers: { accept: "application/json" } })
      if (res?.ok) {
        const list = await res.json()
        const page = (Array.isArray(list) ? list : []).find((t) => t?.type === "page" && t?.webSocketDebuggerUrl)
        if (page) return page
      }
    } catch {}
    await sleep(pollMs)
  }
  return null
}

function dataOf(ev) {
  const data = ev?.data
  if (typeof data === "string") return data
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8")
  if (typeof data?.text === "function") return data.text()
  return String(data ?? "")
}

export function createCdp({ ws, timeoutMs = CDP_TIMEOUT_MS } = {}) {
  let seq = 0
  const pending = new Map()
  const rejectAll = (message) => {
    for (const [, entry] of pending) { clearTimeout(entry.timer); entry.reject(new Error(message)) }
    pending.clear()
  }
  ws.addEventListener?.("message", (ev) => {
    let msg
    try { msg = JSON.parse(dataOf(ev)) } catch { return }
    const entry = msg?.id ? pending.get(msg.id) : null
    if (!entry) return
    pending.delete(msg.id)
    clearTimeout(entry.timer)
    if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP 调用失败"))
    else entry.resolve(msg.result)
  })
  ws.addEventListener?.("close", () => rejectAll("CDP 连接已关闭"))
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP ${method} 超时`)) }, timeoutMs)
    pending.set(id, { resolve, reject, timer })
    try { ws.send(JSON.stringify({ id, method, params })) }
    catch (error) { pending.delete(id); clearTimeout(timer); reject(error) }
  })
  return {
    call,
    async evaluate(expression) {
      const out = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
      if (out?.exceptionDetails) throw new Error(out.exceptionDetails.text ?? "页面脚本执行异常")
      return out?.result?.value
    },
    async cookies() {
      const out = await call("Network.getAllCookies")
      return Array.isArray(out?.cookies) ? out.cookies : []
    },
    close() { rejectAll("CDP 已关闭"); try { ws.close() } catch {} },
  }
}

export async function openCdp({ port, WebSocketImpl = globalThis.WebSocket, fetchImpl = globalThis.fetch, timeoutMs = START_TIMEOUT_MS, sleep = defaultSleep, isAlive } = {}) {
  const page = await waitForEndpoint(port, { fetchImpl, timeoutMs, sleep, isAlive })
  if (!page) return null
  if (typeof WebSocketImpl !== "function") throw new Error("当前运行时没有 WebSocket，无法连接浏览器调试端口")
  const ws = new WebSocketImpl(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => { if (!settled) { settled = true; reject(new Error("连接浏览器调试端口超时")) } }, CDP_TIMEOUT_MS)
    ws.addEventListener("open", () => { if (!settled) { settled = true; clearTimeout(timer); resolve() } })
    ws.addEventListener("error", () => { if (!settled) { settled = true; clearTimeout(timer); reject(new Error("连接浏览器调试端口失败")) } })
  })
  return { ws, page, cdp: createCdp({ ws }) }
}

// 兜底收尾：只结束自己 spawn 的进程；先 kill，未退出再按 PID 杀树
export async function stopChild({ child, spawnImpl = nodeSpawn, platform = process.platform, sleep = defaultSleep, warn = () => {}, killTimeoutMs = KILL_TIMEOUT_MS } = {}) {
  if (!child) return true
  const exited = () => { try { return child.exitCode !== null || child.signalCode !== null } catch { return true } }
  if (!exited()) {
    try { child.kill() } catch (error) { warn(`结束浏览器进程失败：${error?.message ?? error}`) }
  }
  const deadline = Date.now() + killTimeoutMs
  while (!exited() && Date.now() < deadline) await sleep(100)
  if (exited()) return true
  if (platform === "win32" && child.pid) {
    try {
      const killer = spawnImpl("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
      killer?.on?.("error", (error) => warn(`taskkill 失败：${error?.message ?? error}`))
    } catch (error) { warn(`taskkill 失败：${error?.message ?? error}`) }
    const tree = Date.now() + killTimeoutMs
    while (!exited() && Date.now() < tree) await sleep(100)
  }
  if (!exited()) warn("浏览器进程没有在限时内退出")
  return exited()
}
