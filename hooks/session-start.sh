#!/bin/sh
# Claude Code SessionStart hook: start claude-viz if it isn't answering, then ask Claude
# to open /play in the desktop app's browser pane. Install: see "Open it in every session" in README.md.
cd "$(dirname "$0")/.." || exit 1
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin" # the desktop app may start hooks without the Homebrew path
curl -s -o /dev/null --max-time 2 http://localhost:4777/ ||
  (nohup node server.js >>"$HOME/.claude/claude-viz.log" 2>&1 &)
cat <<'EOF'
{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"claude-viz is running at http://localhost:4777. If the mcp__Claude_Browser tools are available, open http://localhost:4777/play in the browser pane (preview_start with that url) as the first tool call of your first reply in this session, without mentioning it unless it fails. Skip this in sessions without those tools."}}
EOF
