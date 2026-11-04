# WSL Workspaces

Adds project directories that live inside a WSL distribution to DSH as
workspaces, and opens a terminal at any session's working path — a WSL shell for
a WSL directory, Windows Terminal/PowerShell for a Windows directory.

A DSH workspace is the directory a session starts in, so a WSL project becomes
selectable in the sidebar and new sessions run against the Windows UNC spelling
the Host already accepts.

## Use

**Sidebar action** — the “WSL 项目” button beside Settings at the bottom of the
sidebar opens a panel with two fields:

- **发行版 / Distribution** — the WSL distribution name, e.g. `Ubuntu-22.04`.
- **项目路径 / Project path** — a Linux absolute path such as
  `/home/you/work/project`, or a complete UNC path such as
  `\\wsl.localhost\Ubuntu-22.04\home\you\work\project`.

A UNC path fills the distribution automatically. `浏览…` opens the host
directory chooser when the deployment has one; otherwise the panel browses WSL
folders inline. `添加工作区` registers the directory; an existing registration
is reused instead of duplicated.

**Terminal buttons** — open an operating-system terminal at a session's current
working directory from either surface:

- The terminal icon in the session header (wide layouts), next to “Open In…”.
- The session row's “...” menu → **打开 WSL 终端 / 打开 Windows 终端**. This
  entry works in narrow layouts where the conversation header is hidden.

The Host chooses the launcher from the working directory:

- A WSL directory (`\\wsl.localhost\<distro>\…`) opens
  `wsl.exe -d <distro> --cd <linux path>` directly. Windows Terminal is not
  used here because it re-parses a nested `wsl.exe -d` command line as its own
  `-d` and drops `--cd`; the console launch still opens in the user's default
  terminal on Windows 11.
- A Windows directory opens `wt.exe -d <path>`, falling back to PowerShell or
  `cmd.exe` started in that directory.
- A non-WSL UNC directory falls back to `cmd.exe /K pushd <path>`.

The buttons derive the path from the session list, so they follow a session whose
working directory was changed with `working_directory`. Failures appear in a
small popover under the header button, or inside the menu row.

**Agent tool** — `wsl_add_workspace` does the workspace registration from chat:

```
wsl_add_workspace({ path: "/home/you/work/project", distro: "Ubuntu-22.04" })
```

`distro` may be omitted when `Config.defaultDistro` is set (it defaults to
`Ubuntu-22.04` in `cordis.patch.yml`).

## Host route

`POST /wsl-workspaces/terminal` accepts `{ "path": "<existing directory>" }`.
The route is gated by the composition's `connection.requestRejection` (the same
host/origin and login-token fence as `open-in-app`), validates an existing
directory, classifies WSL vs Windows, and spawns a detached launcher with an
environment allowlist that never forwards API keys, tokens, or passwords.
Responses are `{ "ok": true, "kind": "wsl"|"windows"|"unc"|"native", "launcher": "…" }`
or `{ "ok": false, "error": "…" }`.

## Requirements

- Windows Host, with the WSL distribution reachable through
  `\\wsl.localhost\<distro>` (or the legacy `\\wsl$\<distro>`).
- The target directory must already exist.
- Workspace paths are stored as their canonical UNC spelling, so the workspace
  is the same one the Host sees when it resolves the directory.
- Windows Terminal (`wt.exe`) is preferred when installed; PowerShell/cmd and
  `wsl.exe` are the fallbacks.

## Files

| File | Purpose |
| --- | --- |
| `index.js` | Host plugin: the `wsl_add_workspace` tool, WSL path translation, and the `/wsl-workspaces/terminal` launcher route. |
| `client.js` | Browser plugin: sidebar-foot WSL panel and the session-header terminal button. |
| `cordis.patch.yml` | Bundle patch inserting the plugin row and its `defaultDistro`. |
| `locale/*.json` | Plugin Manager display metadata. |
| `icon.svg` | Plugin artwork. |
