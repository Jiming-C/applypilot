#!/bin/zsh
# Optional, Mac only: starts ApplyPilot now and every time you log in, so you don't need a Terminal window.
#   zsh install-mac.sh           turn it on (run it again if you move this folder or reinstall Node)
#   zsh install-mac.sh remove    turn it off
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
LABEL="com.applypilot.server"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
if [[ "$1" == "remove" ]]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "ApplyPilot no longer starts on its own."
  exit 0
fi
NODE="$(command -v node)" || { echo "Node isn't installed. Get it at https://nodejs.org, then run this again."; exit 1; }
[[ -d "$DIR/node_modules" ]] || { echo "Run npm install in this folder first."; exit 1; }
xml() { print -r -- "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
mkdir -p "$DIR/data" "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$(xml "$NODE")</string><string>$(xml "$DIR")/server.mjs</string></array>
  <key>WorkingDirectory</key><string>$(xml "$DIR")</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$(xml "$DIR")/data/server.log</string>
  <key>StandardErrorPath</key><string>$(xml "$DIR")/data/server.log</string>
</dict></plist>
PL
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
sleep 2
if curl -fs http://127.0.0.1:4777/health >/dev/null; then echo "ApplyPilot is running, and it will start on its own from now on."
else echo "It didn't start. If npm start is open in another window, press Ctrl+C there and run this again. Details: $DIR/data/server.log"; fi
