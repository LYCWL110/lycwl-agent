# lycwl

A local coding agent for Windows and Linux. It runs in a terminal; `lycwl web`
serves the same Session in your browser. It gives a model permission-controlled
tools: read and search files, edit them, run shell commands, and talk to LSP and
MCP servers.

Writes, shell and web access are enabled by default. Every write, command and
web fetch is approved separately. Nothing is sandboxed: an approved command runs
with your full user permissions. Anthropic Messages and OpenAI Responses use
their built-in web search; Chat Completions uses Tavily, whose key is stored with
`lycwl --search-key`. Native search runs inside the model request, so it has no
per-query approval or local quota ledger.

Model replies stream into the terminal as they arrive. Tool calls still wait for
the complete response and their own approval.

## Requirements

Node.js 24 (`>=24.0.0 <25`). A newer release installs with an `EBADENGINE`
warning and is not covered by the test suite.

## Install

From GitHub, once:

```sh
npm install -g github:LYCWL110/lycwl-agent --allow-git=all
```

npm 12 refuses git dependencies by default, hence the flag. To install without
network access, pack a checkout instead:

```sh
npm pack
npm install -g ./lycwl-agent-*.tgz
```

Both ship the built `dist/` only, never the sources. npm 12 also blocks
dependency install scripts; koffi falls back to its prebuilt package, so the
warning is harmless.

`$(npm prefix -g)/bin` must be on `PATH`. If the global prefix is a system
directory and registration fails with `EACCES`, set a user-owned prefix
(`npm config set prefix "$HOME/.local"`) instead of using `sudo`.

Windows can also run `.\lycwl.cmd` straight from a checkout, without installing.

## Use

Run `lycwl` inside the project you want to work on; that directory is the
workspace.

```
lycwl                  interactive terminal UI; read, write, shell and web
lycwl web              serve the browser UI on 127.0.0.1
lycwl web --web-port 8787   pin the browser port (default: an ephemeral one)
lycwl --read-only      disable writes, shell, web and MCP; read and local search only
lycwl --cli            explicit terminal UI alias
lycwl --web            explicit browser UI alias
lycwl --skills         enable the .agents/skills catalog
lycwl --resume <id>    continue a recorded conversation
lycwl --search-key     store or replace the Tavily key (input hidden)
lycwl --setup          show configuration status and file locations
lycwl --help
```

`--write` and `--shell` are accepted for compatibility but ignored; the default
already enables both. Use `--read-only` to opt out.

While a Run is active, `Esc` cancels it. When idle, `Ctrl+C` exits; `/quit` also
works. Type `/` for commands (`/config`, `/model`, `/session`, `/new`, `/cancel`,
`/quit`). Each launch starts a new conversation; older ones stay on disk until
you resume them by ID.

Long-term memory is explicit only. `/remember <text>` saves feedback for the
current project; `/remember user <text>` saves a global preference;
`/remember --replace <id> <text>` corrects an entry; `/memory` lists saved
entries; `/forget <id>` removes one. The model searches memory on demand with
the read-only `memory_search` tool; it is not injected on every turn, and memory
is never extracted from a conversation automatically.

## Attachments

Both front ends accept local files as task attachments:

- TUI: `/attach <path>` adds a path, and `@path` mentions attach a file in the
  same send. A terminal drop arrives as a paste; a `file:` URI or a single quoted
  path is attached automatically. `/detach` clears them and `/detach <index>`
  removes one. `Ctrl+V` reads clipboard files, images and text; files become
  attachments, images are stored as managed copies so a path fallback exists,
  and long pasted text folds to a `[pasted N line(s)]` block that expands on
  send. Dragging several files or folders at once is supported; folders become
  inline `[name/]` blocks that expand to their quoted path on send. A message
  over 1 MiB is stored as a text attachment. If the
  current model has no native image input, images are not sent inline and the
  path is used instead.
  Each attachment shows whether the next send will use native input or the path
  fallback; the reason (unknown,
  unsupported, oversized) is included when it falls back. The setup screen's
  `Images` and `PDF input` fields override the catalogue per model; `auto`
  follows models.dev / `capabilities.jsonc`.
- Web: the paperclip uploads a file, and the folder button opens a path form
  instead of a browser prompt. File bytes use a raw request body rather than
  client-side base64. Uploaded files are stored under `.lycwl/attachments` in
  the workspace; that directory is gitignored. A path outside the workspace is
  refused unless the form's copy option is ticked, which copies it into managed
  storage and leaves the original alone. File chips show the same
  native/path delivery hint. Files upload in 512 KiB resumable chunks. Up to 10
  attachments of 20 MiB each are accepted; images are capped at 5 MiB and
  8000px, and are scaled to 2000px before sending. Type `@` for a workspace file
  picker. Backspace at the start of the input removes the last attachment. Long
  pasted text folds to a placeholder block and expands on send. Settings
  exposes the same
  `Images` and `PDF input` overrides, and every send rebuilds the policy from
  the current settings. Managed copies are removed when their Session is
  deleted.
  `LYCWL_ATTACHMENT_QUOTA_BYTES` and `LYCWL_ATTACHMENT_TTL_DAYS` override the
  default 512 MiB quota and 30-day expiry.
  `LYCWL_NATIVE_PDF_MAX_BYTES` overrides the 8 MiB native PDF limit, and
  `LYCWL_OCR_LANG` selects the tesseract language for `read_pdf` OCR.

Attachments are sent as local paths, not as file contents. Attachment metadata
is recorded on the Run's `run_started` event so a resumed Session can see what
was attached. Resuming also re-checks every path and reports missing, changed,
or unsafe files. The model reads contents on demand with `read_file`, `read_pdf`,
`read_document`, or `shell`. Images use the existing
inline image path when the Provider accepts image content. PDFs are sent as a
native document block when the selected protocol supports it and the models.dev
catalog declares PDF input for that exact model; unknown models use the path
plus `read_pdf`. Scanned PDFs can opt into OCR with `ocr: true` when
`pdftoppm` and `tesseract` are installed; each call is capped at 8 pages.
If a Provider rejects the native media with a media-specific
4xx, the request is retried once without native attachments and keeps the paths. The catalog is cached under the state directory for offline
use and refreshed on startup when no cache exists.

## Browser interface

`lycwl web` serves the same Session as a local web app. The printed
`http://127.0.0.1:<port>` URL opens a chat view with the conversation, tool
activity, todos, approvals, questions and the session list. The browser sends the
same commands the composer does, so `/new`, `/cancel` and everything else behave
identically; runs stream live over Server-Sent Events.

The server binds loopback only, rejects non-loopback `Host` headers and
cross-origin writes, and has exactly the authority of the terminal that launched
it: approvals granted in the browser allow the same writes and commands. Use
`--read-only` to shrink that authority. On first launch without a Provider, the
page opens the setup form and asks for the endpoint, model and API key; the same
form stays available under Settings. Settings also switches between the blue-white
default and a warm beige background, and the choice is stored in the browser.
The HTTP contract is in [`docs/web-api.md`](docs/web-api.md); the client lives in
`src/web/static` and is copied into `dist/` by `pnpm build`.

## Configuration

Set the Provider connection, key and model in `/config`. The model browser reads
context capacity from the model list and falls back to **272,000 tokens** when
no valid declaration is available; a manual value overrides it. The default is a
local budget, not proof that the provider accepts that many tokens. Leave
**Output tokens** blank to omit the request's output limit and let the model use
its own maximum; OpenAI protocols then send no max-token field.

Linux keeps configuration under `$XDG_CONFIG_HOME/lycwl-agent` and session data
under `$XDG_STATE_HOME/lycwl-agent`. Windows uses `%LOCALAPPDATA%`. Credentials
are stored unencrypted (ADR-0038).

`capabilities.jsonc` in the config directory overrides models.dev input
modalities for one model:

```jsonc
{ "models": { "model-id": ["text", "image", "pdf"] } }
```

The same model can be set from the TUI setup screen or Web settings with the
`Images` and `PDF input` fields. `auto` uses the catalogue; `supported` forces
native input when the protocol supports it; `unsupported` always sends a path.

## Platform behaviour

| | Windows | Linux |
| --- | --- | --- |
| Shell | PowerShell 5.1, `-NoProfile -NonInteractive` | `/bin/bash --noprofile --norc -c` |
| Paths | case-insensitive | case-sensitive POSIX |
| Live session | Win32 handle | `flock` |

Linux commands run in their own process group with a parent-death watchdog, so
ordinary descendants die if the harness crashes. A program that starts an
independent session can still escape cleanup. Cancelling a Run terminates its
supervised commands and background tasks; effects already performed are not
rolled back.

## Development

```sh
pnpm build        # compile to dist/
pnpm verify       # lint, typecheck, tests, architecture, dist freshness
pnpm test         # shared suites, plus the platform's own
pnpm test:linux   # Linux-only suites
pnpm build:bun    # standalone binaries, requires Bun >= 1.4.4
```

`dist/` is a local build, not a reviewed release. Design decisions live in
`docs/adr`; the README is an introduction, not the reference.
