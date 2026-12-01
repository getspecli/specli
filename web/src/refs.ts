// Resolves $refs to other files of the served folder (OpenAPI and AsyncAPI documents split into
// fragments) so the viewers, which only know single documents, can render them. Files are read
// through specli's own API; remote (http/https) references are never fetched.
//
// The referenced content is inlined. A target that (indirectly) refers to itself is moved to
// components.schemas (definitions in Swagger 2) and referenced locally, which keeps recursive
// models working. References inside the root document ("#/...") are left alone.
import { load as loadYaml } from 'js-yaml';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

export interface Bundle {
  spec: unknown;
  deps: string[]; // files that were read (or looked for); a change in one of them changes the result
  problems: string[];
}

export type ReadText = (path: string) => Promise<string | null>;

// Resolves target relative to the folder of fromFile; null if it would leave the served folder.
export function resolveRefPath(fromFile: string, target: string): string | null {
  const parts = fromFile.split('/').slice(0, -1);
  let t = target;
  try { t = decodeURI(target); } catch { /* keep as written */ }
  for (const seg of t.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (!parts.length) return null; parts.pop(); } else parts.push(seg);
  }
  return parts.length ? parts.join('/') : null;
}

function pointerGet(doc: unknown, pointer: string): unknown {
  if (!pointer || pointer === '/') return doc;
  let cur = doc;
  for (const raw of pointer.replace(/^\//, '').split('/')) {
    let seg = raw;
    try { seg = decodeURIComponent(raw); } catch { /* keep as written */ }
    seg = seg.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(cur)) cur = cur[Number(seg)];
    else if (isObj(cur)) cur = cur[seg];
    else return undefined;
  }
  return cur;
}

const hasExternalRef = (v: unknown): boolean => {
  if (Array.isArray(v)) return v.some(hasExternalRef);
  if (!isObj(v)) return false;
  for (const [k, x] of Object.entries(v)) {
    if (k === '$ref' && typeof x === 'string' && !x.startsWith('#')) return true;
    if (hasExternalRef(x)) return true;
  }
  return false;
};

export async function bundleRefs(root: unknown, rootPath: string, read: ReadText): Promise<Bundle> {
  const deps = new Set<string>();
  const problems: string[] = [];
  if (!isObj(root) || !hasExternalRef(root)) return { spec: root, deps: [], problems };

  const swagger2 = 'swagger' in root;
  const container = swagger2 ? 'definitions' : 'components/schemas';
  const docs = new Map<string, Promise<unknown>>();
  const resolving = new Map<string, { name?: string }>();
  const done = new Map<string, unknown>();
  const hoisted: Record<string, unknown> = {};
  const taken = new Set<string>(
    Object.keys(((swagger2 ? root.definitions : (root.components as Obj | undefined)?.schemas) as Obj | undefined) ?? {}),
  );

  const stub = (why: string): Obj => ({ description: why, 'x-unresolved': true });
  const fail = (msg: string): Obj => { problems.push(msg); return stub(msg); };

  const load = (file: string): Promise<unknown> => {
    let p = docs.get(file);
    if (!p) {
      deps.add(file);
      p = read(file).then((text) => {
        if (text === null) return undefined;
        try { return loadYaml(text) ?? null; } catch (e) { throw new Error('parse error in ' + file + ': ' + (e as Error).message.split('\n')[0]); }
      });
      docs.set(file, p);
    }
    return p;
  };

  const nameFor = (file: string, pointer: string): string => {
    const base = (pointer.split('/').filter(Boolean).pop() ?? file.split('/').pop()!.replace(/\.[^.]+$/, '')).replace(/[^A-Za-z0-9_.-]/g, '_') || 'Schema';
    let n = base, i = 2;
    while (taken.has(n)) n = base + i++;
    taken.add(n);
    return n;
  };

  const localRef = (name: string) => ({ $ref: `#/${container}/${name}` });

  const target = async (file: string, pointer: string): Promise<unknown> => {
    const key = file + '#' + pointer;
    if (done.has(key)) return done.get(key);
    const active = resolving.get(key);
    if (active) { // circular: refer to the copy that is moved to the components
      active.name ??= nameFor(file, pointer);
      return localRef(active.name);
    }
    const state: { name?: string } = {};
    resolving.set(key, state);
    let result: unknown;
    try {
      const doc = await load(file);
      if (doc === undefined) result = fail(`Referenced file not found: ${file}`);
      else {
        const t = pointerGet(doc, pointer);
        result = t === undefined ? fail(`Reference not found: ${file}#${pointer}`) : await walk(t, file);
      }
    } catch (e) {
      result = fail((e as Error).message);
    }
    resolving.delete(key);
    if (state.name) {
      hoisted[state.name] = result;
      result = localRef(state.name);
    }
    done.set(key, result);
    return result;
  };

  const followRef = async (ref: string, file: string): Promise<unknown> => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) return fail(`Remote reference not fetched: ${ref}`);
    const hash = ref.indexOf('#');
    const fileRef = hash < 0 ? ref : ref.slice(0, hash);
    const pointer = hash < 0 ? '' : ref.slice(hash + 1);
    let abs = file;
    if (fileRef) {
      const r = resolveRefPath(file, fileRef);
      if (r === null) return fail(`Reference leaves the project: ${ref}`);
      abs = r;
    }
    if (abs === rootPath) return { $ref: '#' + pointer }; // back into the document being shown
    return target(abs, pointer);
  };

  const walk = async (node: unknown, file: string): Promise<unknown> => {
    if (Array.isArray(node)) {
      const out: unknown[] = [];
      for (const x of node) out.push(await walk(x, file));
      return out;
    }
    if (!isObj(node)) return node;
    if (typeof node.$ref === 'string') {
      if (file === rootPath && node.$ref.startsWith('#')) return node; // local to the root: Swagger UI resolves it
      return followRef(node.$ref, file);
    }
    const out: Obj = {};
    for (const [k, v] of Object.entries(node)) out[k] = await walk(v, file);
    return out;
  };

  const spec = (await walk(root, rootPath)) as Obj;
  if (Object.keys(hoisted).length) {
    if (swagger2) spec.definitions = { ...(isObj(spec.definitions) ? spec.definitions : {}), ...hoisted };
    else {
      const comps = isObj(spec.components) ? { ...spec.components } : {};
      comps.schemas = { ...(isObj(comps.schemas) ? comps.schemas : {}), ...hoisted };
      spec.components = comps;
    }
  }
  return { spec, deps: [...deps], problems: [...new Set(problems)] };
}
