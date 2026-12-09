# stagedoor

One shared set of Playwright browsers for every Claude Code session on your machine.

[Playwright MCP](https://github.com/microsoft/playwright-mcp) is useful for browser work, and it gets expensive when you run several sessions. Each session starts its own server process for every browser profile you registered. On a Windows machine with ten profiles, two open sessions held 2.7 GB in server processes that were doing nothing.

This gateway replaces them with one small process. Browsers are shared, servers start when a session uses them, and two sessions can't drive the same browser at once.

## What you get

- **One Chrome per profile.** Every session shares it, and its sign-in stays.
- **Servers on demand.** A profile's Playwright server starts on the first tool call, in about half a second. It stops after 30 idle minutes.
- **A busy check.** The first session to use a profile claims it. Any other session gets a clear "profile is busy" error, and nothing happens in the browser.
- **One command to add a browser.** `pw-new.ps1` picks a port, creates the profile, registers it with Claude Code and opens it for sign-in.

## Memory

Measured on one Windows 11 machine with ten profiles.

| Setup | Memory |
|---|---|
| Stock: each session runs its own server per profile | 1.4 GB per open session |
| Gateway, nothing in use | 59 MB |
| Gateway, per profile in use | about 105 MB more |

The gateway's cost stays flat as you open more sessions. Chrome's own memory is the same either way.

## How it works

```
Claude session A ─┐
Claude session B ─┼─►  gateway (one Node process)  ─►  Playwright MCP server  ─►  headless Chrome
Claude session C ─┘    localhost:<port+100>/mcp        one per profile,           one per profile,
                                                       started on demand          always signed in
```

Each profile has three ports. With the defaults, the first profile uses:

| Port | What listens |
|---|---|
| 9331 | Chrome's debugging port |
| 9431 | The gateway. Sessions connect here. |
| 9531 | The Playwright server, reached only through the gateway |

The gateway answers a session's startup handshake from a saved copy, so opening a session starts nothing. When a server has stopped, the gateway starts it again behind the session, and the session keeps working.

## Requirements

- Windows 10 or 11
- PowerShell 7 (`pwsh`)
- Node.js 18 or newer
- Google Chrome
- Claude Code, for the automatic registration

Tested with Claude Code, Node 24 and `@playwright/mcp` 0.0.83.

## Install

### As a Claude Code plugin

In Claude Code:

```
/plugin install stagedoor --marketplace sysangel/stagedoor
```

The plugin starts your browsers and the gateway when a session opens. It also adds two skills:

- `stagedoor:manage` adds, starts, stops and re-signs profiles. Ask Claude to "add a stagedoor browser profile called work".
- `stagedoor:browse` teaches agents the sharing rules: open your own tab, close it when done, and wait when a profile is busy.

### From a clone

```powershell
git clone https://github.com/sysangel/stagedoor.git
cd stagedoor
```

Then run the scripts yourself, as shown below.

Both ways keep their settings in `~/.stagedoor/profiles.json`, created on first run. If Chrome is installed somewhere unusual, fix the `chrome` path in that file.

## Add a browser profile

Use one profile per signed-in identity: one for work, one for a client, one for a vendor portal. With the plugin, ask Claude to add one. From a clone:

```powershell
pwsh ./pw-new.ps1 work -Purpose "Work admin portals" -Url https://portal.example.com
```

This opens a visible Chrome window. Sign in, then put the browser back in headless mode:

```powershell
pwsh ./pw-up.ps1 work -Restart
```

Restart your Claude Code sessions. They now have a `playwright_work` server.

For a site that needs no sign-in, add `-NoSignIn`. The profile starts headless and no window opens.

## Daily use

| Command | What it does |
|---|---|
| `pwsh ./pw-up.ps1 all` | Starts every browser and the gateway. Safe to run any time. |
| `pwsh ./pw-up.ps1 -Status` | Shows each browser, whether its server is awake, and who holds it. |
| `pwsh ./pw-up.ps1 work -SignIn` | Reopens a profile as a visible window so you can sign in again. |
| `pwsh ./pw-up.ps1 work -Restart` | Puts it back in headless mode. |
| `pwsh ./pw-up.ps1 all -Register` | Points Claude Code's registrations at the gateway again. |
| `pwsh ./pw-up.ps1 all -Stop` | Closes the browsers and stops the gateway. |

`asleep` in the status table is normal. It means no session has used that profile lately.

## Start at logon

The plugin starts everything when a Claude Code session opens. For a clone, or to have the browsers up before your first session, add a logon task:

```powershell
$action  = New-ScheduledTaskAction -Execute 'pwsh.exe' -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PWD\pw-up.ps1`" all"
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
Register-ScheduledTask -TaskName 'stagedoor' -Action $action -Trigger $trigger
```

Run it from the repo folder. It needs no admin rights.

## The busy check

A session claims a profile with its first tool call. The claim ends when one of these happens:

- The session closes a tab (`browser_tabs` with action `close`).
- The session ends. The profile frees about ten seconds later.
- 180 seconds pass with no tool call.

Give your agents two rules: open your own tab first, and close it when you finish. Closing the tab is what frees the profile for the next session.

An agent that gets the busy error should wait a minute and try once, or report it.

To see who holds a profile:

```powershell
curl http://127.0.0.1:9431/status
```

## Settings

All in `~/.stagedoor/profiles.json`. Set `STAGEDOOR_HOME` to keep it somewhere else.

| Setting | Default | Meaning |
|---|---|---|
| `chrome` | Program Files path | Path to `chrome.exe` |
| `profilesRoot` | `~/.stagedoor` | Where profile data, logs and the Playwright install live |
| `mcpPackage` | `@playwright/mcp@0.0.83` | The Playwright MCP version to run. Pin a version. |
| `basePort` | 9331 | Debugging port of the first profile |
| `mcpPortOffset` | 100 | Gateway port is the browser port plus this |
| `mcpInternalOffset` | 200 | Server port is the browser port plus this |
| `leaseIdleSeconds` | 180 | How long a silent session keeps its claim |
| `serverIdleMinutes` | 30 | How long an unused server stays awake |

The gateway reads the file again every ten seconds, so new profiles need no restart. After you change `pw-gateway.mjs` or `mcpPackage`, run `pw-up.ps1 all -Stop` and then `pw-up.ps1 all`.

Logs: `<profilesRoot>/_mcp/gateway.log` records every claim, release and block.

## Test it

With a profile running on the default ports:

```powershell
node tests/busy-check.mjs 9431
```

Two test clients share the profile. The second is refused until the first closes its tab.

## Uninstall

```powershell
pwsh ./pw-up.ps1 all -Stop
claude mcp remove playwright_work -s user
Unregister-ScheduledTask -TaskName 'stagedoor' -Confirm:$false
```

Run the `claude mcp remove` line once per profile. With the plugin, also run `/plugin uninstall stagedoor`. Deleting `~/.stagedoor` removes the profiles and their sign-ins.

## Limits

- The scripts are Windows only. The gateway is plain Node with no dependencies.
- Other MCP clients can connect to the same URL. Only Claude Code is tested.
- The gateway and Chrome's debugging port listen on 127.0.0.1 with no password. Any program on your machine can drive the signed-in browsers.
- The busy check separates sessions. Sub-agents of one session share a connection, so run one browser agent per profile inside a session.
- Browsers keep running. Only the servers stop when idle.
- The first time a client connects after install, each profile's server starts once so the gateway can save its handshake.
- Sites that block headless Chrome will block these browsers too.
- With the plugin, the first session after a reboot starts the gateway while Claude Code is connecting. Its first connection can fail and then recover on retry. A logon task avoids this.

## License

MIT
