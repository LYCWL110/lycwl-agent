# ADR-0109: Path-Based File Attachments and On-Demand PDF Reading

- Status: Accepted (2026-12-03)
- Related: ADR-0033 (no-progress detection), ADR-0107 (web interface)

## Context

Both front ends only accepted images: the Web file input was restricted to image
MIME types and the TUI read clipboard images. Other files either had to be read
through `read_file` by typing a path, or were unavailable. Sending large binaries
inline also spends context on content the model may never need.

The browser cannot reveal the absolute path of a selected file. A local agent can
still store the uploaded bytes and hand the model a real path to that copy.

## Decision

- Attachments are local paths plus metadata (`id`, `name`, `path`, `mediaType`,
  `bytes`, `kind`, `source`, `sessionId`, `createdAt`, `ownership`). The model
  receives an `[attached files]` block, not the bytes.
- TUI `/attach` validates existence, file type, size and workspace access before
  the path enters the draft. `/detach` clears the draft and `/detach <n>` removes
  one; `@path` mentions attach a path in the same send. The original file is
  never copied or deleted. Clipboard images are saved as managed copies so they
  retain a path; if the current model lacks image input, only that path is sent.
- A terminal drop arrives as a paste; one path per line, shell-quoted paths and
  `file:` URIs are attached automatically through the same validator. Several
  dropped files are handled in one paste; folders become inline `[name/]`
  blocks that expand to quoted paths on send and are removed as a unit by
  Backspace.
- Pasted text longer than 10 lines or 800 characters folds to a
  `[pasted N line(s)]` placeholder and is restored when the message is sent.
  `Ctrl+V` reads clipboard files and plain text as well as images; copied files
  outside the workspace are imported as managed copies. A message over 1 MiB is
  stored as a managed `.txt` attachment and replaced by a short pointer.
- Web uploads bytes to `<workspace>/.lycwl/attachments/<session>/` using
  512 KiB resumable chunks (`open`/`write`/`close`); remote clients can resume
  at the last received offset. The folder button accepts an existing workspace
  path and `@` lists workspace files. A session accepts at most 10 attachments
  of 20 MiB each; images are capped at 5 MiB and 8000px, then scaled to 2000px
  before model delivery. Backspace at the start of the input removes the last
  attachment. Long pasted text uses the same placeholder rule, and a message
  over 1 MiB becomes a text attachment. The `.lycwl` directory is gitignored.
- Before submission the server revalidates every path: workspace containment,
  regular file, no symbolic link, size limit. The managed `.lycwl` and
  `attachments` directories are checked with `lstat`/`realpath` and must remain
  real directories inside the workspace. Removing an attachment never deletes the
  source file. Draft removal releases a per-addition reference. The store may
  delete a copy it created in the active Session after its last draft reference
  is released. Copies handed to submission or created by a previous process are
  retained by this operation.
- `read_document` reads DOCX, XLSX/XLSM, PPTX and OpenDocument archives in
  process, and lists generic `.zip` entries or reads one named entry. It is
  workspace-scoped, caps both the archive and each inflated entry, and never
  extracts to disk.
- `read_pdf` extracts text with `pdftotext` and page count with `pdfinfo`, page
  ranges included. When those binaries are absent it falls back to a built-in
  parser that inflates FlateDecode streams and honours ToUnicode CMaps; it does
  not render pages. It is read-only, workspace-scoped, and fails closed with
  `pdf_tool_unavailable` or `pdf_no_text`. OCR is opt-in with `ocr: true`, renders
  at most 8 pages through `pdftoppm` and `tesseract`, and reports
  `ocr_tool_unavailable` when either tool is missing. `LYCWL_OCR_LANG` selects
  the tesseract language (default `eng`).
- Images continue to use the existing structured image input where the Provider
  supports it. Non-image attachments are never base64-encoded into prompt text.

## Consequences

Attachments no longer inflate context until the model asks for them, and a PDF can
be read page by page. The model must make a second tool call to see content, which
is the intended tradeoff.

Native PDF input is capability-gated: the protocol must support PDF and the
exact model id must declare `pdf` or `application/pdf` in its input modalities.
Such models receive a `document` or `input_file` block when the PDF is at most
8 MiB; every other model gets the path and `read_pdf`. The limit is configurable
with `LYCWL_NATIVE_PDF_MAX_BYTES`. The `providers` section of `capabilities.jsonc`
keys overrides by the configured HTTPS base URL. Each entry can contain `models`
and `nativePdfMaxBytes`. The effective PDF limit is the lower of the local and
provider limits. A media-specific 4xx response before model output allows one
retry with path references. A successful retry keeps those paths for the rest
of the conversation. The models.dev catalogue
is cached under the state directory so offline launches keep their capability
knowledge. Unknown models produce `unknown`, not an automatic text-only claim,
and PDF support is never inferred from image support. A user-owned
`capabilities.jsonc` can override the modalities for an exact model id. The TUI
setup screen and Web settings also persist `imageInput` and `pdfInput` per
configured model (`auto`, `supported`, `unsupported`); an explicit override wins
over the catalogue, but cannot bypass the protocol boundary or size limits.
Both front ends rebuild the policy from the current settings before each send
and show, per attachment, whether it will use native input or the path fallback
and why. The shared planner uses draft order, up to six
native images, and a byte budget of 16 MiB or the configured PDF cap, whichever
is larger. Both front ends read native images and PDFs through the same bounded
media preparation service. Web message requests carry paths to already uploaded
files, and the server recomputes delivery with the active model at submission.

`read_pdf` accepts `renderPage` for a single page when the model declares image
input. It uses `pdftoppm` on the checked PDF bytes and gives the model the most
recent page images for the current Run. Session history keeps the text result.
When credential guarding is active, rendering requires verifiable page text.
Scanned pages can use the existing opt-in OCR path.

Web uploads live inside the workspace so the ordinary read tools can access them;
the raw request body is streamed to a temporary managed file, checked against the
quota while it arrives, and renamed into place only after it is complete. Managed
copies are removed when their Session is deleted. Uploads are charged
against a 512 MiB default quota and pruned after 30 days at launch or on the next
upload, both configurable with
`LYCWL_ATTACHMENT_QUOTA_BYTES` and `LYCWL_ATTACHMENT_TTL_DAYS`. The TUI validates
attachment paths inside the workspace, so original paths outside it are refused
at the attach step. The Web path form can instead copy an external file into
managed storage when the user ticks the explicit copy option; the original is
never modified or deleted. Attachment metadata is persisted on the
`run_started` event;
resuming re-checks each path and reports missing, changed, or unsafe files, then
renders the metadata as attachment chips in both transcripts.

## Reassessment Conditions

Revisit when a Provider-native PDF/document capability and capability metadata are
available for the configured model, or when session deletion needs to remove
attachment copies automatically.
