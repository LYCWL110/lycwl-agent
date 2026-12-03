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
  `bytes`, `kind`). The model receives an `[attached files]` block, not the bytes.
- TUI uses `/attach <path>` and `/detach`; it references the original file.
- Web uploads bytes to `<workspace>/.lycwl/attachments/<session>/` and references
  that copy. The folder button accepts an existing workspace path. The `.lycwl`
  directory is gitignored.
- Before submission the server revalidates every path: workspace containment,
  regular file, no symbolic link, size limit. Removing an attachment never deletes
  the source file.
- `read_pdf` extracts text with `pdftotext` and page count with `pdfinfo`, page
  ranges included. It is read-only, workspace-scoped, and fails closed with
  `pdf_tool_unavailable` or `pdf_no_text`; OCR and rendering are not automatic.
- Images continue to use the existing structured image input where the Provider
  supports it. Non-image attachments are never base64-encoded into prompt text.

## Consequences

Attachments no longer inflate context until the model asks for them, and a PDF can
be read page by page. The model must make a second tool call to see content, which
is the intended tradeoff.

Native PDF input is capability-gated: Anthropic Messages and OpenAI Responses
models in the local static table receive a `document` or `input_file` block when
the PDF is at most 8 MiB; every other model gets the path and `read_pdf`.
Model capability is intentionally conservative: unknown models are text-only,
and PDF support is never inferred from image support.

Web uploads live inside the workspace so the ordinary read tools can access them;
they must be cleaned up separately when a session is deleted. The TUI's original
paths may be outside the workspace, in which case `read_file` keeps its existing
approval rule and `read_pdf` refuses with `outside_workspace`.

## Reassessment Conditions

Revisit when a Provider-native PDF/document capability and capability metadata are
available for the configured model, or when session deletion needs to remove
attachment copies automatically.
