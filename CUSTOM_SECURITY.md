# Siri 大模型 — Shadowrocket 安全定制版（1.7.0-hardened）

基于上游 `SirilLM/siri-llm` v1.7.0（commit `0ec28d34`）深度安全加固，面向 **Shadowrocket**（WebView 引擎）定制。

## 已完成的安全加固项

1. **切断上游自动更新与所有外部引用**（`src/module.mjs`、`build.mjs`）
   - 移除对 `SirilLM/siri-llm` 仓库的脚本、图标与主页引用；所有链接均派生自你自己的仓库固定地址。
   - 支持 `GITHUB_REPO` + `GITHUB_REF` 一键生成锁定到具体 Commit SHA / Tag 的 Shadowrocket 模块。

2. **本地存储键名随机隔离**（`src/storage-keys.mjs`、`src/settings.mjs`、`src/session.mjs`、`src/state.mjs`、`src/web-auth.mjs`、`build.mjs`）
   - 构建时自动生成本机专属随机前缀（保存在 `.storage-ns`，已加入 `.gitignore`），所有设置、密钥、会话与面板令牌均写入 `<随机前缀>_SiriLLM*`。
   - 防止同一 Shadowrocket 中其他第三方脚本按公开键名 `SiriLLMSettings` / `SiriLLMSessions` 串读密钥或聊天照片。

3. **设置面板防同源窃取、防改址盗 Key、防历史留痕**（`src/web.mjs`、`src/web-auth.mjs`、`src/web-api.mjs`、`src/web-client.mjs`）
   - **入口/页面导航校验**：`/gateway/oauth/banned` 与 `/siri-llm/` 仅接受浏览器顶层 `GET` 导航（校验 `Sec-Fetch-Mode: navigate`、`Sec-Fetch-Dest: document`），拦截 `oauth2-open.qianwen.com` 同源网页通过 `fetch` / XHR / `iframe` 静默获取 Token；302 响应增加 `X-Frame-Options: DENY` 与 `frame-ancestors 'none'`。
   - **立即抹除 URL 令牌**：面板加载后立刻调用 `history.replaceState` 清除地址栏与历史记录中的 `?t=<token>`。
   - **缩短令牌有效期**：默认闲置过期时间从 2 小时缩短为 **30 分钟**（活跃使用顺延），并增强无 WebCrypto 环境下的随机熵回退。
   - **跨源换址保护**：修改 `RelayURL` 或自定义服务商 `URL` 到不同域名/端口时，若存在已保存旧密钥且未同步更新/清除，后端直接拒绝 `test` / `models` / `draw` / `save`，防止旧密钥被静默发往新域名。

4. **画图外链下载防内网 SSRF**（`src/urls.mjs`、`src/image.mjs`）
   - 纯 JS URL 解析（兼容全平台代理脚本引擎），拦截非 `https://` 外链、含 `user:pass@` 凭据地址、本机/内网/保留 IP（含 `127.1`、`0x7f000001`、十进制/八进制 IPv4、IPv6 `[::1]` / `[::ffff:127.0.0.1]` / `[fc00::]` / `[fe80::]`、`*.local`）、以及受 MITM 拦截的千问内部域名。
   - 与用户主动配置的画图服务 `baseURL` 同源的地址照常放行（兼容局域网自建服务）。

## 推送到 `highway-data/mySiri` 并在 Shadowrocket 中安装

> 重要提醒：目前公开接口检测 `https://github.com/highway-data/mySiri` 返回不可见（可能是 **Private 仓库** 或尚未创建）。Shadowrocket 拉取 `raw.githubusercontent.com` 远程模块和脚本时不支持 GitHub 私有仓库认证，请先在 GitHub 上将该仓库设为 **Public**（`.storage-ns` 与 `node_modules/` 已在 `.gitignore` 中排除，仓库内不含任何 API Key；密钥只在手机设置面板中填写）。

1. 本地已初始化 Git 仓库、配置 `origin` 并打好 `v1.7.0-hardened` 标签，在目录 `/Users/jason/Downloads/myproject/学习探索/siri-llm-custom` 中直接推送即可：
   ```bash
   git push -u origin main --tags
   ```
   （如果 GitHub 上建库时勾选了初始化 README 导致推送被拒绝，先确认远程为空仓库，或执行 `git push -u origin main --tags --force` 覆盖空初始化。）

2. 在 Shadowrocket 中安装模块：
   - 打开 Shadowrocket → **配置** → **模块** → 右上角 **+**，填入：
     `https://raw.githubusercontent.com/highway-data/mySiri/v1.7.0-hardened/Siri.LLM.shadowrocket.sgmodule`
   - 确保已开启 **HTTPS 解密** 并信任证书，然后打开 **iOS 设置 → 千问 → 反馈与申诉** 进入设置面板，填写你专用、设好消费上限的 API Key。

3. 未来如需修改源码并发布新版本（例如 `v1.7.1-hardened`）：
   ```bash
   GITHUB_REPO="highway-data/mySiri" GITHUB_REF="v1.7.1-hardened" npm run build
   git add -A && git commit -m "release: v1.7.1-hardened"
   git tag v1.7.1-hardened
   git push origin main --tags
   ```
