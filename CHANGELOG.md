# Changelog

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
