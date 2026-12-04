# Comms Hub widget

A floating macOS widget that shows everything waiting on you, in one list, newest first:
unread Slack DMs, group DMs, threads and @mentions, unread mail, unread Teams chats, and follow-ups you
promised ("on it", "will check") but haven't delivered yet. Unread channels without a mention sit in a second section.

- Click a row to open it in the hub's web UI; ✓ marks it read; ✦ / ✎ hand it to Claude Code to research or draft a reply (nothing is sent)
- Optional Claude triage (✦ sort) scores each item for "needs my action" using headless `claude -p --model haiku`
- Behind it: a small local Node server with a keyboard-first web UI on `http://localhost:4777` (Slack, mail, Teams, calendar, files, Jira)

![How it works: sources feed a local Node hub, which serves the widget, web UI, CLI and Claude Code](docs/how-it-works.svg)

**Sources are your choice.** Use Slack only, Microsoft 365 only, Jira only, or any combination. Tabs and widget
rows for sources you leave off don't appear.

Everything runs on your machine. The server listens only on `127.0.0.1`, and your tokens stay in `.env` (mode 600, gitignored).

## Quick start

Requires macOS (for the widget), Node 20+, and Xcode command line tools (`xcode-select --install`).

```bash
git clone <this repo> ~/comms-hub && cd ~/comms-hub
./setup.sh
```

`setup.sh` asks which sources you want, asks only for those credentials, writes `.env`, runs `npm ci`, builds the
widget, and can register both the server and widget to start at login (launchd). Run it again any time to add or
remove a source; existing values are kept as defaults and the old `.env` is saved as `.env.bak`.

Manual alternative: `cp .env.example .env`, set `HUB_SOURCES` (e.g. `slack` or `slack,m365,jira`) and the matching
credentials, then `npm ci && npm start` and `./widget/build.sh && widget/widget`.

## Getting credentials

### Slack
1. https://api.slack.com/apps → **Create New App → From a manifest** → pick the workspace → paste `slack-app-manifest.json`.
2. **Basic Information → App-Level Tokens → Generate**, scope `connections:write`. That's `SLACK_APP_TOKEN` (`xapp-…`), used for live updates.
3. **Install App → Install to Workspace**. The **User OAuth Token** is `SLACK_USER_TOKEN` (`xoxp-…`).

The tokens act as you, so treat them like passwords. Your workspace may need an admin to approve the app.

### Microsoft 365 (Outlook mail, Teams, calendar, files)
1. Entra admin center → **App registrations → New**: single tenant, **public client**, redirect
   `https://login.microsoftonline.com/common/oauth2/nativeclient`, **Allow public client flows = Yes**.
2. Put the application (client) ID and directory (tenant) ID in `MAIL_CLIENT_ID` / `MAIL_TENANT_ID`.
3. Open the **mail** tab and click **sign in** (device code). Reading Teams channels needs admin consent on that screen.
   The refresh token is cached in `mail-token.json` (gitignored, mode 600). Each machine signs in once.

One app registration can be shared by the whole team; each person signs in as themselves.

### Jira Cloud
API token from https://id.atlassian.com/manage-profile/security/api-tokens, plus your site URL and email.
A second site can be added with the `JIRA2_*` variables in `.env`.

## Widget

- Polls `/api/unacked` every 15 s and listens to `/events` for instant refresh
- Header click collapses/expands; drag anywhere to move
- Points at `http://localhost:4777` by default; set `HUB_URL` in its environment to change
- Rebuild after editing: `./widget/build.sh`
- `alarm/` is the optional all-screens overlay the server can show for urgent alerts

## Optional: Claude Code

- ✦ / ✎ in the widget and **ask claude** (`Q`) in the UI open VS Code on `HUB_CLAUDE_WORKSPACE` with a prefilled Claude
  prompt; nothing is sent until you press Enter
- Triage scoring uses `CLAUDE_BIN` (default `~/.local/bin/claude`). `HUB_USER_NAME` and `HUB_NOTES_FILE` give it context
- Skill: `mkdir -p ~/.claude/skills/comms-hub && cp claude-skill/SKILL.md ~/.claude/skills/comms-hub/`
- CLI: `node hub.mjs triage`, `who <name>`, `link <url>`… (see the header of `hub.mjs`). Anything that sends needs `--yes`

## Stop / uninstall

```bash
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/local.comms-hub.widget.plist
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/local.comms-hub.plist
rm ~/Library/LaunchAgents/local.comms-hub*.plist
```

## What's never committed

`.env`, `mail-token.json`, `cache.json`, `seen.json`, logs, built binaries and `claude-briefs/` are gitignored.
Check with `git status --ignored` before you push.

## Layout

| file | what |
|---|---|
| `widget/widget.swift` | the floating widget (AppKit) |
| `alarm/alarm.swift` | all-screens alert overlay |
| `setup.sh` | source picker, `.env`, dependencies, build, launchd |
| `server.js` | HTTP server, Slack (Web API + Socket Mode), `/api/unacked` for the widget, source switches, Claude hand-off |
| `mail.js`, `m365.js` | Microsoft Graph: sign-in, mail, calendar, files, Teams |
| `jira.js` | Jira Cloud, multi-site |
| `public/` | the web UI |
| `hub.mjs` | CLI over the local API |
| `claude-skill/SKILL.md` | Claude Code skill |
