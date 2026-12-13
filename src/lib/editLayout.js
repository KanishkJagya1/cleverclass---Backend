// Lays out editor items as plain drawing ops. The frontend's lib/editor/layout.ts mirrors this file.

export const LINE = 1.25;
export const METRICS = {
  serif: { asc: 1825 / 2048, desc: 443 / 2048 },
  sans: { asc: 1854 / 2048, desc: 434 / 2048 },
};
export const FOOTER_TEXT = 'Question paper by CleverClass';
export const FOOTER_H = 14;

// The font key for a family with bold and italic.
export function fontKey(family, bold, italic) {
  if (family === 'sans') return bold ? 'sans-bold' : 'sans';
  return `serif${bold ? '-bold' : ''}${italic ? '-italic' : ''}`;
}

// Breaks text into lines no wider than width, the way the browser wraps pre-wrap text.
export function wrap(text, width, measure) {
  const out = [];
  for (const para of String(text ?? '').split('\n')) {
    const words = para.split(' ');
    let line = '';
    for (const word of words) {
      const next = line === '' ? word : `${line} ${word}`;
      if (measure(next) <= width || next === '') {
        line = next;
        continue;
      }
      if (line !== '') out.push(line);
      if (measure(word) <= width) {
        line = word;
        continue;
      }
      let chunk = '';
      for (const ch of word) {
        if (chunk && measure(chunk + ch) > width) {
          out.push(chunk);
          chunk = ch;
        } else chunk += ch;
      }
      line = chunk;
    }
    out.push(line);
  }
  return out;
}

// Baseline of line i in a block whose first line starts at top.
export function baseline(top, i, size, family) {
  const m = METRICS[family] || METRICS.serif;
  const lh = size * LINE;
  return top + i * lh + (lh - (m.asc + m.desc) * size) / 2 + m.asc * size;
}

// Lays out wrapped, aligned lines in a box and returns the ops and the height used.
export function textBlock({ text, x, y, w, size, family, bold = false, italic = false, align = 'left', color = '#111111' }, measure) {
  const font = fontKey(family, bold, italic);
  const lines = wrap(text, w, (s) => measure(s, font, size));
  const ops = lines.map((line, i) => {
    const lw = measure(line, font, size);
    const lx = align === 'center' ? x + (w - lw) / 2 : align === 'right' ? x + w - lw : x;
    return { kind: 'text', x: lx, y: baseline(y, i, size, family), size, font, text: line, color };
  });
  return { ops, h: lines.length * size * LINE };
}

const PAD = 2;

// Ops for one item, with the height it occupies.
export function layoutItem(item, measure) {
  const family = item.font === 'sans' ? 'sans' : 'serif';
  if (item.type === 'text') {
    const block = textBlock({ text: item.text, x: item.x + PAD, y: item.y + PAD, w: Math.max(4, item.w - PAD * 2), size: item.size, family, bold: item.bold, align: item.align, color: item.color }, measure);
    const auto = block.h + PAD * 2;
    const h = item.cover ? Math.max(item.h || 0, 4) : auto;
    const ops = item.cover ? [{ kind: 'rect', x: item.x, y: item.y, w: item.w, h, fill: '#ffffff' }, ...block.ops] : block.ops;
    return { ops, h, auto };
  }
  if (item.type === 'image') {
    return { ops: [{ kind: 'image', x: item.x, y: item.y, w: item.w, h: item.h, src: item.src }], h: item.h };
  }
  if (item.type === 'fields') {
    const labels = (item.labels || []).filter((l) => l.trim() !== '');
    const size = item.size || 11;
    const seg = item.w / Math.max(1, labels.length);
    const font = fontKey(family, false, false);
    const base = baseline(item.y, 0, size, family) + size * 0.3;
    const ops = [];
    labels.forEach((label, i) => {
      const lx = item.x + seg * i;
      const text = `${label}:`;
      const lw = measure(text, font, size);
      ops.push({ kind: 'text', x: lx, y: base, size, font, text, color: '#111111' });
      const end = lx + seg - (i === labels.length - 1 ? 0 : 14);
      if (end - (lx + lw + 4) > 8) ops.push({ kind: 'line', x1: lx + lw + 4, y1: base + 2, x2: end, y2: base + 2, width: 0.7, color: '#111111' });
    });
    const h = size * LINE + size * 0.6;
    return { ops: [{ kind: 'rect', x: item.x, y: item.y, w: item.w, h, fill: '#ffffff' }, ...ops], h };
  }
  if (item.type === 'header') {
    const logo = item.logo ? 48 : 0;
    const inset = logo ? logo + 10 : 0;
    const tw = Math.max(20, item.w - inset * 2);
    const pad = 6;
    let cy = item.y + pad;
    const ops = [];
    const rows = [
      { text: item.school, size: 15, bold: true },
      { text: item.exam, size: 12.5, bold: true },
      { text: item.detail, size: 11, bold: false },
    ].filter((r) => r.text && r.text.trim() !== '');
    for (const r of rows) {
      const b = textBlock({ text: r.text, x: item.x + inset, y: cy, w: tw, size: r.size, family, bold: r.bold, align: 'center' }, measure);
      ops.push(...b.ops);
      cy += b.h;
    }
    cy = Math.max(cy, item.y + pad + logo);
    if (logo) ops.push({ kind: 'image', x: item.x, y: item.y + pad, w: logo, h: logo, src: item.logo, contain: true });
    cy += 6;
    ops.push({ kind: 'line', x1: item.x, y1: cy, x2: item.x + item.w, y2: cy, width: 1, color: '#111111' });
    const hasMeta = (item.left && item.left.trim()) || (item.right && item.right.trim());
    if (hasMeta) {
      cy += 4;
      const size = 10.5;
      if (item.left) ops.push(...textBlock({ text: item.left, x: item.x, y: cy, w: item.w / 2, size, family, bold: true, align: 'left' }, measure).ops);
      if (item.right) ops.push(...textBlock({ text: item.right, x: item.x + item.w / 2, y: cy, w: item.w / 2, size, family, bold: true, align: 'right' }, measure).ops);
      cy += size * LINE + 3;
      ops.push({ kind: 'line', x1: item.x, y1: cy, x2: item.x + item.w, y2: cy, width: 1, color: '#111111' });
    }
    const h = cy + 5 - item.y;
    return { ops: [{ kind: 'rect', x: item.x, y: item.y, w: item.w, h, fill: '#ffffff' }, ...ops], h };
  }
  return { ops: [], h: 0 };
}

// The locked footer band on pages from a bought paper.
export function footerOps(pageW, pageH, measure) {
  const size = 7;
  const font = 'sans';
  const tw = measure(FOOTER_TEXT, font, size);
  return [
    { kind: 'rect', x: 0, y: pageH - FOOTER_H, w: pageW, h: FOOTER_H, fill: '#ffffff' },
    { kind: 'text', x: (pageW - tw) / 2, y: pageH - 4.5, size, font, text: FOOTER_TEXT, color: '#6B6B6B' },
  ];
}
