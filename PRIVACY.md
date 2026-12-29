# 隐私说明

**一句话：bili-unfollow 没有服务器，不收集、不出售、不共享任何数据；所有关注列表、进度和备份只保存在你的本机。**

本说明适用于仓库内的浏览器控制台脚本 `bili-unfollow.js`、书签脚本 `bookmarklet.txt`、Python CLI `bili_unfollow.py`，以及 GitHub Pages 静态说明页 `index.html`。

## 1. 浏览器控制台脚本 / 书签脚本

### 它会访问什么

- `GET https://api.bilibili.com/x/web-interface/nav`：确认当前登录账号的 UID 与昵称。
- `GET https://api.bilibili.com/x/relation/followings`：分页读取**当前登录账号**的关注列表。
- `POST https://api.bilibili.com/x/relation/modify`：在你明确确认后，对关注列表中的用户逐个发送取关请求（`act=2`）。
- `GET https://api.bilibili.com/x/relation`：仅在取关接口返回 `-400` 或未知错误时，用于只读确认当前是否仍关注。
- 它不会访问其他域名，也不会加载外部脚本、字体、图片或统计像素。

### 它读取哪些凭据

- 脚本通过 `document.cookie` 读取 `bili_jct`（B 站用于写操作的 CSRF Token），用于构造取关请求。
- `SESSDATA` 等登录 Cookie 由浏览器自动随 `fetch(..., { credentials: 'include' })` 发送给 `api.bilibili.com`；**脚本不读取、不解析、不保存 `SESSDATA`**。
- 脚本不会把 Cookie 写入 localStorage、备份文件、日志或下载内容。

### 它在本机保存什么

- `localStorage` 键：`bili-unfollow:v1:state:<你的 UID>`。内容包括：账号昵称与 UID、关注列表的精简信息（UID、昵称、关注时间、分组/特别关注标识）、待处理队列、每个账号的处理结果、时间与错误信息。**不包含 Cookie 或 CSRF。**
- 自动下载 / 手动导出：关注列表 JSON 与 CSV 备份、失败清单 CSV。文件保存在浏览器的下载目录；内容为关注列表数据与处理结果，**不包含 Cookie / CSRF**。
- 面板中的日志仅保存在当前页面内存中，刷新即清空。
- 控制台状态按站点子域隔离（例如 `space.bilibili.com` 与 `www.bilibili.com` 不共享）。要在刷新后继续，请回到同一个子域。

### 如何删除

- 在当前站点 Console 执行 `Object.keys(localStorage).filter(k => k.startsWith('bili-unfollow:')).forEach(k => localStorage.removeItem(k))`。
- 删除浏览器下载目录中的 `bili-following-backup-*.json/csv` 与 `bili-failed-*.csv`。
- 关闭面板、刷新页面即可清除内存中的列表。

## 2. Python CLI

- CLI 直接从你提供的 Cookie 中读取 `SESSDATA` 与 `bili_jct`，仅在内存中拼成 `Cookie` 请求头发送给 `--api-base` 指定的服务（默认且推荐 `https://api.bilibili.com`）。
- 脚本不包含遥测、崩溃上报或任何非 B 站请求。
- 它不会把 Cookie 写入状态文件、备份、失败清单或终端输出。
- 状态、备份、失败清单仅写入 `--state-dir`（默认 `./.bili-unfollow`）。生成文件权限为 `0600`，目录为 `0700`（受系统 umask 影响）。
- 注意：`cookies.txt` 由你自行创建与保管；请不要提交到 Git、上传网盘或发给他人。建议使用后删除，并在 B 站退出登录使旧 Cookie 失效。

## 3. GitHub Pages 静态说明页

- `index.html` 为纯静态页面，不包含分析工具、广告、第三方字体、CDN 或外部脚本。
- 页面只加载本仓库内的 CSS、JS、图片与文本文件。
- 页面的“复制脚本”功能在浏览器本地读取 `bili-unfollow.js` 并写入剪贴板；不会把内容发送到网络。
- GitHub Pages 托管平台可能按其自身政策记录标准访问日志（如 IP、User-Agent）；这不属于本工具的数据收集。

## 4. 第三方

- 本项目不集成任何第三方分析、广告、支付或登录服务。
- 仓库页面中的 GitHub 链接会跳转到 GitHub，适用 GitHub 自身的隐私政策。
- 你与本机上的浏览器、Python、GitHub 等软件/服务的关系适用其各自条款。

## 5. 数据安全提示

- 关注列表与备份可能包含你关注的 UP 主、关注时间、分组等信息；请妥善保管。
- 浏览器扩展或其他同源脚本理论上可以读取当前页面的 `localStorage`；请只使用可信浏览器环境。
- 若怀疑 Cookie 泄漏，请立即在 B 站退出登录 / 修改密码，并删除本地 `cookies.txt`。

## 6. 联系方式

如对隐私处理有疑问，请通过仓库的 GitHub Issues 联系（请勿在公开 Issue 中粘贴 Cookie、备份文件或真实账号数据）。

_最后更新：2026-12-29_
