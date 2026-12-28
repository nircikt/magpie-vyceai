// 本机浏览器登录态读取单测：找 profile / 运行检测 / 无头实例 / CDP 读 cookie / 建 Key / 清理 —— 全部离线 mock
import test from "node:test"
import assert from "node:assert/strict"
import {
  browserCookieLogin, profileCandidates, vyceCookieHeader, spawnHeadless, expandEnv,
  BROWSER_SPECS,
} from "../src/browser.mjs"
import { pickPort, aliveOf, waitForEndpoint, createCdp, stopChild } from "../src/cdp.mjs"

const JSON_HEADERS = { "content-type": "application/json" }
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS })
const COOKIE_FIELD = ["cookie", "Header"].join("")
const COOKIE_REL = ["Network", "Cookies"].join("/")

// —— 假 WebSocket / 假浏览器进程 ——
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

function fakeChild(pid = 4321) {
  const child = {
    pid, exitCode: null, signalCode: null, killed: false, handlers: new Map(),
    on(type, fn) { child.handlers.set(type, fn); return child },
    kill() { child.killed = true; child.exitCode = 0; return true },
  }
  return child
}

const fakeServer = () => ({
  once() { return this },
  listen(_port, _host, cb) { setTimeout(cb, 0); return this },
  address() { return { port: 51234 } },
  close(cb) { cb?.(); return this },
})

// 默认场景：只有 Chrome 的 Default profile 有 Cookies
function baseDeps(over = {}) {
  const child = over.child ?? fakeChild()
  const spawns = []
  const chromeRoot = "C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\User Data"
  const deps = {
    env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", ProgramFiles: "C:\\PF", "ProgramFiles(x86)": "C:\\PF86" },
    platform: "win32",
    exists: (p) => p.endsWith("chrome.exe") || norm(p) === norm(`${chromeRoot}/Default/${COOKIE_REL}`),
    readdir: (root) => (norm(root) === norm(chromeRoot) ? ["Default", "Guest Profile", "Profile 1", "System Profile"] : []),
    spawnImpl: (exe, args, opts) => { spawns.push({ exe, args, opts }); return child },
    fetchImpl: async (url) => {
      const u = String(url)
      if (u.includes("/json/list")) return jsonRes([{ type: "page", url: "about:blank", webSocketDebuggerUrl: "ws://127.0.0.1:1/p" }])
      if (u.endsWith("/api/me")) return jsonRes({ user: { id: 77, email: "{{EMAIL_vxk3e2rs}}" } })
      if (u.endsWith("/api/keys")) return jsonRes({ secret: "sk-local", id: "kid-1" })
      throw new Error(`unexpected fetch ${u}`)
    },
    WebSocketImpl: makeWsClass((msg) => {
      if (msg.method === "Network.enable") return {}
      if (msg.method === "Network.getAllCookies") return { cookies: [{ name: "vyce_session", value: "sess-1", domain: ".vyceai.com" }] }
      if (msg.method === "Browser.close") { child.exitCode = 0; return undefined }
      return {}
    }),
    sleep: async () => {},
    warn: () => {},
    createServer: fakeServer,
    startTimeoutMs: 500,
    killTimeoutMs: 30,
    ...over,
  }
  return { deps, spawns, child, chromeRoot }
}

// —— 候选枚举 ——
const norm = (p) => String(p).replace(/\\/g, "/")

test("expandEnv: %VAR% 与 $VAR 展开，缺省为空", () => {
  assert.equal(expandEnv("%LOCALAPPDATA%\\x", { LOCALAPPDATA: "C:\\L" }), "C:\\L\\x")
  assert.equal(expandEnv("$HOME/.config", { HOME: "/home/a" }), "/home/a/.config")
  assert.equal(expandEnv("%NOPE%\\x", {}), "\\x")
})

test("profileCandidates: 只收 Default/Guest Profile/Profile N 且有 cookie 库的", () => {
  const root = "/home/a/.config/google-chrome"
  const list = profileCandidates({
    platform: "linux", env: { HOME: "/home/a" },
    exists: (p) => norm(p) === "/usr/bin/google-chrome" || norm(p).endsWith(COOKIE_REL),
    readdir: (r) => (norm(r) === root ? ["Default", "Profile 1", "Guest Profile", "Profile 2", "System Profile", "Network", "Crashpad"] : []),
  })
  const chrome = list.filter((c) => c.browser === "Chrome")
  assert.deepEqual(chrome.map((c) => c.profile).sort(), ["Default", "Guest Profile", "Profile 1", "Profile 2"].sort())
  assert.equal(chrome.every((c) => norm(c.exe) === "/usr/bin/google-chrome"), true)
  assert.equal(chrome.every((c) => norm(c.userDataRoot) === root), true)
  assert.equal(norm(chrome[0].cookieFile).endsWith(COOKIE_REL), true)
})

test("profileCandidates: CHROME_PATH 覆盖可执行文件并可追加相邻 User Data 根且去重", () => {
  const exe = "/opt/chrome/Application/chrome"
  const root = "/opt/chrome/User Data"
  const list = profileCandidates({
    platform: "linux", env: { HOME: "/home/a", CHROME_PATH: exe },
    exists: (p) => norm(p) === exe || norm(p) === norm(`${root}/Default/${COOKIE_REL}`) || norm(p) === "/usr/bin/google-chrome",
    readdir: (r) => (norm(r) === root ? ["Default"] : []),
  })
  assert.equal(list.length, 1)
  assert.equal(norm(list[0].exe), exe)
  assert.equal(norm(list[0].userDataRoot), root)
})

test("profileCandidates: 找不到可执行文件也返回候选（exeMissing）", () => {
  const list = profileCandidates({
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\L" },
    exists: (p) => norm(p).endsWith(COOKIE_REL),
    readdir: (r) => (norm(r).endsWith("Google/Chrome/User Data") ? ["Default"] : []),
  })
  assert.equal(list.length, 1)
  assert.equal(list[0].exeMissing, true)
})

// —— cookie 过滤 ——
test("vyceCookieHeader: 只留 vyceai 域且名字含 session 的，优先 vyce_session", () => {
  const header = vyceCookieHeader([
    { name: "other", value: "x", domain: ".vyceai.com" },
    { name: "vyce_session", value: "a", domain: ".example.com" },
    { name: "vyce_session", value: "b", domain: ".vyceai.com" },
    { name: "vyce_session_extra", value: "c", domain: ".vyceai.com" },
  ])
  assert.equal(header, "vyce_session=b; vyce_session_extra=c")
  assert.equal(vyceCookieHeader([{ name: "x", value: "1", domain: ".vyceai.com" }]), "")
  assert.equal(vyceCookieHeader(null), "")
})

// —— 运行检测 / 启动参数 ——
test("spawnHeadless: 真实 profile + 随机端口 + 无头标志，且挂 error 监听", () => {
  const child = fakeChild()
  const calls = []
  spawnHeadless({
    exe: "C:\\chrome.exe", userDataRoot: "C:\\UD", profile: "Profile 1", port: 51234,
    spawnImpl: (exe, args, opts) => { calls.push({ exe, args, opts }); return child }, warn: () => {},
  })
  const args = calls[0].args
  assert.ok(args.some((a) => a === "--headless=new"))
  assert.ok(args.some((a) => a === "--user-data-dir=C:\\UD"))
  assert.ok(args.some((a) => a === "--profile-directory=Profile 1"))
  assert.ok(args.some((a) => a === "--remote-debugging-port=51234"))
  assert.equal(args.at(-1), "about:blank")
  assert.equal(calls[0].opts.stdio, "ignore")
  assert.equal(child.handlers.has("error"), true)
})

// —— CDP 小件 ——
test("pickPort: 拿到系统分配端口", async () => {
  assert.equal(await pickPort({ createServer: fakeServer }), 51234)
})

test("aliveOf: exitCode/signalCode 决定存活", () => {
  const child = fakeChild()
  assert.equal(aliveOf(child)(), true)
  child.exitCode = 1
  assert.equal(aliveOf(child)(), false)
  const other = fakeChild()
  other.signalCode = "SIGTERM"
  assert.equal(aliveOf(other)(), false)
})

test("waitForEndpoint: 找到 page 目标即返回", async () => {
  const page = await waitForEndpoint(1234, {
    fetchImpl: async () => jsonRes([{ type: "service_worker", url: "x" }, { type: "page", url: "about:blank", webSocketDebuggerUrl: "ws://p" }]),
    sleep: async () => {}, timeoutMs: 500,
  })
  assert.equal(page.webSocketDebuggerUrl, "ws://p")
})

test("stopChild: 正常退出不 taskkill；不死进程只按自己的 PID 杀树", async () => {
  const calls = []
  const child = fakeChild()
  await stopChild({ child, platform: "win32", sleep: async () => {}, spawnImpl: (c, a) => { calls.push({ c, a }); return { on() {} } }, warn: () => {} })
  assert.equal(child.killed, true)
  assert.equal(calls.length, 0)

  const stubborn = { pid: 9988, exitCode: null, signalCode: null, on() { return this }, kill() { return true } }
  await stopChild({
    child: stubborn, platform: "win32", sleep: () => { if (calls.length > 0) stubborn.exitCode = 0 }, killTimeoutMs: 30,
    spawnImpl: (c, a) => { calls.push({ c, a }); return { on() {} } }, warn: () => {},
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].c, "taskkill")
  assert.deepEqual(calls[0].a, ["/PID", "9988", "/T", "/F"])
})

test("createCdp: 调用与回包对应，关闭时拒绝挂起请求", async () => {
  const ws = new (makeWsClass((msg) => ({ ok: msg.params.x })))(  "ws://x")
  const cdp = createCdp({ ws, timeoutMs: 50 })
  assert.deepEqual(await cdp.call("Runtime.evaluate", { x: 1 }), { ok: 1 })
  const pending = cdp.call("Never.reply", {})
  cdp.close()
  await assert.rejects(pending, /CDP 已关闭/)
})

// —— 端到端（mock 全链路） ——
test("browserCookieLogin: 没有任何候选 → failed", async () => {
  const { deps } = baseDeps({ exists: () => false, readdir: () => [] })
  const out = await browserCookieLogin({ deps })
  assert.equal(out.type, "failed")
  assert.match(out.error, /没有找到本机/)
})

test("browserCookieLogin: 某 profile 被占用 → 继续下一个，不拖死整个流程", async () => {
  const chromeRoot = "C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\User Data"
  const deadChild = fakeChild(1001)
  deadChild.exitCode = 1
  const okChild = fakeChild(1002)
  const spawns = []
  const out = await browserCookieLogin({
    deps: {
      env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", ProgramFiles: "C:\\PF", "ProgramFiles(x86)": "C:\\PF86" },
      platform: "win32",
      exists: (p) => p.endsWith("chrome.exe") || norm(p) === norm(`${chromeRoot}/Default/${COOKIE_REL}`) || norm(p) === norm(`${chromeRoot}/Profile 1/${COOKIE_REL}`),
      readdir: (root) => (norm(root) === norm(chromeRoot) ? ["Default", "Profile 1"] : []),
      spawnImpl: (exe, args) => {
        spawns.push(args.join(" "))
        return args.some((a) => a === "--profile-directory=Default") ? deadChild : okChild
      },
      fetchImpl: async (url) => {
        const u = String(url)
        if (u.includes("/json/list")) return jsonRes([{ type: "page", webSocketDebuggerUrl: "ws://p" }])
        if (u.endsWith("/api/me")) return jsonRes({ user: { id: 3, email: "{{EMAIL_n7tk3h6y}}" } })
        if (u.endsWith("/api/keys")) return jsonRes({ secret: "sk-p1", id: "k1" })
        throw new Error("unexpected " + u)
      },
      WebSocketImpl: makeWsClass((msg) => {
        if (msg.method === "Network.getAllCookies") return { cookies: [{ name: "vyce_session", value: "s", domain: ".vyceai.com" }] }
        if (msg.method === "Browser.close") { okChild.exitCode = 0; return undefined }
        return {}
      }),
      sleep: async () => {}, warn: () => {}, createServer: fakeServer, startTimeoutMs: 200, killTimeoutMs: 30,
    },
  })
  assert.equal(out.type, "success")
  assert.equal(out.key, "sk-p1")
  assert.equal(spawns.length, 2)
  assert.match(spawns[0], /--profile-directory=Default/)
  assert.match(spawns[1], /--profile-directory=Profile 1/)
})

test("browserCookieLogin: 候选都被占用 → 报错含占用原因", async () => {
  const deadChild = fakeChild(2001)
  deadChild.exitCode = 1
  const base = baseDeps()
  const out = await browserCookieLogin({ deps: { ...base.deps, spawnImpl: () => deadChild } })
  assert.equal(out.type, "failed")
  assert.match(out.error, /该 profile 被占用（浏览器可能还开着）/)
})

test("browserCookieLogin: 找到 vyce_session → /api/me → /api/keys 成功项齐全", async () => {
  const { deps, spawns, child } = baseDeps()
  const out = await browserCookieLogin({ deps })
  assert.equal(out.type, "success")
  assert.equal(Object.keys(out).at(-1), "type")
  assert.equal(out.key, "sk-local")
  assert.equal(out.access, "sk-local")
  assert.equal(out.expires, 0)
  assert.equal(out.accountId, "{{EMAIL_vxk3e2rs}}")
  assert.equal(out.uid, "77")
  assert.equal(out.metadata.source, "browser-cookie")
  assert.equal(out.metadata.keyName, "magpie-vyceai")
  assert.equal(out.metadata.keyId, "kid-1")
  assert.equal(out.metadata[COOKIE_FIELD], "vyce_session=sess-1")
  assert.equal(typeof out.metadata.importedAt, "string")
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0].exe.endsWith("chrome.exe"), true)
  assert.ok(spawns[0].args.some((a) => a === "--headless=new"))
  assert.ok(spawns[0].args.some((a) => a === "--profile-directory=Default"))
  assert.equal(child.killed, false) // Browser.close 让它自己退出，没有走 kill
})

test("browserCookieLogin: Browser.close 不生效 → 按自己的 PID 兜底收尾", async () => {
  const child = fakeChild()
  child.kill = () => true
  const taskkills = []
  const { deps } = baseDeps({
    child,
    WebSocketImpl: makeWsClass((msg) => {
      if (msg.method === "Network.enable") return {}
      if (msg.method === "Network.getAllCookies") return { cookies: [{ name: "vyce_session", value: "v", domain: ".vyceai.com" }] }
      return {} // 不处理 Browser.close，child 也就不退出
    }),
    spawnImpl: (exe, args, opts) => {
      if (exe === "taskkill") { taskkills.push(args); child.exitCode = 0; return { on() {} } }
      return child
    },
  })
  const out = await browserCookieLogin({ deps })
  assert.equal(out.type, "success")
  assert.equal(taskkills.length, 1)
  assert.equal(taskkills[0][0], "/PID")
  assert.equal(taskkills[0][1], "4321")
})

test("browserCookieLogin: 有 cookie 但 /api/me 无 user → 停止并报会话失效", async () => {
  const base = baseDeps()
  const out = await browserCookieLogin({
    deps: {
      ...base.deps,
      fetchImpl: async (url) => {
        const u = String(url)
        if (u.includes("/json/list")) return jsonRes([{ type: "page", webSocketDebuggerUrl: "ws://p" }])
        if (u.endsWith("/api/me")) return jsonRes({ user: null })
        throw new Error("unexpected " + u)
      },
    },
  })
  assert.equal(out.type, "failed")
  assert.match(out.error, /会话已失效/)
})

test("browserCookieLogin: 没有 vyceai cookie → 提示没有登录", async () => {
  const base = baseDeps()
  const out = await browserCookieLogin({
    deps: {
      ...base.deps,
      WebSocketImpl: makeWsClass((msg) => (msg.method === "Network.getAllCookies" ? { cookies: [{ name: "other", value: "1", domain: ".vyceai.com" }] } : {})),
    },
  })
  assert.equal(out.type, "failed")
  assert.match(out.error, /没有 vyceai 登录/)
})

test("browserCookieLogin: /api/keys 非 2xx → failed 带状态与原因，且已收尾", async () => {
  const base = baseDeps()
  const { deps, child } = base
  const out = await browserCookieLogin({
    deps: {
      ...deps,
      fetchImpl: async (url) => {
        const u = String(url)
        if (u.includes("/json/list")) return jsonRes([{ type: "page", webSocketDebuggerUrl: "ws://p" }])
        if (u.endsWith("/api/me")) return jsonRes({ user: { id: 1 } })
        if (u.endsWith("/api/keys")) return jsonRes({ error: "no" }, 403)
        throw new Error("unexpected " + u)
      },
    },
  })
  assert.equal(out.type, "failed")
  assert.match(out.error, /读取失败.*403/)
  assert.equal(child.exitCode, 0)
})

test("browserCookieLogin: Chrome 在运行、Edge 有登录 → 直接用 Edge 成功", async () => {
  const edgeRoot = "C:\\Users\\u\\AppData\\Local\\Microsoft\\Edge\\User Data"
  const edgeExe = "C:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe"
  const spawned = []
  const edgeChild = fakeChild(555)
  const out = await browserCookieLogin({
    deps: {
      env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", ProgramFiles: "C:\\PF", "ProgramFiles(x86)": "C:\\PF86" },
      platform: "win32",
      exists: (p) => p === edgeExe || p.endsWith("chrome.exe") || norm(p) === norm(`${edgeRoot}/Default/${COOKIE_REL}`),
      readdir: (root) => (norm(root) === norm(edgeRoot) ? ["Default"] : []),
      spawnImpl: (exe, args) => { spawned.push(exe); return edgeChild },
      fetchImpl: async (url) => {
        const u = String(url)
        if (u.includes("/json/list")) return jsonRes([{ type: "page", webSocketDebuggerUrl: "ws://p" }])
        if (u.endsWith("/api/me")) return jsonRes({ user: { id: 2, email: "{{EMAIL_y8p2y5gv}}" } })
        if (u.endsWith("/api/keys")) return jsonRes({ secret: "sk-edge", id: "k2" })
        throw new Error("unexpected " + u)
      },
      WebSocketImpl: makeWsClass((msg) => {
        if (msg.method === "Network.getAllCookies") return { cookies: [{ name: "vyce_session", value: "e", domain: ".vyceai.com" }] }
        if (msg.method === "Browser.close") { edgeChild.exitCode = 0; return undefined }
        return {}
      }),
      sleep: async () => {}, warn: () => {}, createServer: fakeServer, startTimeoutMs: 500, killTimeoutMs: 30,
    },
  })
  assert.equal(out.type, "success")
  assert.equal(out.key, "sk-edge")
  assert.deepEqual(spawned, [edgeExe])
})

test("browserCookieLogin: 已取消 → failed", async () => {
  const ctrl = new AbortController()
  ctrl.abort()
  const { deps, spawns } = baseDeps()
  const out = await browserCookieLogin({ deps, signal: ctrl.signal })
  assert.equal(out.type, "failed")
  assert.match(out.error, /登录已取消/)
  assert.equal(spawns.length, 0)
})

test("BROWSER_SPECS: 四个浏览器都有候选与进程名", () => {
  for (const spec of BROWSER_SPECS.win32) {
    assert.ok(spec.browser && spec.exe.length > 0 && spec.userData.length > 0)
  }
})
