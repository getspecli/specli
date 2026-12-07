// Renders a JSON Schema document (JSON or YAML) as a browsable tree of properties.
// Local "#/..." references are expanded in place (recursive ones stay as a named link);
// references to other files are inlined beforehand by bundleRefs.

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const MAX_DEPTH = 12;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function pointer(root: Obj, ref: string): unknown {
  let cur: unknown = root;
  for (const raw of ref.slice(2).split('/')) {
    if (!raw) continue;
    const key = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isObj(cur) && !Array.isArray(cur)) return undefined;
    cur = (cur as Obj)[key];
  }
  return cur;
}

function typeLabel(s: Obj): string {
  const t = s.type;
  let label = Array.isArray(t) ? t.join(' | ') : typeof t === 'string' ? t : '';
  if (!label && isObj(s.properties)) label = 'object';
  if (!label && s.items) label = 'array';
  if (!label && 'const' in s) label = 'const';
  if (!label && Array.isArray(s.enum)) label = 'enum';
  if (typeof s.format === 'string') label += label ? ` (${s.format})` : s.format;
  return label;
}

function constraints(s: Obj): string[] {
  const out: string[] = [];
  const num = (k: string, label = k) => { if (s[k] !== undefined) out.push(`${label}: ${String(s[k])}`); };
  if (Array.isArray(s.enum)) out.push('enum: ' + s.enum.map((v) => JSON.stringify(v)).join(', '));
  if ('const' in s) out.push('const: ' + JSON.stringify(s.const));
  if ('default' in s) out.push('default: ' + JSON.stringify(s.default));
  for (const k of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties']) num(k);
  if (s.pattern !== undefined) out.push('pattern: ' + String(s.pattern));
  if (s.uniqueItems === true) out.push('unique items');
  if (s.deprecated === true) out.push('deprecated');
  if (s.readOnly === true) out.push('read only');
  if (s.writeOnly === true) out.push('write only');
  return out;
}

export function renderJsonSchema(root: Obj): HTMLElement {
  const box = el('div', 'md jsonschema');

  // Resolves a $ref chain; returns the target schema and the ref name (for recursion checks).
  const resolve = (s: unknown, trail: string[]): { schema: Obj; ref?: string; cycle?: boolean; missing?: string } => {
    let cur = s;
    let ref: string | undefined;
    for (let i = 0; i < 10 && isObj(cur) && typeof cur.$ref === 'string'; i++) {
      const r = cur.$ref;
      if (!r.startsWith('#')) return { schema: cur, ref: r, missing: r };
      if (trail.includes(r)) return { schema: {}, ref: r, cycle: true };
      const target = r === '#' ? root : pointer(root, r);
      if (!isObj(target)) return { schema: {}, ref: r, missing: r };
      // siblings of $ref (draft 2019+) add to the target
      const { $ref: _drop, ...extra } = cur;
      void _drop;
      cur = { ...target, ...extra };
      ref = r;
      trail = [...trail, r];
    }
    return { schema: isObj(cur) ? cur : {}, ref };
  };

  const refName = (r: string) => r.split('/').pop() ?? r;

  function node(name: string | null, input: unknown, required: boolean, trail: string[], depth: number): HTMLElement {
    const res = resolve(input, trail);
    const s = res.schema;
    const row = el('div', 'js-node');
    const head = el('div', 'js-head');
    if (name !== null) head.append(el('span', 'js-name', name));
    if (required) head.append(el('span', 'js-req', 'required'));
    if (res.cycle || res.missing) {
      head.append(el('span', 'js-type', refName(res.ref ?? '')));
      head.append(el('span', 'js-note', res.cycle ? 'recursive reference' : 'unresolved reference ' + res.ref));
      row.append(head);
      return row;
    }
    const tl = typeLabel(s);
    if (tl) head.append(el('span', 'js-type', tl));
    if (res.ref) head.append(el('span', 'js-ref', refName(res.ref)));
    row.append(head);
    const text = [s.title, s.description].filter((v) => typeof v === 'string' && v).join(' - ');
    if (text) row.append(el('div', 'js-desc', text));
    const cs = constraints(s);
    if (cs.length) {
      const c = el('div', 'js-cons');
      for (const x of cs) c.append(el('code', undefined, x));
      row.append(c);
    }
    if (depth >= MAX_DEPTH) return row;
    const next = res.ref ? [...trail, res.ref] : trail;
    const kids = el('div', 'js-kids');
    if (isObj(s.properties)) {
      const req = new Set(Array.isArray(s.required) ? (s.required as unknown[]).map(String) : []);
      for (const [k, v] of Object.entries(s.properties)) kids.append(node(k, v, req.has(k), next, depth + 1));
    }
    if (isObj(s.patternProperties)) {
      for (const [k, v] of Object.entries(s.patternProperties)) kids.append(node(`/${k}/`, v, false, next, depth + 1));
    }
    if (isObj(s.additionalProperties)) kids.append(node('additionalProperties', s.additionalProperties, false, next, depth + 1));
    else if (s.additionalProperties === false && isObj(s.properties)) row.append(el('div', 'js-note', 'no additional properties'));
    if (isObj(s.items)) kids.append(node('items', s.items, false, next, depth + 1));
    else if (Array.isArray(s.prefixItems)) s.prefixItems.forEach((v, i) => kids.append(node(`[${i}]`, v, false, next, depth + 1)));
    for (const key of ['allOf', 'anyOf', 'oneOf']) {
      const list = s[key];
      if (!Array.isArray(list)) continue;
      const g = el('div', 'js-group');
      g.append(el('div', 'js-group-title', key === 'allOf' ? 'all of' : key === 'anyOf' ? 'any of' : 'one of'));
      list.forEach((v) => g.append(node(null, v, false, next, depth + 1)));
      kids.append(g);
    }
    if (isObj(s.not)) {
      const g = el('div', 'js-group');
      g.append(el('div', 'js-group-title', 'not'), node(null, s.not, false, next, depth + 1));
      kids.append(g);
    }
    if (kids.childElementCount) row.append(kids);
    return row;
  }

  const title = typeof root.title === 'string' ? root.title : '';
  if (title) box.append(el('h1', undefined, title));
  const meta = el('div', 'js-meta');
  if (typeof root.$schema === 'string') meta.append(el('code', undefined, root.$schema));
  if (typeof root.$id === 'string') meta.append(el('code', undefined, '$id: ' + root.$id));
  if (meta.childElementCount) box.append(meta);
  const top = node(null, { ...root, title: undefined }, false, ['#'], 0);
  box.append(top);

  const defs = isObj(root.$defs) ? root.$defs : isObj(root.definitions) ? root.definitions : null;
  if (defs && Object.keys(defs).length) {
    const key = isObj(root.$defs) ? '$defs' : 'definitions';
    const d = el('details', 'js-defs');
    d.append(el('summary', undefined, `${key} (${Object.keys(defs).length})`));
    for (const [k, v] of Object.entries(defs)) d.append(node(k, v, false, [`#/${key}/${k}`], 1));
    box.append(d);
  }
  return box;
}
