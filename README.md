<p align="center"><img src="docs/logo.svg" alt="specli" width="232" /></p>

# specli

[![Latest release](https://img.shields.io/github/v/release/getspecli/specli)](https://github.com/getspecli/specli/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/getspecli/specli/ci.yml?branch=main&label=CI)](https://github.com/getspecli/specli/actions/workflows/ci.yml)
[![Downloads](https://img.shields.io/github/downloads/getspecli/specli/total)](https://github.com/getspecli/specli/releases)
[![License: MIT](https://img.shields.io/github/license/getspecli/specli)](LICENSE)
[![Homebrew](https://img.shields.io/badge/brew-getspecli%2Ftap%2Fspecli-orange)](#install)

Browser viewer/editor for spec-driven design artifacts, started from the command line.
Point it at a project directory and it serves every spec file it finds in one place: browse, read, search and edit.
One self-contained binary, nothing else to install.

[![specli demo: browsing a project, editing a diagram, Swagger UI, BPMN, DMN, Gherkin, lint, review and git](docs/demo-poster.jpg)](docs/demo.mp4)

<sub>Click for the 2.5 minute demo video, or see the [one minute update video](docs/update.mp4) for what is new in 0.9.</sub>

## What it does

| Format | View | Edit |
|---|---|---|
| Markdown (`.md`) | rendered, with front matter as a table, inline ```` ```plantuml ```` / ```` ```mermaid ```` blocks, `![](x.puml)` / `![](x.mmd)` embeds, links between spec files | CodeMirror |
| PlantUML (`.puml`, `.plantuml`, `.pu`, `.iuml`, `.wsd`) | SVG, live | CodeMirror |
| Mermaid (`.mmd`, `.mermaid`) | SVG, live, syntax errors shown | CodeMirror |
| BPMN (`.bpmn`) | interactive diagram, pan and zoom | visual modeler (drag, connect, edit labels) and CodeMirror, kept in sync |
| DMN (`.dmn`) | decision requirements diagram and decision tables | visual modeler (tables, expressions) and CodeMirror, kept in sync |
| Graphviz (`.dot`, `.gv`) | SVG, live, errors shown (also ```` ```dot ```` blocks in Markdown) | CodeMirror |
| Gherkin (`.feature`) | scenarios with highlighted steps, tables and parameters | CodeMirror |
| draw.io (`.drawio`, `.dio`) | diagram pages, read-only (approximate rendering) | CodeMirror |
| Excalidraw (`.excalidraw`) | hand-drawn scene, read-only | CodeMirror |
| JSON Schema (`.schema.json`, or YAML/JSON with a top-level `$schema`) | property tree with types, constraints, `$ref`s expanded | CodeMirror |
| CSV / TSV (`.csv`, `.tsv`) | table (delimiter auto-detected) | CodeMirror |
| OpenAPI / Swagger (`.yaml`, `.yml`, `.json`) | Swagger UI (try-it-out disabled), live, parse errors shown | CodeMirror |
| AsyncAPI 2.x / 3.x (`.yaml`, `.yml`, `.json`) | Servers, channels, operations, messages and schemas, live | CodeMirror |

- **Search:** type in the sidebar box (`Ctrl/Cmd+K`) to filter file names and search all text; a hit opens the file at that line.
- **Drag and drop:** move files between folders in the sidebar, or drop files from your desktop to add them. Right-click for copy, paste, duplicate, rename and delete.
- **Status and lint:** `status: <any value>` in the front matter shows as a badge (not linted; filter with `status:draft`). Markdown files are checked for TODO/TBD placeholders, empty sections and broken links (filter with `lint:`); moving or renaming a file rewrites the links to it.
- **Lint rules:** put a `.specli.yml` in the served folder to tune the checks, for example:

  ```yaml
  lint:
    disable: [empty-section]           # placeholder, empty-section, broken-link, missing-section
    placeholders: [TODO, TBD, "<fill in>"]
    ignore: ["archive/**"]
    require-sections:
      "specs/**": [Goal, Acceptance Criteria]
  groups:                              # pinned sections in the sidebar, first match wins
    context: ["AGENTS.md", "docs/rules/**"]   # replaces the built-in list of that name (an empty list removes it)
    adr: ["decisions/**"]
  ```
- **User config:** `~/.specli/config.yaml` (Windows: `%USERPROFILE%\.specli\config.yaml`) takes the same keys and applies to every project; `.specli.yml` overrides it. Extra keys:

  ```yaml
  statuses: [draft, review, approved]   # allowed status values; others are flagged (rule unknown-status)
  lint:
    extra-placeholders: [WIP, "??"]     # added to the default placeholder words
  ```

  Other wordings can borrow the colour of a built-in status (`draft` yellow, `review` blue, `approved` green, `stale` red, `archived` grey) with `status-aliases`; aliases are also accepted by `statuses`:

  ```yaml
  status-aliases:
    draft: [wip, entwurf]
    review: [in-review]
    approved: [done, freigegeben]
    archived: [obsolete, abgelegt]
  ```
- **Settings in the UI:** the ⚙ button in the toolbar opens a form for `~/.specli/config.yaml`: add aliases to each built-in status, optionally list the allowed statuses, and add placeholder words (other keys in the file are kept, comments are not; not offered with a non-loopback `--host`, no saving in `--readonly`).
- **Task progress:** `- [ ]` / `- [x]` task lists (the `tasks.md` of Kiro or spec-kit) show a `3/7` chip per file, summed up on every folder and in the toolbar. Filter with `tasks:` (all), `tasks:open` or `tasks:done`.
- **Context vs. specs:** files that agent tools read for every task (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, a `constitution.md`, `.kiro/steering`, `.specify/memory`, `.claude`, `.cursor`, `.github/copilot-instructions.md`) are pinned in a **Context** section above the tree and marked in the toolbar, so they are not mixed up with the specs of a feature. Define your own groups, or replace the built-in list, in `.specli.yml` (see below); filter with `group:context`.
- **Outline and length:** Markdown files show their word count and reading time in the toolbar. The `☰ Outline` button lists the headings with the length of each section (subsections included) and jumps to them. In the preview every heading from `##` down can be folded (hover for the arrow); the outline has Collapse all / Expand all, and the folds survive edits. Filter long or short files with `words:>500` / `words:<100`.
- **Split API specs:** OpenAPI and AsyncAPI documents may `$ref` other files (`./paths/pets.yaml`, `schemas/pet.yaml#/Pet`). They are resolved in the browser, recursive models work, and the referenced files are listed in the sidebar (as DAT, editable) and re-render the document when they change. Unresolvable and remote (`http(s)`) references are reported in the preview bar and never fetched.
- **Diff:** a changed file gets a `± Diff` button in the toolbar (and a `diff` link in the changes dialog) that shows what changed against the last commit, with the changed words highlighted. New files show as all added. In Markdown files the changes also show **in the rendered preview** (on by default, toggle with the button): new and edited blocks get a green bar, removed text is struck through in red where it was, and a **compare** picker next to the button switches the baseline from the last commit to any branch.
- **Review all changes:** the changes dialog (click the Git line in the sidebar footer) has a **Review all changes** button that shows every changed file as one scrolling diff, like a merge request: file list with counts, collapsible files, a *Viewed* mark per file, live refresh while an agent keeps editing. **Compare with** switches from the last commit to another branch and shows everything changed since the merge base (committed or not); specli never fetches, so remote branches are as of your last `git fetch`.
- **CLI for CI and agents:** `specli lint [dir] [--format text|json|github]` exits 1 on findings.
- **Live reload:** external edits (git pull, your IDE, an AI agent) show up within about 1.5 s.
- **Safe saving:** writes are atomic, concurrent changes on disk are detected, CRLF line endings are preserved.
- **Local only:** binds to `127.0.0.1`, paths are confined to the served directory, and diagrams are rendered in the
  browser so their text never leaves your machine. A non-loopback `--host` forces `--readonly`.
- YAML/JSON files are listed only if they contain a top-level `openapi:`, `swagger:`, `asyncapi:` or `$schema` key (or are named `*.schema.json`), unless `--include-data`.
  Hidden folders are skipped, except `.kiro`, `.specify`, `.claude`, `.cursor` and `.github` (where Kiro, spec-kit and other agent tools keep their files); `--include-hidden` lists all of them. `.git`, `node_modules` and tool caches such as `.venv` are never listed.

## Install

With [Homebrew](https://brew.sh) (macOS and Linux):

```
brew install getspecli/tap/specli
```

Or download the archive for your platform from the [latest release](https://github.com/getspecli/specli/releases/latest)
(`specli_<version>_<os>_<arch>`: linux, macOS and windows; amd64 and arm64, except windows amd64 only), check it
against `checksums.txt`, extract it and put `specli` somewhere on your `PATH`:

```
tar -xzf specli_v0.3.2_darwin_arm64.tar.gz
sudo mv specli_v0.3.2_darwin_arm64/specli /usr/local/bin/
```

The binaries are not code-signed. On macOS, allow the first start with `xattr -d com.apple.quarantine specli`;
on Windows, SmartScreen will show a warning.

Or build from source (Go 1.24+ and Node 22+): `make` produces `bin/specli`.

### Update

With Homebrew: `brew upgrade specli` (`--self-update` is disabled for brew-managed installs).

`specli --check-update` tells you whether a newer release exists. Otherwise `specli --self-update` downloads the latest release for your platform, verifies its checksum and replaces the binary.
The sidebar footer shows the running version and an "Update available" link when a newer release exists. That check is
one cached request (at most hourly) to the GitHub releases API and sends no file contents. Disable it with
`--no-update-check` or `SPECLI_NO_UPDATE_CHECK=1`.

## Usage

```
specli [directory] [options]
```

| Option | |
|---|---|
| `--port N` | Port to listen on (default 4747, next free port if busy, 0 = random) |
| `--host ADDR` | Address to bind (default 127.0.0.1) |
| `--no-open` | Do not open the browser |
| `--readonly` | Disable saving and creating files |
| `--include-data` | Also list non-API `.yaml`/`.yml`/`.json` files (editor only) |
| `--all` | List every text file in the folder, not just spec files (editor only; implies `--include-data`; binary files and files over 5 MB are skipped) |
| `--include-hidden` | Also list files in hidden folders (`.kiro` and `.specify` are always listed; never `.git`, `node_modules`, caches) (`SPECLI_INCLUDE_HIDDEN=1`) |
| `--plantuml-server URL` | Render PlantUML on a server (e.g. Kroki) instead of the built-in engine. Env: `SPECLI_PLANTUML_SERVER` |
| `--plantuml-jar PATH` | Render PlantUML with `java -jar PATH`. Env: `SPECLI_PLANTUML_JAR` |
| `--no-git` | Do not run the system `git` (status in the footer, changes/commit dialog) (`SPECLI_NO_GIT=1`) |
| `--no-update-check` | Do not check GitHub for a newer release |
| `--check-update` | Check whether a newer release exists |
| `--self-update` | Install the latest release |
| `--version` | Print the version |

PlantUML uses the official JavaScript engine in the browser by default. The server and JAR options are only for full
Java fidelity. Settings has an opt-in **Tidy layout** (`plantuml-tidy-layout: true` in `~/.specli/config.yaml`) that
adds orthogonal lines and more spacing to reduce overlapping links; your own `skinparam`s take precedence.

Development, tests and releases: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## License

specli is released under the [MIT License](LICENSE). The binary bundles third-party packages (Swagger UI, CodeMirror,
Mermaid, `@plantuml/core` with Viz.js/Graphviz, marked, DOMPurify, js-yaml) under their own licenses.
