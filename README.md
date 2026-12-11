# ccdeck

Persistent Claude Code sessions over SSH, with image paste, a file explorer and a Monaco editor.
Sessions live on the host in their own process, so closing the window, restarting or updating
ccdeck/VS Code, or dropping the SSH link never kills them.

```
browser app (xterm.js + Monaco)  ──ws──▶  local server (node, 127.0.0.1:7681, token)
                                              │  system `ssh` (your ~/.ssh/config, agent, keys)
                                              ▼
                              host: python3 ~/.ccdeck/bin/ccdeck-<hash>.py mux   (dies with ssh, fine)
                                              │ unix sockets
                                              ▼
                              holder process per session (setsid, detached) ── PTY ── claude
```

* **Holder** (`remote/ccdeck.py holder`): owns the PTY, always drains output into a 4 MB ring
  buffer, serves any number of clients on `~/.ccdeck/s/<id>.sock`. It needs nothing else alive.
* **Reattach** replays the ring buffer (terminal query replies are suppressed during replay) and
  jiggles the PTY size so Claude repaints.
* **Images**: Ctrl+V a screenshot, drag-drop a file, or use **Attach…**. The file is uploaded to
  `~/.ccdeck/uploads/` on the host and its path is pasted, so Claude shows `[Image #1]`. Uploads older than 14 days are pruned.
* **Shift+Enter** inserts a newline in Claude (sends ESC+CR).
* Remote needs only `python3` (3.8+, stdlib). The script is copied on first connect, versioned
  by hash, so old holders keep running after upgrades.

## Install / run

```
git clone https://github.com/zakery292/ccdeck.git ~/ccdeck
cd ~/ccdeck && git checkout "$(git tag -l 'v*' --sort=-v:refname | head -1)" && npm install
./bin/ccdeck install      # systemd user service + ~/.local/bin/ccdeck + app-menu launcher
ccdeck                    # opens the app window (Chrome --app)
```

Works on Linux and macOS. Needs node, python3, ssh and a Chromium browser (Chrome, Edge, Brave...).
On macOS `install` sets up a launchd agent (`dev.ccdeck.server`, starts at login) and
`~/Applications/ccdeck.app` (Spotlight: ccdeck). Hosts can be any mix of Linux and macOS.
In the terminal, Shift+drag (Option+drag on macOS) selects text even while Claude has the mouse.

### Updates

The server checks GitHub for a newer release (a `vX.Y.Z` tag) at start and every 6 hours.
When there is one, an **Update to vX.Y.Z** button appears in the status bar. It moves the checkout
to that tag, runs `npm install` if dependencies changed, and restarts the server. Sessions keep
running and the window reloads by itself. Log: `~/.config/ccdeck/update.log`. From a shell:
`ccdeck update --check`, `ccdeck update`, `ccdeck version`. A checkout with local edits or
unreleased commits is never updated. Remote hosts need nothing: the agent script is sent over ssh
by hash, so a host picks up the new one on its next connect.

Releasing (maintainer): commit, then `ccdeck release v1.2.3` bumps package.json, tags, pushes and
creates the GitHub release.

Hosts: **＋ host** in the sidebar takes an alias from `~/.ssh/config` or `user@host`
(stored in `~/.config/ccdeck/hosts.json`). Hosts must accept non-interactive key auth (BatchMode).

## Keys

| | |
|---|---|
| Ctrl+Shift+N | new session |
| Alt+1..9 | switch terminal tab |
| Ctrl+Shift+E | toggle editor pane |
| Ctrl+S | save file (warns if Claude changed it on disk) |
| Ctrl+C with selection / Ctrl+Shift+C | copy |
| Ctrl+V | paste text, or image → upload + path |

Closing a tab (×) only **detaches**. Kill a session from its right-click menu or the ✕ in the sidebar.

## CLI (on any host)

```
python3 ~/.ccdeck/ccdeck.py ls              # list sessions
python3 ~/.ccdeck/ccdeck.py attach <id>     # attach from a plain terminal, Ctrl-\ detaches
python3 ~/.ccdeck/ccdeck.py rm <id>
```

## Limits

* A host **reboot** kills the processes, but not the session: ccdeck remembers which Claude conversation each
  session was showing (from `~/.claude/sessions/<pid>.json`) and, when it next sees the session `lost`, restarts it
  under the same id with `claude --resume <conversation>` (same folder, same `--add-dir`s). Tabs reattach by themselves.
  Scrollback from before the reboot is gone; the conversation isn't. Plain shells are just restarted.
* If a host sets `KillUserProcesses=yes` in logind, sessions die when SSH logs out. That's off by default on Ubuntu/Debian.
* The editor is Monaco without language servers: syntax highlighting, search, multi-cursor; no go-to-definition.

## Tests

`test/persist.py` (holder survives mux death), `test/e2e.js` (survives server restart),
`test/ssh_e2e.js` (survives SSH drop, auto-reconnect), `test/cdp.js` (headless UI driver).
