# Siri 大模型 · Mac 本地桥接（Clash Verge 版）

在**国行 Mac**上配合 **Clash Verge (Rev) / Mihomo** 使用，效果和手机上的 Shadowrocket 模块一样：Siri 对话、写作工具「撰写」、画图、设置页账号名都改用你自己的大模型，设置面板也一样。

Clash 内核本身不能跑这类脚本，所以由本机一个很小的 Node 服务（桥接）来跑。**桥接直接加载本仓库的 `dist/SiriLLM.*.js`，和手机上的是同一份代码**，以后仓库加了新功能，重新装一次桥接就同步过来。

```mermaid
flowchart LR
  Siri["Siri / 写作工具 / 浏览器"] -->|TUN| Clash["Clash Verge"]
  Clash -->|"只有 3 个千问主机"| Bridge["本机桥接 127.0.0.1:18443"]
  Clash -->|"其他流量"| Rules["你原来的规则 / 机场"]
  Bridge -->|"命中：跑 dist 脚本"| LLM["OpenAI / Claude / Gemini …（经 Clash 代理）"]
  Bridge -->|"放行：原样转发"| Qianwen["真正的千问"]
```

## 安装（一次性，约 3 分钟）

前提：Node.js 20.3+、仓库里已经 `npm run build` 过（`dist/` 存在）、国行 Mac 本身已能正常用 Apple 智能 + 千问。

1. **装成开机自启的后台服务**（不需要 sudo）：
   ```bash
   cd /Users/jason/Downloads/myproject/学习探索/siri-llm-custom
   zsh mac-bridge/install-launchd.sh
   ```
   它会把桥接和 `dist/` 复制到 `~/Library/Application Support/SiriLLM-Bridge/app`（避开 macOS 对「下载」文件夹的后台访问限制，也相当于锁定版本），生成本地 CA 并启动服务。

2. **信任本地 CA**（上一步会打印这条命令，需要输入开机密码）：
   ```bash
   sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$HOME/Library/Application Support/SiriLLM-Bridge/ca.pem"
   ```

3. **Clash Verge**：
   - 打开「虚拟网卡模式（TUN）」；
   - 订阅 → 全局扩展脚本（Script）→ 编辑，把 [clash-verge-script.js](clash-verge-script.js) 整段粘贴进去保存。

4. **打开设置面板**：Mac 浏览器访问 `https://oauth2-open.qianwen.com/gateway/oauth/banned`（建议存成书签），填专用的限额 API Key，测试、保存。然后对 Siri 提问试试。

## 日常

| 想做什么 | 怎么做 |
| --- | --- |
| 某一项切回千问 | 设置面板「接管」页关掉对应开关 |
| 全部切回千问 | Clash Verge 里删掉/停用这段扩展脚本（桥接可以继续跑） |
| 看日志 | `tail -f ~/Library/Logs/SiriLLM-Bridge.log` |
| 升级到仓库新版本 | `npm run build` 后重新执行 `zsh mac-bridge/install-launchd.sh`（设置和密钥保留） |
| 卸载 | `zsh mac-bridge/uninstall-launchd.sh`（加 `--purge` 连数据一起删），再删 Clash 脚本和钥匙串里的 CA |
| 前台临时跑（调试） | `node mac-bridge/bridge.mjs`，`SIRI_BRIDGE_LOG=debug` 看更多 |

## 安全设计

- **只监听 `127.0.0.1`**，局域网访问不到；除了三个千问主机，任何 CONNECT 一律 403，不是开放代理。
- **本地 CA 带名称约束（critical）**：只能签 `qianwen.com` 和千问图片主机的证书，并排除 IP，即使 CA 私钥泄露也冒充不了其他网站。
- CA 私钥、证书、设置（含 API Key）、会话都在 `~/Library/Application Support/SiriLLM-Bridge`，目录 0700、文件 0600，不进仓库。
- 脚本跑在 Shadowrocket 兼容的沙盒里，沿用定制版的全部加固（随机存储前缀、面板令牌只放行顶层导航、换址保护、画图外链防 SSRF）。
- 日志不记请求路径的查询参数和请求体。
- 防回环规则 `AND,((PROCESS-NAME,node),(DOMAIN,…)),DIRECT` 只对这三个主机生效。

## 已知限制

- 相机「视觉智能」是 iPhone 功能，Mac 上不会触发。
- 设置和密钥与手机互不同步（各存各的）。
- 回答仍是整段返回（与手机一致）；真流式输出属于后续可选升级。
- 防回环规则按进程名 `node` 匹配：如果你还有别的 node 程序要访问这三个千问主机，它们也会直连（一般不会有）。
