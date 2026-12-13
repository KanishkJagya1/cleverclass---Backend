import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PDFDocument, rgb, degrees } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { layoutItem, footerOps } from './editLayout.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FONT_DIR = path.join(__dirname, '../../assets/fonts');
const FONT_FILES = {
  serif: 'LiberationSerif-Regular.ttf',
  'serif-bold': 'LiberationSerif-Bold.ttf',
  'serif-italic': 'LiberationSerif-Italic.ttf',
  'serif-bold-italic': 'LiberationSerif-BoldItalic.ttf',
  sans: 'LiberationSans-Regular.ttf',
  'sans-bold': 'LiberationSans-Bold.ttf',
  symbols: 'DejaVuSans-Symbols.ttf',
};

let _bytes = null;
let _kit = null;

// Font files and their fontkit readers, loaded once.
function fontData() {
  if (!_bytes) {
    _bytes = {};
    _kit = {};
    for (const [key, file] of Object.entries(FONT_FILES)) {
      _bytes[key] = fs.readFileSync(path.join(FONT_DIR, file));
      _kit[key] = fontkit.create(_bytes[key]);
    }
  }
  return { bytes: _bytes, kit: _kit };
}

// Replaces characters neither the font nor the symbol fallback can draw, so a stray character never breaks a print.
export function printable(text, key = 'serif') {
  const { kit } = fontData();
  const f = kit[key] || kit.serif;
  let out = '';
  for (const ch of String(text ?? '')) {
    const cp = ch.codePointAt(0);
    if (ch === '\t') out += ' ';
    else if (f.hasGlyphForCodePoint(cp) || kit.symbols.hasGlyphForCodePoint(cp)) out += ch;
    else if (ch === '₹') out += 'Rs.';
    else if (/\s/.test(ch)) out += ' ';
    else out += '?';
  }
  return out;
}

// Splits printable text into runs drawn with the main font or the symbol fallback.
function runs(text, key) {
  const { kit } = fontData();
  const f = kit[key] || kit.serif;
  const out = [];
  for (const ch of printable(text, key)) {
    const k = f.hasGlyphForCodePoint(ch.codePointAt(0)) ? key : 'symbols';
    if (out.length && out[out.length - 1].key === k) out[out.length - 1].text += ch;
    else out.push({ key: k, text: ch });
  }
  return out;
}

// Advance width of a run in points.
function runWidth(run, size) {
  const { kit } = fontData();
  const f = kit[run.key] || kit.serif;
  let w = 0;
  for (const ch of run.text) w += f.glyphForCodePoint(ch.codePointAt(0)).advanceWidth;
  return (w / f.unitsPerEm) * size;
}

// Text width in points, measured the same way the browser editor measures it.
export function measure(text, key, size) {
  return runs(text, key).reduce((w, r) => w + runWidth(r, size), 0);
}

// A colour from a #rrggbb string.
function color(hex = '#111111') {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  const n = m ? parseInt(m[1], 16) : 0x111111;
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

// Embeds the fonts a document needs, once each.
function fontCache(doc) {
  const { bytes } = fontData();
  const cache = {};
  return async (key) => {
    const k = FONT_FILES[key] ? key : 'serif';
    if (!cache[k]) cache[k] = await doc.embedFont(bytes[k], { subset: k !== 'symbols' });
    return cache[k];
  };
}

// Embeds a data-URL image once per document.
function imageCache(doc) {
  const cache = new Map();
  return async (src) => {
    if (cache.has(src)) return cache.get(src);
    const m = /^data:image\/(png|jpe?g);base64,(.+)$/i.exec(src || '');
    let img = null;
    if (m) {
      const buf = Buffer.from(m[2], 'base64');
      img = m[1].toLowerCase() === 'png' ? await doc.embedPng(buf) : await doc.embedJpg(buf);
    }
    cache.set(src, img);
    return img;
  };
}

// Draws layout ops onto a page whose origin is its top-left corner.
export async function drawOps(page, ops, fonts, images) {
  const H = page.getHeight();
  for (const op of ops) {
    if (op.kind === 'rect') {
      page.drawRectangle({ x: op.x, y: H - op.y - op.h, width: op.w, height: op.h, color: color(op.fill) });
    } else if (op.kind === 'line') {
      page.drawLine({ start: { x: op.x1, y: H - op.y1 }, end: { x: op.x2, y: H - op.y2 }, thickness: op.width, color: color(op.color) });
    } else if (op.kind === 'text') {
      if (printable(op.text, op.font).trim() === '') continue;
      let x = op.x;
      for (const run of runs(op.text, op.font)) {
        page.drawText(run.text, { x, y: H - op.y, size: op.size, font: await fonts(run.key), color: color(op.color) });
        x += runWidth(run, op.size);
      }
    } else if (op.kind === 'image') {
      const img = await images(op.src);
      if (!img) continue;
      let { x, y, w, h } = op;
      if (op.contain) {
        const r = Math.min(w / img.width, h / img.height);
        const iw = img.width * r;
        const ih = img.height * r;
        x += (w - iw) / 2;
        y += (h - ih) / 2;
        w = iw;
        h = ih;
      }
      page.drawImage(img, { x, y: H - y - h, width: w, height: h });
    }
  }
}

// Copies one source page onto a new page at its on-screen size, rotation and crop applied.
async function placeSourcePage(out, srcPage) {
  const crop = srcPage.getCropBox();
  const rot = (((srcPage.getRotation().angle || 0) % 360) + 360) % 360;
  const emb = await out.embedPage(srcPage, { left: crop.x, bottom: crop.y, right: crop.x + crop.width, top: crop.y + crop.height });
  const sideways = rot === 90 || rot === 270;
  const W = sideways ? crop.height : crop.width;
  const H = sideways ? crop.width : crop.height;
  const page = out.addPage([W, H]);
  const at = { 0: [0, 0], 90: [0, H], 180: [W, H], 270: [W, 0] }[rot] || [0, 0];
  page.drawPage(emb, { x: at[0], y: at[1], width: crop.width, height: crop.height, rotate: degrees(-rot) });
  return page;
}

// Builds the printable PDF for an overlay draft: chosen pages in order, edits on top, and the footer when asked.
export async function renderOverlay(sourceBytes, data, { footer = false } = {}) {
  const src = await PDFDocument.load(sourceBytes, { ignoreEncryption: true });
  const out = await PDFDocument.create();
  out.registerFontkit(fontkit);
  const fonts = fontCache(out);
  const images = imageCache(out);
  const total = src.getPageCount();
  const order = (data.pages || []).map((p) => p.src).filter((i) => Number.isInteger(i) && i >= 0 && i < total);
  if (!order.length) throw new Error('No pages left to print');
  for (const i of order) {
    const page = await placeSourcePage(out, src.getPage(i));
    const ops = (data.items || []).filter((it) => it.page === i).flatMap((it) => layoutItem(it, measure).ops);
    await drawOps(page, ops, fonts, images);
    if (footer) await drawOps(page, footerOps(page.getWidth(), page.getHeight(), measure), fonts, images);
  }
  out.setTitle(data.title || 'CleverClass print');
  out.setProducer('CleverClass');
  return { bytes: await out.save(), pages: order.length };
}

// Writes laid-out pages of ops to a new PDF.
export async function renderPages(pages, { width, height, title }) {
  const out = await PDFDocument.create();
  out.registerFontkit(fontkit);
  const fonts = fontCache(out);
  const images = imageCache(out);
  for (const ops of pages) {
    const page = out.addPage([width, height]);
    await drawOps(page, ops, fonts, images);
  }
  out.setTitle(title || 'Question paper');
  out.setProducer('CleverClass');
  return { bytes: await out.save(), pages: pages.length };
}
