// Read-only draw.io / diagrams.net viewer (.drawio, .dio). Draws the common shapes, edges, arrows
// and labels as SVG from the file itself; no network access, no draw.io code. Exotic shape
// libraries fall back to a plain rectangle.
import DOMPurify from 'dompurify';
import type { DiagramResult } from './diagrams';

type Style = Record<string, string>;
interface Cell {
  id: string; parent: string; value: string; style: Style; vertex: boolean; edge: boolean; source: string; target: string;
  x: number; y: number; w: number; h: number; relative: boolean;
  points: [number, number][]; sourcePoint?: [number, number]; targetPoint?: [number, number];
  abs?: { x: number; y: number; w: number; h: number };
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = (v: string | null | undefined, d = 0) => { const n = parseFloat(v ?? ''); return Number.isFinite(n) ? n : d; };

function parseStyle(s: string | null): Style {
  const out: Style = {};
  for (const part of (s ?? '').split(';')) {
    if (!part) continue;
    const i = part.indexOf('=');
    if (i < 0) {
      out[part] = '1';
      out._shape ??= part; // a bare first word names the shape (ellipse, rhombus, swimlane, ...)
    } else out[part.slice(0, i)] = part.slice(i + 1);
  }
  return out;
}

async function inflate(b64: string): Promise<string> {
  const bin = atob(b64.trim());
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const text = await new Response(stream).text();
  try { return decodeURIComponent(text); } catch { return text; }
}

function plain(value: string, html: boolean): string {
  if (!html && !/<[a-z/][^>]*>/i.test(value)) return value;
  const withBreaks = value.replace(/<br\s*\/?>|<\/(div|p|li|h\d)>/gi, '\n');
  const text = new DOMParser().parseFromString(withBreaks, 'text/html').body.textContent ?? '';
  return text.replace(/\n+$/, '');
}

function readCells(model: Element): Cell[] {
  const cells: Cell[] = [];
  const root = model.querySelector('root');
  for (const el of Array.from(root?.children ?? [])) {
    let holder = el;
    let value = el.getAttribute('value') ?? '';
    if (el.tagName === 'object' || el.tagName === 'UserObject') {
      value = el.getAttribute('label') ?? '';
      holder = el.querySelector('mxCell') ?? el;
    } else if (el.tagName !== 'mxCell') continue;
    const geo = holder.querySelector(':scope > mxGeometry');
    const pt = (name: string): [number, number] | undefined => {
      const p = geo?.querySelector(`:scope > mxPoint[as="${name}"]`);
      return p ? [num(p.getAttribute('x')), num(p.getAttribute('y'))] : undefined;
    };
    const points = Array.from(geo?.querySelectorAll(':scope > Array[as="points"] > mxPoint') ?? [])
      .map((p): [number, number] => [num(p.getAttribute('x')), num(p.getAttribute('y'))]);
    cells.push({
      id: el.getAttribute('id') ?? holder.getAttribute('id') ?? '',
      parent: holder.getAttribute('parent') ?? '',
      value, style: parseStyle(holder.getAttribute('style')),
      vertex: holder.getAttribute('vertex') === '1', edge: holder.getAttribute('edge') === '1',
      source: holder.getAttribute('source') ?? '', target: holder.getAttribute('target') ?? '',
      x: num(geo?.getAttribute('x')), y: num(geo?.getAttribute('y')), w: num(geo?.getAttribute('width')), h: num(geo?.getAttribute('height')),
      relative: geo?.getAttribute('relative') === '1', points, sourcePoint: pt('sourcePoint'), targetPoint: pt('targetPoint'),
    });
  }
  return cells;
}

function wrap(text: string, width: number, size: number): string[] {
  const lines: string[] = [];
  const max = Math.max(1, Math.floor(width / (size * 0.55)));
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      if (line && (line + ' ' + word).length > max) { lines.push(line); line = word; }
      else line = line ? line + ' ' + word : word;
    }
    lines.push(line);
  }
  return lines;
}

function label(text: string, style: Style, box: { x: number; y: number; w: number; h: number }, wrapText: boolean): string {
  if (!text.trim()) return '';
  const size = num(style.fontSize, 12);
  const fs = num(style.fontStyle, 0);
  const lines = wrapText ? wrap(text, box.w - 10, size) : text.split('\n');
  const lh = size * 1.2;
  const align = style.align ?? 'center';
  const valign = style.verticalAlign ?? 'middle';
  const pad = num(style.spacing, 2);
  const x = align === 'left' ? box.x + pad + num(style.spacingLeft, 0) + 4 : align === 'right' ? box.x + box.w - pad - num(style.spacingRight, 0) - 4 : box.x + box.w / 2;
  const total = lines.length * lh;
  const top = valign === 'top' ? box.y + pad : valign === 'bottom' ? box.y + box.h - total - pad : box.y + (box.h - total) / 2;
  const anchor = align === 'left' ? 'start' : align === 'right' ? 'end' : 'middle';
  const attrs = `font-family="Helvetica, Arial, sans-serif" font-size="${size}" fill="${esc(style.fontColor ?? '#000000')}" text-anchor="${anchor}"` +
    (fs & 1 ? ' font-weight="bold"' : '') + (fs & 2 ? ' font-style="italic"' : '') + (fs & 4 ? ' text-decoration="underline"' : '');
  return `<text ${attrs}>` + lines.map((l, i) => `<tspan x="${x}" y="${top + i * lh + size * 0.85}">${esc(l)}</tspan>`).join('') + '</text>';
}

type Box = { x: number; y: number; w: number; h: number };
const centre = (b: Box): [number, number] => [b.x + b.w / 2, b.y + b.h / 2];

// Where the line from the centre of `b` towards (px, py) leaves the shape.
function clip(b: Box, shape: string, px: number, py: number): [number, number] {
  const [cx, cy] = centre(b);
  const dx = px - cx, dy = py - cy;
  if (!dx && !dy) return [cx, cy];
  let t: number;
  if (shape === 'ellipse') t = 1 / Math.sqrt((dx / (b.w / 2)) ** 2 + (dy / (b.h / 2)) ** 2);
  else if (shape === 'rhombus') t = 1 / (Math.abs(dx) / (b.w / 2) + Math.abs(dy) / (b.h / 2));
  else t = Math.min(dx ? Math.abs(b.w / 2 / dx) : Infinity, dy ? Math.abs(b.h / 2 / dy) : Infinity);
  return [cx + dx * t, cy + dy * t];
}

function arrowHead(kind: string, filled: boolean, tip: [number, number], from: [number, number], size: number, stroke: string): string {
  if (kind === 'none') return '';
  const a = Math.atan2(tip[1] - from[1], tip[0] - from[0]);
  const rot = (dx: number, dy: number): string => `${tip[0] + dx * Math.cos(a) - dy * Math.sin(a)},${tip[1] + dx * Math.sin(a) + dy * Math.cos(a)}`;
  const fill = filled ? stroke : '#ffffff';
  if (kind === 'open' || kind === 'openThin') return `<polyline points="${rot(-size, -size / 2)} ${rot(0, 0)} ${rot(-size, size / 2)}" fill="none" stroke="${stroke}"/>`;
  if (kind === 'oval') return `<ellipse cx="${rot(-size / 2, 0).split(',')[0]}" cy="${rot(-size / 2, 0).split(',')[1]}" rx="${size / 2}" ry="${size / 2}" fill="${fill}" stroke="${stroke}"/>`;
  if (kind === 'diamond' || kind === 'diamondThin') return `<polygon points="${rot(0, 0)} ${rot(-size, -size / 2)} ${rot(-size * 2, 0)} ${rot(-size, size / 2)}" fill="${fill}" stroke="${stroke}"/>`;
  const notch = kind === 'classic' || kind === 'classicThin' ? ` ${rot(-size * 0.75, 0)}` : '';
  return `<polygon points="${rot(0, 0)} ${rot(-size, -size / 2)}${notch} ${rot(-size, size / 2)}" fill="${fill}" stroke="${stroke}"/>`;
}

function renderPage(cells: Cell[]): { svg: string } | null {
  const byId = new Map(cells.map((c) => [c.id, c]));
  const abs = (c: Cell): Box => {
    if (c.abs) return c.abs;
    let x = c.x, y = c.y;
    const p = byId.get(c.parent);
    if (p && p.vertex && !c.relative) { const pb = abs(p); x += pb.x; y += pb.y; }
    return (c.abs = { x, y, w: c.w, h: c.h });
  };
  const shapeOf = (s: Style) => {
    const sh = s.shape ?? s._shape ?? 'rect';
    if (sh === 'ellipse' || sh === 'rhombus' || sh === 'triangle' || sh === 'hexagon' || sh === 'swimlane' || sh === 'text' || sh === 'cylinder' || sh === 'cylinder3') return sh === 'cylinder3' ? 'cylinder' : sh;
    return 'rect';
  };

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const grow = (x: number, y: number) => { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); };
  const body: string[] = [];

  for (const c of cells) {
    if (c.style.visible === '0') continue;
    if (c.vertex && c.w > 0 && c.h > 0) {
      const b = abs(c);
      grow(b.x, b.y); grow(b.x + b.w, b.y + b.h);
      const s = c.style;
      const shape = shapeOf(s);
      const fill = shape === 'text' ? 'none' : s.fillColor && s.fillColor !== 'default' ? s.fillColor : '#ffffff';
      const stroke = shape === 'text' ? 'none' : s.strokeColor && s.strokeColor !== 'default' ? s.strokeColor : '#000000';
      const sw = num(s.strokeWidth, 1);
      const dash = s.dashed === '1' ? ` stroke-dasharray="${esc((s.dashPattern ?? '3 3').split(' ').map((n) => num(n) * sw).join(' '))}"` : '';
      const op = s.opacity ? ` opacity="${num(s.opacity, 100) / 100}"` : '';
      const common = `fill="${esc(fill)}" stroke="${esc(stroke)}" stroke-width="${sw}"${dash}${op}`;
      const { x, y, w, h } = b;
      let el = '';
      let textBox: Box = b;
      if (shape === 'ellipse') el = `<ellipse cx="${x + w / 2}" cy="${y + h / 2}" rx="${w / 2}" ry="${h / 2}" ${common}/>`;
      else if (shape === 'rhombus') el = `<polygon points="${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}" ${common}/>`;
      else if (shape === 'triangle') el = `<polygon points="${x},${y + h} ${x},${y} ${x + w},${y + h / 2}" ${common}/>`;
      else if (shape === 'hexagon') el = `<polygon points="${x + w * 0.25},${y} ${x + w * 0.75},${y} ${x + w},${y + h / 2} ${x + w * 0.75},${y + h} ${x + w * 0.25},${y + h} ${x},${y + h / 2}" ${common}/>`;
      else if (shape === 'cylinder') {
        const ry = Math.min(h * 0.12, 15);
        el = `<path d="M${x},${y + ry} A${w / 2},${ry} 0 0 1 ${x + w},${y + ry} V${y + h - ry} A${w / 2},${ry} 0 0 1 ${x},${y + h - ry} Z M${x},${y + ry} A${w / 2},${ry} 0 0 0 ${x + w},${y + ry}" ${common}/>`;
        textBox = { x, y: y + ry * 2, w, h: h - ry * 3 };
      } else if (shape === 'swimlane') {
        const start = num(s.startSize, 23);
        el = `<rect x="${x}" y="${y}" width="${w}" height="${h}" ${common}/><line x1="${x}" y1="${y + start}" x2="${x + w}" y2="${y + start}" stroke="${esc(stroke)}" stroke-width="${sw}"/>`;
        textBox = { x, y, w, h: start };
      } else if (shape === 'rect') {
        const rx = s.rounded === '1' ? Math.min(w, h) * (num(s.arcSize, 15) / 100) : 0;
        el = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" ${common}/>`;
      }
      body.push(el + label(plain(c.value, s.html === '1'), s, textBox, s.whiteSpace === 'wrap'));
    } else if (c.edge) {
      const src = byId.get(c.source), tgt = byId.get(c.target);
      const sb = src?.vertex ? abs(src) : null, tb = tgt?.vertex ? abs(tgt) : null;
      const s = c.style;
      const pts: [number, number][] = c.points.map(([x, y]) => [x, y]);
      const sShape = src ? shapeOf(src.style) : 'rect', tShape = tgt ? shapeOf(tgt.style) : 'rect';
      const fixed = (b: Box, px: string, py: string): [number, number] | null => (px !== undefined && py !== undefined ? [b.x + b.w * num(px), b.y + b.h * num(py)] : null);
      let start: [number, number] | null = sb ? fixed(sb, s.exitX, s.exitY) : null;
      let end: [number, number] | null = tb ? fixed(tb, s.entryX, s.entryY) : null;
      const orth = /orthogonal|elbow/i.test(s.edgeStyle ?? '') && !pts.length;
      if (orth && sb && tb && !start && !end) {
        const [scx, scy] = centre(sb), [tcx, tcy] = centre(tb);
        if (Math.abs(tcx - scx) >= Math.abs(tcy - scy)) {
          const sx = tcx > scx ? sb.x + sb.w : sb.x, tx = tcx > scx ? tb.x : tb.x + tb.w;
          start = [sx, scy]; end = [tx, tcy];
          if (Math.abs(scy - tcy) > 1) { const mx = (sx + tx) / 2; pts.push([mx, scy], [mx, tcy]); }
        } else {
          const sy = tcy > scy ? sb.y + sb.h : sb.y, ty = tcy > scy ? tb.y : tb.y + tb.h;
          start = [scx, sy]; end = [tcx, ty];
          if (Math.abs(scx - tcx) > 1) { const my = (sy + ty) / 2; pts.push([scx, my], [tcx, my]); }
        }
      }
      const firstTarget: [number, number] | undefined = pts[0] ?? end ?? c.targetPoint ?? (tb ? centre(tb) : undefined);
      const lastSource: [number, number] | undefined = pts[pts.length - 1] ?? start ?? c.sourcePoint ?? (sb ? centre(sb) : undefined);
      start ??= sb && firstTarget ? clip(sb, sShape, firstTarget[0], firstTarget[1]) : (c.sourcePoint ?? null);
      end ??= tb && lastSource ? clip(tb, tShape, lastSource[0], lastSource[1]) : (c.targetPoint ?? null);
      if (!start || !end) continue;
      const line = [start, ...pts, end];
      for (const [x, y] of line) grow(x, y);
      const stroke = esc(s.strokeColor && s.strokeColor !== 'default' ? s.strokeColor : '#000000');
      const sw = num(s.strokeWidth, 1);
      const dash = s.dashed === '1' ? ` stroke-dasharray="${esc((s.dashPattern ?? '3 3').split(' ').map((n) => num(n) * sw).join(' '))}"` : '';
      let g = `<polyline points="${line.map((p) => p.join(',')).join(' ')}" fill="none" stroke="${stroke}" stroke-width="${sw}"${dash}/>`;
      const size = 6 + sw * 2;
      g += arrowHead(s.endArrow ?? 'classic', s.endFill !== '0', end, line[line.length - 2], size, stroke);
      g += arrowHead(s.startArrow ?? 'none', s.startFill !== '0', start, line[1], size, stroke);
      // label at the middle of the polyline
      const text = plain(c.value, s.html === '1');
      if (text.trim()) {
        const mid = line[Math.floor((line.length - 1) / 2)], nxt = line[Math.floor((line.length - 1) / 2) + 1];
        const mx = (mid[0] + nxt[0]) / 2, my = (mid[1] + nxt[1]) / 2;
        const lines = text.split('\n'), size2 = num(s.fontSize, 11);
        const bw = Math.max(...lines.map((l) => l.length)) * size2 * 0.55 + 6, bh = lines.length * size2 * 1.2 + 2;
        const bg = s.labelBackgroundColor && s.labelBackgroundColor !== 'none' ? `<rect x="${mx - bw / 2}" y="${my - bh / 2}" width="${bw}" height="${bh}" fill="${esc(s.labelBackgroundColor)}"/>` : '';
        g += bg + label(text, { ...s, fontSize: String(size2) }, { x: mx - bw / 2, y: my - bh / 2, w: bw, h: bh }, false);
      }
      body.push(g);
    }
  }
  if (!body.length || !Number.isFinite(minX)) return null;
  const pad = 20;
  const w = Math.ceil(maxX - minX + pad * 2), h = Math.ceil(maxY - minY + pad * 2);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${minX - pad} ${minY - pad} ${w} ${h}">${body.join('')}</svg>`;
  return { svg };
}

export async function renderDrawio(src: string): Promise<DiagramResult> {
  try {
    const doc = new DOMParser().parseFromString(src, 'application/xml');
    const err = doc.querySelector('parsererror');
    if (err) return { ok: false, error: (err.textContent ?? 'Invalid XML').split('\n')[0] };
    const pages: { name: string; model: Element }[] = [];
    const rootEl = doc.documentElement;
    if (rootEl.tagName === 'mxGraphModel') pages.push({ name: '', model: rootEl });
    else for (const d of Array.from(rootEl.querySelectorAll('diagram'))) {
      let model = d.querySelector('mxGraphModel');
      if (!model && d.textContent?.trim()) {
        const xml = await inflate(d.textContent);
        model = new DOMParser().parseFromString(xml, 'application/xml').documentElement;
      }
      if (model && model.tagName === 'mxGraphModel') pages.push({ name: d.getAttribute('name') ?? '', model });
    }
    if (!pages.length) return { ok: false, error: 'No draw.io diagram found (expected <mxfile> or <mxGraphModel>)' };
    const out = pages.map((p) => {
      const r = renderPage(readCells(p.model));
      const svg = r ? DOMPurify.sanitize(r.svg, { USE_PROFILES: { svg: true, svgFilters: true } }) : '<p class="uml-msg">Empty page</p>';
      return pages.length > 1 ? `<div class="dio-page"><div class="dio-name">${esc(p.name || 'Page')}</div>${svg}</div>` : svg;
    });
    return { ok: true, svg: out.join('') };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
