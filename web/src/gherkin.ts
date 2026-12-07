// Renders a Gherkin feature file (.feature) as a readable specification.
// A small line parser, enough for the common keywords in English.

const STEP = /^(Given|When|Then|And|But|\*)\s+(.*)$/;
const BLOCK = /^(Feature|Rule|Background|Scenario Outline|Scenario Template|Scenario|Example|Examples|Scenarios):\s*(.*)$/;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function cells(line: string): string[] {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return inner.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

function stepText(rest: string): DocumentFragment {
  const f = document.createDocumentFragment();
  let last = 0;
  for (const m of rest.matchAll(/<[^<>\s][^<>]*>|"[^"]*"/g)) {
    f.append(rest.slice(last, m.index));
    f.append(el('span', m[0].startsWith('<') ? 'gh-param' : 'gh-str', m[0]));
    last = (m.index ?? 0) + m[0].length;
  }
  f.append(rest.slice(last));
  return f;
}

export function renderGherkin(text: string): HTMLElement {
  const root = el('div', 'md gherkin');
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  let section: HTMLElement = root; // where steps and descriptions go
  let steps: HTMLElement | null = null;
  let table: HTMLTableElement | null = null;
  let tags: string[] = [];
  let desc: HTMLElement | null = null;
  let inDoc: { fence: string; pre: HTMLElement } | null = null;

  const tagRow = () => {
    if (!tags.length) return null;
    const row = el('div', 'gh-tags');
    for (const t of tags) row.append(el('span', 'gh-tag', t));
    tags = [];
    return row;
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (inDoc) {
      if (line === inDoc.fence) { inDoc = null; continue; }
      inDoc.pre.textContent += raw.replace(/^\s{0,8}/, '') + '\n';
      continue;
    }
    if (!line) { desc = null; continue; }
    if (line.startsWith('#')) {
      if (/^#\s*language:/i.test(line)) continue;
      steps = null;
      table = null;
      section.append(el('div', 'gh-comment', line.replace(/^#\s?/, '')));
      continue;
    }
    if (line.startsWith('@')) { tags.push(...line.split(/\s+/).filter((t) => t.startsWith('@'))); continue; }
    if (line.startsWith('|')) {
      if (!table) {
        table = el('table', 'gh-table');
        (steps ?? section).append(table);
      }
      const r = table.insertRow();
      for (const c of cells(line)) r.append(Object.assign(el('td'), { textContent: c }));
      continue;
    }
    if (line.startsWith('"""') || line.startsWith('```')) {
      const pre = el('pre', 'gh-doc');
      (steps ?? section).append(pre);
      inDoc = { fence: line.slice(0, 3), pre };
      continue;
    }
    table = null;
    const b = BLOCK.exec(line);
    if (b) {
      const [, kw, name] = b;
      desc = null;
      steps = null;
      if (kw === 'Feature') {
        const h = el('h1', undefined, name);
        h.prepend(el('span', 'gh-kw', 'Feature'));
        const t = tagRow();
        if (t) root.append(t);
        root.append(h);
        section = root;
        desc = el('div', 'gh-desc');
        root.append(desc);
        continue;
      }
      const box = el('section', 'gh-block gh-' + kw.toLowerCase().replace(/\s+/g, '-'));
      const t = tagRow();
      if (t) box.append(t);
      const h = el('h3');
      h.append(el('span', 'gh-kw', kw), name);
      box.append(h);
      steps = el('div', 'gh-steps');
      box.append(steps);
      root.append(box);
      section = box;
      continue;
    }
    const s = STEP.exec(line);
    if (s && steps) {
      const row = el('div', 'gh-step');
      row.append(el('span', 'gh-step-kw gh-' + s[1].toLowerCase().replace('*', 'and'), s[1]), stepText(s[2]));
      steps.append(row);
      continue;
    }
    // free text below Feature / Rule / Scenario
    if (!desc) {
      desc = el('div', 'gh-desc');
      section.append(desc);
    }
    desc.append(el('p', undefined, line));
  }
  // every table's first row is a header
  for (const t of root.querySelectorAll('table.gh-table')) {
    const first = (t as HTMLTableElement).rows[0];
    if (!first) continue;
    const head = (t as HTMLTableElement).createTHead();
    const tr = head.insertRow();
    for (const c of Array.from(first.cells)) tr.append(Object.assign(el('th'), { textContent: c.textContent }));
    first.remove();
  }
  if (!root.childElementCount) root.textContent = 'Empty file';
  return root;
}
