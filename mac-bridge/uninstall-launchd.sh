#!/bin/zsh
# 停止并卸载后台服务。默认保留数据目录（设置、密钥、证书）；加 --purge 一并删除。
set -euo pipefail
LABEL="com.highway-data.siri-llm-bridge"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
HOME_DIR="${SIRI_BRIDGE_HOME:-$HOME/Library/Application Support/SiriLLM-Bridge}"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$PLIST"
echo "已停止并移除后台服务。"

if [[ "${1:-}" == "--purge" ]]; then
  rm -rf "$HOME_DIR"
  echo "已删除数据目录：$HOME_DIR"
  echo "别忘了从系统钥匙串删除本地 CA："
  echo '  sudo security delete-certificate -c "SiriLLM Bridge Local CA" /Library/Keychains/System.keychain'
else
  echo "数据目录保留在：$HOME_DIR（加 --purge 可一并删除）"
fi
echo "记得在 Clash Verge 里删掉 Siri 的扩展脚本，否则这三个千问主机会连不上。"
