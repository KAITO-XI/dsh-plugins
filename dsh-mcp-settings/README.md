# MCP Settings

Adds **Settings → MCP 服务器** and **Settings → 会话权限**: a management page
for the shipped `@deepseek-ai/dsh-mcp-client` bridge, a one-switch permission
page over the shipped `@deepseek-ai/dsh-permission-presets` service, plus
matching agent tools.

## Why

DSH ships the MCP client and shared resource tools, but no configuration UI:
servers are normally added by hand as `@deepseek-ai/dsh-mcp-client` rows in a
profile patch. This bundle provides eight managed slot rows and one page that
configures, enables, and removes them.

## Use

Open **Settings → MCP 服务器**, then **添加服务器**:

- **stdio** — local command: `command`, arguments (one per line), optional
  working directory and `KEY=VALUE` environment lines.
- **streamable-http** — remote endpoint: `url` and optional `KEY=VALUE` header
  lines.

Saving writes the config override into the active profile's `cordis.patch.yml`
through the harness config editor, enables the slot, and reloads the MCP client
in place. Connected servers show their contributed tool count. **停用** keeps the
config and disconnects; **删除** returns the slot to its inert disabled state.

**测试连接** is available on every configured card and inside the add/edit form.
The Host mounts a short-lived in-memory MCP client for the candidate config,
waits for its initial connection and tool discovery, then removes it. The probe
uses a throwaway server namespace, never writes the profile, and never changes
the slot's enabled state. Success reports the discovered tool count; failure
reports the real startup error (for example `CONNECTION_CLOSED` or a spawn
`ENOENT`). A probe is bounded to 30 seconds.

Slots are the eight `mcp-server-1` … `mcp-server-8` rows inserted by this
bundle's `cordis.patch.yml`. They are ordinary `@deepseek-ai/dsh-mcp-client`
entries, so the same servers are also reachable from a hand-written patch.

## Session permissions (会话权限)

Open **Settings → 会话权限** to set the default permission preset for future
sessions in one switch, optionally applying it to every live session at the
same time:

- The preset list comes from the harness `permissionPresets` catalog
  (default: `workspace-write` and `danger-full-access`; other presets a
  profile configures appear too).
- **同时应用到当前运行中的会话** switches every live agent session to the
  selected preset in the same click, through the canonical permission events.
- Selecting `danger-full-access` shows a red warning and switches the apply
  button to a two-step confirm, mirroring the harness's own full-access
  confirmation.
- The default write goes through the harness settings service
  (`mutate("permission", …)` over the volatile `defaultPreset` field), so it
  lands in the profile patch exactly like the built-in settings form.
- **Stored (closed) sessions are never rewritten.** They keep their recorded
  permission when reopened; the page shows their count so the boundary is
  visible. Switch them individually inside each session (the native preset
  picker or the `/permission` command).

## Agent tools

`mcp_server_list`, `mcp_server_save`, `mcp_server_toggle`,
`mcp_server_remove`, and `mcp_server_test` manage the same slots. Tool output
masks environment and header values; the Settings page shows them for editing.
`mcp_server_test` accepts either a `slot` or an unsaved `config` and is
non-mutating.

`session_permissions_state` reads the permission switch state (catalog,
default, live sessions, stored count). `session_permissions_apply` sets the
default preset and optionally switches every live session; applying
`danger-full-access` requires `confirm: true`.

## Route

`POST /mcp-settings` with
`{ "action": "state" | "save" | "enable" | "disable" | "remove" | "test", "slot": 1, "config": { … } }`
behind the same browser-authentication fence as the rest of the GUI. The `test`
action accepts a `slot` or a `config` and returns
`{ "ok": true, "result": { "ok": …, "tools": …, "phase": …, "message": … }, … }`.

`POST /session-permissions` with `{ "action": "state" }` or
`{ "action": "apply", "preset": "workspace-write", "applyToLive": true }`
returns `{ "ok": true, "catalog": …, "live": …, "storedCount": … }` and for
`apply` additionally a `result` summary.

## Files

| File | Purpose |
| --- | --- |
| `index.js` | Host: slot management over `configEditor` + `pluginManager`, the session-permission switch over the `settings` + `permissionPresets` services, agent tools, `/mcp-settings` and `/session-permissions` routes. |
| `client.js` | Browser: the two Settings section pages. |
| `cordis.patch.yml` | Inserts the management plugin and the eight MCP client slots. |
| `locale/*.json` | Plugin Manager display metadata. |
| `icon.svg` | Plugin artwork. |
