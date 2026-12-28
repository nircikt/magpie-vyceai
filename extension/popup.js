// 浏览器扩展桥的扩展侧逻辑。
// 端口列表必须与 src/extension.mjs 的 EXT_PORT_BASE = 17999 起往下 3 个一致：
//   [EXT_PORT_BASE, EXT_PORT_BASE - 1, EXT_PORT_BASE - 2] = [17999, 17998, 17997]
(function () {
  const PORTS = [17999, 17998, 17997]

  // 取 vyceai 域的 cookie（chrome.cookies 能读 HttpOnly，不受 App-Bound 加密影响）
  async function readCookies(chromeApi) {
    const list = await chromeApi.cookies.getAll({ domain: "vyceai.com" })
    return (Array.isArray(list) ? list : []).map((c) => ({
      name: c.name,
      domain: c.domain,
      path: c.path,
      httpOnly: c.httpOnly,
      secure: c.secure,
      expirationDate: c.expirationDate,
      value: c.value,
    }))
  }

  // 逐个端口 POST；成功（ok:true）即停；全部连不上 → 提示 Magpie 没在等
  async function sendToBridge(cookies, { ports = PORTS, fetchImpl = globalThis.fetch } = {}) {
    const body = JSON.stringify({ cookies })
    for (const port of ports) {
      let res
      try {
        res = await fetchImpl(`http://127.0.0.1:${port}/vyce`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        })
      } catch { continue } // 该端口没人监听，试下一个
      if (!res || !res.ok) continue
      let out = null
      try { out = await res.json() } catch {}
      if (out && out.ok === true) return { ok: true, port, message: "已发送 ✓" }
      if (out && out.ok === false) return { ok: false, port, message: `Magpie 说：${out.error ?? "未通过校验"}` }
      continue
    }
    return { ok: false, message: "Magpie 没在等：先点登录" }
  }

  // 浏览器扩展环境里接线；Node 单测只用到 sendToBridge
  async function wire() {
    const button = document.getElementById("send")
    const status = document.getElementById("status")
    button.addEventListener("click", async () => {
      button.disabled = true
      status.textContent = "读取中…"
      try {
        const cookies = await readCookies(globalThis.chrome)
        const result = await sendToBridge(cookies)
        status.textContent = result.message
      } catch (error) {
        status.textContent = `出错了：${String((error && error.message) || error)}`
      } finally {
        button.disabled = false
      }
    })
  }

  globalThis.VyceBridgePopup = { PORTS, readCookies, sendToBridge }
  if (typeof document !== "undefined" && document.getElementById) wire()
})()
