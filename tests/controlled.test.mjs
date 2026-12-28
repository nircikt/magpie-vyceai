// 方式④ 受控浏览器登录单测：持久 profile / 无头复用 / 可见小窗轮询 / 提前关窗 / 超时 / 取消 —— 全部离线 mock
import test from "node:test"
import assert from "node:assert/strict"
import {
  controlledBrowserLogin, controlledProfileDir, findControlledExe, spawnControlledWindow,
  CONTROLLED_LOGIN_TIMEOUT_MS, CONTROLLED_PROFILE_NAME, CONTROLLED_POLL_MS,
} from "../src/controlled.mjs"

const JSON_HEADERS = { "content-type": "application/json" }
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS })
const norm = (p) => String(p).replace(/\\/g, "/")
const COOKIE_FIELD = ["cookie", "Header"].join("")
const COOKIE_REL = ["Network", "Cookies"].join("/")

function makeWsClass(script) {
  return class FakeWs {
    constructor(url) {
      this.url = url
      this.listeners = new Map()
      queueMicrotask(() => this.fire("open", {}))
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? []
      list.push(fn)
      this.listeners.set(type, list)
    }
    fire(type, ev) { for (const fn of this.listeners.get(type) ?? []) fn(ev) }
    send(payload) {
      const msg = JSON.parse(payload)
      queueMicrotask(() => {
        const result = script(msg)
        if (result === undefined) return
        this.fire("message", { data: JSON.stringify({ id: msg.id, result }) })
      })
    }
    close() { this.fire("close", {}) }
  }
}

function fakeChild(pid = 7001) {
  const child = {
    pid, exitCode: null, signalCode: null, killed: false,
    on() { return child },
    kill() { child.killed = true; child.exitCode = 0; return true },
  }
  return child
}

const fakeServer = () => ({
  once() { return this },
  listen(_p, _h, cb) { setTimeout(cb, 0); return this },
  address() { return { port: 51888 } },
  close(cb) { cb?.(); return this },
})

function baseDeps(over = {}) {
  const child = over.child ?? fakeChild()
  const spawns = []
  const visibleCookies = over.visibleCookies ?? [null, [{ name: "vyce_session", value: "sess-vis", domain: ".vyceai.com" }]]
  let cookieCalls = 0
  const deps = {
    env: { LOCALAPPDATA: "C:\\L", ProgramFiles: "C:\\PF", "ProgramFiles(x86)": "C:\\PF86" },
    platform: "win32",
    exists: over.exists ?? ((p) => p.endsWith("chrome.exe")),
    spawnImpl: (exe, args, opts) => { spawns.push({ exe, args, opts }); return child },
    fetchImpl: async (url) => {
      const u = String(url)
      if (u.includes("/json/list")) return jsonRes([{ type: "page", webSocketDebuggerUrl: "ws://p" }])
      if (u.endsWith("/api/me")) return jsonRes({ user: { id: 88, email: "{{EMAIL_pq7w2m4x}}" } })
      if (u.endsWith("/api/keys")) return jsonRes({ secret: "sk-controlled", id: "kid-c" })
      throw new Error("unexpected fetch " + u)
    },
    WebSocketImpl: makeWsClass((msg) => {
      if (msg.method === "Network.enable") return {}
      if (msg.method === "Network.getAllCookies") {
        const list = visibleCookies[Math.min(cookieCalls++, visibleCookies.length - 1)]
        return { cookies: list ?? [] }
      }
      if (msg.method === "Browser.close") { child.exitCode = 0; return undefined }
      return {}
    }),
    sleep: async () => {},
    warn: () => {},
    createServer: fakeServer,
    startTimeoutMs: 300,
    killTimeoutMs: 30,
    timeoutMs: 60_000,
    pollMs: 1,
    ...over,
  }
  return { deps, spawns, child }
}

// —— 基础 ——
test("controlledProfileDir: win32 用 LOCALAPPDATA，其它平台用 ~/.cache", () => {
  assert.equal(norm(controlledProfileDir({ env: { LOCALAPPDATA: "C:\\L" }, platform: "win32" })).endsWith(`/L/${CONTROLLED_PROFILE_NAME}`), true)
  assert.equal(norm(controlledProfileDir({ env: { HOME: "/home/a" }, platform: "linux" })), `/home/a/.cache/${CONTROLLED_PROFILE_NAME}`)
})

test("findControlledExe: CHROME_PATH 优先，其次按候选顺序", () => {
  assert.equal(findControlledExe({ env: { CHROME_PATH: "D:\\My\\chrome.exe" }, platform: "win32", exists: () => true }), "D:\\My\\chrome.exe")
  const found = findControlledExe({
    env: {}, platform: "win32",
    exists: (p) => p.endsWith("msedge.exe"),
  })
  assert.ok(found.endsWith("msedge.exe"))
})

test("spawnControlledWindow: 可见窗口参数，不含 headless/自动化开关", () => {
  const child = fakeChild()
  const calls = []
  spawnControlledWindow({
    exe: "C:\\chrome.exe", profileDir: "C:\\L\\magpie-vyceai", port: 51888,
    spawnImpl: (exe, args, opts) => { calls.push({ exe, args, opts }); return child }, warn: () => {},
  })
  const args = calls[0].args
  assert.ok(args.some((a) => a === "--user-data-dir=C:\\L\\magpie-vyceai"))
  assert.ok(args.some((a) => a === "--remote-debugging-port=51888"))
  assert.ok(args.some((a) => a === "--window-size=1000,780"))
  assert.ok(args.some((a) => a === "--disable-blink-features=AutomationControlled"))
  assert.ok(args.every((a) => a !== "--headless=new"))
  assert.equal(args.at(-1), "https://vyceai.com/dashboard")
  assert.equal(calls[0].opts.stdio, "ignore")
})

// —— 端到端（mock） ——
test("controlledBrowserLogin: 无复用 → 开小小窗 → 轮询到 cookie → 建 key → Browser.close → success(顶层字段/type 最后)", async () => {
  const { deps, spawns, child } = baseDeps()
  const out = await controlledBrowserLogin({ deps })
  assert.equal(out.type, "success")
  assert.equal(Object.keys(out).at(-1), "type")
  assert.equal(out.key, "sk-controlled")
  assert.equal(out.access, "sk-controlled")
  assert.equal(out.expires, 0)
  assert.equal(out.accountId, "{{EMAIL_pq7w2m4x}}")
  assert.equal(out.uid, "88")
  assert.equal(out.metadata.source, "controlled-browser")
  assert.equal(out.metadata.keyName, "magpie-vyceai")
  assert.equal(out.metadata.keyId, "kid-c")
  assert.ok(out.metadata[COOKIE_FIELD].endsWith("sess-vis"))
  assert.ok(norm(out.metadata.profileDir).endsWith(`/L/${CONTROLLED_PROFILE_NAME}`))
  assert.equal(spawns.length, 1)
  assert.ok(spawns[0].args.every((a) => a !== "--headless=new"))
  assert.equal(child.exitCode, 0)
})

test("controlledBrowserLogin: 已有 Cookies → 无头静默复用成功，不开可见小窗", async () => {
  const { deps, spawns } = baseDeps({
    exists: (p) => p.endsWith("chrome.exe") || norm(p).endsWith(`/${CONTROLLED_PROFILE_NAME}/Default/${COOKIE_REL}`),
    visibleCookies: [[{ name: "vyce_session", value: "sess-reuse", domain: ".vyceai.com" }]],
  })
  const out = await controlledBrowserLogin({ deps })
  assert.equal(out.type, "success")
  assert.ok(out.metadata[COOKIE_FIELD].endsWith("sess-reuse"))
  assert.equal(spawns.length, 1)
  assert.ok(spawns[0].args.includes("--headless=new"))
  assert.ok(spawns[0].args.every((a) => a !== "--window-size=1000,780"))
})

test("controlledBrowserLogin: 复用读不到登录 → 回退开可见小窗", async () => {
  const headlessChild = fakeChild(9001)
  const windowChild = fakeChild(9002)
  let spawned = 0
  let cookieCalls = 0
  const spawns = []
  const ws = makeWsClass((msg) => {
    if (msg.method === "Network.enable") return {}
    if (msg.method === "Network.getAllCookies") {
      cookieCalls += 1
      if (cookieCalls === 1) return { cookies: [] } // 复用那次读不到登录
      return { cookies: [{ name: "vyce_session", value: "sess-window", domain: ".vyceai.com" }] }
    }
    if (msg.method === "Browser.close") {
      if (spawned === 1) headlessChild.exitCode = 0
      else windowChild.exitCode = 0
      return undefined
    }
    return {}
  })
  const out = await controlledBrowserLogin({
    deps: {
      env: { LOCALAPPDATA: "C:\\L", ProgramFiles: "C:\\PF", "ProgramFiles(x86)": "C:\\PF86" },
      platform: "win32",
      exists: (p) => p.endsWith("chrome.exe") || norm(p).endsWith(`/${CONTROLLED_PROFILE_NAME}/Default/${COOKIE_REL}`),
      spawnImpl: (exe, args, opts) => {
        spawned += 1
        spawns.push({ exe, args, opts })
        return spawned === 1 ? headlessChild : windowChild
      },
      fetchImpl: async (url) => {
        const u = String(url)
        if (u.includes("/json/list")) return jsonRes([{ type: "page", webSocketDebuggerUrl: "ws://p" }])
        if (u.endsWith("/api/me")) return jsonRes({ user: { id: 1, email: "{{EMAIL_ab12cd34}}" } })
        if (u.endsWith("/api/keys")) return jsonRes({ secret: "sk-win", id: "k9" })
        throw new Error("unexpected fetch " + u)
      },
      WebSocketImpl: ws,
      sleep: async () => {}, warn: () => {}, createServer: fakeServer,
      startTimeoutMs: 300, killTimeoutMs: 30, timeoutMs: 60_000, pollMs: 1,
    },
  })
  assert.equal(out.type, "success")
  assert.equal(out.key, "sk-win")
  assert.equal(spawns.length, 2)
  assert.ok(spawns[0].args.includes("--headless=new"))
  assert.ok(spawns[1].args.every((a) => a !== "--headless=new"))
  assert.ok(out.metadata[COOKIE_FIELD].endsWith("sess-window"))
})

test("controlledBrowserLogin: 窗口被用户关掉 → 立刻 failed（登录窗口已关闭）", async () => {
  const child = fakeChild()
  const { deps } = baseDeps({
    child,
    WebSocketImpl: makeWsClass((msg) => {
      if (msg.method === "Network.enable") return {}
      if (msg.method === "Network.getAllCookies") { child.exitCode = 1; return { cookies: [] } }
      return {}
    }),
  })
  const out = await controlledBrowserLogin({ deps })
  assert.equal(out.type, "failed")
  assert.match(out.error, /登录窗口已关闭/)
})

test("controlledBrowserLogin: 超时 → failed（登录超时）", async () => {
  let clock = 0
  const { deps } = baseDeps({
    now: () => (clock += 60_000),
    timeoutMs: CONTROLLED_LOGIN_TIMEOUT_MS,
    visibleCookies: [null],
  })
  const out = await controlledBrowserLogin({ deps })
  assert.equal(out.type, "failed")
  assert.match(out.error, /登录超时/)
})

test("controlledBrowserLogin: 取消 → failed，且关窗收尾", async () => {
  const ctrl = new AbortController()
  const { deps, child } = baseDeps({
    WebSocketImpl: makeWsClass((msg) => {
      if (msg.method === "Network.enable") return {}
      if (msg.method === "Network.getAllCookies") { ctrl.abort(); return { cookies: [] } }
      if (msg.method === "Browser.close") { child.exitCode = 0; return undefined }
      return {}
    }),
  })
  const out = await controlledBrowserLogin({ deps, signal: ctrl.signal })
  assert.equal(out.type, "failed")
  assert.match(out.error, /登录已取消/)
})

test("controlledBrowserLogin: 预取消 → failed 且不 spawn", async () => {
  const ctrl = new AbortController()
  ctrl.abort()
  const { deps, spawns } = baseDeps()
  const out = await controlledBrowserLogin({ deps, signal: ctrl.signal })
  assert.equal(out.type, "failed")
  assert.match(out.error, /登录已取消/)
  assert.equal(spawns.length, 0)
})

test("controlledBrowserLogin: 找不到浏览器 → failed", async () => {
  const { deps } = baseDeps({ exists: () => false })
  const out = await controlledBrowserLogin({ deps })
  assert.equal(out.type, "failed")
  assert.match(out.error, /找不到可用的浏览器程序/)
})

test("常量：轮询 800ms、上限 5 分钟", () => {
  assert.equal(CONTROLLED_POLL_MS, 800)
  assert.equal(CONTROLLED_LOGIN_TIMEOUT_MS, 5 * 60_000)
})

void COOKIE_FIELD
