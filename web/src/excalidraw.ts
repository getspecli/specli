// Read-only Excalidraw viewer (.excalidraw). Draws the scene as hand-drawn SVG with roughjs, the
// same sketch library Excalidraw uses. Fonts fall back to local ones, nothing is fetched.
import DOMPurify from 'dompurify';
import rough from 'roughjs';
import type { Options } from 'roughjs/bin/core';
import type { DiagramResult } from './diagrams';

interface El {
  id: string; type: string; x: number; y: number; width: number; height: number; angle?: number;
  strokeColor?: string; backgroundColor?: string; fillStyle?: string; strokeWidth?: number; strokeStyle?: string;
  roughness?: number; opacity?: number; seed?: number; isDeleted?: boolean; roundness?: unknown;
  points?: [number, number][]; startArrowhead?: string | null; endArrowhead?: string | null;
  text?: string; fontSize?: number; fontFamily?: number; textAlign?: string; verticalAlign?: string;
  fileId?: string; link?: string | null;
}
interface Scene { elements?: El[]; appState?: { viewBackgroundColor?: string }; files?: Record<string, { dataURL?: string }> }

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const FONTS: Record<number, string> = { 1: '"Segoe Print", "Comic Sans MS", cursive', 2: 'Helvetica, Arial, sans-serif', 3: '"Cascadia Code", Consolas, monospace', 5: '"Segoe Print", "Comic Sans MS", cursive' };
const gen = rough.generator();

function paths(d: ReturnType<typeof gen.line>): string {
  return gen.toPaths(d).map((p) => `<path d="${p.d}" stroke="${esc(p.stroke)}" stroke-width="${p.strokeWidth}" fill="${p.fill ? esc(p.fill) : 'none'}" stroke-linecap="round" stroke-linejoin="round"/>`).join('');
}

function head(kind: string, tip: [number, number], from: [number, number], sw: number, stroke: string, o: Options): string {
  const a = Math.atan2(tip[1] - from[1], tip[0] - from[0]);
  const size = Math.max(12, sw * 4);
  const at = (dx: number, dy: number): [number, number] => [tip[0] + dx * Math.cos(a) - dy * Math.sin(a), tip[1] + dx * Math.sin(a) + dy * Math.cos(a)];
  if (kind === 'arrow') return paths(gen.linearPath([at(-size, -size * 0.45), tip, at(-size, size * 0.45)], o));
  if (kind === 'triangle') return paths(gen.polygon([tip, at(-size, -size * 0.45), at(-size, size * 0.45)], { ...o, fill: stroke, fillStyle: 'solid' }));
  if (kind === 'bar') return paths(gen.line(...at(0, -size * 0.45), ...at(0, size * 0.45), o));
  if (kind === 'dot' || kind === 'circle') { const c = at(-size / 2, 0); return paths(gen.circle(c[0], c[1], size / 1.5, { ...o, fill: stroke, fillStyle: 'solid' })); }
  return '';
}

function opts(e: El): Options {
  const w = e.strokeWidth ?? 1;
  const bg = e.backgroundColor && e.backgroundColor !== 'transparent' ? e.backgroundColor : undefined;
  return {
    seed: e.seed ?? 1, roughness: e.roughness ?? 1, stroke: e.strokeColor ?? '#1e1e1e', strokeWidth: w,
    fill: bg, fillStyle: e.fillStyle === 'solid' ? 'solid' : e.fillStyle === 'cross-hatch' ? 'cross-hatch' : 'hachure',
    hachureGap: w * 4, fillWeight: w / 2,
    strokeLineDash: e.strokeStyle === 'dashed' ? [8, 8] : e.strokeStyle === 'dotted' ? [2, 6] : undefined,
  };
}

function textEl(e: El): string {
  const size = e.fontSize ?? 20;
  const lines = (e.text ?? '').split('\n');
  const lh = size * 1.25;
  const align = e.textAlign ?? 'left';
  const x = align === 'center' ? e.x + e.width / 2 : align === 'right' ? e.x + e.width : e.x;
  const anchor = align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start';
  return `<text font-family='${FONTS[e.fontFamily ?? 1] ?? FONTS[1]}' font-size="${size}" fill="${esc(e.strokeColor ?? '#1e1e1e')}" text-anchor="${anchor}">` +
    lines.map((l, i) => `<tspan x="${x}" y="${e.y + i * lh + size * 0.9}" xml:space="preserve">${esc(l)}</tspan>`).join('') + '</text>';
}

function draw(e: El, files: NonNullable<Scene['files']>): string {
  const o = opts(e);
  const { x, y, width: w, height: h } = e;
  const round = e.roundness ? { curveFitting: 1 } : {};
  switch (e.type) {
    case 'rectangle': return e.roundness
      ? paths(gen.path(`M${x + 12} ${y} H${x + w - 12} Q${x + w} ${y} ${x + w} ${y + 12} V${y + h - 12} Q${x + w} ${y + h} ${x + w - 12} ${y + h} H${x + 12} Q${x} ${y + h} ${x} ${y + h - 12} V${y + 12} Q${x} ${y} ${x + 12} ${y} Z`, { ...o, ...round }))
      : paths(gen.rectangle(x, y, w, h, o));
    case 'diamond': return paths(gen.polygon([[x + w / 2, y], [x + w, y + h / 2], [x + w / 2, y + h], [x, y + h / 2]], o));
    case 'ellipse': return paths(gen.ellipse(x + w / 2, y + h / 2, w, h, o));
    case 'line': case 'arrow': {
      const pts = (e.points ?? []).map(([px, py]): [number, number] => [x + px, y + py]);
      if (pts.length < 2) return '';
      let g = paths(e.roundness && pts.length > 2 ? gen.curve(pts, o) : gen.linearPath(pts, o));
      if (e.type === 'arrow') {
        const ho = { ...o, fill: undefined, strokeLineDash: undefined };
        if (e.endArrowhead) g += head(e.endArrowhead, pts[pts.length - 1], pts[pts.length - 2], o.strokeWidth ?? 1, o.stroke ?? '#000', ho);
        if (e.startArrowhead) g += head(e.startArrowhead, pts[0], pts[1], o.strokeWidth ?? 1, o.stroke ?? '#000', ho);
      }
      return g;
    }
    case 'freedraw': {
      const pts = (e.points ?? []).map(([px, py]) => `${x + px},${y + py}`);
      return pts.length ? `<polyline points="${pts.join(' ')}" fill="none" stroke="${esc(o.stroke ?? '#000')}" stroke-width="${(o.strokeWidth ?? 1) * 1.2}" stroke-linecap="round" stroke-linejoin="round"/>` : '';
    }
    case 'text': return textEl(e);
    case 'image': {
      const url = files[e.fileId ?? '']?.dataURL;
      return url ? `<image href="${esc(url)}" x="${x}" y="${y}" width="${w}" height="${h}" preserveAspectRatio="none"/>` : '';
    }
    case 'frame': case 'magicframe': return paths(gen.rectangle(x, y, w, h, { ...o, fill: undefined, stroke: '#bbbbbb' }));
    default: return '';
  }
}

export function renderExcalidraw(src: string): DiagramResult {
  let scene: Scene;
  try {
    scene = JSON.parse(src) as Scene;
  } catch (e) {
    return { ok: false, error: 'Parse error: ' + (e as Error).message };
  }
  if (!scene || !Array.isArray(scene.elements)) return { ok: false, error: 'Not an Excalidraw scene (missing "elements")' };
  const els = scene.elements.filter((e) => !e.isDeleted);
  if (!els.length) return { ok: true, svg: '<p class="uml-msg">Empty drawing</p>' };

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const body: string[] = [];
  for (const e of els) {
    const pts: [number, number][] = e.points?.length ? e.points.map(([px, py]) => [e.x + px, e.y + py]) : [[e.x, e.y], [e.x + e.width, e.y + e.height]];
    for (const [px, py] of pts) { minX = Math.min(minX, px); minY = Math.min(minY, py); maxX = Math.max(maxX, px); maxY = Math.max(maxY, py); }
    let g: string;
    try { g = draw(e, scene.files ?? {}); } catch { continue; }
    if (!g) continue;
    const rot = e.angle ? ` transform="rotate(${((e.angle * 180) / Math.PI).toFixed(2)} ${e.x + e.width / 2} ${e.y + e.height / 2})"` : '';
    const op = e.opacity !== undefined && e.opacity < 100 ? ` opacity="${e.opacity / 100}"` : '';
    body.push(`<g${rot}${op}>${g}</g>`);
  }
  const pad = 24;
  const w = Math.ceil(maxX - minX + pad * 2), h = Math.ceil(maxY - minY + pad * 2);
  const bg = scene.appState?.viewBackgroundColor ?? '#ffffff';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${minX - pad} ${minY - pad} ${w} ${h}"><rect x="${minX - pad}" y="${minY - pad}" width="${w}" height="${h}" fill="${esc(bg)}"/>${body.join('')}</svg>`;
  return { ok: true, svg: DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } }) };
}
