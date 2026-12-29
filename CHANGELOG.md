# Changelog

## [1.0.0] - 2026-12-29

首个公开版本。

### Added

- **浏览器控制台脚本** `bili-unfollow.js`（单文件、可读、无外部依赖）
  - Shadow DOM 可视化面板，不污染 B 站页面样式；支持桌面与窄屏。
  - 登录校验、完整分页读取、`total` 校验；列表不完整时中止。
  - 自动保存备份到 localStorage，并在确认取关时自动下载 JSON；支持导出 JSON / CSV / 失败清单。
  - 二次确认弹层，明确数量、节奏、不可撤销与风控策略。
  - 默认限速：3.0 秒 + 0–0.8 秒抖动，每 50 个额外休息 45 秒。
  - 风控硬停：`-352 / -412 / -509 / -799`、HTTP 403/412/429；不自动重试，保留当前项与剩余队列。
  - 认证错误处理：`-101 / -102 / -111`、HTTP 401；提示重新登录或刷新。
  - `-400` / 未知错误时通过 `/x/relation` 只读确认，幂等判定“已在别处取关”。
  - 连续失败保护、暂停/继续、刷新后断点恢复、失败项重试；全部处理完但含失败项的任务也会在刷新后恢复。
  - 本地隐私：仅请求 `api.bilibili.com`，不加载外部资源，不上传数据。
- **书签脚本** `bookmarklet.txt`（实验性）与压缩版 `bili-unfollow.min.js`，由 `npm run build` 生成。
- **Python CLI** `bili_unfollow.py`（Python 3.9+，纯标准库）
  - 默认只读预览；`--yes` 才执行取关，`--dry-run` 显式只读。
  - 支持原始 Cookie 请求头、Netscape cookies.txt、环境变量 `BILI_COOKIE`、标准输入与交互式粘贴。
  - 自动备份 JSON / CSV、断点状态文件、失败清单 CSV；文件权限 0600、目录 0700。
  - 与浏览器脚本一致的限速、风控硬停、认证错误、只读关系确认与连续失败暂停策略。
  - 支持 `--fresh`、`--retry-failed`、`--limit`、`--state-dir` 等参数；明确的退出码。
  - 捕获 Ctrl+C，安全暂停并保存进度。
- **GitHub Pages 说明页** `index.html`：响应式设计、一键复制脚本、下载链接、可拖拽书签入口；纯静态、无外部资源。
- **测试**：19 个 JS 测试（14 引擎单测 + 5 Chrome E2E）与 16 个 Python CLI 测试；全部使用本地模拟 B 站接口与模拟页面，不接触真实账号。
- **文档**：README、PRIVACY、SECURITY、CHANGELOG；本地模拟截图（非真实页面）。
- **CI**：GitHub Actions 运行 JS 与 Python 全部测试。

### Design decisions

- 不自动重试风控：`-352` 冷却时间不确定，硬停 + 保存进度 + 用户决定何时继续，比自动重试更可控。
- 不使用所谓“批量取关”接口：`/x/relation/batch/modify` 仅支持关注与拉黑，取关必须逐个 `act=2`。
- 不提供批量重新关注：避免给不可逆操作增加另一个误操作面；备份保留 UID 供手动恢复。
- 控制台脚本不读取或保存 `SESSDATA`；Python CLI 不把 Cookie 写入任何文件。
