# Fork: Tachy/imap-mcp-server

This fork of [nikolausm/imap-mcp-server](https://github.com/nikolausm/imap-mcp-server) adds opt-in
extensions. Without their environment variables the server behaves exactly like upstream.

## Layout and merging upstream

- Extensions live in `src/extensions/`, tests in `tests/extensions/`.
- Changes to upstream files:
  - one hook in `src/tools/index.ts` (`imapService = registerExtensions(...)` plus its import)
  - `returnContent` in `imap_download_attachment` (`src/tools/email-tools.ts`, documented in `README.md`,
    tests in `tests/email-tools-return-content.test.ts`): returns the bytes as base64, saves nothing
- Merging upstream:
  ```bash
  git fetch upstream
  git merge upstream/main     # conflicts, if any, only around the changes listed above
  npm ci && npm run build && npm test
  ```
- Upstream files are not reformatted or extended in place. New behaviour goes into an extension.

## Extension: Autofiler (`src/extensions/filer/`)

Works together with [Tachy/exchange-autofiler](https://github.com/Tachy/exchange-autofiler). That service
learns "sender → folder" rules from mail moved into the INBOX subfolders it watches, and files new mail by
those rules.

**Principle:** only the Autofiler moves mail in its folders. This server never moves mail into or out of
them itself. It asks the Autofiler's local API to do so, with the same effect as moving the mail by hand:
- learn the rule and pull in the sender's other INBOX mail
- on relearning, also move the mail from the old folder
- moving back to INBOX unlearns the rule

The Autofiler treats these moves as its own and does not learn from them a second time.

- **`imap_move_email`** keeps its schema. When the source or target is an Autofiler folder, the move is
  handed to the Autofiler with `learn: true`. If that would move more mail than requested, the call fails
  with a preview and points to `imap_filer_file_email … confirm: true`. A move from another folder (e.g. Trash)
  into an Autofiler folder is refused: move it to INBOX first.
- **If the Autofiler is down**, moves that involve an INBOX subfolder are refused, and nothing falls back to
  a direct move. Other moves work as usual.
- **New tools** (filtered by `IMAP_MCP_ENABLED_TOOLS` like all tools):
  - `imap_filer_status`: running?, last poll, rules, watched folders
  - `imap_filer_list_rules`, `imap_filer_explain`: read rules and why mail lands where it does
  - `imap_filer_set_rule`: preview first, then complete with `confirm: true`
  - `imap_filer_delete_rule`: moves nothing
  - `imap_filer_file_email`: move with `learn` / `confirm`, honours `IMAP_MCP_MOVE_ALLOWED_FOLDERS`

| Variable | Meaning |
|---|---|
| `IMAP_MCP_FILER_URL` | Autofiler API, loopback only, e.g. `http://127.0.0.1:8766` (`/v1` is added) |
| `IMAP_MCP_FILER_TOKEN` | Bearer token, the same as `AUTOFILER_API_TOKEN` in the Autofiler's `.env_passwd` |
| `IMAP_MCP_FILER_CLIENT` | optional name in the Autofiler log, e.g. `mcp-triage` |
| `IMAP_MCP_FILER_TIMEOUT_MS` | request timeout, default 40000 (must exceed the Autofiler's `[api] timeout`) |
| `IMAP_MCP_FILER_FOLDER_CACHE_MS` | cache for the watched-folder list, default 60000 |

Mailboxes are matched by IMAP login (e-mail address). Accounts the Autofiler does not manage are unaffected.
