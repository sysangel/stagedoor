---
name: browse
description: Rules for working in a stagedoor shared browser through a playwright_<profile> MCP server. Use before the first browser tool call on one of those servers, and when a tool returns a "profile is busy" error.
---

# Work in a shared browser

Other Claude Code sessions use the same browsers. Follow these rules on every
`playwright_<profile>` server.

1. Open your own tab first with `browser_tabs` (action `new`). Work only in that tab.
2. Close that tab with `browser_tabs` (action `close`) when you finish. Closing it frees the
   profile for the next session.
3. Never call `browser_close`. Never close or change a tab you did not open.
4. Use each profile only for the site or account it was made for.

## The busy check

One session can use a profile at a time. Your first tool call claims it. The claim ends when you
close your tab, about ten seconds after your session ends, or after 180 seconds with no tool call.

If a tool returns a "profile is busy" error, another session holds the profile and nothing
happened in the browser. Wait a minute and try once. If it is still busy, tell the user. Do not
retry in a loop, and do not stop the gateway or the browser to free it.

Inside one session, run one browser agent per profile at a time. Different profiles can run in
parallel.

## Sign-in pages

The profiles keep their sign-ins. If a page asks for a password, a code or a phone approval, stop
and tell the user. Do not type credentials unless the user tells you to in this conversation.
