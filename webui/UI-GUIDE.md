# WebUI style guide

The rules that make the web interface read as one piece. Every page, dialog,
toast and server message a user sees follows them; a change that adds UI text
or a new pattern checks here first.

## Language and tone

- **English throughout**: UI text, toasts, job messages, API error messages,
  log lines and MCP tool descriptions. (The READMEs stay German; where they
  quote a UI label, they quote the English one.)
- **Neutral, not personal.** No "you"/"your" and no "please". Hints are
  imperative or descriptive: "Choose another host port.", "Stop the worker
  first.", "Shown once — copy it now." Not: "You can choose…".
- **Sentence case** everywhere: headings, buttons, labels, table headers
  ("Download model", "Context size", "Host port"). Proper names keep their
  case: llama.cpp, llama-server, Loom, loom-fetch, Media API, Hugging Face,
  Xet, Vulkan, ROCm, podman, firewalld, MCP.
- **Ellipsis** is the single character "…", directly after the word:
  "Loading…", "Starting…".
- **Quotes** around names in running text are curly double quotes:
  `Server “qwen” stopped.` Code, paths and commands go in `<code>` instead.
- **Numbers and dates** only through `components/format.js` (`en-GB`: 24-hour
  clock, "2 Jan 2027, 14:05", "1,234"). Sizes always binary (`formatBytes`,
  GiB); decimal GB from the media API through `formatGB`.

## Vocabulary

| Concept | Use | Not |
|---|---|---|
| A managed container running a model or worker | **server** (RPC worker: **RPC worker**) | instance; container — except where podman itself is meant |
| The media service | **Media API** | MediaAPI, media-api (except as a container/image name) |
| The text engines | **llama.cpp** (project), **llama-server** (binary), **Loom** | Llama.cpp, LLama |
| Navigation entries | Overview, Servers, llama.cpp models, Loom packages, Media API models, Images, Network, Profiles, Updates, Settings | |
| Getting model files from Hugging Face (all three kinds) | **Download** — "Download model", "Download package" | fetch, get, load, pull |
| Getting a container image | **Pull** — "Pull", "Pull again" | download, load |
| Making a Loom package from one's own GGUF | **Convert** | |
| Long-running background work | **job** in code, shown as what it is: "Download", "Conversion", "Update" | Auftrag, task |
| Server secret | **API key** | secret, token, API-Schlüssel |
| Hugging Face / MCP credentials | **token** ("Hugging Face token", "MCP token") | key |
| A multi-file GGUF | **parts** — "2/3 parts" | shards, shard set |
| Repos needing accepted terms | **gated** | |
| The mmproj file | **vision projector** | multimodal projector, mmproj (except as file name) |
| llama-server options | **Context size**, **GPU layers**, **Preset**, **Speculative decoding**, **Draft model** | Kontext, Context Size |
| Container states | Running, Stopped, Created, Paused (`components/status.js`) | raw podman words |
| Start after boot | **"Start automatically when the box boots"** / column "Autostart" | boot, system start |

**Remove vs. delete:** *Remove* takes away a container, image, rule, token or
key (something that can be recreated or pulled again). *Delete* destroys files
or stored data: model files, packages, profiles. Button, dialog title, confirm
button and toast use the same verb: "Delete model" → "Delete" → `Model “x”
deleted.`

## Building blocks

Use these instead of hand-built variants or inline styles:

| Need | Use |
|---|---|
| Page title, description, page actions | `PageHead` (Layout.jsx) — at most **one** `btn-primary` among its actions, placed last |
| A titled card | `Section` (ui.jsx) — `title`, `description`, `actions` |
| Loading / error / empty for a query | `QueryState` (ui.jsx) |
| A state badge or dot | `StateBadge` / `StateDot` with `containerState`, `jobStatus`, `connectionState`, `linkState` (status.js) |
| Copy to clipboard | `CopyButton` (ui.jsx) |
| Showing a secret | `SecretField` (ui.jsx) |
| Search input | `SearchBar` (ui.jsx) |
| Checkbox with label and hint | `CheckboxField` (ui.jsx) |
| Validation message under a field | `FieldError` (ui.jsx), i.e. `.hint.hint-error` |
| Dialog | `Modal`; questions before destructive actions `ConfirmDialog` with `danger` |
| Transfer progress | `TransferProgress`; other jobs `JobProgress` |

CSS utilities (global.css) instead of `style={{…}}`: `.row`, `.row-end`,
`.row-between`, `.stack`, `.stack-sm`, `.stack-xs`, `.grow`, `.span-all`,
`.cell-path`, `.num`, `.actions`, `.text-danger`, `.text-warn`, `.mt-1`,
`.mt-3`, `.indent`, `.list-plain`, `.picker`, `.picker-sm`, `.logbox`,
`.logbox-sm`, `.snippet`, `.snippet-wrap`, `.hint`, `.hint-error`. Inline
styles only for values that are computed (a bar's width). Colours only as CSS
variables. Checkboxes need no `width: auto`; the input width rule does not
apply to them.

## Patterns

**Pages.** `PageHead` first, then the page's cards in `.main`'s flow. The
description says what the page is for in one sentence.

**Tables.** Inside `card table-wrap`. Columns: name first, actions last.
Actions column: `<th className="actions" aria-label="Actions" />` and
`<td className="actions"><div className="row-end">…</div></td>`; order:
primary, secondary, destructive last. Sizes and numbers `className="num"`.
Long paths `.cell-path` with a `title`. A table with no rows is not rendered;
`QueryState` / `.empty` shows one sentence instead: "No models yet. Use
“Download model” to get one."

**Buttons.** `type` always set. Row buttons `btn btn-sm`; "Start" in a row is
not primary. Destructive buttons `btn-danger` and always behind a
`ConfirmDialog`, including cancelling a running job, revoking a token,
restarting the service and applying an update. While running, the button
shows the verb in -ing form: "Starting…", "Deleting…", "Saving…" (the
`ConfirmDialog` gets it as `busyLabel`). A button disabled for a reason says
the reason in visible text next to it, not only in a `title`.

**Dialogs.** Title = the button that opened it ("Start server", "Download
model"). Footer: "Cancel" (`btn`) first, the action (`btn-primary`) last; both
disabled while the action runs. On an error the dialog stays open and shows
the message; it closes only on success.

**Loading, errors, empty.** Loading: "Loading…" (or "Checking…",
"Searching…" where that is what happens). Error: `alert alert-danger` with the
message. No search result: "No matches." Empty list: "No ‹things› yet." plus
the button that changes that.

**Toasts.** Success: `‹Kind› “‹name›” ‹past participle›.` — `Server “qwen”
started.`, `Profile “x” deleted.`, `Image rocm-10.2 removed.` A started job:
`Download started — progress is shown under “Downloads”.` Partial success: one
`info` sentence. Errors: the server's message. Copying: "Copied to the
clipboard."

**Forms.** `<div className="field"><label htmlFor>…</label><input id>…<span
className="hint">…</span></div>`. Units go in the hint or the label in
parentheses ("Check interval (hours)"), consistently per form. Validation
under the field with `FieldError`; the submit button is disabled while a
field is invalid.

**Server messages.** Job messages and API errors are full English sentences
ending with a period ("Model file not found.", "Download running…" for
progress lines). Name the thing and the reason; suggest the fix when there is
one ("Port 8080 is in use by “qwen”. Choose another host port.").
