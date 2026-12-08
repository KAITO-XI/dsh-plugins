# Draft Keeper

Keeps the unsent draft of a session that has not started yet, so switching
sessions or workspaces no longer throws away what was typed.

## The problem it fixes

On the **New Session** page the composer is the only place the next message
exists: nothing has been sent, so nothing is in the session log. A draft typed
there is gone once the view moves to another session or another workspace, and
returning to the workspace shows an empty composer. This bundle keeps that text
per workspace and puts it back.

## What this bundle does

`client.js` registers one invisible entry in the composer's overlay seat
(`conversation.input.overlay`), which exists for the New Session hero and for a
running conversation alike. That entry watches the live input state of the
session it renders for and keeps one stash per workspace:

- **Mirror** — while the session has not sent its first message, every settled
  keystroke is copied into a workspace-scoped stash (quiet period 250 ms; a
  view change flushes the pending copy).
- **Restore** — when a session without a first message opens with an empty
  composer, the stash of that workspace is written back through the composer's
  own `inputActions.setDraft`. Restore needs a composer that never held text in
  that view: it is skipped while the composer is busy, while attachments exist,
  and as soon as anything has been typed or deleted there.
- **Release** — the stash is dropped when the session sends its first message,
  when the user empties a draft that had text (also when leaving the view
  inside that quiet period), or after 3 days.

Sessions that already contain messages are never seeded: their drafts stay
under DSH's own per-session mechanism, and a stray workspace copy can never
overwrite typed text there.

## Storage

    localStorage["dsh.draft-keeper.v1"] =
      { "version": 1, "entries": { "<workspace path>": { "text", "owner", "cwd", "at" } } }

One record per workspace path: the session's working directory, normalized to
forward slashes. The stash is that whole browser record, and each of its entries
is one saved draft. It keeps at most 20 workspaces, does not mirror drafts
longer than 20 000 characters, and retries a write the browser quota rejects
with only the newest record. Nothing leaves the browser and nothing is written
to the session log, so the stash is a derived cache: deleting the key is always
safe. The records survive a browser restart; they are read by the workspace
path, so two workspaces that point at the same directory share one stash.

## Limitations

- Plain text only. Attachments, images, inline reference chips, and quotes are
  not part of the stash; a draft that mixes them is restored as its text.
- Only sessions without a first message. A draft in a long conversation is
  DSH's own per-session draft.
- Picking another workspace from the New Session page moves the draft into that
  workspace; the copy kept for the workspace it left is only dropped when the
  composer reports the move as an emptied draft, so a duplicate can remain and
  reappear there.
- Per browser and profile: another browser or a cleared site-data store starts
  with no stash.
- The plugin writes no visible UI. Turning it off in **Plugins** stops the
  restore; the saved copies stay in browser storage until site data is cleared,
  and the key above can be deleted independently.

## Files

| File | Purpose |
|---|---|
| `index.js` | Host half: the bundle has no Host behavior. |
| `client.js` | Client half: the workspace-scoped draft mirror. |
| `cordis.patch.yml` | Inserts the bundle row. |
| `locale/en.json`, `locale/zh.json` | Plugin Manager title and description. |
| `icon.svg` | Row icon. |
| `test/run-all.mjs` | Behaviour check: `node test/run-all.mjs` (logic only, not browser verification). |
