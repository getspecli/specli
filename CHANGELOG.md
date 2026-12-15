# Changelog

## 0.9.4
- Changed Markdown files show what changed since the last commit right in the rendered view: new and edited blocks get a green bar, removed text appears struck through in red where it used to be. On by default; the **± Diff** button toggles it, and the bar on top has previous/next change and a link to the full line by line diff. Unsaved edits hide the marks until you save. A **Compare with** picker next to the button switches the baseline from the last commit to any local or remote-tracking branch (changes since the merge base, like the review); `GET /api/git/diff` takes `?base=`.

## 0.9.3
- Compare with a branch: the review view has a **Compare with** picker for local and remote-tracking branches. It shows what changed since the merge base with that branch, like a merge request, including uncommitted and untracked files. Nothing is fetched, so remote branches are as of your last `git fetch`. New read-only endpoint `GET /api/git/refs`; `GET /api/git/review` takes `?base=`.

## 0.9.2
- New `--all` flag lists every text file in the folder (any extension, `Makefile` and so on) so you can open and edit them in the editor. Binary files, files over 5 MB and the usual skipped folders stay out.
- When the server stops (Ctrl+C), the web UI blurs the page and shows a "specli has stopped" message, since nothing can be opened or saved any more. The page carries on by itself once specli is restarted, and the tab title gets a "(stopped)" prefix meanwhile.

## 0.9.1
- PlantUML: opt-in **Tidy layout** in Settings (`plantuml-tidy-layout: true` in the user config) adds orthogonal lines and more spacing so links overlap less. Off by default; your own `skinparam`s still win.
- Fix: PlantUML diagrams wider than 8192 px no longer fail with "Diagram too large", and zooming into a diagram stays sharp.

## 0.9.0
- Fix: a context menu opened right after closing a dialog could vanish immediately.
- DMN: `.dmn` files open in a visual modeler (dmn-js) with the decision requirements diagram and decision tables, synced with the XML. Read-only with `--readonly`.
- Graphviz DOT: `.dot` / `.gv` files and ```` ```dot ```` / ```` ```graphviz ```` blocks and `![](x.dot)` embeds in Markdown render in the browser (Viz.js), with syntax errors shown.
- draw.io: `.drawio`/`.dio` files (plain or compressed, multiple pages) render as read-only diagrams; shapes beyond the common set fall back to boxes.
- Excalidraw: `.excalidraw` scenes render as hand-drawn, read-only SVG, fully offline.
- Gherkin: `.feature` files render as scenarios with highlighted steps, example tables, tags and doc strings.
- JSON Schema: files named `*.schema.json` or with a top-level `$schema` render as a property tree (types, required, constraints, `allOf`/`anyOf`/`oneOf`); local and file `$ref`s are resolved, recursive ones are marked. "+ New" offers all of these.
- BPMN: `.bpmn` files are listed and shown as an interactive diagram. The preview is a visual modeler (bpmn-js): add, move, connect and rename elements, with undo/redo. Canvas edits are written back to the XML in the editor and vice versa. With `--readonly` it is a pan/zoom viewer. "+ New" can create a BPMN file.

## 0.8.1
- Review all changes: the changes dialog has a **Review all changes** button that opens every changed file as one scrolling diff, like a merge request review. It has a file list with +/- counts, sticky file headers, Collapse all / Expand all, a "Viewed" mark per file that collapses it, and refreshes while you edit. Large diffs and deleted files start collapsed. New read-only endpoint `GET /api/git/review` (at most 300 files and 8 MB; the rest is reported as omitted).

## 0.8.0
- Spec tool folders: `.kiro` (Kiro) and `.specify` (spec-kit) are listed even though they are hidden, so their specs, steering files and constitution show up without a flag. New `--include-hidden` (`SPECLI_INCLUDE_HIDDEN=1`, also for `specli lint`) lists every hidden folder; `.git`, `node_modules` and tool caches (`.venv`, `.cache`, `.idea`, …) are never listed. Hidden file names such as `.env` stay inaccessible.
- Task progress: `- [ ]` / `- [x]` items (also numbered, nested or with `*`/`+`; code blocks are ignored) are counted per Markdown file and shown as a `done/total` chip in the sidebar, summed on folders and in the toolbar. Filter with `tasks:`, `tasks:open` or `tasks:done`.
- Groups: files that agent tools read for every task (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `constitution.md`, `.kiro/steering/**`, `.specify/memory/**`, `.claude/**`, `.cursor/**`, `.github/copilot-instructions.md`) form the built-in `context` group. Groups are pinned as sections above the sidebar tree (and left out of it), shown as a chip in the toolbar, and can be filtered with `group:context`. New `groups:` key in `.specli.yml` / `~/.specli/config.yaml` adds groups or replaces the list of a group (an empty list removes it); the API lists `group` per file. `.claude`, `.cursor` and `.github` are now listed although hidden.
- Split API specs: `$ref`s to other files in OpenAPI and AsyncAPI documents (`./paths/pets.yaml`, `../schemas/pet.yaml#/Pet`, also nested) are resolved in the browser and rendered; recursive models are kept as references. YAML/JSON files that such a document refers to are listed in the sidebar (kind `data`, editable) without `--include-data`, and editing one re-renders the open document. Missing files, bad pointers and remote references are reported in the preview bar (remote ones are never fetched).
- Outline and length for Markdown: word count and reading time in the toolbar, a `☰ Outline` panel with the length of every section (click to jump, Collapse all / Expand all), foldable sections in the preview (state kept while editing), and `words:>N` / `words:<N` sidebar filters. The file list reports `words` per Markdown file.
- Diff: a changed file shows a `± Diff` button in the toolbar, and every row of the changes dialog has a `diff` link. The dialog shows the unified diff against `HEAD` with line numbers and word-level highlighting; new files show as all added, binary files are reported as changed. New read-only endpoint `GET /api/git/diff?path=`.

## 0.7.0
- Settings dialog (⚙ in the sidebar footer): a form to set aliases for the built-in statuses, the allowed statuses and extra placeholder words, stored in `~/.specli/config.yaml`; it applies immediately.
- New built-in status colour: `archived` (grey).
- User configuration in `~/.specli/config.yaml` (`%USERPROFILE%\.specli\config.yaml` on Windows) with the same keys as `.specli.yml`, which overrides it per project. New `statuses:` list defines the allowed front matter statuses (other values are flagged by the new `unknown-status` rule; configured statuses without a built-in colour get one from a palette), `status-aliases` lets other wordings take the colour of a built-in status (e.g. `approved: [done]`), and `lint.extra-placeholders` adds words to the placeholder check without replacing the defaults.
- Demo video (`docs/demo.mp4`) and the script that records it from the built binary (`e2e/demo.mjs`).

## 0.6.0
- Moving or renaming a file in the sidebar now rewrites the relative links in other Markdown files that point to it, and the relative links inside the moved file. Copying a file into another folder keeps its links working. Links in code blocks and inline code, external URLs and anchors are left alone.
- `specli lint [directory] [--format text|json|github]` checks the specs without starting the server and exits 1 on findings, for CI and pre-commit hooks. `github` prints workflow annotations.
- Lint rules are configurable in `.specli.yml` in the served folder: `disable` rules, custom `placeholders`, `ignore` globs and `require-sections` per path glob (new rule `missing-section`). Changes apply without a restart.
- Lint issues are highlighted in the editor (amber line background with the message as tooltip).
- The sidebar can be resized by dragging its right edge (double-click resets); the width is remembered.
- Spec status: a `status:` key in Markdown front matter (any value, e.g. `draft` or `approved`; known values get a colour) shows as a badge in the sidebar and the toolbar. Type `status:draft` (or just `status:`) in the sidebar filter to list files by status.
- Markdown lint: placeholder text (TODO, TBD, FIXME, XXX, lorem ipsum), empty sections and broken relative links are reported (the front matter `status` is shown but never linted, as statuses differ per company). The sidebar shows the issue count per file; the toolbar `⚠` button lists the issues of the open file and jumps to the line. Type `lint:` in the filter to list files with issues. Code blocks and inline code are ignored.
- Drag and drop in the sidebar: drag a file onto a folder (or the empty area for the top level) to move it, and drop files from your desktop to add them to the specs. Existing files are never overwritten. Disabled in read-only mode.
- Right-click in the sidebar opens a context menu (New file… and New folder… on folders and empty space): Copy, Paste (into the clicked folder), Duplicate, Rename and Delete (rename and delete use a dialog). Copies get a free name such as `a copy.md` and never overwrite files. Disabled in read-only mode.

## 0.5.0
- Git status: if a system `git` is installed and the served folder is in a repository, the sidebar footer shows the branch, ahead/behind and number of changed files, and files in the tree get an M/A/D/R/U/? marker. Click the footer row to open a changes dialog: review the changed files (jump to a file, tick which ones to include) and commit them with a message (Ctrl/Cmd+Enter). Only the ticked files are committed; other staged changes are left alone. The status refreshes every 5 s. Committing is disabled in read-only mode. Disable all git integration with `--no-git` / `SPECLI_NO_GIT=1`.
- "+ New" opens a styled dialog instead of the browser prompt: pick the file type (Markdown, PlantUML, Mermaid, CSV, TSV, OpenAPI, AsyncAPI, OpenAPI JSON), choose a folder from the existing ones, and see the resulting path before creating. New Markdown/API files get the file name as their title.

## 0.4.1
- AsyncAPI support: `.yaml`/`.yml`/`.json` files with a top-level `asyncapi:` key are listed and rendered (v2 and v3: servers, channels, operations, messages, schemas). New example `examples/asyncapi.yaml`.
- Folder names in the sidebar are no longer bold.

## 0.4.0
- Sidebar redesign: the black header is gone, the logo sits on the sidebar background (light and dark logo per theme) and the "+ New" button uses the accent colour.
- Folders start collapsed; opening a file (or a deep link) expands its parent folders.

## 0.3.9
- PlantUML errors are readable: a short message with the line number (e.g. a duplicated `@startuml` without `@enduml`, or a syntax error), with the diagram source shown below and the offending line highlighted.
- Opening a file starts at the top, or at the position where you left that file, instead of inheriting the previous file's scroll offset.

## 0.3.8
- PlantUML: `!include <archimate/Archimate>` works (the ArchiMate stdlib bundle is embedded and loaded on demand, no network access).
- Examples: new ArchiMate diagram (`examples/archimate.puml`).

## 0.3.7
- Click a PlantUML or Mermaid diagram in the preview to open it in a zoomable overlay (scroll/pinch to zoom, drag to pan, double-click or `0` to reset, `Esc` to close).

## 0.3.6
- Split view: the editor and preview scroll together.
- New `--check-update` flag reports whether a newer release exists.
- Easier update detection: the server prints a notice at startup, re-checks hourly (retries failures after 5 minutes), and the UI re-checks on tab focus and every 30 minutes.

## 0.3.5
- Release workflow: fix the Homebrew tap update writing empty checksums into the formula.

## 0.3.4
- Install with Homebrew: `brew install getspecli/tap/specli`. The release workflow updates the tap automatically.
- `--self-update` refuses to touch a Homebrew-managed binary and points to `brew upgrade specli`; the UI update notice does the same.

## 0.3.3
- The repository moved to the `getspecli` GitHub organization; the update check and self-update now use `getspecli/specli`.

## 0.3.2
- Markdown front matter is rendered as a key/value table.

## 0.3.1
- CSV/TSV files are listed and rendered as tables.

## 0.3.0
- `specli --self-update` installs the latest release (checksum-verified).
- The UI footer shows the version and a notice when a newer release is available (`--no-update-check` to disable).
- New logo (favicon, sidebar, empty state) and a redesigned, darker footer.
- Theme button in the toolbar: auto / light / dark.

## 0.2.0
- PlantUML renders in the browser with the official JS engine (no Java/Graphviz/server needed); server and JAR back ends are optional.
- Mermaid support: ```mermaid blocks, `![](x.mmd)` embeds and `.mmd`/`.mermaid` files.
- Full-text search across all listed files with jump to line (Ctrl/Cmd+K).
- Go unit tests, Playwright e2e tests, GitHub Actions CI and release workflows.
- Fix: minified single-line OpenAPI JSON is now detected.

## 0.1.0
- Initial version: Markdown, PlantUML and OpenAPI viewer/editor served from one Go binary.
