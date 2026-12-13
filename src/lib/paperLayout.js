import { LINE, baseline, fontKey, layoutItem } from './editLayout.js';

export const A4 = { width: 595.28, height: 841.89 };
const M = { left: 54, right: 54, top: 46, bottom: 50 };
const BODY = 11.5;
const FAMILY = 'serif';
const INK = '#111111';
const MUTED = '#4B4B4B';
const LETTERS = ['a', 'b', 'c', 'd', 'e', 'f'];

// Moves a row's ops down by dy.
function shift(ops, dy) {
  return ops.map((o) => (o.kind === 'line' ? { ...o, y1: o.y1 + dy, y2: o.y2 + dy } : { ...o, y: o.y + dy }));
}

// Splits styled runs into words that remember their style and whether a space comes before them.
function words(runs) {
  const out = [];
  let space = false;
  for (const run of runs) {
    for (const part of String(run.text ?? '').split(/(\n| +)/)) {
      if (part === '\n') out.push({ br: true });
      else if (/^ +$/.test(part)) space = true;
      else if (part !== '') {
        out.push({ text: part, bold: !!run.bold, italic: !!run.italic, space });
        space = false;
      }
    }
  }
  return out;
}

// Wraps styled runs into rows, one row per line, each with ops relative to its own top.
function richRows(runs, { x, w, size = BODY, align = 'left', color = INK }, measure) {
  const spaceW = measure(' ', fontKey(FAMILY, false, false), size);
  const lines = [];
  let line = [];
  let lw = 0;
  const flush = () => {
    lines.push({ parts: line, w: lw });
    line = [];
    lw = 0;
  };
  const pieces = [];
  for (const t of words(runs)) {
    const font = t.br ? null : fontKey(FAMILY, t.bold, t.italic);
    if (t.br || measure(t.text, font, size) <= w) {
      pieces.push(t);
      continue;
    }
    let chunk = '';
    let first = true;
    for (const ch of t.text) {
      if (chunk && measure(chunk + ch, font, size) > w) {
        pieces.push({ ...t, text: chunk, space: first ? t.space : false });
        first = false;
        chunk = ch;
      } else chunk += ch;
    }
    pieces.push({ ...t, text: chunk, space: first ? t.space : false });
  }
  for (const t of pieces) {
    if (t.br) {
      flush();
      continue;
    }
    const font = fontKey(FAMILY, t.bold, t.italic);
    const ww = measure(t.text, font, size);
    const gap = line.length && t.space ? spaceW : 0;
    if (line.length && lw + gap + ww > w) flush();
    const g = line.length && t.space ? spaceW : 0;
    line.push({ text: t.text, font, x: lw + g });
    lw += g + ww;
  }
  if (line.length || !lines.length) flush();
  return lines.map((l) => {
    const off = align === 'center' ? (w - l.w) / 2 : align === 'right' ? w - l.w : 0;
    return {
      h: size * LINE,
      ops: l.parts.map((p) => ({ kind: 'text', x: x + off + p.x, y: baseline(0, 0, size, FAMILY), size, font: p.font, text: p.text, color })),
    };
  });
}

// A fixed-height empty row.
const gap = (h) => ({ h, ops: [] });

// Rows for a question's stem, styled by question type.
function stemRows(q, x, w, measure) {
  const text = String(q.text ?? '');
  if (q.type === 'assertion_reason') {
    const m = text.match(/^Assertion \(A\):\s*([\s\S]*?)\s*Reason \(R\):\s*([\s\S]*)$/);
    if (m) {
      return [
        ...richRows([{ text: 'Assertion (A): ', bold: true }, { text: m[1] }], { x, w }, measure),
        ...richRows([{ text: 'Reason (R): ', bold: true }, { text: m[2] }], { x, w }, measure),
      ];
    }
  }
  if (q.type === 'passage') {
    const [lead = '', box = '', ...rest] = text.split('\n');
    const boxWords = box.replace(/^\[|\]$/g, '').split(' · ').join('     ');
    const inner = richRows([{ text: boxWords, italic: true }], { x: x + 10, w: w - 20, align: 'center' }, measure);
    const boxH = inner.reduce((s, r) => s + r.h, 0) + 8;
    let cy = 4;
    const boxOps = [{ kind: 'rect', x, y: 0, w, h: boxH, fill: '#ffffff' }];
    for (const r of inner) {
      boxOps.push(...shift(r.ops, cy));
      cy += r.h;
    }
    boxOps.push(
      { kind: 'line', x1: x, y1: 0, x2: x + w, y2: 0, width: 0.8, color: INK },
      { kind: 'line', x1: x, y1: boxH, x2: x + w, y2: boxH, width: 0.8, color: INK },
      { kind: 'line', x1: x, y1: 0, x2: x, y2: boxH, width: 0.8, color: INK },
      { kind: 'line', x1: x + w, y1: 0, x2: x + w, y2: boxH, width: 0.8, color: INK }
    );
    return [...richRows([{ text: lead }], { x, w }, measure), gap(4), { h: boxH, ops: boxOps }, gap(4), ...richRows([{ text: rest.join(' ') }], { x, w }, measure)];
  }
  if (q.type === 'true_false') return richRows([{ text: `State whether the statement is true or false: ${text}` }], { x, w }, measure);
  if (q.type === 'fill_blank') return richRows([{ text: `Fill in the blank: ${text}` }], { x, w }, measure);
  return richRows([{ text }], { x, w }, measure);
}

// Rows for lettered options, in two columns when every option is short.
function optionRows(options, x, w, measure) {
  if (!options || !options.length) return [];
  const font = fontKey(FAMILY, false, false);
  const half = (w - 16) / 2;
  const two = options.every((o, i) => measure(`(${LETTERS[i]})  ${o}`, font, BODY) <= half);
  const label = 20;
  const rows = [];
  if (two) {
    for (let i = 0; i < options.length; i += 2) {
      const ops = [];
      for (const j of [i, i + 1]) {
        if (j >= options.length) continue;
        const cx = x + (j % 2) * (half + 16);
        ops.push({ kind: 'text', x: cx, y: baseline(0, 0, BODY, FAMILY), size: BODY, font, text: `(${LETTERS[j]})`, color: INK });
        ops.push({ kind: 'text', x: cx + label, y: baseline(0, 0, BODY, FAMILY), size: BODY, font, text: String(options[j]), color: INK });
      }
      rows.push({ h: BODY * LINE, ops });
    }
    return rows;
  }
  options.forEach((o, i) => {
    const body = richRows([{ text: String(o) }], { x: x + label, w: w - label }, measure);
    body[0].ops.unshift({ kind: 'text', x, y: baseline(0, 0, BODY, FAMILY), size: BODY, font, text: `(${LETTERS[i]})`, color: INK });
    rows.push(...body);
  });
  return rows;
}

// Rows for one question body: stem then options.
function bodyRows(q, x, w, measure) {
  return [...stemRows(q, x, w, measure), ...optionRows(q.options, x, w, measure)];
}

// One numbered question with its marks and any OR alternative, kept together.
function questionBlock(pq, measure) {
  const numW = 24;
  const marksW = 30;
  const x = M.left + numW;
  const w = A4.width - M.left - M.right - numW - marksW - 6;
  const rows = bodyRows(pq.q, x, w, measure);
  const bold = fontKey(FAMILY, true, false);
  const marks = `[${pq.marks}]`;
  rows[0] = {
    ...rows[0],
    ops: [
      { kind: 'text', x: M.left, y: baseline(0, 0, BODY, FAMILY), size: BODY, font: bold, text: `${pq.n}.`, color: INK },
      ...rows[0].ops,
      { kind: 'text', x: A4.width - M.right - measure(marks, bold, BODY), y: baseline(0, 0, BODY, FAMILY), size: BODY, font: bold, text: marks, color: INK },
    ],
  };
  if (pq.alt) {
    rows.push(gap(3), ...richRows([{ text: 'OR', bold: true }], { x: M.left, w: A4.width - M.left - M.right, align: 'center' }, measure), gap(3), ...bodyRows(pq.alt, x, w, measure));
  }
  return { keep: true, rows: [gap(5), ...rows, gap(5)] };
}

// Human duration like "3 hours" or "1 hour 30 minutes".
function duration(minutes) {
  const h = Math.floor((minutes || 0) / 60);
  const m = (minutes || 0) % 60;
  return [h ? `${h} hour${h === 1 ? '' : 's'}` : '', m ? `${m} minutes` : ''].filter(Boolean).join(' ') || '—';
}

// The top of the paper: logo, school, title, class line, time and marks, and optional name lines.
function mastheadBlock(paper, extras, measure) {
  const w = A4.width - M.left - M.right;
  const header = {
    type: 'header',
    x: M.left,
    y: 0,
    w,
    font: FAMILY,
    logo: extras.logo || null,
    school: paper.school ? String(paper.school).toUpperCase() : '',
    exam: paper.title,
    detail: [paper.grade && `Class ${paper.grade}`, paper.subject].filter(Boolean).join(' · '),
    left: `Time allowed: ${duration(paper.minutes)}`,
    right: `Maximum marks: ${paper.marks}`,
  };
  const laid = layoutItem(header, measure);
  const rows = [{ h: laid.h, ops: laid.ops }];
  if (extras.nameLines) {
    const f = layoutItem({ type: 'fields', x: M.left, y: 0, w, font: FAMILY, size: 11, labels: extras.nameLabels?.length ? extras.nameLabels : ['Name', 'Roll No.', 'Section'] }, measure);
    rows.push(gap(8), { h: f.h, ops: f.ops });
  }
  rows.push(gap(10));
  return { keep: true, rows };
}

// The general instructions as a numbered list.
function instructionsBlock(list, measure) {
  if (!list || !list.length) return null;
  const w = A4.width - M.left - M.right;
  const rows = richRows([{ text: 'General instructions', bold: true }], { x: M.left, w }, measure);
  list.forEach((g, i) => {
    const body = richRows([{ text: String(g) }], { x: M.left + 20, w: w - 20 }, measure);
    body[0].ops.unshift({ kind: 'text', x: M.left + 4, y: baseline(0, 0, BODY, FAMILY), size: BODY, font: fontKey(FAMILY, false, false), text: `${i + 1}.`, color: INK });
    rows.push(...body);
  });
  rows.push(gap(6));
  return { keep: false, rows };
}

// A section heading with its instructions, kept with the section's first question.
function sectionHead(s, measure) {
  const w = A4.width - M.left - M.right;
  const rows = [gap(12), ...richRows([{ text: String(s.heading || '').replace(' · ', ': ').toUpperCase(), bold: true }], { x: M.left, w, align: 'center' }, measure)];
  if (s.instructions && s.instructions.length) {
    rows.push(...richRows([{ text: s.instructions.join(' '), italic: true }], { x: M.left, w, align: 'center', size: 10.5, color: MUTED }, measure).map((r) => ({ ...r, ops: r.ops.map((o) => ({ ...o, size: 10.5 })) })));
  }
  return rows;
}

// Lays a generated question paper out on A4 pages of ops.
export function layoutPaper(paper, extras = {}, measure) {
  const blocks = [mastheadBlock(paper, extras, measure), instructionsBlock(paper.generalInstructions, measure)].filter(Boolean);
  for (const s of paper.sections || []) {
    const qs = s.questions || [];
    const head = sectionHead(s, measure);
    if (!qs.length) {
      blocks.push({ keep: true, rows: head });
      continue;
    }
    qs.forEach((pq, i) => {
      const qb = questionBlock(pq, measure);
      blocks.push(i === 0 ? { keep: true, rows: [...head, ...qb.rows] } : qb);
    });
  }
  blocks.push({ keep: true, rows: [gap(16), ...richRows([{ text: '*  *  *' }], { x: M.left, w: A4.width - M.left - M.right, align: 'center' }, measure)] });

  const usable = A4.height - M.top - M.bottom;
  const pages = [[]];
  let y = M.top;
  const room = () => A4.height - M.bottom - y;
  const newPage = () => {
    pages.push([]);
    y = M.top;
  };
  for (const b of blocks) {
    const h = b.rows.reduce((s, r) => s + r.h, 0);
    if (b.keep && h > room() && h <= usable && y > M.top) newPage();
    for (const r of b.rows) {
      if (r.h > room() && y > M.top) newPage();
      pages[pages.length - 1].push(...shift(r.ops, y));
      y += r.h;
    }
  }
  const total = pages.length;
  return pages.map((ops, i) => {
    const label = `Page ${i + 1} of ${total}`;
    const font = fontKey(FAMILY, false, false);
    return [...ops, { kind: 'text', x: (A4.width - measure(label, font, 9)) / 2, y: A4.height - 24, size: 9, font, text: label, color: MUTED }];
  });
}
