import './style.css';
import 'swagger-ui-dist/swagger-ui.css';
import { basicSetup, EditorView } from 'codemirror';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { keymap, Decoration, type DecorationSet } from '@codemirror/view';
import { StateEffect, StateField } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { yaml } from '@codemirror/lang-yaml';
import { json } from '@codemirror/lang-json';
import { xml } from '@codemirror/lang-xml';
import { oneDark } from '@codemirror/theme-one-dark';
import { Marked, type Tokens } from 'marked';
import DOMPurify from 'dompurify';
import { load as loadYaml } from 'js-yaml';
import { detectDelimiter, parseCsv } from './csv';
import { renderAsyncApi } from './asyncapi';
import { bundleRefs } from './refs';
import { analyze, readMinutes, type Heading } from './outline';
import { mountBpmn, type ModelHandle } from './bpmn';
import { renderGherkin } from './gherkin';
import { renderJsonSchema } from './jsonschema';
import { renderDrawio } from './drawio';
import { renderExcalidraw } from './excalidraw';
import { renderDot, renderMermaid, renderPlantumlInBrowser, type DiagramResult } from './diagrams';

// ---------- types & state ----------

type Kind = 'markdown' | 'plantuml' | 'mermaid' | 'bpmn' | 'dmn' | 'dot' | 'drawio' | 'excalidraw' | 'gherkin' | 'jsonschema' | 'csv' | 'openapi' | 'asyncapi' | 'data';
type Mode = 'edit' | 'split' | 'preview';

interface FileInfo { path: string; kind: Kind; size: number; mtime: string; status?: string; lint?: number; tasks?: number; tasksDone?: number; words?: number; group?: string }
interface LintIssue { line: number; rule: string; message: string }
interface Info { name: string; path: string; readonly: boolean; version: string; settings?: boolean; statuses?: string[]; statusAliases?: Record<string, string>; plantumlTidy?: boolean; plantuml: { available: boolean; mode: string } }
interface UpdateInfo { current: string; latest?: string; available: boolean; url?: string; manager?: string }
interface GitInfo { available: boolean; repo: boolean; branch?: string; upstream?: string; ahead: number; behind: number; changed: number; files?: Record<string, string> }
interface Doc { path: string; kind: Kind; mtime: string; eol: 'lf' | 'crlf'; saved: string }
interface ChangeEvent { type: 'change'; path: string; op: 'added' | 'modified' | 'removed'; mtime?: string }

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const els = {
  newBtn: $<HTMLButtonElement>('new'), filter: $<HTMLInputElement>('filter'),
  tree: $('tree'), foot: $('foot'), title: $('title'), dirty: $('dirty'), modes: $('modes'),
  save: $<HTMLButtonElement>('save'), banner: $('banner'), panes: $('panes'), editor: $('editor'),
  preview: $('preview'), pvError: $('pv-error'), pvBody: $('pv-body'), empty: $('empty'),
};

let info: Info = { name: '', path: '', readonly: true, version: '', plantuml: { available: false, mode: 'none' } };
let files: FileInfo[] = [];
let git: GitInfo | null = null;
let doc: Doc | null = null;
let mode: Mode = 'split';
let isDirty = false;
let renderSeq = 0;
// Folders start collapsed; the ones the user (or an opened file) expanded stay open.
const openDirs = new Set<string>();
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
type Theme = 'auto' | 'light' | 'dark';
const themeIcon: Record<Theme, string> = { auto: '◐', light: '☀', dark: '☾' };
let theme: Theme = 'auto';
try {
  const saved = localStorage.getItem('specli-theme');
  if (saved === 'light' || saved === 'dark') theme = saved;
} catch { /* storage blocked: stay on auto */ }
const isDark = () => theme === 'dark' || (theme === 'auto' && darkQuery.matches);
const themeCompartment = new Compartment();

// ---------- small helpers ----------

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const enc = (p: string) => encodeURIComponent(p);
const extOf = (p: string) => (p.match(/\.[^./]+$/)?.[0] ?? '').toLowerCase();
const isPuml = (p: string) => ['.puml', '.plantuml', '.pu', '.iuml', '.wsd'].includes(extOf(p));
const isMermaid = (p: string) => ['.mmd', '.mermaid'].includes(extOf(p));
const isDot = (p: string) => ['.dot', '.gv'].includes(extOf(p));
const isDrawio = (p: string) => ['.drawio', '.dio'].includes(extOf(p));
type DiagramKind = 'plantuml' | 'mermaid' | 'dot' | 'drawio' | 'excalidraw';
const diagramKindOf = (p: string): DiagramKind | null => (isPuml(p) ? 'plantuml' : isMermaid(p) ? 'mermaid' : isDot(p) ? 'dot' : isDrawio(p) ? 'drawio' : extOf(p) === '.excalidraw' ? 'excalidraw' : null);
const isImage = (p: string) => ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'].includes(extOf(p));
const debounce = <A extends unknown[]>(fn: (...a: A) => void, ms: number) => {
  let t: number | undefined;
  return (...a: A) => { window.clearTimeout(t); t = window.setTimeout(() => fn(...a), ms); };
};

function resolvePath(base: string, rel: string): string | null {
  const parts = base.split('/').slice(0, -1);
  for (const seg of rel.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (!parts.length) return null; parts.pop(); } else parts.push(seg);
  }
  return parts.length ? parts.join('/') : null;
}

const hashFor = (p: string) => '#/' + p.split('/').map(enc).join('/');
const pathFromHash = () =>
  location.hash.startsWith('#/') ? decodeURIComponent(location.hash.slice(2)) : null;

async function api<T>(url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; data: T }> {
  const r = await fetch(url, init);
  let data: unknown = null;
  try { data = await r.json(); } catch { /* non-JSON */ }
  return { ok: r.ok, status: r.status, data: data as T };
}

// ---------- banner ----------

function showBanner(msg: string, actions: { label: string; fn: () => void }[] = [], error = false) {
  els.banner.className = error ? 'error' : '';
  els.banner.replaceChildren();
  const span = document.createElement('span');
  span.textContent = msg;
  els.banner.append(span);
  for (const a of actions) {
    const b = document.createElement('button');
    b.textContent = a.label;
    b.onclick = a.fn;
    els.banner.append(b);
  }
  els.banner.hidden = false;
}
const hideBanner = () => { els.banner.hidden = true; };

// ---------- editor ----------

function languageFor(path: string): Extension {
  switch (extOf(path)) {
    case '.md': case '.markdown': return markdown();
    case '.yaml': case '.yml': return yaml();
    case '.json': return json();
    case '.bpmn': case '.dmn': case '.drawio': case '.dio': return xml();
    case '.excalidraw': return json();
    default: return [];
  }
}

// Lint issues are shown as line decorations; they are positions in the saved
// version and move with the text while editing.
const setLintLines = StateEffect.define<LintIssue[]>();
const lintField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(setLintLines)) continue;
      const byLine = new Map<number, string[]>();
      for (const i of e.value) {
        if (i.line < 1 || i.line > tr.state.doc.lines) continue;
        byLine.set(i.line, [...(byLine.get(i.line) ?? []), i.message]);
      }
      deco = Decoration.set([...byLine].sort((a, b) => a[0] - b[0]).map(([n, msgs]) =>
        Decoration.line({ class: 'cm-lint-line', attributes: { title: msgs.join('\n') } }).range(tr.state.doc.line(n).from)));
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

function makeState(text: string, path: string): EditorState {
  return EditorState.create({
    doc: text,
    extensions: [
      keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => { void save(); return true; } }]),
      basicSetup,
      languageFor(path),
      EditorView.lineWrapping,
      lintField,
      EditorState.readOnly.of(info.readonly),
      EditorView.updateListener.of((u) => { if (u.docChanged) onEdit(); }),
      themeCompartment.of(isDark() ? oneDark : []),
    ],
  });
}

const view = new EditorView({ parent: els.editor, state: makeState('', 'x.txt') });

function applyTheme() {
  if (theme === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  view.dispatch({ effects: themeCompartment.reconfigure(isDark() ? oneDark : []) });
  const btn = $('theme');
  btn.textContent = themeIcon[theme];
  btn.title = `Theme: ${theme} (click to change)`;
}
$('theme').addEventListener('click', () => {
  theme = theme === 'auto' ? 'light' : theme === 'light' ? 'dark' : 'auto';
  try {
    if (theme === 'auto') localStorage.removeItem('specli-theme');
    else localStorage.setItem('specli-theme', theme);
  } catch { /* ignore */ }
  applyTheme();
});
darkQuery.addEventListener('change', () => { if (theme === 'auto') applyTheme(); });
applyTheme();

function setDirty(d: boolean) {
  isDirty = d;
  els.dirty.hidden = !d;
  els.save.disabled = !d;
}

function onEdit() {
  if (!doc) return;
  setDirty(view.state.doc.toString() !== doc.saved);
  schedulePreview();
  updateStructureSoon();
}

// ---------- modes ----------

function effectiveMode(): Mode {
  return doc?.kind === 'data' ? 'edit' : mode;
}

function applyMode() {
  const m = effectiveMode();
  els.panes.className = 'mode-' + m;
  for (const b of els.modes.querySelectorAll('button')) {
    b.classList.toggle('on', b.dataset.mode === m);
    (b as HTMLButtonElement).disabled = doc?.kind === 'data';
  }
  updateDiffButton();
}

const restoring = () => restorePv !== null && Date.now() < restorePv.until;

// Split view: keep both panes at the same relative scroll position.
function syncScroll(a: HTMLElement, b: HTMLElement) {
  let echo: HTMLElement | null = null; // pane whose next scroll event is our own doing
  const follow = (from: HTMLElement, to: HTMLElement) => () => {
    if (echo === from) { echo = null; return; }
    if (effectiveMode() !== 'split') return;
    if (restoring()) return; // positions are being restored per pane, don't cross-sync
    const room = from.scrollHeight - from.clientHeight;
    const target = Math.round((room > 0 ? from.scrollTop / room : 0) * (to.scrollHeight - to.clientHeight));
    if (Math.abs(target - to.scrollTop) < 1) return;
    echo = to;
    to.scrollTop = target;
  };
  a.addEventListener('scroll', follow(a, b), { passive: true });
  b.addEventListener('scroll', follow(b, a), { passive: true });
}
syncScroll(view.scrollDOM, els.preview);

// Remember the scroll position per file: opening a file restores where it was
// left (or starts at the top), instead of inheriting the previous file's offset.
const scrollMemory = new Map<string, { ed?: number; pv?: number }>();
let restorePv: { top: number; until: number } | null = null;
function rememberScroll(path: string) {
  const prev = scrollMemory.get(path);
  // A hidden pane reports 0, so keep the old value unless the pane is visible.
  scrollMemory.set(path, {
    ed: view.scrollDOM.clientHeight ? view.scrollDOM.scrollTop : prev?.ed,
    pv: els.preview.clientHeight ? els.preview.scrollTop : prev?.pv,
  });
}
function restoreScroll(path: string) {
  const m = scrollMemory.get(path);
  restorePv = { top: m?.pv ?? 0, until: Date.now() + 2500 };
  els.preview.scrollTop = restorePv.top;
  const ed = m?.ed ?? 0;
  view.scrollDOM.scrollTop = ed;
  requestAnimationFrame(() => { view.scrollDOM.scrollTop = ed; });
}
// Diagrams and images grow the preview after the first render; keep the
// restored position until the user scrolls on their own.
for (const ev of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
  for (const pane of [els.preview, view.scrollDOM]) pane.addEventListener(ev, () => { restorePv = null; }, { passive: true });
}
new ResizeObserver(() => {
  if (restorePv && Date.now() < restorePv.until) els.preview.scrollTop = restorePv.top;
}).observe(els.pvBody);

els.modes.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (!b || !b.dataset.mode) return;
  mode = b.dataset.mode as Mode;
  applyMode();
  if (mode !== 'edit') void renderPreview();
});

// ---------- Diagrams (PlantUML + Mermaid) ----------

const diagramCache = new Map<string, DiagramResult>();

// Opt-in layout tweak (Settings): directives go right after @startuml, so the user's own skinparams still win.
const TIDY_LAYOUT = ['skinparam linetype ortho', 'skinparam nodesep 50', 'skinparam ranksep 70'];

function withTidyLayout(text: string): { text: string; at: number } | null {
  const lines = text.split(/\r\n|\r|\n/);
  const at = lines.findIndex((l) => /^\s*@start\w+/i.test(l));
  if (at < 0 || !/^\s*@startuml\b/i.test(lines[at])) return null;
  lines.splice(at + 1, 0, ...TIDY_LAYOUT);
  return { text: lines.join('\n'), at };
}

async function plantumlSvg(src: string): Promise<DiagramResult> {
  const plain = /@start\w+/.test(src) ? src : `@startuml\n${src}\n@enduml\n`;
  const tidy = info.plantumlTidy ? withTidyLayout(plain) : null;
  const res = await plantumlRender(tidy?.text ?? plain);
  if (tidy && !res.ok && res.line && res.line > tidy.at + 1) {
    // report the line of the user's source, not of the text with the injected directives
    const line = Math.max(1, res.line - TIDY_LAYOUT.length);
    return { ...res, line, error: res.error.replace(/^Line \d+/, `Line ${line}`) };
  }
  return res;
}

async function plantumlRender(text: string): Promise<DiagramResult> {
  if (!info.plantuml.available) return renderPlantumlInBrowser(text);
  // Optional server-side rendering (--plantuml-server / --plantuml-jar)
  try {
    const r = await fetch('/api/plantuml', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: text });
    const body = await r.text();
    if (!r.ok) {
      let msg = body;
      try { msg = (JSON.parse(body) as { error: string }).error; } catch { /* keep raw */ }
      return { ok: false, error: msg };
    }
    return { ok: true, svg: DOMPurify.sanitize(body, { USE_PROFILES: { svg: true, svgFilters: true } }) };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

async function diagramSvg(kind: DiagramKind, src: string): Promise<DiagramResult> {
  const key = kind + (kind === 'plantuml' && info.plantumlTidy ? '+tidy' : '') + '\0' + src;
  const cached = diagramCache.get(key);
  if (cached) return cached;
  const res = kind === 'mermaid' ? await renderMermaid(src) : kind === 'dot' ? await renderDot(src) : kind === 'drawio' ? await renderDrawio(src) : kind === 'excalidraw' ? renderExcalidraw(src) : await plantumlSvg(src);
  if (res.ok) {
    if (diagramCache.size > 100) diagramCache.clear();
    diagramCache.set(key, res);
  }
  return res;
}

async function fillDiagram(el: HTMLElement, kind: DiagramKind, src: string, seq: number) {
  const res = await diagramSvg(kind, src);
  if (seq !== renderSeq) return;
  el.replaceChildren();
  if (res.ok) {
    const wrap = document.createElement('div');
    wrap.className = 'uml-page';
    wrap.innerHTML = res.svg;
    el.append(wrap);
  } else {
    const msg = document.createElement('div');
    msg.className = 'uml-err';
    msg.textContent = res.error;
    const pre = document.createElement('pre');
    // Source with line numbers; the offending line (if known) is highlighted.
    src.split(/\r\n|\r|\n/).forEach((text, i) => {
      const row = document.createElement('span');
      row.className = res.line === i + 1 ? 'uml-line uml-bad' : 'uml-line';
      row.dataset.n = String(i + 1);
      row.textContent = text + '\n';
      pre.append(row);
    });
    el.append(msg, pre);
  }
}

// Click a diagram to open it in a zoomable overlay (wheel/pinch zoom, drag to pan).
function openDiagramZoom(svgSrc: SVGElement) {
  const r = svgSrc.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const ov = document.createElement('div');
  ov.className = 'zoom-overlay';
  const stage = document.createElement('div');
  stage.className = 'zoom-stage';
  const svg = svgSrc.cloneNode(true) as SVGElement;
  const fit = Math.min((innerWidth * 0.92) / r.width, (innerHeight * 0.88) / r.height);
  const baseW = r.width * fit, baseH = r.height * fit;
  svg.style.cssText = `width:${baseW}px;height:${baseH}px;max-width:none;display:block`;
  stage.append(svg);
  const hint = document.createElement('div');
  hint.className = 'zoom-hint';
  hint.textContent = 'Scroll to zoom · drag to move · double-click to reset · Esc to close';
  ov.append(stage, hint);

  let scale = 1, x = 0, y = 0;
  // Zoom by resizing the SVG (not a CSS scale) so it is re-rendered as vectors and stays sharp.
  const apply = () => {
    svg.style.width = `${baseW * scale}px`; svg.style.height = `${baseH * scale}px`;
    stage.style.transform = `translate(${x}px, ${y}px)`;
  };
  const zoomAt = (factor: number, cx: number, cy: number) => {
    const next = Math.min(20, Math.max(0.2, scale * factor));
    const k = next / scale;
    // Keep the point under the cursor fixed (stage origin is the viewport centre).
    const ox = cx - innerWidth / 2, oy = cy - innerHeight / 2;
    x = ox - (ox - x) * k; y = oy - (oy - y) * k; scale = next; apply();
  };
  const close = () => { ov.remove(); window.removeEventListener('keydown', onKey, true); };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === '+' || e.key === '=') zoomAt(1.25, innerWidth / 2, innerHeight / 2);
    else if (e.key === '-') zoomAt(0.8, innerWidth / 2, innerHeight / 2);
    else if (e.key === '0') { scale = 1; x = 0; y = 0; apply(); }
  };
  ov.addEventListener('wheel', (e) => { e.preventDefault(); zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX, e.clientY); }, { passive: false });
  ov.addEventListener('dblclick', () => { scale = 1; x = 0; y = 0; apply(); });
  let drag: { px: number; py: number; moved: boolean } | null = null;
  ov.addEventListener('pointerdown', (e) => { drag = { px: e.clientX, py: e.clientY, moved: false }; ov.setPointerCapture(e.pointerId); ov.classList.add('grabbing'); });
  ov.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.px, dy = e.clientY - drag.py;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    drag.px = e.clientX; drag.py = e.clientY; x += dx; y += dy; apply();
  });
  ov.addEventListener('pointerup', (e) => {
    const wasClick = drag && !drag.moved;
    drag = null; ov.classList.remove('grabbing');
    if (wasClick && e.target === ov) close();
  });
  window.addEventListener('keydown', onKey, true);
  document.body.append(ov);
}

els.pvBody.addEventListener('click', (e) => {
  const page = (e.target as HTMLElement).closest('.uml-page');
  const svg = page && ((e.target as Element).closest('svg') ?? page.querySelector('svg')); // draw.io files may hold several pages
  if (svg) openDiagramZoom(svg);
});

// ---------- Markdown ----------

const slug = (s: string) =>
  s.replace(/<[^>]*>/g, '').trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-');

// Diagram sources are kept out of the HTML: DOMPurify drops attribute values
// containing "-->" (PlantUML's arrow!), so blocks are referenced by index.
let umlBlocks: { kind: DiagramKind; text: string }[] = [];

const marked = new Marked({
  renderer: {
    code({ text, lang }: Tokens.Code) {
      const l = (lang ?? '').split(/\s+/)[0].toLowerCase();
      const dk: DiagramKind | null = l === 'plantuml' || l === 'puml' ? 'plantuml' : l === 'mermaid' ? 'mermaid' : l === 'dot' || l === 'graphviz' ? 'dot' : null;
      if (dk) return `<div class="uml" data-idx="${umlBlocks.push({ kind: dk, text }) - 1}"></div>`;
      return `<pre><code>${esc(text)}</code></pre>\n`;
    },
    heading(this: { parser: { parseInline(t: Tokens.Generic[]): string } }, { tokens, depth }: Tokens.Heading) {
      const inner = this.parser.parseInline(tokens);
      return `<h${depth} id="${esc(slug(inner))}">${inner}</h${depth}>\n`;
    },
  },
});

// Leading YAML front matter ("---" ... "---") is shown as a key/value table.
const FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

function fmValue(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v) && v.every((x) => x === null || typeof x !== 'object')) return v.map(String).join(', ');
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

function frontMatterEl(src: string): HTMLElement {
  let data: unknown;
  try { data = loadYaml(src); } catch { data = undefined; }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const table = document.createElement('table');
    table.className = 'frontmatter';
    for (const [k, v] of Object.entries(data)) {
      const tr = table.insertRow();
      tr.append(Object.assign(document.createElement('th'), { textContent: k }));
      tr.insertCell().textContent = fmValue(v);
    }
    return table;
  }
  const pre = document.createElement('pre');
  pre.className = 'frontmatter';
  pre.textContent = src;
  return pre;
}

// ---------- changes against the last commit, shown in the rendered view ----------

// What the diff of a file says about the new text: lines added, and lines removed keyed by the new line they sat before.
interface MdChanges { added: Set<number>; removed: Map<number, string[]> }

const plainMarked = new Marked(); // renders removed text: no diagrams, no heading ids

function mdChangesOf(d: DiffLine[]): MdChanges {
  const added = new Set<number>();
  const removed = new Map<number, string[]>();
  for (let i = 0; i < d.length; i++) {
    if (d[i].t === 'add') added.add(d[i].n!);
    else if (d[i].t === 'del') {
      let j = i; while (j < d.length && d[j].t === 'del') j++;
      while (j < d.length && d[j].t === 'meta') j++;
      const at = j < d.length && d[j].n ? d[j].n! : Infinity;
      removed.set(at, [...(removed.get(at) ?? []), ...d.slice(i, j).filter((x) => x.t === 'del').map((x) => x.text)]);
      i = j - 1;
    }
  }
  return { added, removed };
}

// Renders the top level blocks one by one so the blocks that changed can be marked, with the removed text shown before them.
function renderMarkdownChanges(text: string, lineOffset: number, ch: MdChanges): string {
  const tokens = marked.lexer(text);
  const ghosts = new Map(ch.removed);
  const ghost = (lines: string[]) => `<div class="df-ghost" title="Removed since the last commit">${plainMarked.parse(lines.join('\n'), { async: false }) as string}</div>`;
  let out = '';
  let line = lineOffset + 1;
  const inRange = (a: number, b: number, set: Iterable<number>) => { for (const n of set) if (n >= a && n <= b) return true; return false; };
  for (const tok of tokens) {
    const start = line;
    const end = start + (tok.raw.replace(/\n+$/, '').split('\n').length - 1);
    line += tok.raw.split('\n').length - 1;
    if (tok.type === 'space') continue;
    let changed = inRange(start, end, ch.added);
    for (const [at, lines] of [...ghosts]) {
      if (at <= end) {
        out += ghost(lines);
        ghosts.delete(at);
        if (at > start) changed = true;
      }
    }
    const html = marked.parser([tok]);
    if (!changed) { out += html; continue; }
    const t = document.createElement('template');
    t.innerHTML = html;
    for (const el of Array.from(t.content.children)) el.classList.add('df-chg');
    out += t.innerHTML;
  }
  for (const lines of ghosts.values()) out += ghost(lines);
  return out;
}

function changeBar(count: number, note: string): HTMLElement {
  const bar = document.createElement('div');
  bar.className = 'df-bar';
  const msg = document.createElement('span');
  msg.className = 'df-bar-msg';
  msg.textContent = note || `${count} change${count === 1 ? '' : 's'} since ${baseName()}`;
  bar.append(msg);
  const btn = (label: string, title: string, fn: () => void) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = label; b.title = title;
    b.addEventListener('click', fn);
    bar.append(b);
  };
  if (count) {
    let at = -1;
    const jump = (dir: number) => {
      const els = Array.from(els_pvBody().querySelectorAll<HTMLElement>('.df-chg, .df-ghost')).filter((e) => !e.parentElement?.closest('.df-chg, .df-ghost'));
      if (!els.length) return;
      at = (at + dir + els.length) % els.length;
      els[at].scrollIntoView({ block: 'center', behavior: 'smooth' });
    };
    btn('↑', 'Previous change', () => jump(-1));
    btn('↓', 'Next change', () => jump(1));
  }
  btn('Full diff', 'Open the line by line diff', () => { if (doc) void openDiff(doc.path, inlineBase); });
  btn('Hide', 'Show the plain document', () => setInlineChanges(false));
  return bar;
}
const els_pvBody = () => els.pvBody;

function renderMarkdown(text: string, docPath: string, seq: number, changes: MdChanges | null = null, note = '') {
  umlBlocks = [];
  const fm = FRONTMATTER_RE.exec(text);
  let fmLines = 0;
  if (fm) { fmLines = fm[0].split('\n').length - 1; text = text.slice(fm[0].length); }
  const html = DOMPurify.sanitize(changes ? renderMarkdownChanges(text, fmLines, changes) : (marked.parse(text, { async: false }) as string));
  const blocks = umlBlocks;
  const known = new Set(files.map((f) => f.path));
  const box = document.createElement('div');
  box.className = 'md';
  // Parse into an inert <template> so <img src="diagram.puml"> is rewritten
  // before the browser tries to fetch it.
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const frag = tpl.content;

  for (const a of frag.querySelectorAll('a')) {
    const href = a.getAttribute('href') ?? '';
    if (/^(https?:|mailto:)/i.test(href)) {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    } else if (href && !href.startsWith('#')) {
      const target = resolvePath(docPath, decodeURIComponent(href.split('#')[0]));
      if (target && known.has(target)) a.setAttribute('href', hashFor(target));
      else a.classList.add('broken');
    }
  }
  for (const img of Array.from(frag.querySelectorAll('img'))) {
    const src = img.getAttribute('src') ?? '';
    if (/^(https?:|data:)/i.test(src)) { img.title = 'External images are blocked'; continue; }
    const target = resolvePath(docPath, decodeURIComponent(src));
    if (!target) continue;
    if (diagramKindOf(target)) {
      const d = document.createElement('div');
      d.className = 'uml';
      d.dataset.path = target;
      d.textContent = 'Rendering…';
      img.replaceWith(d);
    } else if (isImage(target)) {
      img.setAttribute('src', '/api/asset?path=' + enc(target));
    }
  }
  if (fm) box.append(frontMatterEl(fm[1]));
  box.append(frag);
  if (changes || note) {
    // a removed block directly followed by its replacement counts once
    const n = Array.from(box.children).filter((e) => (e.classList.contains('df-chg') || e.classList.contains('df-ghost')) && !(e.classList.contains('df-chg') && e.previousElementSibling?.classList.contains('df-ghost'))).length;
    box.prepend(changeBar(n, note));
  }
  els.pvBody.className = '';
  els.pvBody.replaceChildren(box);
  setupFolds(box, docPath);

  for (const el of box.querySelectorAll<HTMLElement>('.uml')) {
    if (el.dataset.idx !== undefined) {
      const b = blocks[Number(el.dataset.idx)];
      if (b) void fillDiagram(el, b.kind, b.text, seq);
    } else if (el.dataset.path) {
      const p = el.dataset.path;
      const dk = diagramKindOf(p)!;
      void api<{ content: string }>('/api/file?path=' + enc(p)).then((r) => {
        if (seq !== renderSeq) return;
        if (r.ok) void fillDiagram(el, dk, r.data.content, seq);
        else { el.textContent = `Cannot load ${p}`; el.className = 'uml uml-err'; }
      });
    }
  }
}

// In-document anchors must not touch location.hash (used for file routing).
els.preview.addEventListener('click', (e) => {
  const a = (e.target as HTMLElement).closest('a');
  const href = a?.getAttribute('href');
  if (a && href && href.startsWith('#') && !href.startsWith('#/')) {
    e.preventDefault();
    const target = els.preview.querySelector(`[id="${CSS.escape(decodeURIComponent(href.slice(1)))}"]`);
    target?.scrollIntoView({ behavior: 'smooth' });
  }
});

// ---------- outline, word count and folding (Markdown) ----------

const outlineUi = { btn: $<HTMLButtonElement>('outline'), panel: $('outline-panel'), words: $('doc-words') };
let outlineOpen = false;
let outlineHeadings: Heading[] = [];

// Folded sections per file (kept while the preview is re-rendered). Keys: level, title and occurrence.
const foldedSections = new Map<string, Set<string>>();
let foldKeys: string[] = [];
let foldBox: HTMLElement | null = null;
let foldPath = '';
const headingLevel = (el: Element) => (/^H([1-6])$/.exec(el.tagName)?.[1] ? Number(el.tagName[1]) : 0);

function applyFolds() {
  if (!foldBox) return;
  const set = foldedSections.get(foldPath) ?? new Set<string>();
  let hideBelow: number | null = null;
  for (const el of Array.from(foldBox.children) as HTMLElement[]) {
    const lvl = headingLevel(el);
    let hidden: boolean;
    if (lvl >= 2) {
      if (hideBelow !== null && lvl > hideBelow) hidden = true;
      else {
        hidden = false;
        hideBelow = set.has(el.dataset.fold ?? '') ? lvl : null;
      }
      el.classList.toggle('folded', !hidden && set.has(el.dataset.fold ?? ''));
    } else if (lvl === 1) {
      hidden = false;
      hideBelow = null;
    } else hidden = hideBelow !== null;
    el.classList.toggle('fold-hidden', hidden);
  }
}

function setupFolds(box: HTMLElement, path: string) {
  foldBox = box;
  foldPath = path;
  foldKeys = [];
  const seen = new Map<string, number>();
  for (const el of Array.from(box.children) as HTMLElement[]) {
    const lvl = headingLevel(el);
    if (lvl < 2) continue;
    const base = lvl + ':' + (el.textContent ?? '').trim();
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const key = base + '#' + n;
    el.dataset.fold = key;
    foldKeys.push(key);
    const b = document.createElement('span');
    b.className = 'fold-btn';
    b.setAttribute('role', 'button');
    b.title = 'Fold or unfold this section';
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const set = foldedSections.get(path) ?? new Set<string>();
      if (set.has(key)) set.delete(key); else set.add(key);
      foldedSections.set(path, set);
      applyFolds();
    });
    el.prepend(b);
  }
  applyFolds();
}

function foldAll(fold: boolean) {
  foldedSections.set(foldPath, fold ? new Set(foldKeys) : new Set());
  applyFolds();
}

function previewHeading(h: Heading): HTMLElement | null {
  const all = Array.from(els.pvBody.querySelectorAll<HTMLElement>('.md > h1, .md > h2, .md > h3, .md > h4, .md > h5, .md > h6'));
  const same = all.filter((e) => Number(e.tagName[1]) === h.level && (e.textContent ?? '').trim() === h.title.replace(/[*_`]/g, ''));
  return same[0] ?? all.find((e) => (e.textContent ?? '').trim().startsWith(h.title.slice(0, 20))) ?? null;
}

function jumpToHeading(h: Heading) {
  const el = previewHeading(h);
  if (el) {
    // make sure no folded parent hides it
    const set = foldedSections.get(foldPath);
    if (set && el.classList.contains('fold-hidden')) { set.clear(); applyFolds(); }
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  if (effectiveMode() !== 'preview') gotoLine(h.line);
}

function renderOutline() {
  const { words, headings } = analyze(view.state.doc.toString());
  outlineHeadings = headings;
  const total = document.createElement('div');
  total.className = 'ol-head';
  const sum = document.createElement('span');
  sum.textContent = `${words.toLocaleString()} words · about ${readMinutes(words)} min read`;
  const actions = document.createElement('span');
  actions.className = 'ol-actions';
  for (const [label, fold] of [['Collapse all', true], ['Expand all', false]] as const) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.addEventListener('click', () => foldAll(fold));
    actions.append(b);
  }
  total.append(sum, actions);
  const minLevel = Math.min(...headings.map((h) => h.level), 6);
  const max = Math.max(...headings.map((h) => h.words), 1);
  const rows = headings.map((h) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ol-row';
    b.style.paddingLeft = `${6 + (h.level - minLevel) * 16}px`;
    const t = document.createElement('span');
    t.className = 'ol-title';
    t.textContent = h.title;
    const bar = document.createElement('span');
    bar.className = 'ol-bar';
    bar.style.setProperty('--w', String(Math.round((h.words / max) * 100)) + '%');
    const w = document.createElement('span');
    w.className = 'ol-words';
    w.textContent = h.words.toLocaleString();
    w.title = `${h.words.toLocaleString()} words in this section${h.level < 6 ? ' (including subsections)' : ''}`;
    b.append(t, bar, w);
    b.addEventListener('click', () => jumpToHeading(h));
    return b;
  });
  outlineUi.panel.replaceChildren(total, ...(rows.length ? rows : [Object.assign(document.createElement('div'), { className: 'ol-none', textContent: 'No headings.' })]));
}

// Toolbar chip (length of the open Markdown file) and the outline button; refreshed on every edit.
function updateStructure() {
  const md = doc?.kind === 'markdown';
  outlineUi.btn.hidden = !md;
  outlineUi.words.hidden = !md;
  if (!md) { outlineUi.panel.hidden = true; return; }
  const { words } = analyze(view.state.doc.toString());
  outlineUi.words.textContent = `${words.toLocaleString()} words · ${readMinutes(words)} min`;
  outlineUi.words.title = 'Prose only: front matter and code blocks are not counted (about 200 words per minute)';
  outlineUi.panel.hidden = !outlineOpen;
  if (outlineOpen) renderOutline();
}
const updateStructureSoon = debounce(updateStructure, 300);
outlineUi.btn.addEventListener('click', () => { outlineOpen = !outlineOpen; updateStructure(); });

// ---------- OpenAPI ----------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let swagger: any = null;
let swaggerFor: string | null = null;

// Files the open OpenAPI/AsyncAPI document pulls in through $ref; a change in one re-renders the preview.
let refDeps = new Set<string>();

async function readSpecFile(p: string): Promise<string | null> {
  if (!files.some((f) => f.path === p)) return null; // not listed: missing (or not a spec file), no request that ends in a 404
  const r = await api<{ content: string }>('/api/file?path=' + enc(p));
  return r.ok ? r.data.content : null;
}

// Inlines $refs to other files; problems are shown in the preview bar while the rest still renders.
async function withFileRefs(spec: unknown, path: string): Promise<{ spec: unknown; problems: string[] }> {
  const b = await bundleRefs(spec, path, readSpecFile);
  refDeps = new Set(b.deps);
  return { spec: b.spec, problems: b.problems };
}

function setPreviewError(msg: string | null) {
  els.pvError.hidden = msg === null;
  els.pvError.textContent = msg ?? '';
}

async function renderOpenApi(text: string, path: string, seq: number) {
  let spec: unknown;
  try {
    spec = loadYaml(text);
  } catch (e) {
    setPreviewError('Parse error: ' + (e as Error).message);
    return;
  }
  if (!spec || typeof spec !== 'object') {
    setPreviewError('Document is not a YAML/JSON object');
    return;
  }
  const s = spec as Record<string, unknown>;
  if (!('openapi' in s) && !('swagger' in s)) {
    setPreviewError('Missing "openapi" or "swagger" version field');
    return;
  }
  const bundled = await withFileRefs(spec, path);
  if (seq !== renderSeq) return;
  spec = bundled.spec;
  setPreviewError(bundled.problems.length ? 'Unresolved references:\n' + bundled.problems.join('\n') : null);

  if (swagger && swaggerFor === path && document.getElementById('swagger')) {
    swagger.specActions.updateJsonSpec(spec);
    return;
  }
  const mod = await import('swagger-ui-dist/swagger-ui-es-bundle.js');
  if (seq !== renderSeq) return;
  els.pvBody.className = 'api';
  els.pvBody.innerHTML = '<div id="swagger"></div>';
  swagger = mod.default({
    domNode: document.getElementById('swagger'),
    spec,
    supportedSubmitMethods: [], // view only: never fire requests from a design review tool
    docExpansion: 'list',
    defaultModelsExpandDepth: 0,
    deepLinking: false,
  });
  swaggerFor = path;
}

async function renderAsyncApiDoc(text: string, path: string, seq: number) {
  let spec: unknown;
  try {
    spec = loadYaml(text);
  } catch (e) {
    setPreviewError('Parse error: ' + (e as Error).message);
    return;
  }
  if (!spec || typeof spec !== 'object' || !('asyncapi' in spec)) {
    setPreviewError('Missing "asyncapi" version field');
    return;
  }
  const bundled = await withFileRefs(spec, path);
  if (seq !== renderSeq) return;
  setPreviewError(bundled.problems.length ? 'Unresolved references:\n' + bundled.problems.join('\n') : null);
  els.pvBody.className = '';
  els.pvBody.replaceChildren(renderAsyncApi(bundled.spec as Record<string, unknown>));
}

// ---------- CSV ----------

const MAX_CSV_ROWS = 5000;

function renderCsv(text: string, path: string) {
  const rows = parseCsv(text, detectDelimiter(text, path));
  const box = document.createElement('div');
  box.className = 'md csv';
  if (!rows.length) {
    box.textContent = 'Empty file';
  } else {
    const [head, ...body] = rows;
    const table = document.createElement('table');
    const tr = table.createTHead().insertRow();
    for (const h of head) tr.append(Object.assign(document.createElement('th'), { textContent: h }));
    const tb = table.createTBody();
    for (const r of body.slice(0, MAX_CSV_ROWS)) {
      const row = tb.insertRow();
      for (const c of r) row.insertCell().textContent = c;
    }
    box.append(table);
    if (body.length > MAX_CSV_ROWS) {
      box.append(Object.assign(document.createElement('p'), { textContent: `Showing first ${MAX_CSV_ROWS} of ${body.length} rows.` }));
    }
  }
  els.pvBody.className = '';
  els.pvBody.replaceChildren(box);
}

// ---------- BPMN ----------

let modelView: { handle: ModelHandle; box: HTMLElement; path: string } | null = null;

function dropModel() {
  modelView?.handle.destroy();
  modelView = null;
}

// Canvas edits are written back into the text editor; the resulting preview refresh then
// sees identical XML and leaves the canvas (and its selection/undo stack) alone.
function modelEdited(xml: string) {
  if (!doc || xml === view.state.doc.toString()) return;
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: xml } });
}

async function renderModel(kind: 'bpmn' | 'dmn', text: string, seq: number) {
  if (!doc) return;
  const cur = modelView;
  if (cur && cur.path === doc.path && els.pvBody.contains(cur.box)) {
    if (cur.handle.xml === text) return;
    try {
      await cur.handle.load(text);
      if (seq === renderSeq) setPreviewError(null);
    } catch (e) {
      if (seq === renderSeq) setPreviewError(String((e as Error).message));
    }
    return;
  }
  dropModel();
  const box = document.createElement('div');
  box.className = kind === 'dmn' ? 'bpmn-box dmn-box' : 'bpmn-box';
  els.pvBody.className = '';
  els.pvBody.replaceChildren(box);
  setPreviewError(null);
  try {
    const opts = { readonly: info.readonly, onChange: modelEdited };
    const handle = kind === 'dmn' ? await (await import('./dmn')).mountDmn(box, text, opts) : await mountBpmn(box, text, opts);
    if (seq !== renderSeq || !els.pvBody.contains(box)) { handle.destroy(); return; }
    modelView = { handle, box, path: doc.path };
  } catch (e) {
    box.remove();
    if (seq === renderSeq) setPreviewError(String((e as Error).message));
  }
}

// ---------- JSON Schema ----------

async function renderJsonSchemaDoc(text: string, path: string, seq: number) {
  let spec: unknown;
  try {
    spec = loadYaml(text);
  } catch (e) {
    setPreviewError('Parse error: ' + (e as Error).message);
    return;
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    setPreviewError('Document is not a JSON Schema object');
    return;
  }
  const bundled = await withFileRefs(spec, path);
  if (seq !== renderSeq) return;
  setPreviewError(bundled.problems.length ? 'Unresolved references:\n' + bundled.problems.join('\n') : null);
  els.pvBody.className = '';
  els.pvBody.replaceChildren(renderJsonSchema(bundled.spec as Record<string, unknown>));
}

// ---------- preview dispatch ----------

async function renderPreview() {
  if (!doc || effectiveMode() === 'edit') return;
  const seq = ++renderSeq;
  const text = view.state.doc.toString();
  const { kind, path } = doc;
  if (kind !== 'bpmn' && kind !== 'dmn') dropModel();
  if (kind !== 'openapi') { swagger = null; swaggerFor = null; }
  if (kind !== 'openapi' && kind !== 'asyncapi' && kind !== 'jsonschema' && kind !== 'bpmn' && kind !== 'dmn') setPreviewError(null);
  if (kind === 'markdown') {
    let changes: MdChanges | null = null, note = '';
    if (inlineChangesOn(path)) {
      if (isDirty) note = `Unsaved edits: save to see what changed since ${baseName()}`;
      else {
        changes = await loadMdChanges(path);
        if (seq !== renderSeq) return;
        if (!changes) note = `No changes compared with ${baseName()}`;
      }
    }
    renderMarkdown(text, path, seq, changes, note);
  } else if (kind === 'plantuml' || kind === 'mermaid' || kind === 'dot' || kind === 'drawio' || kind === 'excalidraw') {
    els.pvBody.className = '';
    const box = document.createElement('div');
    box.className = 'uml';
    box.textContent = 'Rendering…';
    els.pvBody.replaceChildren(box);
    await fillDiagram(box, kind, text, seq);
  } else if (kind === 'bpmn' || kind === 'dmn') {
    await renderModel(kind, text, seq);
  } else if (kind === 'gherkin') {
    els.pvBody.className = '';
    els.pvBody.replaceChildren(renderGherkin(text));
  } else if (kind === 'jsonschema') {
    await renderJsonSchemaDoc(text, path, seq);
  } else if (kind === 'csv') {
    renderCsv(text, path);
  } else if (kind === 'openapi') {
    await renderOpenApi(text, path, seq);
  } else if (kind === 'asyncapi') {
    await renderAsyncApiDoc(text, path, seq);
  }
}
const schedulePreview = debounce(() => void renderPreview(), 350);

// ---------- file tree ----------

const kindBadge: Record<Kind, string> = { markdown: 'MD', plantuml: 'UML', mermaid: 'MMD', bpmn: 'BPM', dmn: 'DMN', dot: 'DOT', drawio: 'DRW', excalidraw: 'EXC', gherkin: 'GHK', jsonschema: 'SCH', csv: 'CSV', openapi: 'API', asyncapi: 'ASY', data: 'DAT' };

interface TreeNode { name: string; path: string; dirs: Map<string, TreeNode>; files: FileInfo[] }

function buildTree(list: FileInfo[]): TreeNode {
  const root: TreeNode = { name: '', path: '', dirs: new Map(), files: [] };
  for (const f of list) {
    const parts = f.path.split('/');
    let n = root;
    for (const seg of parts.slice(0, -1)) {
      const p = n.path ? n.path + '/' + seg : seg;
      if (!n.dirs.has(seg)) n.dirs.set(seg, { name: seg, path: p, dirs: new Map(), files: [] });
      n = n.dirs.get(seg)!;
    }
    n.files.push(f);
  }
  return root;
}

const gitLabels: Record<string, string> = { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', U: 'Merge conflict', '?': 'Untracked' };

function statusChip(status: string): HTMLSpanElement {
  const s = document.createElement('span');
  // An alias looks like the built-in status it is configured for; other configured statuses get a palette colour
  const like = info.statusAliases?.[status];
  if (like) s.className = 'status status-' + like;
  else {
    s.className = 'status status-' + status.replace(/[^a-z]/g, '');
    const i = (info.statuses ?? []).indexOf(status);
    if (i >= 0 && !['draft', 'review', 'approved', 'stale', 'archived'].includes(status)) s.classList.add('status-c' + (i % 6));
  }
  s.textContent = status;
  s.title = 'Status: ' + status;
  return s;
}

// "3/7" progress of the "- [ ]" / "- [x]" task list items of a file or folder
function taskChip(done: number, total: number): HTMLSpanElement {
  const s = document.createElement('span');
  s.className = 'tasks' + (done >= total ? ' tasks-done' : '');
  s.textContent = `${done}/${total}`;
  s.title = `${done} of ${total} task${total === 1 ? '' : 's'} done`;
  return s;
}

function taskTotals(n: TreeNode): { done: number; total: number } {
  let done = 0, total = 0;
  for (const f of n.files) { done += f.tasksDone ?? 0; total += f.tasks ?? 0; }
  for (const d of n.dirs.values()) { const t = taskTotals(d); done += t.done; total += t.total; }
  return { done, total };
}

// A file of a configured group (always-on context such as AGENTS.md, as opposed to the specs of a feature)
const groupLabel = (g: string) => g.charAt(0).toUpperCase() + g.slice(1);
function groupChip(group: string): HTMLSpanElement {
  const s = document.createElement('span');
  s.className = 'group-chip group-' + group.replace(/[^a-z0-9]/g, '');
  s.textContent = group;
  s.title = `Group: ${group}. Click to list this group.`;
  s.addEventListener('click', () => { els.filter.value = 'group:' + group; renderTree(); els.filter.focus(); });
  return s;
}

function fileLink(f: FileInfo, label: string): HTMLAnchorElement {
  const a = document.createElement('a');
  a.className = 'file' + (doc?.path === f.path ? ' active' : '');
  a.href = hashFor(f.path);
  a.title = f.words ? `${f.path} · ${f.words.toLocaleString()} words` : f.path;
  a.dataset.path = f.path;
  const badge = document.createElement('span');
  badge.className = 'badge';
  badge.textContent = kindBadge[f.kind];
  const name = document.createElement('span');
  name.className = 'name';
  const slash = label.lastIndexOf('/');
  if (slash < 0) {
    name.textContent = label;
  } else {
    // long paths: shrink the directory part first so the file name stays visible
    const dir = document.createElement('span');
    dir.className = 'dir';
    dir.textContent = label.slice(0, slash + 1);
    const base = document.createElement('span');
    base.className = 'base';
    base.textContent = label.slice(slash + 1);
    name.append(dir, base);
    name.classList.add('split');
  }
  a.append(badge, name);
  if (f.status) a.append(statusChip(f.status));
  if (f.tasks) a.append(taskChip(f.tasksDone ?? 0, f.tasks));
  if (f.lint) {
    const l = document.createElement('span');
    l.className = 'lint-n';
    l.textContent = String(f.lint);
    l.title = `${f.lint} lint issue${f.lint === 1 ? '' : 's'}`;
    a.append(l);
  }
  const g = git?.files?.[f.path];
  if (g) {
    const m = document.createElement('span');
    m.className = 'git git-' + g.replace('?', 'u');
    m.textContent = g === '?' ? 'U' : g;
    m.title = gitLabels[g] ?? 'Changed';
    a.append(m);
  }
  return a;
}

function renderNode(n: TreeNode, into: HTMLElement) {
  for (const d of [...n.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    const det = document.createElement('details');
    det.dataset.dir = d.path;
    det.open = openDirs.has(d.path);
    det.addEventListener('toggle', () => { if (det.open) openDirs.add(d.path); else openDirs.delete(d.path); });
    const sum = document.createElement('summary');
    sum.append(document.createTextNode(d.name));
    const tt = taskTotals(d);
    if (tt.total) sum.append(taskChip(tt.done, tt.total));
    const kids = document.createElement('div');
    kids.className = 'children';
    renderNode(d, kids);
    det.append(sum, kids);
    into.append(det);
  }
  for (const f of n.files) into.append(fileLink(f, f.path.split('/').pop()!));
}

// ---------- search ----------

interface SearchHit { path: string; kind: Kind; line: number; text: string }
let hits: SearchHit[] = [];
let hitsQuery = '';
let hitsTruncated = false;
let searching = false;

function highlight(text: string, q: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  const lower = text.toLowerCase();
  const ql = q.toLowerCase();
  let i = 0;
  for (let j = lower.indexOf(ql); j >= 0 && ql; j = lower.indexOf(ql, i)) {
    frag.append(text.slice(i, j));
    const m = document.createElement('mark');
    m.textContent = text.slice(j, j + ql.length);
    frag.append(m);
    i = j + ql.length;
  }
  frag.append(text.slice(i));
  return frag;
}

function renderHits(into: HTMLElement) {
  if (!hitsQuery) return;
  const head = document.createElement('div');
  head.className = 'hits-head';
  const stale = hitsQuery !== els.filter.value.trim();
  head.textContent = searching || stale ? 'Text matches…' : `Text matches: ${hits.length}${hitsTruncated ? '+' : ''}`;
  into.append(head);
  if (stale) return; // do not show results of an older query
  let last = '';
  for (const h of hits) {
    if (h.path !== last) {
      into.append(fileLink({ path: h.path, kind: h.kind, size: 0, mtime: '' }, h.path));
      last = h.path;
    }
    const row = document.createElement('a');
    row.className = 'hit';
    row.href = hashFor(h.path);
    row.title = `${h.path}:${h.line}`;
    const ln = document.createElement('span');
    ln.className = 'ln';
    ln.textContent = String(h.line);
    const tx = document.createElement('span');
    tx.className = 'tx';
    tx.append(highlight(h.text, hitsQuery));
    row.append(ln, tx);
    row.addEventListener('click', (e) => { e.preventDefault(); void openAt(h.path, h.line); });
    into.append(row);
  }
}

// Sidebar filters that select by metadata instead of text: "status:draft", "lint:" (files with lint issues), "tasks:open", "words:>500", "group:context"
const metaFilter = (q: string): ((f: FileInfo) => boolean) | null => {
  const s = /^status:\s*(\S*)$/i.exec(q);
  if (s) { const v = s[1].toLowerCase(); return (f) => !!f.status && (!v || f.status.startsWith(v)); }
  if (/^lint:?$/i.test(q)) return (f) => !!f.lint;
  // "group:context" files of a configured group (the built-in one is "context"), "group:" any group
  const g = /^group:\s*(\S*)$/i.exec(q);
  if (g) { const v = g[1].toLowerCase(); return (f) => !!f.group && (!v || f.group.startsWith(v)); }
  // "words:>500" long files, "words:<100" short ones
  const w = /^words:\s*([<>])\s*(\d+)$/i.exec(q);
  if (w) { const n = +w[2]; return w[1] === '>' ? (f) => (f.words ?? 0) > n : (f) => f.kind === 'markdown' && (f.words ?? 0) < n; }
  // "tasks:" files with task lists, "tasks:open" unfinished ones, "tasks:done" finished ones
  const t = /^tasks:\s*(open|done)?$/i.exec(q);
  if (t) {
    const v = (t[1] ?? '').toLowerCase();
    return (f) => !!f.tasks && (!v || (v === 'done' ? (f.tasksDone ?? 0) >= f.tasks : (f.tasksDone ?? 0) < f.tasks));
  }
  return null;
};

async function runSearch() {
  const q = els.filter.value.trim();
  if (q.length < 2 || metaFilter(q)) { hits = []; hitsQuery = ''; searching = false; renderTree(); return; }
  searching = true;
  renderTree();
  const r = await api<{ results: SearchHit[]; truncated: boolean }>('/api/search?q=' + enc(q));
  if (els.filter.value.trim() !== q) return; // a newer query is already running
  searching = false;
  if (r.ok) { hits = r.data.results; hitsTruncated = r.data.truncated; hitsQuery = q; }
  renderTree();
}
const searchSoon = debounce(() => void runSearch(), 250);

let pendingLine: { path: string; line: number } | null = null;

function gotoLine(n: number) {
  if (mode === 'preview' && doc?.kind !== 'data') { mode = 'split'; applyMode(); }
  requestAnimationFrame(() => {
    const line = view.state.doc.line(Math.max(1, Math.min(n, view.state.doc.lines)));
    view.dispatch({ selection: { anchor: line.from, head: line.to }, effects: EditorView.scrollIntoView(line.from, { y: 'center' }) });
    view.focus();
  });
}

async function openAt(path: string, line: number) {
  if (doc?.path === path) { gotoLine(line); return; }
  pendingLine = { path, line };
  location.hash = hashFor(path);
}

els.filter.addEventListener('input', () => { renderTree(); searchSoon(); });
els.filter.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { els.filter.value = ''; els.filter.blur(); void runSearch(); renderTree(); }
});
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    els.filter.focus();
    els.filter.select();
  }
});

const closedGroups = new Set<string>();

function renderTree() {
  const q = els.filter.value.trim().toLowerCase();
  els.tree.replaceChildren();
  if (q) {
    const meta = metaFilter(q);
    const names = files.filter(meta ?? ((x) => x.path.toLowerCase().includes(q)));
    if (names.length) {
      const head = document.createElement('div');
      head.className = 'hits-head';
      head.textContent = `Files: ${names.length}`;
      els.tree.append(head);
      for (const f of names) els.tree.append(fileLink(f, f.path));
    }
    renderHits(els.tree);
    if (!names.length && (meta || (!hitsQuery && !searching))) els.tree.append('No matches.');
  } else {
    // configured groups (built in: context) are pinned above the tree and left out of it
    const groups = new Map<string, FileInfo[]>();
    for (const f of files) if (f.group) groups.set(f.group, [...(groups.get(f.group) ?? []), f]);
    const names = [...groups.keys()].sort((a, b) => (a === 'context' ? -1 : b === 'context' ? 1 : a.localeCompare(b)));
    for (const name of names) {
      const list = groups.get(name)!;
      const det = document.createElement('details');
      det.className = 'group';
      det.dataset.group = name;
      det.open = !closedGroups.has(name) || list.some((f) => f.path === doc?.path);
      det.addEventListener('toggle', () => { if (det.open) closedGroups.delete(name); else closedGroups.add(name); });
      const sum = document.createElement('summary');
      sum.append(document.createTextNode(groupLabel(name)));
      const n = document.createElement('span');
      n.className = 'group-n';
      n.textContent = String(list.length);
      sum.append(n);
      const kids = document.createElement('div');
      kids.className = 'children';
      for (const f of list) kids.append(fileLink(f, f.path));
      det.append(sum, kids);
      els.tree.append(det);
    }
    renderNode(buildTree(files.filter((f) => !f.group)), els.tree);
    if (!files.length) els.tree.textContent = 'No spec files found (Markdown, diagrams, CSV, API or schema files).';
  }
}

async function refreshFiles() {
  const r = await api<FileInfo[]>('/api/files');
  if (r.ok) {
    files = r.data;
    renderTree();
    if (els.filter.value.trim().length >= 2) searchSoon(); // results may have changed on disk
    void refreshLint();
  }
}
const refreshFilesSoon = debounce(() => { void refreshFiles(); refreshGitSoon(); }, 300);

// ---------- drag and drop (move files, add files from the desktop) ----------

const DND_TYPE = 'application/x-specli-path';
let dropEl: HTMLElement | null = null;

// The folder a drop lands in: the folder under the pointer, else the root.
function dropTarget(e: DragEvent): { dir: string; el: HTMLElement } {
  const det = (e.target as HTMLElement).closest<HTMLDetailsElement>('#tree details[data-dir]');
  return det ? { dir: det.dataset.dir!, el: det.querySelector<HTMLElement>(':scope > summary')! } : { dir: '', el: els.tree };
}
function clearDrop() { dropEl?.classList.remove('drop'); dropEl = null; }

els.tree.addEventListener('dragstart', (e) => {
  const a = (e.target as HTMLElement).closest<HTMLAnchorElement>('a.file');
  if (!a?.dataset.path || info.readonly || !e.dataTransfer) { e.preventDefault(); return; }
  e.dataTransfer.setData(DND_TYPE, a.dataset.path);
  e.dataTransfer.effectAllowed = 'move';
});
els.tree.addEventListener('dragend', clearDrop);
els.tree.addEventListener('dragover', (e) => {
  if (info.readonly || !e.dataTransfer || searching || els.filter.value.trim()) return;
  const types = [...e.dataTransfer.types];
  if (!types.includes(DND_TYPE) && !types.includes('Files')) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = types.includes(DND_TYPE) ? 'move' : 'copy';
  const { el } = dropTarget(e);
  if (el !== dropEl) { clearDrop(); dropEl = el; el.classList.add('drop'); }
});
els.tree.addEventListener('dragleave', (e) => {
  if (!els.tree.contains(e.relatedTarget as Node | null)) clearDrop();
});
els.tree.addEventListener('drop', (e) => {
  if (info.readonly || !e.dataTransfer) return;
  e.preventDefault();
  const { dir } = dropTarget(e);
  clearDrop();
  if (dir) openDirs.add(dir);
  const from = e.dataTransfer.getData(DND_TYPE);
  if (from) void moveFile(from, dir);
  else if (e.dataTransfer.files.length) void addFiles([...e.dataTransfer.files], dir);
});

const joinPath = (dir: string, name: string) => (dir ? dir + '/' + name : name);

const moveFile = (from: string, dir: string) => moveTo(from, joinPath(dir, from.split('/').pop()!));

async function moveTo(from: string, to: string) {
  if (to === from) return;
  if (doc?.path === from && isDirty) {
    showBanner(`Save or discard your changes in ${from} before moving it.`, [], true);
    return;
  }
  const r = await api<{ error?: string; updated?: number }>('/api/move', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ from, to }),
  });
  if (!r.ok) { showBanner(`Cannot move ${from}: ${r.data?.error ?? r.status}`, [], true); return; }
  hideBanner();
  const n = r.data?.updated ?? 0;
  if (n) showBanner(`Updated the links in ${n} ${n === 1 ? 'file' : 'files'}.`, [{ label: 'Dismiss', fn: hideBanner }]);
  if (doc?.path === from) location.hash = hashFor(to);
  await refreshFiles();
}

async function addFiles(list: File[], dir: string) {
  const errors: string[] = [];
  let last = '';
  for (const f of list) {
    const path = joinPath(dir, f.name);
    if (files.some((x) => x.path === path)) { errors.push(`${path} already exists`); continue; }
    if (f.size > 5 << 20) { errors.push(`${f.name} is too large`); continue; }
    let content: string;
    try { content = await f.text(); } catch { errors.push(`Cannot read ${f.name}`); continue; }
    const eol = content.includes('\r\n') ? 'crlf' : 'lf';
    const r = await api<{ error?: string }>('/api/file?path=' + enc(path), {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, baseMtime: '', eol }),
    });
    if (r.ok) last = path; else errors.push(`${f.name}: ${r.data?.error ?? r.status}`);
  }
  if (errors.length) showBanner('Not added: ' + errors.join('; '), [], true); else hideBanner();
  await refreshFiles();
  if (last && list.length === 1) location.hash = hashFor(last);
}

// ---------- context menu (copy, paste, duplicate, delete) ----------

let clipboardPath: string | null = null;

// "a.md" -> "a copy.md" -> "a copy 2.md" ... in the given folder
function freeName(dir: string, name: string): string {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  if (!files.some((f) => f.path === joinPath(dir, name))) return joinPath(dir, name);
  for (let i = 1; ; i++) {
    const p = joinPath(dir, `${stem} copy${i > 1 ? ' ' + i : ''}${ext}`);
    if (!files.some((f) => f.path === p)) return p;
  }
}

async function copyFile(from: string, dir: string) {
  const to = freeName(dir, from.split('/').pop()!);
  const r = await api<{ error?: string }>('/api/copy', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ from, to }),
  });
  if (!r.ok) { showBanner(`Cannot copy ${from}: ${r.data?.error ?? r.status}`, [], true); return; }
  hideBanner();
  if (dir) openDirs.add(dir);
  await refreshFiles();
  location.hash = hashFor(to);
}

async function deleteFile(path: string) {
  const r = await api<{ error?: string }>('/api/delete', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  });
  if (!r.ok) { showBanner(`Cannot delete ${path}: ${r.data?.error ?? r.status}`, [], true); return; }
  hideBanner();
  if (doc?.path === path) {
    doc = null;
    setDirty(false);
    els.panes.hidden = true;
    els.empty.hidden = false;
    els.title.textContent = '';
    updateDiffButton();
    updateStructure();
    history.replaceState(null, '', location.pathname + location.search);
  }
  await refreshFiles();
}

const fileDlg = {
  dlg: $<HTMLDialogElement>('file-dlg'), form: $<HTMLFormElement>('file-form'), title: $('file-title'), sub: $('file-sub'),
  renameRow: $('file-rename'), renameLabel: $('file-rename-label'), name: $<HTMLInputElement>('file-name'), msg: $('file-msg'),
  error: $('file-error'), cancel: $('file-cancel'), ok: $<HTMLButtonElement>('file-ok'),
};
let fileDlgSubmit: (() => void) | null = null;

function fileDlgRename(path: string) {
  const base = path.split('/').pop()!;
  const dir = path.split('/').slice(0, -1).join('/');
  fileDlg.title.textContent = 'Rename file';
  fileDlg.sub.textContent = path;
  fileDlg.sub.hidden = false;
  fileDlg.msg.hidden = fileDlg.error.hidden = true;
  fileDlg.renameRow.hidden = fileDlg.ok.hidden = false;
  fileDlg.dlg.showModal();
  fileDlg.ok.textContent = 'Rename';
  fileDlg.name.value = base;
  fileDlg.name.focus();
  fileDlg.name.setSelectionRange(0, base.lastIndexOf('.') > 0 ? base.lastIndexOf('.') : base.length);
  fileDlgSubmit = () => {
    const input = fileDlg.name.value.trim();
    if (!input || input === base) { fileDlg.dlg.close(); return; }
    if (/[\\/]/.test(input) || input.startsWith('.')) {
      fileDlg.error.textContent = 'Invalid file name.';
      fileDlg.error.hidden = false;
      return;
    }
    fileDlg.dlg.close();
    void moveTo(path, joinPath(dir, input));
  };
}

// Folders only exist on disk once they hold a file, so a new folder leads straight into the new-file dialog.
function fileDlgNewFolder(parent: string) {
  fileDlg.title.textContent = 'New folder';
  fileDlg.sub.textContent = parent ? `In ${parent}` : 'In the project root';
  fileDlg.sub.hidden = false;
  fileDlg.msg.hidden = fileDlg.error.hidden = true;
  fileDlg.renameRow.hidden = fileDlg.ok.hidden = false;
  fileDlg.renameLabel.textContent = 'Folder name';
  fileDlg.ok.textContent = 'Next';
  fileDlg.name.value = '';
  fileDlg.dlg.showModal();
  fileDlg.name.focus();
  fileDlgSubmit = () => {
    const name = fileDlg.name.value.trim();
    if (!name || /[\\/]/.test(name) || name.startsWith('.') || name === 'node_modules') {
      fileDlg.error.textContent = 'Invalid folder name.';
      fileDlg.error.hidden = false;
      return;
    }
    fileDlg.dlg.close();
    const dir = joinPath(parent, name);
    if (parent) openDirs.add(parent);
    openDirs.add(dir);
    openNewDialog(dir);
  };
}

function fileDlgDelete(path: string) {
  fileDlg.title.textContent = 'Delete file';
  fileDlg.sub.hidden = true;
  fileDlg.renameRow.hidden = fileDlg.error.hidden = true;
  fileDlg.msg.hidden = fileDlg.ok.hidden = false;
  fileDlg.dlg.showModal();
  fileDlg.msg.textContent = `Delete ${path}? This cannot be undone.`;
  fileDlg.ok.textContent = 'Delete';
  fileDlgSubmit = () => { fileDlg.dlg.close(); void deleteFile(path); };
}

const menu = document.createElement('div');
menu.id = 'ctxmenu';
menu.hidden = true;
document.body.append(menu);
const hideMenu = () => { menu.hidden = true; };
document.addEventListener('click', hideMenu);
// a dialog that has just closed fires a late scroll event; it must not close a menu opened right after
document.addEventListener('scroll', (e) => { if (!(e.target instanceof HTMLDialogElement)) hideMenu(); }, true);
window.addEventListener('blur', hideMenu);
window.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideMenu(); });

els.tree.addEventListener('contextmenu', (e) => {
  if (info.readonly || els.filter.value.trim()) return;
  const t = e.target as HTMLElement;
  const file = t.closest<HTMLAnchorElement>('a.file')?.dataset.path ?? null;
  const det = t.closest<HTMLDetailsElement>('details[data-dir]');
  const dir = file ? file.split('/').slice(0, -1).join('/') : det?.dataset.dir ?? '';
  const clip = clipboardPath;
  const items: ({ label: string; fn: () => void; off?: boolean } | null)[] = [];
  if (file) {
    items.push({ label: 'Copy', fn: () => { clipboardPath = file; } });
    items.push({ label: 'Duplicate', fn: () => void copyFile(file, dir) });
    items.push({ label: 'Rename…', fn: () => fileDlgRename(file) });
    items.push(null);
  }
  if (!file) {
    items.push({ label: 'New file…', fn: () => openNewDialog(dir) });
    items.push({ label: 'New folder…', fn: () => fileDlgNewFolder(dir) });
    items.push(null);
  }
  items.push({
    label: clip ? `Paste ${clip.split('/').pop()}` : 'Paste',
    off: !clip || !files.some((f) => f.path === clip),
    fn: () => { if (clip) void copyFile(clip, dir); },
  });
  if (file) items.push(null, { label: 'Delete…', fn: () => fileDlgDelete(file) });
  e.preventDefault();
  menu.replaceChildren(...items.map((it) => {
    if (!it) return document.createElement('hr');
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = it.label;
    b.disabled = !!it.off;
    b.addEventListener('click', it.fn);
    return b;
  }));
  menu.hidden = false;
  menu.style.left = Math.max(0, Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 4)) + 'px';
  menu.style.top = Math.max(0, Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 4)) + 'px';
});
fileDlg.cancel.addEventListener('click', () => fileDlg.dlg.close());
fileDlg.dlg.addEventListener('click', (e) => { if (e.target === fileDlg.dlg) fileDlg.dlg.close(); });
fileDlg.form.addEventListener('submit', (e) => { e.preventDefault(); fileDlgSubmit?.(); });

// ---------- lint panel ----------

const lintUi = { btn: $<HTMLButtonElement>('lint'), panel: $('lint-panel'), status: $('doc-status') };
let lintOpen = false;

function renderLint(issues: LintIssue[]) {
  view.dispatch({ effects: setLintLines.of(issues) });
  lintUi.btn.hidden = !issues.length;
  lintUi.btn.textContent = `⚠ ${issues.length}`;
  lintUi.btn.title = `${issues.length} lint issue${issues.length === 1 ? '' : 's'} (saved version)`;
  lintUi.panel.hidden = !issues.length || !lintOpen;
  lintUi.panel.replaceChildren(...issues.map((i) => {
    const b = document.createElement('button');
    b.type = 'button';
    const ln = document.createElement('span');
    ln.className = 'ln';
    ln.textContent = String(i.line);
    b.append(ln, i.message);
    b.addEventListener('click', () => gotoLine(i.line));
    return b;
  }));
}

let lintSeq = 0;
async function refreshLint() {
  const seq = ++lintSeq;
  const path = doc?.path;
  const entry = files.find((f) => f.path === path);
  const chips: HTMLElement[] = [];
  if (entry?.status) chips.push(statusChip(entry.status));
  if (entry?.group) chips.push(groupChip(entry.group));
  if (entry?.tasks) chips.push(taskChip(entry.tasksDone ?? 0, entry.tasks));
  lintUi.status.replaceChildren(...chips);
  if (!path || doc?.kind !== 'markdown' || !entry?.lint) { renderLint([]); return; }
  const r = await api<LintIssue[]>('/api/lint?path=' + enc(path));
  if (seq !== lintSeq || doc?.path !== path) return;
  renderLint(r.ok ? r.data : []);
}
lintUi.btn.addEventListener('click', () => { lintOpen = !lintOpen; lintUi.panel.hidden = !lintOpen; });

// ---------- open / save ----------

async function openFile(path: string) {
  if (isDirty && doc && !confirm(`Discard unsaved changes in ${doc.path}?`)) {
    location.hash = hashFor(doc.path);
    return;
  }
  if (doc) rememberScroll(doc.path);
  const r = await api<{ content: string; mtime: string; eol: 'lf' | 'crlf'; error?: string }>('/api/file?path=' + enc(path));
  if (!r.ok) {
    showBanner(`Cannot open ${path}: ${r.data?.error ?? r.status}`, [], true);
    return;
  }
  hideBanner();
  const kind = files.find((f) => f.path === path)?.kind ?? 'data';
  doc = { path, kind, mtime: r.data.mtime, eol: r.data.eol, saved: r.data.content };
  view.setState(makeState(r.data.content, path));
  els.title.textContent = path;
  updateDiffButton();
  els.panes.hidden = false;
  els.empty.hidden = true;
  // Reveal the opened file in the tree.
  const parts = path.split('/').slice(0, -1);
  parts.forEach((_, i) => openDirs.add(parts.slice(0, i + 1).join('/')));
  setDirty(false);
  applyMode();
  renderTree();
  setPreviewError(null);
  if (kind !== 'bpmn' && kind !== 'dmn') dropModel();
  if (kind !== 'openapi') { swagger = null; swaggerFor = null; }
  restoreScroll(path);
  void renderPreview();
  void refreshLint();
  updateStructure();
  if (pendingLine?.path === path) { restorePv = null; gotoLine(pendingLine.line); pendingLine = null; }
}

async function save(force = false) {
  if (!doc || info.readonly) return;
  const content = view.state.doc.toString();
  const r = await api<{ mtime: string; error?: string }>('/api/file?path=' + enc(doc.path), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, baseMtime: force ? '' : doc.mtime, eol: doc.eol }),
  });
  if (r.status === 409) {
    showBanner('This file was changed on disk since you opened it.', [
      { label: 'Overwrite with my version', fn: () => void save(true) },
      { label: 'Discard mine and reload', fn: () => { setDirty(false); void openFile(doc!.path); } },
    ]);
    return;
  }
  if (!r.ok) {
    showBanner('Save failed: ' + (r.data?.error ?? r.status), [], true);
    return;
  }
  doc.mtime = r.data.mtime;
  doc.saved = content;
  setDirty(false);
  hideBanner();
  void refreshFiles();
}
els.save.addEventListener('click', () => void save());

interface NewType { id: string; label: string; ext: string; hint: string; template: (name: string) => string }
const bpmnTemplate = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:di="http://www.omg.org/spec/DD/20100524/DI" id="Definitions_1" targetNamespace="http://bpmn.io/schema/bpmn">
  <bpmn:process id="Process_1" isExecutable="false">
    <bpmn:startEvent id="StartEvent_1" name="Start">
      <bpmn:outgoing>Flow_1</bpmn:outgoing>
    </bpmn:startEvent>
    <bpmn:endEvent id="EndEvent_1" name="End">
      <bpmn:incoming>Flow_1</bpmn:incoming>
    </bpmn:endEvent>
    <bpmn:sequenceFlow id="Flow_1" sourceRef="StartEvent_1" targetRef="EndEvent_1" />
  </bpmn:process>
  <bpmndi:BPMNDiagram id="BPMNDiagram_1">
    <bpmndi:BPMNPlane id="BPMNPlane_1" bpmnElement="Process_1">
      <bpmndi:BPMNShape id="StartEvent_1_di" bpmnElement="StartEvent_1">
        <dc:Bounds x="152" y="102" width="36" height="36" />
        <bpmndi:BPMNLabel><dc:Bounds x="158" y="145" width="24" height="14" /></bpmndi:BPMNLabel>
      </bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="EndEvent_1_di" bpmnElement="EndEvent_1">
        <dc:Bounds x="312" y="102" width="36" height="36" />
        <bpmndi:BPMNLabel><dc:Bounds x="320" y="145" width="20" height="14" /></bpmndi:BPMNLabel>
      </bpmndi:BPMNShape>
      <bpmndi:BPMNEdge id="Flow_1_di" bpmnElement="Flow_1">
        <di:waypoint x="188" y="120" />
        <di:waypoint x="312" y="120" />
      </bpmndi:BPMNEdge>
    </bpmndi:BPMNPlane>
  </bpmndi:BPMNDiagram>
</bpmn:definitions>
`;
const dmnTemplate = `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="https://www.omg.org/spec/DMN/20191111/MODEL/" xmlns:dmndi="https://www.omg.org/spec/DMN/20191111/DMNDI/" xmlns:dc="http://www.omg.org/spec/DMN/20180521/DC/" id="Definitions_1" name="Decision" namespace="http://camunda.org/schema/1.0/dmn">
  <decision id="Decision_1" name="Decision 1">
    <decisionTable id="DecisionTable_1">
      <input id="Input_1" label="Input">
        <inputExpression id="InputExpression_1" typeRef="string"><text></text></inputExpression>
      </input>
      <output id="Output_1" label="Output" typeRef="string" />
    </decisionTable>
  </decision>
  <dmndi:DMNDI>
    <dmndi:DMNDiagram id="DMNDiagram_1">
      <dmndi:DMNShape id="DMNShape_1" dmnElementRef="Decision_1">
        <dc:Bounds height="80" width="180" x="160" y="100" />
      </dmndi:DMNShape>
    </dmndi:DMNDiagram>
  </dmndi:DMNDI>
</definitions>
`;
const gherkinTemplate = (n: string) => `Feature: ${n}\n  As a user\n  I want to ...\n  So that ...\n\n  Scenario: Example\n    Given a precondition\n    When something happens\n    Then an outcome is expected\n`;
const newTypes: NewType[] = [
  { id: 'md', label: 'Markdown', ext: '.md', hint: 'Notes, specs, docs', template: (n) => `# ${n}\n\n` },
  { id: 'puml', label: 'PlantUML', ext: '.puml', hint: 'UML diagram', template: () => '@startuml\n\n@enduml\n' },
  { id: 'mmd', label: 'Mermaid', ext: '.mmd', hint: 'Flowchart, sequence, ...', template: () => 'flowchart TD\n  A[Start] --> B[End]\n' },
  { id: 'bpmn', label: 'BPMN', ext: '.bpmn', hint: 'Business process model', template: () => bpmnTemplate },
  { id: 'dmn', label: 'DMN', ext: '.dmn', hint: 'Decision tables and models', template: () => dmnTemplate },
  { id: 'dot', label: 'Graphviz DOT', ext: '.dot', hint: 'Graph description', template: () => 'digraph G {\n  rankdir=LR;\n  A -> B;\n}\n' },
  { id: 'feature', label: 'Gherkin', ext: '.feature', hint: 'BDD scenarios', template: gherkinTemplate },
  { id: 'jsonschema', label: 'JSON Schema', ext: '.schema.json', hint: 'Data contract (JSON)', template: (n) => `{\n  "$schema": "https://json-schema.org/draft/2020-12/schema",\n  "title": ${JSON.stringify(n)},\n  "type": "object",\n  "properties": {},\n  "required": []\n}\n` },
  { id: 'csv', label: 'CSV', ext: '.csv', hint: 'Comma-separated table', template: () => 'name,description\n' },
  { id: 'tsv', label: 'TSV', ext: '.tsv', hint: 'Tab-separated table', template: () => 'name\tdescription\n' },
  { id: 'openapi', label: 'OpenAPI', ext: '.yaml', hint: 'REST API (YAML)', template: (n) => `openapi: 3.0.3\ninfo:\n  title: ${n}\n  version: 0.1.0\npaths: {}\n` },
  { id: 'asyncapi', label: 'AsyncAPI', ext: '.yaml', hint: 'Event API (YAML)', template: (n) => `asyncapi: 3.0.0\ninfo:\n  title: ${n}\n  version: 0.1.0\nchannels: {}\n` },
  { id: 'openapi-json', label: 'OpenAPI JSON', ext: '.json', hint: 'REST API (JSON)', template: (n) => `{\n  "openapi": "3.0.3",\n  "info": { "title": ${JSON.stringify(n)}, "version": "0.1.0" },\n  "paths": {}\n}\n` },
];
const newDlg = {
  dlg: $<HTMLDialogElement>('new-dlg'), form: $<HTMLFormElement>('new-form'), types: $('new-types'),
  dir: $<HTMLInputElement>('new-dir'), dirs: $('new-dirs'), name: $<HTMLInputElement>('new-name'),
  path: $('new-path'), error: $('new-error'), cancel: $('new-cancel'), create: $<HTMLButtonElement>('new-create'),
};
let newType = newTypes[0];

function newPath(): string {
  const dir = newDlg.dir.value.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  let name = newDlg.name.value.trim().replace(/^\/+/, '');
  if (!name) return '';
  if (extOf(name) !== newType.ext && !(newType.ext === '.yaml' && extOf(name) === '.yml')) name += newType.ext;
  return dir ? `${dir}/${name}` : name;
}
function updateNewPath() {
  const p = newPath();
  newDlg.path.textContent = p || '…';
  newDlg.create.disabled = !p;
  newDlg.error.hidden = true;
}
function selectNewType(t: NewType) {
  newType = t;
  for (const b of newDlg.types.querySelectorAll<HTMLButtonElement>('button')) {
    const on = b.dataset.id === t.id;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  }
  updateNewPath();
}
function openNewDialog(presetDir?: string) {
  newDlg.types.innerHTML = newTypes.map((t) =>
    `<button type="button" role="radio" data-id="${t.id}"><b>${esc(t.label)}</b><span>${esc(t.hint)}</span><code>${esc(t.ext)}</code></button>`).join('');
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.path.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  newDlg.dirs.innerHTML = [...dirs].sort().map((d) => `<option value="${esc(d)}"></option>`).join('');
  newDlg.dir.value = presetDir ?? (doc?.path.includes('/') ? doc.path.replace(/\/[^/]*$/, '') : '');
  newDlg.name.value = '';
  selectNewType(newTypes[0]);
  newDlg.dlg.showModal();
  newDlg.name.focus();
}
async function createNewFile() {
  const path = newPath();
  if (!path) return;
  if (path.split('/').some((s) => s === '..' || s === '')) { newDlg.error.textContent = 'Invalid path.'; newDlg.error.hidden = false; return; }
  if (files.some((f) => f.path === path)) { newDlg.dlg.close(); location.hash = hashFor(path); return; }
  const title = (path.split('/').pop() ?? path).replace(/\.[^.]+$/, '');
  newDlg.create.disabled = true;
  const r = await api<{ error?: string }>('/api/file?path=' + enc(path), {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: newType.template(title), baseMtime: '', eol: 'lf' }),
  });
  newDlg.create.disabled = false;
  if (!r.ok) { newDlg.error.textContent = 'Cannot create file: ' + (r.data?.error ?? r.status); newDlg.error.hidden = false; return; }
  newDlg.dlg.close();
  await refreshFiles();
  location.hash = hashFor(path);
}
els.newBtn.addEventListener('click', () => openNewDialog());
newDlg.types.addEventListener('click', (e) => {
  const id = (e.target as HTMLElement).closest<HTMLButtonElement>('button')?.dataset.id;
  const t = newTypes.find((x) => x.id === id);
  if (t) { selectNewType(t); newDlg.name.focus(); }
});
newDlg.dir.addEventListener('input', updateNewPath);
newDlg.name.addEventListener('input', updateNewPath);
newDlg.cancel.addEventListener('click', () => newDlg.dlg.close());
newDlg.dlg.addEventListener('click', (e) => { if (e.target === newDlg.dlg) newDlg.dlg.close(); });
newDlg.form.addEventListener('submit', (e) => { e.preventDefault(); void createNewFile(); });

window.addEventListener('beforeunload', (e) => { if (isDirty) e.preventDefault(); });
window.addEventListener('hashchange', () => {
  const p = pathFromHash();
  if (p && p !== doc?.path) void openFile(p);
});

// ---------- live updates ----------

function connectEvents() {
  const es = new EventSource('/api/events');
  es.onmessage = (m) => {
    const ev = JSON.parse(m.data) as ChangeEvent;
    refreshFilesSoon();
    if (!doc || ev.path !== doc.path) {
      // A diagram referenced from an open Markdown file may have changed.
      if (doc?.kind === 'markdown' && diagramKindOf(ev.path)) { diagramCache.clear(); schedulePreview(); }
      // ... or a fragment an OpenAPI/AsyncAPI document refers to
      if ((doc?.kind === 'openapi' || doc?.kind === 'asyncapi' || doc?.kind === 'jsonschema') && refDeps.has(ev.path)) void refreshFiles().then(() => schedulePreview());
      return;
    }
    if (ev.op === 'removed') {
      showBanner('This file was deleted on disk. Saving will recreate it.');
    } else if (ev.mtime && ev.mtime !== doc.mtime) {
      if (!isDirty) {
        void openFile(doc.path);
      } else {
        showBanner('This file changed on disk while you have unsaved edits.', [
          { label: 'Reload from disk (discard mine)', fn: () => { setDirty(false); void openFile(doc!.path); } },
          { label: 'Keep mine', fn: () => { if (doc) doc.mtime = ev.mtime!; hideBanner(); } },
        ]);
      }
    }
  };
  // EventSource reconnects on its own; re-sync the tree when it does.
  const stopped = $('stopped');
  const app = $('app');
  const setStopped = (on: boolean) => { stopped.hidden = !on; app.inert = on; };
  es.onopen = () => { setStopped(false); document.title = document.title.replace(/^\(stopped\) /, ''); void refreshFiles(); };
  // The stream breaks when specli is stopped (Ctrl+C) or the network drops.
  es.onerror = () => { setStopped(true); if (!document.title.startsWith('(stopped) ')) document.title = '(stopped) ' + document.title; };
}

// ---------- boot ----------

// Best-effort: the server asks GitHub (cached) and any failure just means no notice.
async function showUpdateNotice() {
  const r = await api<UpdateInfo>('/api/update');
  if (!r.ok || !r.data.available || !r.data.latest) return;
  if (els.foot.querySelector('a.update')) return;
  const a = document.createElement('a');
  a.className = 'update';
  a.href = r.data.url || '#';
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = `Update available: ${r.data.latest}`;
  a.title = r.data.manager === 'homebrew'
    ? 'Run "brew upgrade specli" to install it'
    : 'Run "specli --self-update" to install it';
  els.foot.append(a);
}

const gitDlg = {
  dlg: $<HTMLDialogElement>('git-dlg'), branch: $('git-branch'), all: $<HTMLInputElement>('git-all'),
  count: $('git-count'), list: $('git-list'), msg: $<HTMLTextAreaElement>('git-msg'),
  error: $('git-error'), ok: $('git-ok'), close: $('git-close'), commit: $<HTMLButtonElement>('git-commit'),
};
// Files the user unchecked; everything else that is changed is selected by default.
const gitUnchecked = new Set<string>();
let committing = false;

const gitSelected = () => Object.keys(git?.files ?? {}).filter((p) => !gitUnchecked.has(p));

function updateGitDialogState() {
  const total = Object.keys(git?.files ?? {}).length;
  const n = gitSelected().length;
  gitDlg.count.textContent = total ? `${n} of ${total} selected` : 'Nothing to commit';
  gitDlg.all.checked = total > 0 && n === total;
  gitDlg.all.indeterminate = n > 0 && n < total;
  gitDlg.all.disabled = !total;
  gitDlg.commit.disabled = committing || !n || !gitDlg.msg.value.trim() || info.readonly;
  gitDlg.commit.title = info.readonly ? 'specli is running read-only' : '';
  gitDlg.msg.disabled = info.readonly;
}

function renderGitDialog() {
  if (!git) return;
  gitDlg.branch.textContent = git.branch ? `on ${git.branch}` : '';
  const reviewBtn = $<HTMLButtonElement>('git-review');
  // enabled on a clean tree too: the review can compare with another branch
  reviewBtn.textContent = git.changed ? `Review all ${git.changed} change${git.changed === 1 ? '' : 's'}` : 'Compare with a branch';
  const entries = Object.entries(git.files ?? {}).sort(([a], [b]) => a.localeCompare(b));
  for (const p of gitUnchecked) if (!git.files?.[p]) gitUnchecked.delete(p);
  gitDlg.list.replaceChildren(...entries.map(([p, k]) => {
    const row = document.createElement('label');
    row.className = 'gd-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !gitUnchecked.has(p);
    cb.addEventListener('change', () => { if (cb.checked) gitUnchecked.delete(p); else gitUnchecked.add(p); updateGitDialogState(); });
    const m = document.createElement('span');
    m.className = 'git git-' + k.replace('?', 'u');
    m.textContent = k === '?' ? 'U' : k;
    m.title = gitLabels[k] ?? 'Changed';
    const name = document.createElement('span');
    name.className = 'gd-path';
    name.textContent = p;
    name.title = p;
    row.append(cb, m, name);
    const df = document.createElement('a');
    df.href = '#';
    df.textContent = 'diff';
    df.className = 'gd-open';
    df.title = 'Show what changed';
    df.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); void openDiff(p); });
    row.append(df);
    // Deleted files cannot be opened; everything else jumps to the file.
    if (k !== 'D' && files.some((f) => f.path === p)) {
      const open = document.createElement('a');
      open.href = hashFor(p);
      open.textContent = 'open';
      open.className = 'gd-open';
      open.addEventListener('click', () => gitDlg.dlg.close());
      row.append(open);
    }
    return row;
  }));
  updateGitDialogState();
}

async function openGitDialog() {
  gitDlg.error.hidden = true;
  gitDlg.ok.hidden = true;
  await refreshGit();
  renderGitDialog();
  gitDlg.dlg.showModal();
  gitDlg.msg.focus();
}

async function commitSelected() {
  const paths = gitSelected();
  if (!paths.length || !gitDlg.msg.value.trim() || committing) return;
  committing = true;
  updateGitDialogState();
  gitDlg.error.hidden = true;
  gitDlg.ok.hidden = true;
  const r = await api<{ summary?: string; error?: string }>('/api/git/commit', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: gitDlg.msg.value, paths }),
  });
  committing = false;
  if (!r.ok) {
    gitDlg.error.textContent = r.data?.error ?? `Commit failed (${r.status})`;
    gitDlg.error.hidden = false;
  } else {
    gitDlg.msg.value = '';
    gitUnchecked.clear();
    gitDlg.ok.textContent = 'Committed: ' + (r.data.summary ?? '');
    gitDlg.ok.hidden = false;
  }
  await refreshGit();
  renderGitDialog();
}

const gitRow = document.createElement('div');
gitRow.className = 'row git-row';
gitRow.tabIndex = 0;
gitRow.setAttribute('role', 'button');
gitRow.hidden = true;

gitRow.addEventListener('click', () => void openGitDialog());
gitRow.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void openGitDialog(); } });
gitDlg.all.addEventListener('change', () => {
  gitUnchecked.clear();
  if (!gitDlg.all.checked) for (const p of Object.keys(git?.files ?? {})) gitUnchecked.add(p);
  renderGitDialog();
});
gitDlg.msg.addEventListener('input', updateGitDialogState);
gitDlg.msg.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void commitSelected(); } });
gitDlg.close.addEventListener('click', () => gitDlg.dlg.close());
gitDlg.dlg.addEventListener('click', (e) => { if (e.target === gitDlg.dlg) gitDlg.dlg.close(); });
document.getElementById('git-form')!.addEventListener('submit', (e) => { e.preventDefault(); void commitSelected(); });


async function refreshGit() {
  const r = await api<GitInfo>('/api/git');
  if (!r.ok) return;
  const before = JSON.stringify(git?.files ?? {});
  git = r.data;
  if (!git.available || !git.repo) { gitRow.hidden = true; } else {
    const bits = [`<span class="git-branch">⎇ ${esc(git.branch ?? '?')}</span>`];
    if (git.ahead) bits.push(`↑${git.ahead}`);
    if (git.behind) bits.push(`↓${git.behind}`);
    bits.push(git.changed ? `<span class="git-n">${git.changed} changed</span>` : 'clean');
    gitRow.innerHTML = `<span class="k">Git</span>${bits.join(' ')}`;
    gitRow.title = (git.upstream ? `Tracking ${git.upstream}. ` : 'No upstream branch. ') + 'Click to review changes.';
    gitRow.hidden = false;
  }
  if (JSON.stringify(git.files ?? {}) !== before) renderTree();
  if (git.repo && (!inlineRefs.length || git.branch !== refsBranch)) { refsBranch = git.branch; void loadInlineRefs(); }
  updateDiffButton();
  if (gitDlg.dlg.open) renderGitDialog();
  if (rv.dlg.open) reloadReviewSoon();
}
const refreshGitSoon = debounce(() => void refreshGit(), 400);

// ---------- diff of a changed file against HEAD ----------

interface GitDiff { path: string; status: string; from?: string; diff: string; added: number; removed: number; binary?: boolean; truncated?: boolean }
interface DiffLine { t: 'hunk' | 'ctx' | 'add' | 'del' | 'meta'; text: string; o?: number; n?: number; hl?: [number, number][] }

const diffDlg = {
  dlg: $<HTMLDialogElement>('diff-dlg'), path: $('diff-path'), stat: $('diff-stat'), sub: $('diff-sub'),
  body: $('diff-body'), open: $<HTMLAnchorElement>('diff-open'), close: $('diff-close'),
};

// Word level diff of two lines: the character ranges that differ in each (longest common subsequence of word tokens).
function wordDiff(a: string, b: string): [[number, number][], [number, number][]] {
  const tok = (s: string) => s.match(/\s+|\w+|[^\s\w]/g) ?? [];
  const ta = tok(a), tb = tok(b);
  if (ta.length * tb.length > 40000) return [[[0, a.length]], [[0, b.length]]];
  const w: number[][] = Array.from({ length: ta.length + 1 }, () => new Array<number>(tb.length + 1).fill(0));
  for (let i = ta.length - 1; i >= 0; i--)
    for (let j = tb.length - 1; j >= 0; j--) w[i][j] = ta[i] === tb[j] ? w[i + 1][j + 1] + 1 : Math.max(w[i + 1][j], w[i][j + 1]);
  const ra: [number, number][] = [], rb: [number, number][] = [];
  const push = (r: [number, number][], from: number, to: number) => {
    if (r.length && r[r.length - 1][1] === from) r[r.length - 1][1] = to; else r.push([from, to]);
  };
  let i = 0, j = 0, pa = 0, pb = 0;
  while (i < ta.length || j < tb.length) {
    if (i < ta.length && j < tb.length && ta[i] === tb[j]) { pa += ta[i].length; pb += tb[j].length; i++; j++; }
    else if (j >= tb.length || (i < ta.length && w[i + 1][j] >= w[i][j + 1])) { push(ra, pa, pa + ta[i].length); pa += ta[i].length; i++; }
    else { push(rb, pb, pb + tb[j].length); pb += tb[j].length; j++; }
  }
  // a changed run that is only whitespace is not worth highlighting on its own
  const keep = (r: [number, number][], s: string) => r.filter(([x, y]) => s.slice(x, y).trim() !== '');
  return [keep(ra, a), keep(rb, b)];
}

function parseDiff(text: string): DiffLine[] {
  const out: DiffLine[] = [];
  let o = 0, n = 0;
  for (const ln of text.split('\n')) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(ln);
    if (h) { o = +h[1]; n = +h[2]; out.push({ t: 'hunk', text: ln }); continue; }
    if (ln.startsWith('+')) out.push({ t: 'add', text: ln.slice(1), n: n++ });
    else if (ln.startsWith('-')) out.push({ t: 'del', text: ln.slice(1), o: o++ });
    else if (ln.startsWith(' ')) out.push({ t: 'ctx', text: ln.slice(1), o: o++, n: n++ });
    else if (ln.startsWith('\\')) out.push({ t: 'meta', text: ln });
  }
  // Within a block of removed lines followed by the same number of added lines, mark what differs inside each pair.
  for (let i = 0; i < out.length;) {
    if (out[i].t !== 'del') { i++; continue; }
    let j = i; while (j < out.length && out[j].t === 'del') j++;
    let k = j; while (k < out.length && out[k].t === 'add') k++;
    if (k - j === j - i) {
      for (let x = 0; x < j - i; x++) {
        const [ha, hb] = wordDiff(out[i + x].text, out[j + x].text);
        if (ha.length || hb.length) { out[i + x].hl = ha; out[j + x].hl = hb; }
      }
    }
    i = Math.max(k, i + 1);
  }
  return out;
}

function diffRow(l: DiffLine): HTMLElement {
  const row = document.createElement('div');
  row.className = 'df-row df-' + l.t;
  if (l.t === 'hunk' || l.t === 'meta') { row.textContent = l.text; return row; }
  const num = (v?: number) => { const s = document.createElement('span'); s.className = 'df-n'; s.textContent = v ? String(v) : ''; return s; };
  const sign = document.createElement('span');
  sign.className = 'df-s';
  sign.textContent = l.t === 'add' ? '+' : l.t === 'del' ? '−' : '';
  const txt = document.createElement('span');
  txt.className = 'df-t';
  if (l.hl?.length) {
    let at = 0;
    for (const [x, y] of l.hl) {
      txt.append(l.text.slice(at, x));
      const m = document.createElement('mark');
      m.textContent = l.text.slice(x, y);
      txt.append(m);
      at = y;
    }
    txt.append(l.text.slice(at));
  } else txt.textContent = l.text || ' ';
  row.append(num(l.o), num(l.n), sign, txt);
  return row;
}

async function openDiff(path: string, base = '') {
  diffDlg.path.textContent = path;
  diffDlg.stat.replaceChildren();
  diffDlg.sub.hidden = true;
  diffDlg.body.textContent = 'Loading…';
  const entry = files.find((f) => f.path === path);
  diffDlg.open.hidden = !entry;
  if (entry) diffDlg.open.href = hashFor(path);
  if (!diffDlg.dlg.open) diffDlg.dlg.showModal();
  const r = await api<GitDiff & { error?: string }>('/api/git/diff?path=' + enc(path) + (base ? '&base=' + enc(base) : ''));
  if (!r.ok) { diffDlg.body.textContent = r.data.error ?? 'Could not load the diff.'; return; }
  const d = r.data;
  const add = document.createElement('span'); add.className = 'df-add-n'; add.textContent = `+${d.added}`;
  const del = document.createElement('span'); del.className = 'df-del-n'; del.textContent = `−${d.removed}`;
  const kind = document.createElement('span'); kind.className = 'df-kind'; kind.textContent = gitLabels[d.status] ?? 'Changed';
  diffDlg.stat.replaceChildren(kind, add, del);
  if (d.from) { diffDlg.sub.textContent = `Renamed from ${d.from}`; diffDlg.sub.hidden = false; }
  if (d.binary) { diffDlg.body.textContent = 'Binary file changed.'; return; }
  if (!d.diff.trim()) { diffDlg.body.textContent = d.from ? 'Renamed, content unchanged.' : 'No content changes.'; return; }
  const rows = parseDiff(d.diff).map(diffRow);
  if (d.truncated) { const t = document.createElement('div'); t.className = 'df-row df-meta'; t.textContent = 'Diff truncated (file too large).'; rows.push(t); }
  diffDlg.body.replaceChildren(...rows);
  diffDlg.body.scrollTop = 0;
}

// Markdown with changes shows them right in the rendered view (on by default); the button toggles that.
let inlineChanges = localStorage.getItem('specli-inline-diff') !== '0';
let mdChanges: { key: string; data: MdChanges | null } | null = null;
let mdChangesShown = '';

// Branch the preview compares with (a full ref); empty means the last commit.
let inlineBase = localStorage.getItem('specli-inline-base') ?? '';
let inlineRefs: GitRef[] = [];
let refsBranch: string | undefined;
const diffBase = $<HTMLSelectElement>('diff-base');

const changesKey = (path: string) => `${path}|${doc?.mtime}|${git?.files?.[path]}|${inlineBase}`;
const inlineCapable = (path: string) => doc?.kind === 'markdown' && (inlineBase ? !!git?.repo : ['M', 'R'].includes(git?.files?.[path] ?? ''));
const baseName = () => inlineRefs.find((r) => r.ref === inlineBase)?.name ?? 'the last commit';
const inlineChangesOn = (path: string) => inlineChanges && inlineCapable(path);

async function loadMdChanges(path: string): Promise<MdChanges | null> {
  const key = changesKey(path);
  if (mdChanges?.key !== key) {
    const r = await api<GitDiff & { error?: string }>('/api/git/diff?path=' + enc(path) + (inlineBase ? '&base=' + enc(inlineBase) : ''));
    mdChanges = { key, data: r.ok && !r.data.binary && r.data.diff.trim() ? mdChangesOf(parseDiff(r.data.diff)) : null };
  }
  mdChangesShown = key;
  return mdChanges.data;
}

function setInlineChanges(on: boolean) {
  inlineChanges = on;
  try { localStorage.setItem('specli-inline-diff', on ? '1' : '0'); } catch { /* ignore */ }
  updateDiffButton();
  const sc = els.pvBody.parentElement;
  const top = sc?.scrollTop ?? 0;
  void renderPreview().then(() => { if (sc) sc.scrollTop = top; });
}

function updateDiffButton() {
  const k = doc ? git?.files?.[doc.path] : undefined;
  const md = doc?.kind === 'markdown' && !!git?.repo && inlineRefs.length > 0 && effectiveMode() !== 'edit';
  diffBase.hidden = !md;
  diffBase.value = inlineBase;
  diffBtn.hidden = !k && !(md && inlineBase);
  if (!doc || diffBtn.hidden) return;
  const inline = inlineCapable(doc.path) && effectiveMode() !== 'edit';
  diffBtn.classList.toggle('on', inline && inlineChanges);
  diffBtn.title = inline
    ? (inlineChanges ? 'Showing changes in the preview: click to hide them' : 'Show the changes since the last commit in the preview')
    : `${gitLabels[k ?? ''] ?? 'Changed'}: show what changed against the last commit`;
  // after a save or a commit the marks in the preview are stale
  if (inline && inlineChanges && !isDirty && mdChangesShown !== changesKey(doc.path)) schedulePreview();
}
const diffBtn = $<HTMLButtonElement>('diff');
async function loadInlineRefs() {
  const r = await api<GitRef[]>('/api/git/refs');
  inlineRefs = r.ok ? r.data : [];
  if (inlineBase && !inlineRefs.some((x) => x.ref === inlineBase)) inlineBase = ''; // gone or now checked out
  const group = (label: string, list: GitRef[]) => {
    const g = document.createElement('optgroup');
    g.label = label;
    g.append(...list.map((x) => new Option(refLabel(x), x.ref)));
    return list.length ? [g] : [];
  };
  diffBase.replaceChildren(new Option('vs last commit', ''),
    ...group('Branches', inlineRefs.filter((x) => !x.remote)), ...group('Remote branches', inlineRefs.filter((x) => x.remote)));
  updateDiffButton();
}
diffBase.addEventListener('change', () => {
  inlineBase = diffBase.value;
  try { localStorage.setItem('specli-inline-base', inlineBase); } catch { /* ignore */ }
  mdChanges = null;
  setInlineChanges(true);
});
diffBtn.addEventListener('click', () => {
  if (!doc) return;
  if (inlineCapable(doc.path) && effectiveMode() !== 'edit') setInlineChanges(!inlineChanges);
  else void openDiff(doc.path);
});
diffDlg.close.addEventListener('click', () => diffDlg.dlg.close());
diffDlg.open.addEventListener('click', () => { diffDlg.dlg.close(); if (gitDlg.dlg.open) gitDlg.dlg.close(); });
diffDlg.dlg.addEventListener('click', (e) => { if (e.target === diffDlg.dlg) diffDlg.dlg.close(); });

// ---------- review of all changes (like a merge request) ----------

interface GitRef { name: string; ref: string; remote?: boolean }
// Picker label of a branch. The remote copy of the checked out branch is spelled out: it shows what is not pushed yet.
function refLabel(x: GitRef): string {
  const cur = git?.branch;
  return x.remote && cur && x.name.split('/').slice(1).join('/') === cur ? `${x.name} (remote of this branch: unpushed changes)` : x.name;
}
interface ReviewData { base?: string; files: (GitDiff & { error?: string })[]; added: number; removed: number; omitted?: number; error?: string }

const rv = {
  dlg: $<HTMLDialogElement>('rv-dlg'), branch: $('rv-branch'), stat: $('rv-stat'), nav: $('rv-nav'), files: $('rv-files'),
  close: $('rv-close'), collapse: $('rv-collapse'), expand: $('rv-expand'),
  base: $<HTMLSelectElement>('rv-base'), baseLabel: $('rv-base-label'),
};
let rvBase = ''; // full ref compared with; empty means the last commit (HEAD)
const rvBigLines = 400; // files with a longer diff start collapsed
// "Viewed" marks, remembered per file until its diff changes
const rvViewed = new Map<string, string>();
const rvOpen = new Map<string, boolean>(); // manual fold state, kept across refreshes

const rvSig = (d: GitDiff) => `${d.status}:${d.added}:${d.removed}:${d.diff.length}`;
function statSpans(added: number, removed: number): HTMLElement[] {
  const a = document.createElement('span'); a.className = 'df-add-n'; a.textContent = `+${added}`;
  const r = document.createElement('span'); r.className = 'df-del-n'; r.textContent = `−${removed}`;
  return [a, r];
}

function rvFill(card: HTMLElement, d: ReviewData['files'][number]) {
  const body = card.querySelector<HTMLElement>('.rv-body')!;
  if (body.dataset.filled) return;
  body.dataset.filled = '1';
  const note = (t: string) => { const n = document.createElement('div'); n.className = 'rv-note'; n.textContent = t; return n; };
  if (d.error) { body.replaceChildren(note(d.error)); return; }
  if (d.binary) { body.replaceChildren(note('Binary file changed.')); return; }
  if (!d.diff.trim()) { body.replaceChildren(note(d.from ? 'Renamed, content unchanged.' : d.status === 'D' ? 'File deleted.' : 'No content changes.')); return; }
  const rows = parseDiff(d.diff).map(diffRow);
  if (d.truncated) { const t = document.createElement('div'); t.className = 'df-row df-meta'; t.textContent = 'Diff truncated (file too large).'; rows.push(t); }
  body.replaceChildren(...rows);
}

function rvCard(d: ReviewData['files'][number], idx: number): HTMLElement {
  const card = document.createElement('section');
  card.className = 'rv-file';
  card.id = 'rv-f' + idx;
  const sig = rvSig(d);
  const lines = d.added + d.removed;
  const viewed = rvViewed.get(d.path) === sig;
  const manual = rvOpen.get(d.path);
  const open = manual ?? (!viewed && d.status !== 'D' && lines <= rvBigLines);
  card.classList.toggle('collapsed', !open);

  const head = document.createElement('header');
  const fold = document.createElement('button');
  fold.type = 'button'; fold.className = 'rv-fold'; fold.textContent = '▾'; fold.title = 'Collapse or expand';
  fold.setAttribute('aria-expanded', String(open));
  const m = document.createElement('span');
  m.className = 'git git-' + d.status.replace('?', 'u');
  m.textContent = d.status === '?' ? 'U' : d.status;
  m.title = gitLabels[d.status] ?? 'Changed';
  const path = document.createElement('span');
  path.className = 'rv-path';
  path.textContent = d.path;
  if (d.from) { const f = document.createElement('span'); f.className = 'rv-from'; f.textContent = `  ← ${d.from}`; path.append(f); }
  head.append(fold, m, path, ...statSpans(d.added, d.removed));
  if (d.status !== 'D' && files.some((f) => f.path === d.path)) {
    const a = document.createElement('a');
    a.href = hashFor(d.path); a.className = 'gd-open'; a.textContent = 'open';
    a.addEventListener('click', () => rv.dlg.close());
    head.append(a);
  }
  const vl = document.createElement('label');
  vl.className = 'rv-viewed'; vl.title = 'Mark as viewed (collapses the file)';
  const cb = document.createElement('input');
  cb.type = 'checkbox'; cb.checked = viewed;
  vl.append(cb, 'Viewed');
  head.append(vl);

  const body = document.createElement('div');
  body.className = 'rv-body';
  card.append(head, body);
  if (open) rvFill(card, d);

  const setOpen = (v: boolean) => {
    card.classList.toggle('collapsed', !v);
    fold.setAttribute('aria-expanded', String(v));
    rvOpen.set(d.path, v);
    if (v) rvFill(card, d);
  };
  fold.addEventListener('click', () => setOpen(card.classList.contains('collapsed')));
  head.addEventListener('dblclick', (e) => { if ((e.target as HTMLElement).closest('a,label,button')) return; setOpen(card.classList.contains('collapsed')); });
  cb.addEventListener('change', () => {
    if (cb.checked) rvViewed.set(d.path, sig); else rvViewed.delete(d.path);
    rv.nav.querySelector(`[data-path="${CSS.escape(d.path)}"]`)?.classList.toggle('viewed', cb.checked);
    setOpen(!cb.checked);
  });
  (card as HTMLElement & { fill?: () => void }).fill = () => rvFill(card, d);
  return card;
}

function renderReview(r: ReviewData) {
  rv.branch.textContent = git?.branch ? `on ${git.branch}` : '';
  const sum = document.createElement('span');
  sum.textContent = `${r.files.length} file${r.files.length === 1 ? '' : 's'}`;
  rv.stat.replaceChildren(sum, ...statSpans(r.added, r.removed));
  for (const p of [...rvViewed.keys()]) if (!r.files.some((f) => f.path === p)) rvViewed.delete(p);
  for (const p of [...rvOpen.keys()]) if (!r.files.some((f) => f.path === p)) rvOpen.delete(p);

  rv.nav.replaceChildren(...r.files.map((d, i) => {
    const a = document.createElement('a');
    a.className = 'rv-nav-row'; a.href = '#rv-f' + i; a.dataset.path = d.path; a.title = d.path;
    a.classList.toggle('viewed', rvViewed.get(d.path) === rvSig(d));
    const m = document.createElement('span');
    m.className = 'git git-' + d.status.replace('?', 'u');
    m.textContent = d.status === '?' ? 'U' : d.status;
    const nm = document.createElement('span');
    nm.className = 'rv-nav-name';
    const b = document.createElement('bdi'); b.textContent = d.path; nm.append(b);
    const n = document.createElement('span');
    n.className = 'rv-nav-n'; n.textContent = `+${d.added} −${d.removed}`;
    a.append(m, nm, n);
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const card = document.getElementById('rv-f' + i) as (HTMLElement & { fill?: () => void }) | null;
      if (!card) return;
      if (card.classList.contains('collapsed')) { card.classList.remove('collapsed'); rvOpen.set(d.path, true); card.fill?.(); }
      rv.files.scrollTo({ top: card.offsetTop - rv.files.offsetTop - 4 });
    });
    return a;
  }));

  const cards: HTMLElement[] = r.files.map(rvCard);
  if (r.omitted) {
    const more = document.createElement('p');
    more.className = 'rv-more';
    more.textContent = `${r.omitted} more changed file${r.omitted === 1 ? '' : 's'} not shown.${r.base ? '' : ' Use the changes dialog to open them one by one.'}`;
    cards.push(more);
  }
  if (!cards.length) { const c = document.createElement('p'); c.className = 'rv-msg'; c.textContent = r.base ? 'No changes compared with this branch.' : 'Working tree clean.'; cards.push(c); }
  const top = rv.files.scrollTop;
  rv.files.replaceChildren(...cards);
  rv.files.scrollTop = top;
}

async function loadRefs() {
  const r = await api<GitRef[]>('/api/git/refs');
  const refs = r.ok ? r.data : [];
  if (!refs.some((x) => x.ref === rvBase)) rvBase = ''; // the branch is gone or now checked out
  const group = (label: string, list: GitRef[]) => {
    const g = document.createElement('optgroup');
    g.label = label;
    g.append(...list.map((x) => new Option(refLabel(x), x.ref)));
    return list.length ? [g] : [];
  };
  rv.base.replaceChildren(new Option('Last commit (HEAD)', ''),
    ...group('Branches', refs.filter((x) => !x.remote)), ...group('Remote branches', refs.filter((x) => x.remote)));
  rv.base.value = rvBase;
  rv.baseLabel.hidden = !refs.length;
}

let rvSeq = 0; // only the newest request renders, so switching the branch is never overtaken
async function loadReview() {
  const seq = ++rvSeq;
  const r = await api<ReviewData>('/api/git/review' + (rvBase ? '?base=' + enc(rvBase) : ''));
  if (seq !== rvSeq || !rv.dlg.open) return;
  if (!r.ok) { rv.files.textContent = r.data?.error ?? 'Could not load the changes.'; rv.nav.replaceChildren(); rv.stat.replaceChildren(); return; }
  renderReview(r.data);
}
function showReviewLoading() {
  rv.files.textContent = 'Loading…';
  rv.nav.replaceChildren();
  rv.stat.replaceChildren();
}
async function openReview() {
  if (gitDlg.dlg.open) gitDlg.dlg.close();
  showReviewLoading();
  if (!rv.dlg.open) rv.dlg.showModal();
  await loadRefs();
  void loadReview();
}
const reloadReviewSoon = debounce(() => { if (rv.dlg.open) void loadReview(); }, 600);
function setAllFolds(open: boolean) {
  rv.files.querySelectorAll<HTMLElement & { fill?: () => void }>('.rv-file').forEach((c, i) => {
    c.classList.toggle('collapsed', !open);
    c.querySelector('.rv-fold')?.setAttribute('aria-expanded', String(open));
    const p = rv.nav.children[i] instanceof HTMLElement ? (rv.nav.children[i] as HTMLElement).dataset.path : undefined;
    if (p) rvOpen.set(p, open);
    if (open) c.fill?.();
  });
}
$('git-review').addEventListener('click', () => void openReview());
rv.base.addEventListener('change', () => {
  rvBase = rv.base.value;
  rvViewed.clear(); // marks and folds belong to the diffs of one comparison
  rvOpen.clear();
  showReviewLoading();
  void loadReview();
});
rv.close.addEventListener('click', () => rv.dlg.close());
rv.collapse.addEventListener('click', () => setAllFolds(false));
rv.expand.addEventListener('click', () => setAllFolds(true));
rv.dlg.addEventListener('click', (e) => { if (e.target === rv.dlg) rv.dlg.close(); });

interface SettingsData {
  path: string; builtin: string[]; aliases: Record<string, string[]>; allowed: string[];
  extraPlaceholders: string[]; defaultPlaceholders: string[]; plantumlTidy?: boolean; error?: string;
}

// A list of words edited as removable chips; Enter, comma or leaving the field adds the typed word.
function tagInput(host: HTMLElement, initial: string[], lower: boolean) {
  const words: string[] = [];
  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = 'add…';
  const render = () => {
    host.replaceChildren(...words.map((w, i) => {
      const t = document.createElement('span');
      t.className = 'tag';
      t.append(w);
      const x = document.createElement('button');
      x.type = 'button';
      x.textContent = '×';
      x.title = 'Remove';
      x.addEventListener('click', (e) => { e.stopPropagation(); words.splice(i, 1); render(); input.focus(); });
      t.append(x);
      return t;
    }), input);
  };
  const add = () => {
    for (let w of input.value.split(',')) {
      w = w.trim();
      if (lower) w = w.toLowerCase();
      if (w && !words.includes(w)) words.push(w);
    }
    input.value = '';
    render();
  };
  host.classList.add('tags');
  host.addEventListener('click', () => input.focus());
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); e.stopPropagation(); add(); }
    else if (e.key === 'Backspace' && !input.value && words.length) { words.pop(); render(); }
  });
  input.addEventListener('blur', add);
  words.push(...initial);
  render();
  return { get: () => { add(); return [...words]; } };
}

const setDlg = {
  dlg: $<HTMLDialogElement>('set-dlg'), path: $('set-path'), aliases: $('set-aliases'), allowed: $('set-allowed'),
  extra: $('set-extra'), defaults: $('set-defaults'), tidy: $<HTMLInputElement>('set-tidy'),
  error: $('set-error'), ok: $('set-ok'), close: $('set-close'), save: $<HTMLButtonElement>('set-save'),
  btn: $<HTMLButtonElement>('settings'),
};
let setFields: { aliases: Record<string, { get(): string[] }>; allowed: { get(): string[] }; extra: { get(): string[] } } | null = null;

function renderSettings(d: SettingsData) {
  setDlg.path.textContent = d.path;
  setDlg.defaults.textContent = d.defaultPlaceholders.join(', ');
  setDlg.tidy.checked = !!d.plantumlTidy;
  const aliases: Record<string, { get(): string[] }> = {};
  setDlg.aliases.replaceChildren(...d.builtin.map((name) => {
    const row = document.createElement('div');
    row.className = 'sd-row';
    row.append(statusChip(name));
    const host = document.createElement('div');
    row.append(host);
    aliases[name] = tagInput(host, d.aliases[name] ?? [], true);
    return row;
  }));
  setFields = {
    aliases,
    allowed: tagInput(setDlg.allowed, d.allowed, true),
    extra: tagInput(setDlg.extra, d.extraPlaceholders, false),
  };
  setDlg.save.disabled = info.readonly;
  setDlg.save.title = info.readonly ? 'specli is running read-only' : '';
  for (const el of setDlg.dlg.querySelectorAll<HTMLInputElement>('.tags input')) el.disabled = info.readonly;
  setDlg.tidy.disabled = info.readonly;
}

async function openSettings() {
  setDlg.error.hidden = true;
  setDlg.ok.hidden = true;
  const r = await api<SettingsData>('/api/config');
  if (!r.ok) { showBanner('Cannot open settings: ' + (r.data?.error ?? r.status), [], true); return; }
  renderSettings(r.data);
  setDlg.dlg.showModal();
}

async function saveSettings() {
  if (!setFields || info.readonly) return;
  setDlg.error.hidden = true;
  setDlg.ok.hidden = true;
  setDlg.save.disabled = true;
  const aliases: Record<string, string[]> = {};
  for (const [k, f] of Object.entries(setFields.aliases)) aliases[k] = f.get();
  const r = await api<SettingsData>('/api/config', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ aliases, allowed: setFields.allowed.get(), extraPlaceholders: setFields.extra.get(), plantumlTidy: setDlg.tidy.checked }),
  });
  setDlg.save.disabled = false;
  if (!r.ok) { setDlg.error.textContent = r.data?.error ?? `Save failed (${r.status})`; setDlg.error.hidden = false; return; }
  renderSettings(r.data);
  setDlg.ok.textContent = 'Saved.';
  setDlg.ok.hidden = false;
  const i = await api<Info>('/api/info');
  if (i.ok) info = i.data;
  schedulePreview();
  await refreshFiles();
}

setDlg.btn.addEventListener('click', () => void openSettings());
setDlg.close.addEventListener('click', () => setDlg.dlg.close());
setDlg.dlg.addEventListener('click', (e) => { if (e.target === setDlg.dlg) setDlg.dlg.close(); });
$('set-form').addEventListener('submit', (e) => { e.preventDefault(); void saveSettings(); });

async function boot() {
  const r = await api<Info>('/api/info');
  if (r.ok) info = r.data;
  document.title = `${info.name} – specli`;
  els.newBtn.hidden = info.readonly;
  els.save.hidden = info.readonly;
  setDlg.btn.hidden = !info.settings;
  els.foot.innerHTML =
    `<div class="row"><span class="ver">specli ${esc(info.version)}</span>${info.readonly ? '<span class="chip">read-only</span>' : ''}</div>` +
    `<div class="path" title="${esc(info.path)}"><bdi>${esc(info.path)}</bdi></div>` +
    `<div class="row"><span class="k">PlantUML</span><span>${info.plantuml.available ? esc(info.plantuml.mode) : 'built-in'}</span></div>`;
  els.foot.querySelector('.row')!.append(setDlg.btn);
  els.foot.append(gitRow);
  void refreshGit();
  // .git is not watched, so commits/checkouts are picked up by polling and on focus.
  setInterval(() => { if (!document.hidden) void refreshGit(); }, 5_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void refreshGit(); });
  setDirty(false);
  void showUpdateNotice();
  // Long-running sessions: re-check periodically and when the tab regains focus
  // (the server caches the answer, so this is cheap).
  setInterval(() => void showUpdateNotice(), 30 * 60 * 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void showUpdateNotice(); });
  await refreshFiles();
  connectEvents();
  const p = pathFromHash();
  if (p) void openFile(p);
}
void boot();

// ---------- resizable sidebar ----------

const app = $('app');
const SIDEBAR_MIN = 180;
const setSidebarWidth = (w: number) => {
  const px = Math.round(Math.max(SIDEBAR_MIN, Math.min(w, window.innerWidth - 240)));
  app.style.gridTemplateColumns = `${px}px 1fr`;
  return px;
};
try {
  const saved = Number(localStorage.getItem('specli-sidebar'));
  if (saved) setSidebarWidth(saved);
} catch { /* storage blocked: default width */ }
const resizer = $('resizer');
resizer.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  resizer.setPointerCapture(e.pointerId);
  resizer.classList.add('active');
  document.body.classList.add('resizing');
});
resizer.addEventListener('pointermove', (e) => {
  if (resizer.hasPointerCapture(e.pointerId)) setSidebarWidth(e.clientX);
});
const endResize = (e: PointerEvent) => {
  if (!resizer.hasPointerCapture(e.pointerId)) return;
  resizer.releasePointerCapture(e.pointerId);
  resizer.classList.remove('active');
  document.body.classList.remove('resizing');
  try { localStorage.setItem('specli-sidebar', String(setSidebarWidth(e.clientX))); } catch { /* ignore */ }
};
resizer.addEventListener('pointerup', endResize);
resizer.addEventListener('pointercancel', endResize);
resizer.addEventListener('dblclick', () => {
  app.style.gridTemplateColumns = '';
  try { localStorage.removeItem('specli-sidebar'); } catch { /* ignore */ }
});
