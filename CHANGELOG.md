# Changelog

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
