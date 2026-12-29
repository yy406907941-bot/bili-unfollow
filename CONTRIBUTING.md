# 参与贡献

欢迎提 Issue 和 Pull Request。这个项目的核心原则是 **安全、可恢复、可审计**，功能多少是次要的。

## 开始之前

- 先搜索是否已有相关 Issue。
- 涉及风控策略、断点续跑、Cookie 处理、备份格式的改动，请先开 Issue 说明动机与风险，再动手写代码。
- 请勿在 Issue / PR 中粘贴真实 Cookie、真实关注列表、备份文件或截图中的真实账号信息；使用仓库里的模拟数据。

## 开发

```bash
npm install
npm test        # JS 引擎 + Chrome E2E + Python CLI 测试（全部离线）
npm run build   # 重新生成 bili-unfollow.min.js 与 bookmarklet.txt
npm run screenshots  # 重新生成 assets/ 截图（需要本机 Chrome）
```

- 控制台脚本保持单文件、无外部资源、可读；`bili-unfollow.js` 是源文件，`bili-unfollow.min.js` / `bookmarklet.txt` 是构建产物，请一并提交。
- Python CLI 只使用标准库，保持单文件可下载运行。
- 修改默认限速、风控停止条件、备份内容或任何写请求前，请先说明理由；这些默认值是经过权衡的安全设计。
- 新功能 / 修复需要配套测试；所有测试必须离线可跑，不得访问真实 B 站账号或真实网络接口。
- 修改 UI 后请运行 `npm run screenshots` 更新截图，并检查 `assets/` 的差异。
- 版本号位于 `package.json`、`bili-unfollow.js`、`bili_unfollow.py` 与 `CHANGELOG.md`，发布时保持一致（`npm run build` 会校验 JS 与 `package.json`）。

## 提交信息

推荐使用简短、明确的 Conventional Commits 风格，例如：

- `feat: support retry failed items`
- `fix: stop on -352 without retry`
- `docs: clarify cookie handling`

## 安全

发现安全问题时不要公开提交完整细节，请按 [SECURITY.md](SECURITY.md) 私下报告。

## 许可

贡献代码即表示你同意以 [MIT License](LICENSE) 授权。
