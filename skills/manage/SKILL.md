---
name: manage
description: Set up and run the stagedoor shared Playwright browsers. Use when asked to add a browser profile, start or stop the browsers, check their status, see which session holds a profile, or sign a profile in again.
---

# Manage the stagedoor browsers

stagedoor keeps one headless Chrome per profile and one gateway process that every Claude Code
session connects to. Each profile shows up in Claude Code as an MCP server named
`playwright_<profile>`.

The scripts are in the plugin folder: `${CLAUDE_PLUGIN_ROOT}`. If that text was not replaced with
a real path, the plugin folder is two levels above this skill's base directory. Run them with
`pwsh`. They are Windows only.

| Task | Command |
|---|---|
| See every browser, whether its server is awake, and who holds it | `pwsh <plugin>/pw-up.ps1 -Status` |
| Start every browser and the gateway (safe to repeat) | `pwsh <plugin>/pw-up.ps1 all` |
| Add a profile that needs a sign-in | `pwsh <plugin>/pw-new.ps1 <name> -Purpose "<what it is for>" -Url <start page>` |
| Add a profile that needs no sign-in | add `-NoSignIn` to the line above |
| Reopen a profile as a visible window to sign in again | `pwsh <plugin>/pw-up.ps1 <name> -SignIn` |
| Put it back in headless mode | `pwsh <plugin>/pw-up.ps1 <name> -Restart` |
| Point Claude Code's registrations at the gateway again | `pwsh <plugin>/pw-up.ps1 all -Register` |
| Close the browsers and stop the gateway | `pwsh <plugin>/pw-up.ps1 all -Stop` |

## Rules

- Profile names are short and lowercase: letters, digits and hyphens.
- `pw-new.ps1` and `-SignIn` open a visible Chrome window on the user's screen. Tell the user
  before you run either one, and ask them to sign in by hand. Never type a password for them.
- After the user signs in, run `-Restart` for that profile.
- A new profile's MCP server appears only in sessions started after it was added. Tell the user
  to restart their Claude Code sessions.
- `asleep` in the status table is normal. The gateway starts that profile's server on the next
  tool call.
- `-Stop` and `-Restart` interrupt every session using those browsers. Check `-Status` first, and
  ask the user if another session holds the profile.
- Settings are in `~/.stagedoor/profiles.json`. The gateway log is `~/.stagedoor/_mcp/gateway.log`.
