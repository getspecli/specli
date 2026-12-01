// Structure of a Markdown document for the outline, the word count and folding.

export interface Heading { line: number; level: number; title: string; words: number } // words: whole section, subsections included

const FRONT_RE = /^﻿?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;
const HEADING_RE = /^(#{1,6})[ \t]+(\S.*?)[ \t#]*$/;
const FENCE_RE = /^[ \t]*(```|~~~)/;

export const WORDS_PER_MINUTE = 200;

export function analyze(text: string): { words: number; headings: Heading[] } {
  const fm = FRONT_RE.exec(text);
  const offset = fm ? (fm[0].match(/\n/g) ?? []).length : 0;
  const lines = (fm ? text.slice(fm[0].length) : text).split('\n');
  const heads: Heading[] = [];
  const own: number[] = []; // words directly under each heading
  let total = 0;
  let inFence = false;
  const count = (s: string) => { const t = s.trim(); return t ? t.split(/\s+/).length : 0; };
  lines.forEach((ln, i) => {
    if (FENCE_RE.test(ln)) { inFence = !inFence; return; }
    if (inFence) return;
    const m = HEADING_RE.exec(ln);
    let w: number;
    if (m) {
      heads.push({ line: offset + i + 1, level: m[1].length, title: m[2], words: 0 });
      own.push(0);
      w = count(m[2]);
    } else w = count(ln);
    total += w;
    if (own.length) own[own.length - 1] += w;
  });
  heads.forEach((h, i) => {
    let sum = own[i];
    for (let j = i + 1; j < heads.length && heads[j].level > h.level; j++) sum += own[j];
    h.words = sum;
  });
  return { words: total, headings: heads };
}

export const readMinutes = (words: number) => Math.max(1, Math.round(words / WORDS_PER_MINUTE));
