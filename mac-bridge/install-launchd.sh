#!/bin/zsh
# 把桥接装成登录自启的后台服务（launchd 用户级 LaunchAgent，不需要 sudo）。
# 会把 mac-bridge、dist、src/constants.mjs 复制到 ~/Library/Application Support/SiriLLM-Bridge/app：
#  - 避开 macOS 对「下载」文件夹的隐私限制（后台进程读 ~/Downloads 会被拒绝）；
#  - 相当于锁定当前版本：仓库以后再改，不会悄悄影响正在跑的桥接，重新执行本脚本才升级。
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
HOME_DIR="${SIRI_BRIDGE_HOME:-$HOME/Library/Application Support/SiriLLM-Bridge}"
APP="$HOME_DIR/app"
PORT="${SIRI_BRIDGE_PORT:-18443}"
LABEL="com.highway-data.siri-llm-bridge"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/SiriLLM-Bridge.log"
NODE="$(command -v node || true)"

if [[ -z "$NODE" ]]; then echo "没找到 node，请先安装 Node.js 20.3 及以上"; exit 1; fi
for f in request account image web; do
  [[ -f "$REPO/dist/SiriLLM.$f.js" ]] || { echo "缺少 dist/SiriLLM.$f.js，请先在仓库里执行 npm run build"; exit 1; }
done

mkdir -p "$HOME_DIR" && chmod 700 "$HOME_DIR"
rm -rf "$APP.new" && mkdir -p "$APP.new/src" "$APP.new/dist" "$APP.new/mac-bridge"
cp -R "$REPO/mac-bridge/bridge.mjs" "$REPO/mac-bridge/lib" "$REPO/mac-bridge/clash-verge-script.js" "$APP.new/mac-bridge/"
cp "$REPO/dist/"SiriLLM.*.js "$APP.new/dist/"
cp "$REPO/src/constants.mjs" "$APP.new/src/"
rm -rf "$APP" && mv "$APP.new" "$APP"

SIRI_BRIDGE_HOME="$HOME_DIR" "$NODE" "$APP/mac-bridge/bridge.mjs" init

mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE</string>
    <string>$APP/mac-bridge/bridge.mjs</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>SIRI_BRIDGE_HOME</key><string>$HOME_DIR</string>
    <key>SIRI_BRIDGE_PORT</key><string>$PORT</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
sleep 1
if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null; then
  echo "\n✅ 桥接已在后台运行：127.0.0.1:$PORT（日志：$LOG）"
else
  echo "\n⚠️ 桥接没有响应，请查看日志：$LOG"
fi
echo "下一步：信任上面打印的本地 CA → 在 Clash Verge 粘贴扩展脚本并打开 TUN → 浏览器打开 https://oauth2-open.qianwen.com/gateway/oauth/banned"
