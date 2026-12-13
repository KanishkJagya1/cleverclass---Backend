import { Router } from 'express';
import prisma from '../lib/prisma.js';
import { asyncHandler, ApiError } from '../middleware/error.js';
import { requireAuth, requireCustomer } from '../middleware/auth.js';
import { getFile, saveFile } from '../lib/storage.js';
import { pageSizes, renderPagePng } from '../lib/pdfRender.js';
import { renderOverlay, renderPages, measure } from '../lib/pdfEdit.js';
import { layoutPaper, A4 } from '../lib/paperLayout.js';
import { logger } from '../lib/logger.js';

const router = Router();
router.use(requireAuth, requireCustomer);

const PAID = ['PAID', 'BYPASSED'];
const MAX_ITEMS = 300;
const MAX_IMAGE = 700_000;

// True when the user bought the paper.
async function ownsPaper(userId, paperId) {
  const hit = await prisma.order.findFirst({
    where: { userId, paymentStatus: { in: PAID }, items: { some: { paperId, kind: 'PAPER' } } },
    select: { id: true },
  });
  return Boolean(hit);
}

// The caller's own draft, or a 404.
async function loadDraft(req) {
  const draft = await prisma.draft.findFirst({ where: { id: req.params.id, userId: req.user.id } });
  if (!draft) throw new ApiError(404, 'Draft not found');
  return draft;
}

// The original PDF bytes behind an overlay draft, re-checking the caller may still use them.
async function sourceBytes(req, draft) {
  if (draft.kind === 'PAPER') {
    const paper = await prisma.paper.findUnique({ where: { id: draft.paperId } });
    if (!paper || !paper.fileKey) throw new ApiError(404, 'The paper behind this draft is gone');
    if (req.user.role !== 'ADMIN' && !(await ownsPaper(req.user.id, paper.id))) throw new ApiError(403, 'You have not purchased this paper');
    return { buffer: (await getFile({ provider: paper.storageProvider, key: paper.fileKey })).buffer, paper };
  }
  if (draft.kind === 'DOCUMENT') {
    const doc = await prisma.document.findFirst({ where: { id: draft.documentId, userId: req.user.id } });
    if (!doc) throw new ApiError(404, 'The PDF behind this draft is gone');
    return { buffer: (await getFile({ provider: doc.storageProvider, key: doc.fileKey })).buffer, doc };
  }
  throw new ApiError(400, 'This draft has no source PDF');
}

const num = (v, lo, hi, d = 0) => (Number.isFinite(+v) ? Math.min(hi, Math.max(lo, +v)) : d);
const str = (v, max = 2000) => String(v ?? '').slice(0, max);
const img = (v) => (typeof v === 'string' && /^data:image\/(png|jpe?g);base64,/i.test(v) && v.length <= MAX_IMAGE ? v : null);

// Keeps only known fields on an overlay item, with sane ranges.
function cleanItem(it, pageCount) {
  const base = { id: str(it.id, 40), type: it.type, page: num(it.page, 0, pageCount - 1), x: num(it.x, -2000, 5000), y: num(it.y, -2000, 5000), w: num(it.w, 4, 5000, 100), h: num(it.h, 0, 5000) };
  const font = it.font === 'sans' ? 'sans' : 'serif';
  if (it.type === 'text') {
    return { ...base, text: str(it.text, 5000), size: num(it.size, 5, 72, 12), font, bold: !!it.bold, align: ['left', 'center', 'right'].includes(it.align) ? it.align : 'left', color: /^#[0-9a-f]{6}$/i.test(it.color) ? it.color : '#111111', cover: !!it.cover };
  }
  if (it.type === 'image') return img(it.src) ? { ...base, src: img(it.src) } : null;
  if (it.type === 'fields') return { ...base, font, size: num(it.size, 7, 24, 11), labels: (Array.isArray(it.labels) ? it.labels : []).slice(0, 6).map((l) => str(l, 40)) };
  if (it.type === 'header') {
    return { ...base, font, school: str(it.school, 200), exam: str(it.exam, 200), detail: str(it.detail, 200), left: str(it.left, 80), right: str(it.right, 80), logo: img(it.logo) };
  }
  return null;
}

// Validates overlay data against the source page count.
function cleanOverlay(data, pageCount) {
  const pages = (Array.isArray(data?.pages) ? data.pages : [])
    .filter((p) => Number.isInteger(p?.src) && p.src >= 0 && p.src < pageCount)
    .map((p) => ({ src: p.src, w: num(p.w, 1, 5000, 595), h: num(p.h, 1, 5000, 842) }));
  const items = (Array.isArray(data?.items) ? data.items : []).slice(0, MAX_ITEMS).map((it) => cleanItem(it, pageCount)).filter(Boolean);
  return { v: 1, pageCount, pages, items };
}

const QTYPES = ['mcq', 'assertion_reason', 'fill_blank', 'true_false', 'very_short', 'short', 'long', 'case_based', 'passage', 'numerical'];
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const strList = (v, max, len = 2000) => (Array.isArray(v) ? v : []).filter((x) => typeof x === 'string' || typeof x === 'number').slice(0, max).map((x) => str(x, len));

// One question's content with well-formed text and options.
function cleanCandidate(c, type) {
  const out = { ...c, id: str(c.id, 60) || `c-${Math.random().toString(36).slice(2, 10)}`, type, text: str(c.text, 5000), chapterId: str(c.chapterId, 100) };
  if (Array.isArray(c.options)) {
    out.options = strList(c.options, 6, 1000);
    out.answerIndex = num(c.answerIndex, 0, Math.max(0, out.options.length - 1), 0);
  } else delete out.options;
  if (c.answer !== undefined) out.answer = str(c.answer, 2000);
  return out;
}

// A numbered question with its content and optional OR alternative.
function cleanQuestion(pq) {
  if (!obj(pq) || !obj(pq.q)) return null;
  const type = QTYPES.includes(pq.type) ? pq.type : QTYPES.includes(pq.q.type) ? pq.q.type : 'short';
  const out = { ...pq, n: num(pq.n, 0, 10000), slot: str(pq.slot, 60) || `custom-${Math.random().toString(36).slice(2, 10)}`, type, marks: num(pq.marks, 0, 100, 1), chapterId: str(pq.chapterId, 100), chapter: str(pq.chapter, 200), bookTitle: str(pq.bookTitle, 200), q: cleanCandidate(pq.q, type) };
  if (obj(pq.alt)) out.alt = cleanCandidate(pq.alt, type);
  else delete out.alt;
  return out;
}

// Validates a generated paper draft into a shape the editor and layout can trust.
function cleanGenerated(data) {
  const paper = obj(data?.paper);
  if (!paper || !Array.isArray(paper.sections)) throw new ApiError(400, 'A generated paper is required');
  const sections = paper.sections.filter(obj).slice(0, 30).map((sec, i) => {
    const questions = (Array.isArray(sec.questions) ? sec.questions : []).slice(0, 300).map(cleanQuestion).filter(Boolean);
    return { ...sec, id: str(sec.id, 60) || `s-${i}`, heading: str(sec.heading, 200), instructions: strList(sec.instructions, 10), marks: questions.reduce((t, q) => t + q.marks, 0), questions };
  });
  const clean = {
    ...paper,
    title: str(paper.title, 200) || 'Question paper',
    school: str(paper.school, 200),
    subject: str(paper.subject, 100),
    grade: str(paper.grade, 40),
    minutes: num(paper.minutes, 0, 600, 180),
    generalInstructions: strList(paper.generalInstructions, 30),
    sections,
    marks: sections.reduce((t, sec) => t + sec.marks, 0),
  };
  const extras = obj(data.extras) || {};
  return {
    v: 1,
    paper: clean,
    extras: { logo: img(extras.logo), nameLines: extras.nameLines !== false, nameLabels: strList(extras.nameLabels, 6, 40) },
  };
}

// The list fields of a draft.
const summary = (d) => ({ id: d.id, kind: d.kind, title: d.title, pages: d.pages, paperId: d.paperId, documentId: d.documentId, createdAt: d.createdAt, updatedAt: d.updatedAt });

// GET /api/drafts -> the caller's drafts, newest first.
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const drafts = await prisma.draft.findMany({ where: { userId: req.user.id }, orderBy: { updatedAt: 'desc' }, take: 200 });
    res.json({ data: drafts.map(summary) });
  })
);

// POST /api/drafts -> start a draft from a bought paper, an uploaded PDF or a generated paper.
router.post(
  '/',
  asyncHandler(async (req, res) => {
    const { kind, paperId, documentId } = req.body || {};
    const userId = req.user.id;
    if (kind === 'PAPER' || kind === 'DOCUMENT') {
      const ref = kind === 'PAPER' ? paperId : documentId;
      if (typeof ref !== 'string' || !ref) throw new ApiError(404, kind === 'PAPER' ? 'Paper not found' : 'PDF not found');
      const where = kind === 'PAPER' ? { userId, kind, paperId } : { userId, kind, documentId };
      if (req.body.fresh !== true) {
        const existing = await prisma.draft.findFirst({ where, orderBy: { updatedAt: 'desc' } });
        if (existing) return res.json({ draft: summary(existing), reused: true });
      }
      let buffer;
      let title;
      if (kind === 'PAPER') {
        const paper = await prisma.paper.findUnique({ where: { id: String(paperId || '') } });
        if (!paper || !paper.fileKey) throw new ApiError(404, 'Paper not found');
        if (req.user.role !== 'ADMIN' && !(await ownsPaper(userId, paper.id))) throw new ApiError(403, 'Buy this paper to edit and print it');
        buffer = (await getFile({ provider: paper.storageProvider, key: paper.fileKey })).buffer;
        title = paper.title;
      } else {
        const doc = await prisma.document.findFirst({ where: { id: String(documentId || ''), userId } });
        if (!doc) throw new ApiError(404, 'PDF not found');
        if (doc.sourcePaperId) throw new ApiError(400, 'This file is already an edited paper. Open it from My edited papers.');
        buffer = (await getFile({ provider: doc.storageProvider, key: doc.fileKey })).buffer;
        title = doc.fileName.replace(/\.pdf$/i, '');
      }
      let sizes;
      try {
        sizes = await pageSizes(buffer);
      } catch {
        throw new ApiError(422, 'This PDF could not be opened for editing');
      }
      const data = { v: 1, pageCount: sizes.length, pages: sizes.map((s, i) => ({ src: i, ...s })), items: [] };
      const draft = await prisma.draft.create({ data: { userId, kind, paperId: kind === 'PAPER' ? paperId : null, documentId: kind === 'DOCUMENT' ? documentId : null, title, data, pages: sizes.length } });
      logger.event('draft.create', { userId, draftId: draft.id, kind });
      return res.status(201).json({ draft: summary(draft) });
    }
    if (kind === 'GENERATED') {
      const data = cleanGenerated(req.body);
      const draft = await prisma.draft.create({ data: { userId, kind, title: str(data.paper.title || 'Question paper', 200), data } });
      logger.event('draft.create', { userId, draftId: draft.id, kind });
      return res.status(201).json({ draft: summary(draft) });
    }
    throw new ApiError(400, 'kind must be PAPER, DOCUMENT or GENERATED');
  })
);

// GET /api/drafts/:id -> one draft with its data.
router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const draft = await loadDraft(req);
    res.json({ draft: { ...summary(draft), data: draft.kind === 'GENERATED' ? cleanGenerated(draft.data) : draft.data } });
  })
);

// PUT /api/drafts/:id -> save title and data.
router.put(
  '/:id',
  asyncHandler(async (req, res) => {
    const draft = await loadDraft(req);
    const patch = {};
    if (req.body.title !== undefined) patch.title = str(req.body.title, 200) || draft.title;
    if (req.body.data !== undefined) {
      if (draft.kind === 'GENERATED') patch.data = cleanGenerated(req.body.data);
      else {
        patch.data = cleanOverlay(req.body.data, draft.data.pageCount);
        if (!patch.data.pages.length) throw new ApiError(400, 'Keep at least one page');
        patch.pages = patch.data.pages.length;
      }
    }
    const saved = await prisma.draft.update({ where: { id: draft.id }, data: patch });
    res.json({ draft: summary(saved) });
  })
);

// DELETE /api/drafts/:id -> remove a draft.
router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const draft = await loadDraft(req);
    await prisma.draft.delete({ where: { id: draft.id } });
    res.json({ ok: true });
  })
);

// GET /api/drafts/:id/page/:n -> source page n as an image; bought papers stay watermarked on screen.
router.get(
  '/:id/page/:n',
  asyncHandler(async (req, res) => {
    const draft = await loadDraft(req);
    const { buffer } = await sourceBytes(req, draft);
    const n = Math.max(1, parseInt(req.params.n, 10) || 1);
    const scale = req.query.s === 'thumb' ? 0.4 : 1.5;
    const watermark = draft.kind === 'PAPER' ? `CleverClass · ${req.user.email} · ${new Date().toISOString().slice(0, 10)}` : null;
    const { png } = await renderPagePng(buffer, n, { scale, watermark, watermarkAlpha: 0.06 });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, max-age=600');
    res.send(png);
  })
);

// Builds the printable PDF bytes for a draft.
async function build(req, draft) {
  if (draft.kind === 'GENERATED') {
    const { paper, extras } = cleanGenerated(draft.data);
    return renderPages(layoutPaper(paper, extras, measure), { ...A4, title: draft.title });
  }
  const { buffer } = await sourceBytes(req, draft);
  return renderOverlay(buffer, { ...draft.data, title: draft.title }, { footer: draft.kind === 'PAPER' });
}

// Builds the PDF, turning unexpected failures into a clear 422.
async function safeBuild(req, draft) {
  try {
    return await build(req, draft);
  } catch (e) {
    if (e instanceof ApiError) throw e;
    logger.error('draft.render failed', { draftId: draft.id, err: e.message });
    throw new ApiError(422, 'We could not build the PDF for this draft');
  }
}

// GET /api/drafts/:id/preview.pdf -> the exact PDF a store would print, for drafts the user may see in full.
router.get(
  '/:id/preview.pdf',
  asyncHandler(async (req, res) => {
    const draft = await loadDraft(req);
    if (draft.kind === 'PAPER') throw new ApiError(403, 'Edited papers are previewed in the editor');
    const { bytes } = await safeBuild(req, draft);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(Buffer.from(bytes));
  })
);

// POST /api/drafts/:id/render -> saves the printable PDF as a document ready for a print order.
router.post(
  '/:id/render',
  asyncHandler(async (req, res) => {
    const draft = await loadDraft(req);
    const out = await safeBuild(req, draft);
    const buffer = Buffer.from(out.bytes);
    const safe = draft.title.replace(/[^\w\s.-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'paper';
    const saved = await saveFile({ buffer, originalName: `${safe} (edited).pdf`, mimetype: 'application/pdf', folder: `documents/${req.user.id}` });
    const doc = await prisma.document.create({
      data: { userId: req.user.id, storageProvider: saved.provider, fileKey: saved.key, fileName: `${safe} (edited).pdf`, fileSize: saved.size, pages: out.pages, sourcePaperId: draft.kind === 'PAPER' ? draft.paperId : null },
    });
    await prisma.draft.update({ where: { id: draft.id }, data: { outputId: doc.id } });
    logger.event('draft.render', { userId: req.user.id, draftId: draft.id, pages: out.pages });
    res.status(201).json({ document: { id: doc.id, fileName: doc.fileName, pages: doc.pages, fileSize: doc.fileSize } });
  })
);

export default router;
