# bili-unfollow

**一键清理哔哩哔哩关注列表：浏览器控制台脚本 + Python CLI。先备份、再确认、限速逐个取关；触发风控立即停下并保存进度。**

[![CI](https://github.com/yy406907941-bot/bili-unfollow/actions/workflows/ci.yml/badge.svg)](https://github.com/yy406907941-bot/bili-unfollow/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-fb7299.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-1.0.1-00aeec.svg)](CHANGELOG.md)
[![Python 3.9+](https://img.shields.io/badge/Python-3.9%2B-3776ab.svg)](bili_unfollow.py)
[![Zero dependencies](https://img.shields.io/badge/Python-zero%20dependencies-0e9b73.svg)](bili_unfollow.py)

[在线说明页](https://yy406907941-bot.github.io/bili-unfollow/) · [控制台脚本](bili-unfollow.js) · [Python CLI](bili_unfollow.py) · [问题反馈](https://github.com/yy406907941-bot/bili-unfollow/issues)

![界面预览：在本地模拟的 B 站空间页上，面板已读取 6 个关注并完成备份，等待确认](assets/hero-ready.jpg)

> 界面截图使用本地模拟账号与模拟 API 生成，不是真实 B 站页面；仓库不包含任何真实用户数据。

---

## 先说清楚（比“一遍过”更重要）

- **不是 B 站官方工具**，只操作你当前登录的账号；请只在自己的账号、自己有权操作的设备上使用。
- **取关不可撤销**。工具会先保存 JSON / CSV 备份，但**不提供一键重新关注**；误操作后只能手动恢复。
- **不能保证一次跑完**。B 站对短时间内的批量写操作有限制，常见信号是 `code -352`、HTTP 429 等。社区经验表明冷却时间不稳定（从几十分钟到数小时不等），继续硬点只会更像异常流量。
- 因此本工具的策略是：**保守限速、串行请求、首次风控立即硬停、绝不自动重试、进度落盘、等待后手动续跑**。不绕过验证码、风控或任何平台限制。
- 官方批量关系接口 `/x/relation/batch/modify` **只支持关注和拉黑**（`act=1/5`），不支持取关。所以取关必须逐个调用 `/x/relation/modify`（`act=2`），没有“真正批量”的捷径。
- **验证范围**：35 项离线测试覆盖模拟接口与真实 Chrome E2E；线上验证了未登录请求的错误处理（收到 `-101` 时优雅退出，不发出写请求）。此外，2026-12-30 在真实 B 站页面上完成了一次全量取关实验：实时关注 176 个，工具按默认节奏逐个取关，结果为 **176/176 成功、0 失败、0 剩余**，约 12 分半完成（含 3 次 45 秒保护休息），全程未触发风控；独立查询实时接口最终返回 `total = 0`。该结果只代表这一次实验，不同账号 / 时间 / 网络下的风控表现可能不同，仍**不能保证每次“一遍过”**；请先只读预览并自行评估风险。
- 使用前请阅读 B 站用户协议与社区规则；因使用本工具导致的账号限制、数据丢失或其他后果由使用者自行承担。

如果你想要的是“点一下、立刻清空、绝不中断”，这个工具不适合你；如果你想要的是“先备份、看清楚、稳稳地取关，遇到问题能停下并接着来”，继续往下看。

---

## 功能

- **控制台脚本（零安装）**：在已登录的 B 站页面按 `F12`，把单文件源码粘贴进 Console 即用；右下角出现可视化面板。
- **Python CLI（零第三方依赖）**：一行命令，默认只读预览；`--yes` 才真正取关；适合终端用户与自动化。
- **先备份再动手**：完整读取关注列表并校验 `total`；读取不完整直接中止；备份包含 UID、昵称、关注时间、分组等。导出与自动备份在隐藏的同源 iframe 内触发下载，规避 B 站 SPA 对 `<a>` 点击的全局拦截（v1.0.1 修复）。
- **二次确认**：显示账号、总数、不可撤销提示、当前节奏与风控策略；取消不会发出任何写请求。
- **限速与批次休息**：默认每 3–3.8 秒处理 1 个，每 50 个额外休息 45 秒；列表分页间隔 0.45 秒。
- **风控硬停**：`-352 / -412 / -509 / -799`、HTTP 403/412/429 等立即停止；当前用户保留在待处理队列，不丢、不重复。
- **认证保护**：登录失效（`-101`）、封停（`-102`）、CSRF 失效（`-111`）立即停止，并给出明确处理提示。
- **幂等处理**：取关返回 `-400` 等模糊错误时，先用只读关系接口确认；若已在别处取关则记成功，不谎报失败。
- **断点续跑**：每处理一个就落盘。刷新页面 / 重新运行命令自动发现未完成任务；已成功的不会重做。
- **失败可查、可重试**：单个失败记录原因与 UID；连续 3 个失败自动暂停；支持“重试失败项”/`--retry-failed`。
- **隐私友好**：无服务器、无遥测、无第三方请求；备份和状态不含 Cookie / CSRF。
- **完整测试**：19 个 JS 测试（引擎 + 真实 Chrome E2E）与 16 个 Python CLI 测试，全部基于本地模拟接口，不接触真实账号。

### 界面状态一览

| 已备份 · 待确认 | 二次确认 | 全部完成 |
| --- | --- | --- |
| ![就绪状态](assets/panel-ready.png) | ![二次确认](assets/panel-confirm.png) | ![完成状态](assets/panel-done.png) |

> 以上均为本地模拟数据截图；“风控硬停”状态可查看 [assets/panel-risk.png](assets/panel-risk.png) 或[在线说明页](https://yy406907941-bot.github.io/bili-unfollow/#safety)。

---

## 快速开始

### 方式一：Chrome 控制台脚本（推荐，零安装）

1. 用 Chrome / Edge 登录 [www.bilibili.com](https://www.bilibili.com)，打开你的空间页（建议 `https://space.bilibili.com/`，**续跑时请回到同一个页面**，localStorage 按子域隔离）。
2. 按 `F12` → 切到 **Console**。首次粘贴若是被 DevTools 的自我 XSS 提示拦截，按提示输入 `allow pasting` 后回车。
3. 下载或打开 [`bili-unfollow.js`](bili-unfollow.js)，**复制全部内容**，粘贴到 Console 并回车。
   - 也可以打开发布页 [在线说明页](https://yy406907941-bot.github.io/bili-unfollow/)，点击“复制控制台脚本”。
   - 需要压缩版可用 [`bili-unfollow.min.js`](bili-unfollow.min.js)，但推荐直接使用未压缩、可审计的源码。
4. 右下角出现“B站关注清理”面板：自动检查登录、读取关注列表、保存备份。
5. 点击 **开始取关全部（N）** → 核对弹层中的数量、节奏与不可撤销提示 → 点击 **确认取关 N 个**。确认前不会发出任何写请求；确认时会自动下载一份 JSON 备份。
6. 保持页面打开，直到完成或触发风控自动停止。

> **触发风控后**：面板会显示“已停止”并保留队列。不要立刻狂点继续；建议等待数小时，确认账号正常后再点“继续取关”。刷新页面后重新粘贴脚本（同一个空间页），会自动出现“待继续”状态，点击“继续取关”即可，不会重复处理已成功的账号。

> **注意**：控制台脚本的断点保存在当前站点的 `localStorage`。在 `space.bilibili.com` 运行的任务不会出现在 `www.bilibili.com` 的面板里；请固定在一个子域使用。Python CLI 的状态在本地目录，不受此限制。

#### 书签脚本（实验性）

[`bookmarklet.txt`](bookmarklet.txt) 是压缩后整体 URL 编码的 `javascript:` 书签。发布页提供“拖我到书签栏”的入口。在 B 站页面点击该书签即可运行。

- 优点：不用打开 DevTools，接近真正的一键。
- 限制：部分站点的安全策略可能拦截 `javascript:` URL；若点击无反应，请改用控制台方式。书签脚本约 84 KB，属于实验性入口。

---

<a id="python-cli"></a>

### 方式二：Python CLI

要求 **Python 3.9+**，仅使用标准库，无第三方依赖。

```bash
# 下载脚本（或 git clone 本仓库）
curl -O https://raw.githubusercontent.com/yy406907941-bot/bili-unfollow/main/bili_unfollow.py

# 1) 只读预览：读取关注列表、导出 JSON / CSV 备份、打印待处理名单
python3 bili_unfollow.py --cookie-file cookies.txt

# 2) 核对无误后真正执行
python3 bili_unfollow.py --cookie-file cookies.txt --yes
```

也可以直接运行 `python3 bili_unfollow.py`，在交互式终端按提示粘贴 Cookie（输入不回显）。

#### 获取 Cookie

1. 用 Chrome / Edge 登录 `https://www.bilibili.com`。
2. 按 `F12` → **Network** → 刷新页面。
3. 点开任意一个 `api.bilibili.com` 请求 → **Request Headers** → 复制整段 `Cookie` 请求头的值。
4. 保存为 `cookies.txt`（**不要提交到 Git**；仓库的 `.gitignore` 已忽略常见 Cookie 文件名）。

`cookies.txt` 支持两种格式：

- **原始 Cookie 头**：如 `SESSDATA=...; bili_jct=...; DedeUserID=...`（可带 `Cookie:` 前缀）
- **Netscape `cookies.txt`**：常见浏览器导出插件生成的制表符分隔格式

至少需要 `SESSDATA` 与 `bili_jct`。把整段 Cookie 都带上更稳妥（可能包含 `buvid3` 等风控相关字段）。

也可以用环境变量 `BILI_COOKIE`，或 `--cookie '...'`（不推荐：会留在 shell 历史里）。用 `--cookie-file -` 可从标准输入读取。

#### 常用参数

| 参数 | 说明 |
| --- | --- |
| `--yes` | 确认实际执行取关；不传时默认只读预览（等同 `--dry-run`） |
| `--dry-run` | 只读预览，与 `--yes` 互斥 |
| `--fresh` | 忽略已保存的未完成任务，重新读取关注列表（已成功的取关不会恢复） |
| `--retry-failed` | 把失败项重新加入队列；可单独用，也可和 `--fresh` 同用 |
| `--limit N` | 本次最多处理 N 个；剩余进度保留 |
| `--delay` / `--jitter` | 基础间隔秒数（默认 3.0）与随机附加上限（默认 0.8） |
| `--break-every` / `--break-seconds` | 每 N 个额外休息多少秒（默认 50 / 45）；设 `0` 可关闭 |
| `--page-delay` | 分页读取列表的间隔（默认 0.45 秒） |
| `--state-dir` | 状态、备份、失败清单目录（默认 `./.bili-unfollow`） |
| `--cookie-file` / `--cookie` | Cookie 来源；推荐文件或交互式粘贴 |
| `--max-consecutive-failures` | 连续失败多少个后暂停（默认 3） |
| `--api-base` | API 基地址（高级 / 测试用） |

完整参数与示例见 `python3 bili_unfollow.py --help`。

#### 退出码

| 退出码 | 含义 |
| --- | --- |
| `0` | 队列全部完成且无失败（或只读预览完成） |
| `1` | 队列处理完成，但有失败项 |
| `2` | 已暂停，或遇到风控 / 网络 / 登录中断；进度已保存，可续跑 |
| `3` | 参数、Cookie 或初始化错误（如未登录、列表不完整） |
| `130` | 用户按 `Ctrl+C` 中断，进度已保存 |

#### 输出文件

```text
.bili-unfollow/
├── state-<mid>.json                         # 任务进度与待处理队列（不含 Cookie）
├── backups/
│   ├── bili-following-backup-<mid>-<时间>.json  # 完整关注列表备份
│   └── bili-following-backup-<mid>-<时间>.csv   # UTF-8 BOM，可直接用 Excel 打开
└── failures/
    └── bili-failed-<mid>-<时间>.csv          # 仅在存在失败项时生成
```

生成的文件权限为 `0600`，目录为 `0700`（受系统 umask 影响）。状态文件每处理一个就原子写入。

---

## 工作方式与安全设计

### 请求流程

```text
检查登录 (GET /x/web-interface/nav)
        │
        ▼
分页读取关注列表 (GET /x/relation/followings，校验 total)
        │  不完整 / 未登录 / 风控 → 中止，不备份，不取关
        ▼
保存完整备份（JSON + CSV） → 面板 / 预览展示
        │
        ▼
用户点击“开始取关” → 二次确认
        │  取消 → 不发出任何写请求
        ▼
逐个处理队列 (POST /x/relation/modify，act=2，re_src=11，csrf=bili_jct)
        │
        ├── code 0 → 记为成功，落盘，继续
        ├── 风控 / 登录失效 / 网络 / 5xx → 立即停止，当前项留在队列，落盘
        ├── -400 / 未知 → 只读查询 /x/relation 确认
        │       ├── attribute=0/128 → 记为成功（已在别处取关）
        │       └── 仍关注 → 记为失败，落盘
        ├── 明确失败码（40061 等）→ 记为失败；连续 3 个 → 自动暂停
        └── 队列清空 → done；有失败项可重试
```

### 风控与错误处理

| 信号 | 行为 |
| --- | --- |
| `-352 / -412 / -509 / -799`、HTTP `403 / 412 / 429`（含 HTML 响应） | **立即硬停**，不重试；当前用户和剩余队列保留；提示等待后再续跑 |
| `-101 / -102 / -111`、HTTP `401` | 立即停止；提示重新登录 / 刷新页面 / 重新复制 Cookie；当前用户保留 |
| `-400` 或未知业务码 | 先 `GET /x/relation?fid=...` 确认；已不关注按幂等成功，仍关注按失败；无法确认则停止并保留 |
| 明确单用户失败（如 `40061`、`22013`、`22001`） | 记为失败并继续；连续 `--max-consecutive-failures`（默认 3）个后暂停 |
| 网络错误、超时、HTTP 5xx、非 JSON | 停止并保留当前项；恢复后重新尝试（已成功的不会重做） |

> 重要：工具**不会自动重试风控**。社区对 `-352` 的冷却时长有不同观察（几十分钟到数小时，甚至更久），自动重试可能让情况更糟。等待后手动继续是最稳妥的选择。

### 限速与断点

- 取关默认：`3.0s + random(0–0.8s)` 的间隔，每处理 50 个额外休息 45 秒。严格串行，无并发。
- 读取列表：每页 50 个，页间 0.45 秒。
- 每完成一个（成功或失败）立即保存状态；暂停、风控、网络中断后均可从队列头继续。
- 控制台脚本：状态在 `localStorage['bili-unfollow:v1:state:<your-mid>']`；每处理一个更新。刷新后重新粘贴脚本，会自动识别并提示“待继续”，**不会自动开跑**。
- Python CLI：状态在 `.bili-unfollow/state-<mid>.json`；再次运行同一命令会自动续跑（`--fresh` 才重新拉列表）。
- 续跑时不会重新读取关注列表，因此不会把“已取关但在旧列表里”的账号重新加入队列；也不会漏掉旧队列里的账号。若你在别处新关注了账号，使用 `--fresh` / 面板的“重新读取关注列表”重新开始。
- 已成功的记录保留在 `results` 中；`--retry-failed` / “重试失败项”只重试失败项，不重做已成功项。

### 数据与隐私

- **控制台脚本**：
  - 只向 `api.bilibili.com` 发请求，只读写当前页面的 `localStorage` 与本地下载；无遥测、无第三方资源。
  - 读取可被 JS 访问的 `bili_jct`（CSRF Token）用于取关校验；`SESSDATA` 由浏览器 Cookie 机制自动随请求发送，脚本不读取、不保存。
  - 备份 JSON / CSV 与 localStorage 状态**不包含** Cookie、CSRF 或登录凭据。
  - 账号头像 / 昵称不会发送到任何地方；面板用账号名首字绘制本地头像，不加载外部图片。
  - 自动下载由浏览器保存到你的下载目录；如果下载被拦截，可点击面板里的“JSON 备份 / CSV 表格”重试。
- **Python CLI**：
  - Cookie 只在内存中拼成 `Cookie` 请求头，发送给 `--api-base`（默认 `https://api.bilibili.com`）；不会写入状态、备份、日志或失败清单。
  - 状态 / 备份 / 失败清单仅保存在 `--state-dir` 指定的本地目录。
  - 不包含遥测，不会向 GitHub 或任何其他域名发请求。
- **发布页 / README**：纯静态页面，无分析脚本、无第三方字体或 CDN。截图使用模拟数据生成。
- **你可以随时撤销凭据**：在 B 站退出登录（或修改密码）会使旧 Cookie 失效；删除 `cookies.txt`、`.bili-unfollow/`、浏览器中对应站点的 localStorage 即可清除本地数据。

更完整的说明见 [PRIVACY.md](PRIVACY.md)；安全问题报告方式见 [SECURITY.md](SECURITY.md)。

---

## 常见问题

<details>
<summary><strong>会被封号吗？</strong></summary>

这是对自己账号的正常取关操作，但短时间高频批量写操作可能触发风控，严重或持续的异常行为也可能带来账号限制。本工具通过保守限速、串行请求、首次风控立即停止来降低风险，但**不能保证零风险**。请遵守 B 站规则，自行判断是否使用；不要在账号价值高、无法承受任何限制的情况下“试试看”。
</details>

<details>
<summary><strong>为什么不用批量接口，一次发 50 个？</strong></summary>

因为官方批量接口 `/x/relation/batch/modify` 只支持 `act=1`（关注）和 `act=5`（拉黑），不支持取关。取关只能逐个 `act=2`。任何声称“真正的批量取关接口”的脚本，要么是在并发狂点单个接口（更容易触发风控），要么是在做别的事情。
</details>

<details>
<summary><strong>取关到一半被风控了怎么办？</strong></summary>

什么都别做，等。工具已经把当前用户和剩余队列保存好；控制台刷新后重新粘贴脚本，Python 重新运行同一命令即可继续。建议等待数小时，确认 B 站可以正常手动取关后再点“继续取关”。不要缩短间隔、多开页面或并发重试。
</details>

<details>
<summary><strong>怎么确认它不会误取关别人 / 取关错账号？</strong></summary>

- 所有写请求只使用当前登录账号的 `csrf`，目标 `fid` 只能来自本次完整读取并保存的“我的关注列表”。
- 只调用 `GET /x/relation/followings`（`vmid` 为当前账号）与 `POST /x/relation/modify`（`act=2`）；没有关注、拉黑、改资料等其他写操作。
- 实际读取数量少于接口 `total` 时直接中止，不开始取关。
- 确认弹层会再次显示账号、总数与取关数量；取消后不会发出写请求。
- 注意：本工具只操作**当前登录账号**；运行前请确认浏览器里登录的是你要清理的账号。控制台面板会显示账号昵称与 UID。
</details>

<details>
<summary><strong>取关后能恢复吗？</strong></summary>

不能由工具一键恢复。备份中包含每个 UP 的 UID、昵称、关注时间等，你可以手动搜索 UID 重新关注。工具特意不内置“批量重新关注”，避免另一类误操作。
</details>

<details>
<summary><strong>为什么在控制台里看不到断点 / 恢复提示？</strong></summary>

控制台脚本使用当前站点的 `localStorage`。在 `space.bilibili.com` 保存的任务，不会出现在 `www.bilibili.com` 或子域名的面板里。请固定在同一子域（推荐 `space.bilibili.com`）运行和续跑。Python CLI 的状态保存在本地目录，不受此限制。
</details>

<details>
<summary><strong>Cookie 会泄漏吗？</strong></summary>

脚本不读取、不保存、不上传 Cookie 到任何第三方。控制台脚本只读取 `bili_jct`；Python 只把 Cookie 发送给你指定的 `--api-base`（默认 `https://api.bilibili.com`）。请确保从官方仓库 / 发布页下载脚本，并在运行前自己审查源码；不要把 `cookies.txt` 提交到 Git、发给别人或贴进在线工具。
</details>

<details>
<summary><strong>支持 Firefox / Safari / 手机吗？</strong></summary>

控制台脚本面向 Chrome / Edge 等 Chromium 浏览器的 DevTools，Firefox 的 Console 也可能可以运行，但未做专门测试。手机浏览器没有桌面 Console，不建议使用。Python CLI 跨平台，可在 Windows / macOS / Linux 上运行（需 Python 3.9+）。
</details>

<details>
<summary><strong>如何调整限速？</strong></summary>

Python CLI 使用 `--delay`、`--jitter`、`--break-every`、`--break-seconds`。控制台脚本默认使用 3 秒 + 0–0.8 秒抖动、每 50 个休息 45 秒；高级用户可在粘贴前设置：

```js
window.__BILI_UNFOLLOW_CONFIG__ = { delayMs: 3000, jitterMs: 800, breakEvery: 50, breakMs: 45000 };
```

不建议为了“快”去降低间隔；风控风险由账号自行承担。
</details>

<details>
<summary><strong>备份和失败清单在哪里？</strong></summary>

- 控制台脚本：确认取关时会自动下载 JSON；随时可点击面板底部“JSON 备份 / CSV 表格 / 失败清单”。如果浏览器拦截了自动下载，面板会保留状态，可手动点击导出。
- Python CLI：在 `--state-dir`（默认 `./.bili-unfollow`）下的 `backups/` 与 `failures/`，路径会在终端输出。
</details>

<details>
<summary><strong>点击导出时 Chrome 提示“Download multiple files”，或没有生成文件？</strong></summary>

这是 Chrome 的“多文件自动下载”权限，不是脚本导出失败。同一页面第一次下载通常直接成功；之后再触发下载，Chrome 可能弹出 **“Download multiple files / 下载多个文件”**，需要你点 **Allow / 允许**。如果提示被关闭，后续下载可能被静默拦截；可以点地址栏左侧的站点图标 → 允许“自动下载 / 自动下载多个文件”，然后重新点击面板里的“JSON 备份 / CSV 表格”。

备份同时保存在当前站点的 `localStorage`（状态文件）里；在导出成功前请不要关闭或刷新页面。v1.0.1 已修复 B 站页面把 `blob:` 下载链接误当站内路由导航的问题，但 Chrome 自身的多文件下载权限仍需要用户确认。
</details>

<details>
<summary><strong>会不会把特别关注、分组之类的信息弄丢？</strong></summary>

取关操作本身会移除关注关系；备份会保留接口返回的分组 `tag`、特别关注 `special`、关注时间 `mtime` 等原始字段，方便留档。但工具不提供恢复分组/特别关注的功能。取关前建议先用“JSON 备份”确认数据完整。
</details>

---

## 开发与测试

仓库不依赖真实账号进行测试；所有测试都跑在本地模拟接口与模拟页面上。

```bash
# 安装开发依赖（仅测试 / 构建 / 截图需要；使用工具本身不需要 Node）
npm install

# 运行全部测试：JS 引擎测试 + Chrome E2E + Python CLI 测试
npm test

# 只运行 JS / Python 测试
npm run test:js
npm run test:py

# 重新生成压缩版控制台脚本与 bookmarklet
npm run build

# 重新生成 README / Pages 截图（需要本机 Chrome）
npm run screenshots
```

- E2E 测试会启动真实 Chrome（headless）加载模拟空间页，并通过 Playwright 拦截 `api.bilibili.com` 请求；**不会访问真实 B 站**。如 Chrome 不在默认路径，可设置 `CHROME_PATH`。
- 测试覆盖：分页与完整备份、全部取关、风控 `-352/429/412` 硬停、不重试、刷新后续跑、暂停/继续、CSRF 失效、未登录、列表不完整、`-400` 幂等确认、连续失败暂停、重试失败项、完成后含失败项的恢复、`--limit`、`--fresh`、Cookie 格式解析等。
- 测试数量：19 个 JS（14 引擎 + 5 E2E）+ 16 个 Python CLI = **35 个离线测试**。

### 项目结构

```text
bili-unfollow/
├── bili-unfollow.js            # 可读控制台脚本（单文件、可直接粘贴）
├── bili-unfollow.min.js        # 压缩版（构建产物）
├── bookmarklet.txt             # 书签 URL（构建产物，实验性）
├── bili_unfollow.py            # Python CLI（单文件、标准库）
├── index.html                  # GitHub Pages 说明页（无外部资源）
├── assets/                     # 模拟截图
├── tests/
│   ├── helpers/mock-bili.mjs   # 本地模拟 B 站 API
│   ├── fixtures/space.html     # 本地模拟空间页
│   ├── engine.test.mjs         # 控制台脚本引擎单测
│   ├── e2e.test.mjs            # 真实 Chrome E2E
│   └── test_bili_unfollow.py   # Python CLI 测试
├── scripts/
│   ├── build.mjs               # minify + bookmarklet 构建
│   └── screenshots.mjs         # 截图生成
├── .github/workflows/ci.yml    # CI
├── PRIVACY.md / SECURITY.md / CHANGELOG.md
├── LICENSE                     # MIT
└── README.md
```

### 控制台脚本 API

粘贴后，`window.BiliUnfollow` 可用于高级调试：

```js
BiliUnfollow.version;            // "1.0.1"
BiliUnfollow.mount();           // 打开面板（通常自动执行）
const engine = window.__BILI_UNFOLLOW_INSTANCE__.engine; // 当前面板引擎
engine.getSnapshot();           // 状态、统计、日志
engine.pause();                 // 暂停
engine.startRun();              // 继续
```

---

## 免责声明

本项目为个人开源工具，与哔哩哔哩（bilibili）无任何关联，未获其认可或授权。“哔哩哔哩”“bilibili”等名称与商标归其权利人所有。

本工具通过公开可观察的网页接口执行用户主动发起的取关操作，不提供账号凭证窃取、绕过风控、绕过验证码或其他攻击能力。接口、风控策略和页面行为可能随时变化；使用者应自行评估并承担全部风险，包括但不限于账号限制、关注数据丢失、请求失败或接口变更导致的中断。

## 致谢

- 接口字段与行为参考了社区维护的 [bilibili-API-collect](https://github.com/pskdje/bilibili-API-collect/blob/271b123a083698bf576101c21f534b3418768a43/docs/user/relation.md)（原仓库已归档）。
- 设计时参考了社区中关于 `-352` 风控与断点续跑的公开经验；本工具选择“硬停 + 手动续跑”而非自动重试。

## License

[MIT](LICENSE) © 2026 qie (yy406907941-bot)

---

## English

**bili-unfollow** is a local-only tool to unfollow all accounts on your own Bilibili account. It ships as (1) a single-file browser console script with a Shadow DOM panel and (2) a zero-dependency Python CLI.

- Backs up the full following list first (JSON + CSV, no cookies/CSRF).
- Requires explicit confirmation before any write request.
- Sends one `POST /x/relation/modify` (`act=2`) at a time with conservative pacing (≈3–3.8 s per user, 45 s break every 50).
- **Hard-stops** on risk-control signals (`-352`, HTTP 429/412/403) without auto-retry, and persists progress so you can resume later.
- No servers, no telemetry, no third-party requests; never stores or transmits credentials outside `api.bilibili.com`.

It cannot guarantee a one-shot run: Bilibili's rate limiting is real. The tool is intentionally conservative and resumable. Use at your own risk; mass unfollowing is irreversible. See the Chinese sections above or the [docs site](https://yy406907941-bot.github.io/bili-unfollow/) for details.
