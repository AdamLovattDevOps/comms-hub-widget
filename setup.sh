#!/usr/bin/env bash
# Interactive setup: choose which sources to use (Slack, Microsoft 365, Jira — any combination),
# write .env, install dependencies, build the macOS widget, and optionally keep both running at login.
# Safe to run again: existing .env values are offered as defaults and kept unless you change them.
set -euo pipefail
cd "$(dirname "$0")"
DIR="$(pwd)"
ENV="$DIR/.env"

b=$'\e[34m'; g=$'\e[32m'; y=$'\e[33m'; r=$'\e[31m'; n=$'\e[0m'
say() { printf '%s\n' "$*"; }

command -v node >/dev/null || { say "${r}Node 20+ is required (brew install node).${n}"; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ] || { say "${r}Node 20+ is required.${n}"; exit 1; }

# current value from .env, if any
cur() { [ -f "$ENV" ] && grep -E "^$1=" "$ENV" | tail -1 | cut -d= -f2- || true; }
ask() { # ask VAR "prompt" [secret]
  local v d; d="$(cur "$1")"
  if [ "${3:-}" = secret ] && [ -n "$d" ]; then read -r -s -p "  $2 [keep existing]: " v; echo
  elif [ "${3:-}" = secret ]; then read -r -s -p "  $2: " v; echo
  else read -r -p "  $2${d:+ [$d]}: " v; fi
  printf -v "$1" '%s' "${v:-$d}"
}
yn() { local a; read -r -p "$1 [${2:-n}] " a; a="${a:-${2:-n}}"; [[ "$a" =~ ^[Yy] ]]; }

say "${b}Comms hub setup${n}"
say "Pick your sources. Any combination works; Slack-only is fine."
cs="$(cur HUB_SOURCES)"
def() { [[ ",$cs," == *",$1,"* ]] && echo y || { [ -z "$cs" ] && [ "$1" = slack ] && echo y || echo n; }; }
SRC=()
yn "  Slack?                                       " "$(def slack)" && SRC+=(slack)
yn "  Microsoft 365 (Outlook, Teams, calendar, files)?" "$(def m365)" && SRC+=(m365)
yn "  Jira Cloud?                                  " "$(def jira)" && SRC+=(jira)
[ ${#SRC[@]} -gt 0 ] || { say "${r}Pick at least one source.${n}"; exit 1; }
HUB_SOURCES="$(IFS=,; echo "${SRC[*]}")"

has() { [[ ",$HUB_SOURCES," == *",$1,"* ]]; }
if has slack; then
  say "${b}Slack${n}: create the app from slack-app-manifest.json (README → Slack), then paste the tokens."
  ask SLACK_USER_TOKEN "User OAuth token (xoxp-…)" secret
  ask SLACK_APP_TOKEN "App-level token (xapp-…, live updates)" secret
  [[ "$SLACK_USER_TOKEN" == xoxp-* ]] || say "${y}  warning: user token usually starts with xoxp-${n}"
fi
if has m365; then
  say "${b}Microsoft 365${n}: Entra app registration, public client (README → Microsoft 365)."
  ask MAIL_CLIENT_ID "Application (client) ID"
  ask MAIL_TENANT_ID "Directory (tenant) ID"
  ask MAIL_SHARED "Shared mailboxes, comma separated (optional)"
fi
if has jira; then
  say "${b}Jira${n}: API token from https://id.atlassian.com/manage-profile/security/api-tokens"
  ask JIRA_BASE_URL "Site URL (https://your-site.atlassian.net)"
  ask JIRA_EMAIL "Your Atlassian email"
  ask JIRA_API_TOKEN "API token" secret
  ask JIRA_LABEL "Short label for this site"
  JIRA_LABEL="${JIRA_LABEL:-jira}"
fi
say "${b}Optional${n} (enter to skip)"
ask HUB_USER_NAME "Your name (used in Claude triage prompts)"
ask HUB_NOTES_FILE "Notes file describing your current work, for triage context"

# write .env: keep any keys this script doesn't manage, replace the ones it does
[ -f "$ENV" ] && cp "$ENV" "$ENV.bak"
umask 077
tmp="$(mktemp)"
KEYS=(HUB_SOURCES SLACK_USER_TOKEN SLACK_APP_TOKEN MAIL_CLIENT_ID MAIL_TENANT_ID MAIL_SHARED JIRA_BASE_URL JIRA_EMAIL JIRA_API_TOKEN JIRA_LABEL HUB_USER_NAME HUB_NOTES_FILE)
[ -f "$ENV" ] && grep -vE "^($(IFS='|'; echo "${KEYS[*]}"))=" "$ENV" > "$tmp" || true
for k in "${KEYS[@]}"; do v="${!k-}"; [ -n "$v" ] && printf '%s=%s\n' "$k" "$v" >> "$tmp"; done
mv "$tmp" "$ENV"; chmod 600 "$ENV"
say "${g}wrote .env${n} (sources: $HUB_SOURCES)"

say "${b}Installing dependencies${n}"
npm ci --silent

if [ "$(uname)" = Darwin ]; then
  say "${b}Building widget${n}"
  ./widget/build.sh
  if yn "Start the hub and widget at login (launchd)?" y; then
    LA="$HOME/Library/LaunchAgents"; mkdir -p "$LA"
    NODE="$(command -v node)"
    plist() { # label program args...
      local f="$LA/$1.plist"; shift
      { echo '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
        echo "<plist version=\"1.0\"><dict><key>Label</key><string>$(basename "$f" .plist)</string><key>ProgramArguments</key><array>"
        for a in "$@"; do echo "<string>$a</string>"; done
        echo "</array><key>WorkingDirectory</key><string>$DIR</string><key>RunAtLoad</key><true/><key>KeepAlive</key><true/>"
        echo "<key>StandardOutPath</key><string>$DIR/$(basename "$f" .plist).log</string><key>StandardErrorPath</key><string>$DIR/$(basename "$f" .plist).log</string></dict></plist>"; } > "$f"
      launchctl bootout "gui/$(id -u)" "$f" 2>/dev/null || true
      launchctl bootstrap "gui/$(id -u)" "$f"
    }
    plist local.comms-hub "$NODE" "$DIR/server.js"
    plist local.comms-hub.widget "$DIR/widget/widget"
    say "${g}running${n}: http://localhost:4777 and the widget. Logs: $DIR/local.comms-hub*.log"
  fi
else
  say "${y}Widget is macOS-only; the web UI still works.${n}"
fi

say "${g}Done.${n} Start manually with: npm start   →  http://localhost:4777"
has m365 && say "Next: open the mail tab and click \"sign in\" (device code, once per machine)."
exit 0
