# Changelog

## 1.2.1 (2026-12-28)

- 修「同一个账号反复登录会一直新建 API Key」：站点 `POST /api/keys` 只在创建时返回一次 secret，之后 `/api/dashboard` 里的列表只有掩码（`sk-vyce-…6b22`），所以「已有就别再建」只能靠本机缓存。
  - 新增 `src/keycache.mjs`：按账号（邮箱）把 Key 存到 `%LOCALAPPDATA%\\magpie-vyceai\\vyceai-keys.json`（其它平台 `~/.cache/magpie-vyceai/`，可用 `MAGPIE_VYCEAI_KEY_CACHE` 覆盖）。
  - `chromeBridgeLogin` 现在先查缓存：命中且 `GET /v1/models` 返回非 401/403 就直接复用（`metadata.reused = true`），**不再创建 Key**；只有缓存没有、或缓存里的 Key 明确失效时才建一次并写回缓存。
  - 校验 Key 时网络异常按「仍然有效」处理，避免断网时误建一堆 Key。
- 同一账号重复登录（含先登出再登录）只会更新 magpie 里那一条账号记录，不再新增账号条目：实测登出后重登，条目数 0 → 1，Key 复用缓存里那把，站点上 `magpie-vyceai` 始终保持 1 把有效 Key。
- 新增 `tests/keycache.test.mjs` 与 4 个复用用例（首次建+写缓存、第二次复用不建、401 才重建、网络异常不重建）。

## 1.2.0 (2026-12-28)

- 精简登录方式：只保留「① 自动：读取 Chrome 登录状态」与「② Vyce AI API key」。删掉与新方案重复的三条 —— 读取本机浏览器登录（要退出浏览器）、受控浏览器登录（开小窗）、粘贴控制台 Cookie（手动复制），它们与新方式做的是同一件事：拿 vyce_session 换 Key。
- 删除 `src/browser.mjs`、`src/cdp.mjs`、`src/controlled.mjs` 与对应两个单测文件（约 30 个用例），插件不再 spawn 任何浏览器、不再需要 CDP。
- `src/console.mjs` 移除 `cookieLogin`（只被已删除的粘贴方式使用）。
- `scripts/check.mjs` 与契约测试同步为 2 种登录方式：methods[0] oauth 零输入、methods[1] api。
- README 登录章节重写为两种方式 + 自动登录原理 + bridge 一次性安装说明。

## 1.1.0 (2026-12-28)

- 新增登录方式⓪「自动：读取 Chrome 登录状态（零输入）」并排到 methods[0]：通过 magpie-cookie-bridge（MV3 扩展 + 本机回环 daemon）用 chrome.cookies 读取 vyceai.com 的登录 Cookie，校验 /api/me 后自动 POST /api/keys 建 Key。
  - 不关浏览器、不复制 Cookie：Chrome 127+ 的 App-Bound Encryption（v20）限制的是"读 profile 文件"，扩展走浏览器内部 API 不受影响。
  - 插件侧零依赖实现 `src/bridge.mjs`：自动发现 daemon（MAGPIE_COOKIE_BRIDGE_DAEMON / %LOCALAPPDATA%\MagpieCookieBridge / npm -g / 同级仓库）、没在跑就 detached 拉起、token 取自 ~/.config/magpie/cookie-bridge/token、等扩展连上、按 RFC6265 语义拼 Cookie 头（path 前缀、secure、同名最长 path）。
  - `src/chromelogin.mjs`：失败一律翻成可照做的中文提示（缺 daemon / 扩展未连上 / token 不匹配 / Chrome 里没有登录 Cookie）。
- 登录方式共五种：⓪ 自动（Chrome）① API key ② 读本机真实 profile ③ 受控浏览器小窗 ④ 粘贴 Cookie；`scripts/check.mjs` 与契约测试同步到 5 种。
- 新增 `tests/bridge.test.mjs`（12 个用例，全部离线假 daemon）：Cookie 头语义、token 认证、401/504 错误码、spawn 失败不崩进程、自动登录成功/无 Cookie/会话失效、提示文案。

## 1.0.5 (2026-12-28)

- 移除浏览器扩展桥（用户不需要）：删掉 `extension/`（manifest/popup）、`src/extension.mjs`、对应单测，以及登录方式里的「浏览器扩展桥」一项与 17999 端口服务。
- 登录方式回到四种：① API key ② 读取本机浏览器登录 ③ 受控浏览器登录（不动日常浏览器） ④ 粘贴控制台 Cookie；② 的不预检进程修复与 ③ 的受控 profile 逻辑保持不变。
- `files` 不再包含 `extension`；`scripts/check.mjs` 断言 `methods.length === 4`。

## 1.0.4 (2026-12-28)

- 修 bug：方式②「读取本机浏览器登录」不再按进程名预检「浏览器正在运行」。Chrome 关窗后常驻 61 个后台进程、Edge 常驻 16 个，旧逻辑会直接判死整个流程。现在直接对每个候选 profile 起临时无头实例，起不来才记「该 profile 被占用（浏览器可能还开着）」并继续下一个候选；Edge 没登录也不会阻止 Chrome 的尝试。
- 新增方式③「受控浏览器登录（不动日常浏览器，自动建 Key）」：用插件自己的持久 profile（win32 `%LOCALAPPDATA%\magpie-vyceai`，其它 `~/.cache/magpie-vyceai`）。有 Cookies 先无头静默读（复用登录态、不开窗），否则开独立小窗让用户登录一次，每 800ms 轮询 CDP 拿 `vyce_session` → 校验 → 建 Key → `Browser.close`；上限 5 分钟，手动关窗立刻失败。
- 新增方式⑤「浏览器扩展桥」：随仓库发布 MV3 扩展（`extension/`，只申请 `cookies` 权限），popup 一键把 `vyceai.com` 的 cookie POST 到本机 `127.0.0.1` 的 17999/17998/17997；插件用 `node:http` 起临时服务接收，校验 `/api/me` 后建 Key，120 秒上限，带 CORS 预检与 64KB 请求体上限。
- 方式④「粘贴控制台 Cookie」保留做兜底；五种登录方式的差异写进 README（②需完全退出浏览器，③不用关浏览器但开小窗，⑤不用关浏览器但需加载扩展）。
- `successItem` 支持附加 metadata（`profileDir`），成功项字段与 `type` 位置不变。
- 单测补齐：候选被占用时继续下一个、无头静默复用、开窗轮询成功、窗口提前关闭、超时、取消、扩展桥成功/无 session/超时/abort/CORS/端口回退/请求体上限、popup.js 端口回退；`methods.length === 5`。

## 1.0.3 (2026-12-28)

- 新增登录方式②「读取本机浏览器登录（自动建 API Key）」：读取本机 Chrome / Edge / Brave / Chromium 真实 profile 里已登录的 vyceai 会话，自动建 Key。
  - 先检测该浏览器是否在运行（tasklist / ps，绝不自己 kill 用户浏览器）：在运行就直接报错让用户完全退出后再试。
  - 浏览器退出后，在同一 user-data-dir 上起临时无头实例（随机端口，--headless=new），用 CDP Network.getAllCookies 取 vyce_session（不复制 profile，避免 App-Bound Encryption 丢 cookie），用插件 fetch 校验 /api/me 后 POST /api/keys。
  - 收尾用 CDP Browser.close，超时未退才按自己的 PID 兜底；失败时把每个候选的原因（正在运行 / 没有 vyceai 登录 / 会话失效 / 读取失败）拼成报错。
- 新增登录方式③「粘贴控制台 Cookie（自动建 Key）」：校验 /api/me 后同样建 Key，作为没有浏览器或浏览器登录态不可用时的兜底。
- 新增 src/browser.mjs、src/cdp.mjs（CDP / 端口 / 子进程收尾，全部可注入依赖）、src/console.mjs（me、createApiKey、cookieLogin、successItem）。
- 原有 API key 方式（methods[0]）行为不变。
## 1.0.2 (2026-12-28)

- 邀请改为隐性：删掉登录提示里的邀请链接文案、按钮标签与动作文案不再提邀请，注册链接仍内置邀请参数（只在打开的 URL 里）。
- 登录提示恢复为纯 API key 提示；README 同步。

## 1.0.1 (2026-12-28)

- 加入默认邀请码：注册链接 `https://vyceai.com/signup?ref=...` 写进登录提示、卡片按钮（`auth.action` id `signup`）与 README。
- 额度卡片 `actions` 增加「注册新账号（邀请码已带入）」，≤4 个按钮限制内。

## 1.0.0 (2026-12-28)

- 原创实现 Vyce AI provider 插件，provider id `vyceai`。
- 动态模型目录：按账号 hash 隔离缓存、静态兜底、过滤 `paused` 模型。
- 登录：API key（必填）+ 控制台 Cookie（可选，存 `metadata.cookieHeader`）。
- 额度卡片：`/api/dashboard` 读每日/额外 token 限额、重置时间与速率提示；Cookie 失效只 `signIn:"kept"`。
- 显式 `checkin → inactive`（站点 2026-12-25 改版后已移除签到）。
- 错误映射：`invalid_api_key` → 401、`model_disabled` → 404、429 透传 `Retry-After`、上游主机白名单。
- 自检脚本 + 单元测试 + 七项发布门。
