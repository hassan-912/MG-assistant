/* Browser document reader — everything runs on the user's computer (nothing is uploaded).
 * PDF text via pdf.js, scans and photos via Tesseract OCR (Web Workers), Word via the built-in unzip.
 * Also records where each word sits on the page (layout) so findings can show a picture of the field. */
(function (V) {
  'use strict';
  const RD = (V.reader = {});
  const BASE = (document.currentScript && document.currentScript.src ? new URL('../', document.currentScript.src).href : location.origin + '/');
  const VENDOR = BASE + 'vendor/';
  const MAX_PAGES = 80; // text-layer pages are cheap: long bank statements run to 60+ pages
  const MAX_OCR_PAGES = 12; // scanned pages are slow: OCR at most this many per document
  const OCR_SCALE = 2.5;
  const OCR_TARGET_PX = 2000; // small pages (phone photos placed on a 4×6" page) are scaled up to about this width
  const ocrScale = (page) => Math.min(10, Math.max(OCR_SCALE, OCR_TARGET_PX / Math.max(1, page.view[2] - page.view[0])));
  const MIN_IMAGE_PX = 1400; // photos narrower than this are enlarged before OCR
  const VIEW_SCALE = 2;
  const MRZ_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789<';

  /* ---------------- libraries (self-hosted, loaded on first use) ---------------- */
  let pdfP = null;
  function pdfjs() {
    if (!pdfP) {
      pdfP = import(VENDOR + 'pdfjs/pdf.min.mjs').then((m) => {
        m.GlobalWorkerOptions.workerSrc = VENDOR + 'pdfjs/pdf.worker.min.mjs';
        return m;
      });
      pdfP.catch(() => (pdfP = null));
    }
    return pdfP;
  }
  const pdfOpts = (data) => ({ data, verbosity: 0, standardFontDataUrl: VENDOR + 'pdfjs/standard_fonts/', cMapUrl: VENDOR + 'pdfjs/cmaps/', cMapPacked: true });
  let tessP = null;
  function tesseract() {
    if (!tessP) {
      tessP = new Promise((res, rej) => {
        if (window.Tesseract) return res(window.Tesseract);
        const s = document.createElement('script');
        s.src = VENDOR + 'tesseract/tesseract.min.js';
        s.onload = () => res(window.Tesseract);
        s.onerror = () => {
          tessP = null;
          rej(new Error('The OCR engine could not be loaded.'));
        };
        document.head.appendChild(s);
      });
    }
    return tessP;
  }

  /* ---------------- OCR worker pool ---------------- */
  const POOL = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 4) - 1));
  const pool = [];
  const queue = [];
  function acquire() {
    const free = pool.find((w) => !w.busy);
    if (free) {
      free.busy = true;
      return Promise.resolve(free);
    }
    if (pool.length < POOL) {
      const slot = {
        busy: true,
        p: tesseract().then((T) => T.createWorker('eng', 1, {
          workerPath: VENDOR + 'tesseract/worker.min.js', corePath: VENDOR + 'tesseract-core/', langPath: VENDOR + 'tessdata', gzip: true,
          workerBlobURL: false, logger: () => {},
        })),
      };
      pool.push(slot);
      slot.p.catch(() => pool.splice(pool.indexOf(slot), 1));
      return Promise.resolve(slot);
    }
    return new Promise((res) => queue.push(res));
  }
  function release(slot) {
    const next = queue.shift();
    if (next) next(slot);
    else slot.busy = false;
  }
  async function ocr(image, opts) {
    opts = opts || {};
    const slot = await acquire();
    try {
      const w = await slot.p;
      await w.setParameters({ tessedit_pageseg_mode: opts.psm || '3', tessedit_char_whitelist: opts.whitelist || '', preserve_interword_spaces: '1' });
      const r = await w.recognize(image, {}, { text: true, blocks: !opts.noWords });
      const words = [];
      (r.data.blocks || []).forEach((b) => (b.paragraphs || []).forEach((p) => (p.lines || []).forEach((l) => (l.words || []).forEach((wd) => {
        if (wd.text && wd.text.trim()) words.push({ t: wd.text, x0: wd.bbox.x0, y0: wd.bbox.y0, x1: wd.bbox.x1, y1: wd.bbox.y1 });
      }))));
      return { text: r.data.text || '', confidence: r.data.confidence || 0, words };
    } finally {
      release(slot);
    }
  }

  /* ---------------- helpers ---------------- */
  const sortWords = (w) => w.sort((a, b) => (Math.abs(a.y0 - b.y0) < (a.y1 - a.y0) * 0.5 ? a.x0 - b.x0 : a.y0 - b.y0));
  function canvas(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.ceil(w);
    c.height = Math.ceil(h);
    return c;
  }
  const toBlob = (c, type, q) => new Promise((res) => c.toBlob(res, type || 'image/jpeg', q || 0.85));
  function itemsToLines(items) {
    const rows = [];
    for (const it of items) {
      if (!it.str || !it.str.trim()) continue;
      const y = Math.round(it.transform[5]);
      let row = rows.find((r) => Math.abs(r.y - y) <= 3);
      if (!row) rows.push((row = { y, parts: [] }));
      row.parts.push({ x: it.transform[4], s: it.str });
    }
    rows.sort((a, b) => b.y - a.y);
    return rows.map((r) => r.parts.sort((a, b) => a.x - b.x).map((p) => p.s).join(' ').replace(/\s+/g, ' ').trim()).join('\n');
  }
  function itemWords(lib, items, vp) {
    const out = [];
    for (const it of items) {
      if (!it.str || !it.str.trim()) continue;
      const tx = lib.Util.transform(vp.transform, it.transform);
      const fh = Math.hypot(tx[2], tx[3]) || 10;
      const width = (it.width || it.str.length * fh * 0.5) * vp.scale;
      const chars = it.str.length;
      let pos = 0;
      it.str.split(/(\s+)/).forEach((part) => {
        if (part.trim()) out.push({ t: part, x0: tx[4] + (pos / chars) * width, x1: tx[4] + ((pos + part.length) / chars) * width, y0: tx[5] - fh, y1: tx[5] + fh * 0.25 });
        pos += part.length;
      });
    }
    return out;
  }
  function rectWords(value, rect, vp) {
    const r = vp.convertToViewportRectangle(rect);
    const x0 = Math.min(r[0], r[2]);
    const x1 = Math.max(r[0], r[2]);
    const y0 = Math.min(r[1], r[3]);
    const y1 = Math.max(r[1], r[3]);
    const lines = value.split(/\n/);
    const lh = (y1 - y0) / Math.max(1, lines.length);
    const out = [];
    lines.forEach((line, li) => {
      const total = line.length || 1;
      let pos = 0;
      line.split(/\s+/).filter(Boolean).forEach((t) => {
        const start = line.indexOf(t, pos);
        pos = start + t.length;
        out.push({ t, x0: x0 + ((x1 - x0) * start) / total, x1: x0 + ((x1 - x0) * pos) / total, y0: y0 + li * lh, y1: y0 + (li + 1) * lh });
      });
    });
    return out;
  }
  function labelContext(items, rect) {
    const [x1, y1, , y2] = rect;
    const cands = [];
    for (const it of items) {
      const s = it.str && it.str.trim();
      if (!s) continue;
      const ix = it.transform[4];
      const iy = it.transform[5];
      if (iy < y1 - 4 || iy > y2 + 60) continue;
      if (ix > x1 + 40 || ix + (it.width || 0) < x1 - 220) continue;
      cands.push({ s, dist: Math.max(0, iy - y2) + Math.abs(ix - x1) * 0.15, iy, ix });
    }
    cands.sort((a, b) => a.dist - b.dist);
    return cands.slice(0, 6).sort((a, b) => b.iy - a.iy || a.ix - b.ix).map((c) => c.s).join(' ');
  }
  async function renderPage(page, scale) {
    const vp = page.getViewport({ scale });
    const c = canvas(vp.width, vp.height);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    return c;
  }
  function cropBottom(src, frac) {
    const h = Math.round(src.height * frac);
    const c = canvas(src.width, h);
    c.getContext('2d').drawImage(src, 0, src.height - h, src.width, h, 0, 0, src.width, h);
    return c;
  }
  /** Bounding box of the non-white content: a passport photo pasted in the middle of an A4 page. */
  function contentBox(src) {
    const w = src.width;
    const h = src.height;
    const d = src.getContext('2d').getImageData(0, 0, w, h).data;
    const ink = (x, y) => {
      const i = (y * w + x) * 4;
      return d[i] < 235 || d[i + 1] < 235 || d[i + 2] < 235;
    };
    const rowHas = (y) => {
      let n = 0;
      for (let x = 0; x < w; x += 4) if (ink(x, y)) n++;
      return n > w / 80;
    };
    const colHas = (x) => {
      let n = 0;
      for (let y = 0; y < h; y += 4) if (ink(x, y)) n++;
      return n > h / 80;
    };
    let y0 = 0;
    let y1 = h - 1;
    let x0 = 0;
    let x1 = w - 1;
    while (y0 < h - 1 && !rowHas(y0)) y0++;
    while (y1 > y0 && !rowHas(y1)) y1--;
    while (x0 < w - 1 && !colHas(x0)) x0++;
    while (x1 > x0 && !colHas(x1)) x1--;
    return { x0, y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
  }
  function crop(src, b) {
    const c = canvas(b.w, b.h);
    c.getContext('2d').drawImage(src, b.x0, b.y0, b.w, b.h, 0, 0, b.w, b.h);
    return c;
  }
  function upscale(src, minW) {
    if (src.width >= minW) return src;
    const k = Math.min(4, Math.ceil(minW / src.width));
    const c = canvas(src.width * k, src.height * k);
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
    return c;
  }
  /** Black-and-white copy (Otsu threshold on the darkest channel): rescues text printed on tinted security backgrounds. */
  function binarize(src) {
    const c = canvas(src.width, src.height);
    const ctx = c.getContext('2d');
    ctx.drawImage(src, 0, 0);
    const id = ctx.getImageData(0, 0, c.width, c.height);
    const d = id.data;
    const hist = new Array(256).fill(0);
    for (let i = 0; i < d.length; i += 4) hist[Math.min(d[i], d[i + 1], d[i + 2])]++;
    const total = d.length / 4;
    let sum = 0;
    for (let t = 0; t < 256; t++) sum += t * hist[t];
    let sumB = 0;
    let wB = 0;
    let best = 0;
    let thr = 128;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (!wB || wB === total) continue;
      sumB += t * hist[t];
      const mB = sumB / wB;
      const mF = (sum - sumB) / (total - wB);
      const between = wB * (total - wB) * (mB - mF) * (mB - mF);
      if (between > best) {
        best = between;
        thr = t;
      }
    }
    for (let i = 0; i < d.length; i += 4) {
      const v = Math.min(d[i], d[i + 1], d[i + 2]) <= thr ? 0 : 255;
      d[i] = d[i + 1] = d[i + 2] = v;
    }
    ctx.putImageData(id, 0, 0);
    return c;
  }
  const ocrYield = (text) => (String(text).match(/\b(?:[A-ZÄÖÜ]?[a-zäöüß]{2,}|[A-ZÄÖÜ]{3,}|\d{2}[./]\d{2}[./]\d{2,4})\b/g) || []).length;
  /** OCR a page; when the result is thin (tinted backgrounds, photos of paper), retry in black and white and keep the better read. */
  async function ocrPage(src) {
    const r = await ocr(src);
    if (ocrYield(r.text) >= 40 && r.confidence >= 55) return r;
    const r2 = await ocr(binarize(src));
    return ocrYield(r2.text) > ocrYield(r.text) ? r2 : r;
  }
  /** Should a focused MRZ pass run? Passports are often photographed, so the first OCR may not see "P<" at all. */
  // (a document that OCR read plenty of words from is a letter or form, not a photographed passport)
  const wantsMrz = (fileName, text, ocrPages, confidence) => /P<|PASSPORT|<<</i.test(text) || /pass|جواز/i.test(fileName || '') || (ocrPages > 0 && ocrPages <= 2 && confidence < 75 && ocrYield(text) < 60);
  async function mrzPass(src) {
    // the passport may be a photo in the middle of a page: look at the bottom of the photo, not of the page
    const box = contentBox(src);
    if (box.w > 50 && box.h > 50 && (box.w < src.width * 0.95 || box.h < src.height * 0.95)) src = crop(src, box);
    src = upscale(src, MIN_IMAGE_PX);
    let t = '';
    for (const frac of [0.3, 0.5]) t += (await ocr(cropBottom(src, frac), { psm: '6', whitelist: MRZ_CHARS, noWords: true })).text + '\n';
    return t;
  }

  /* ---------------- formats ---------------- */
  async function readPdf(file, progress, fileName) {
    const lib = await pdfjs();
    const doc = await lib.getDocument(pdfOpts(new Uint8Array(await file.arrayBuffer()))).promise;
    const pages = Math.min(doc.numPages, MAX_PAGES);
    const annots = [];
    const layoutPages = [];
    const jobs = [];
    const scans = [];
    let conf = 0;
    let ocrPages = 0;
    let scanned = 0;
    for (let i = 1; i <= pages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      const t = itemsToLines(tc.items);
      const isScan = t.replace(/\s/g, '').length < 80 && scanned < MAX_OCR_PAGES;
      if (isScan) scanned++;
      const scale = isScan ? ocrScale(page) : VIEW_SCALE;
      const vp = page.getViewport({ scale });
      const lp = { page: i, w: Math.ceil(vp.width), h: Math.ceil(vp.height), scale, words: isScan ? [] : itemWords(lib, tc.items, vp), img: null };
      layoutPages.push(lp);
      try {
        for (const a of await page.getAnnotations()) {
          let value = '';
          if (a.fieldName && a.fieldValue !== undefined && a.fieldValue !== null && a.fieldValue !== 'Off') value = Array.isArray(a.fieldValue) ? a.fieldValue.join(', ') : String(a.fieldValue);
          else if (a.subtype === 'FreeText' || a.subtype === 'Text') value = (a.contentsObj && a.contentsObj.str) || '';
          if (!value || !value.trim() || !a.rect) continue;
          annots.push({ page: i, value: value.trim(), name: a.fieldName || '', context: labelContext(tc.items, a.rect) });
          lp.words.push(...rectWords(value.trim(), a.rect, vp));
        }
      } catch (e) { /* no annotations */ }
      if (isScan) {
        if (progress) progress('OCR page ' + i + '/' + pages);
        const c = await renderPage(page, scale);
        scans.push(c);
        lp.img = await toBlob(c);
        jobs.push(ocrPage(c).then((r) => {
          conf += r.confidence;
          ocrPages++;
          lp.words.push(...r.words);
          sortWords(lp.words);
          return (t ? t + '\n' : '') + r.text;
        }));
      } else {
        sortWords(lp.words);
        jobs.push(Promise.resolve(t));
      }
    }
    const text = (await Promise.all(jobs)).join('\n\f\n') + '\n';
    let mrzText = '';
    const confidence = ocrPages ? conf / ocrPages : 100;
    if (scans.length && wantsMrz(fileName, text, ocrPages, confidence)) for (const c of scans.slice(0, 2)) mrzText += await mrzPass(c);
    doc.destroy();
    return { text, kind: 'pdf', pages: doc.numPages || pages, ocrPages, confidence, annots, mrzText, layout: { kind: 'pdf', pages: layoutPages } };
  }
  async function readImage(file) {
    const bmp = await createImageBitmap(file);
    const orig = canvas(bmp.width, bmp.height);
    orig.getContext('2d').drawImage(bmp, 0, 0);
    const k = orig.width < MIN_IMAGE_PX ? Math.min(4, Math.ceil(MIN_IMAGE_PX / orig.width)) : 1;
    const c = upscale(orig, MIN_IMAGE_PX);
    const r = await ocrPage(c);
    r.words.forEach((w) => ['x0', 'x1', 'y0', 'y1'].forEach((p) => (w[p] /= k))); // word boxes back in the original photo's pixels
    const mrzText = wantsMrz(file.name, r.text, 1, r.confidence) ? await mrzPass(c) : '';
    return {
      text: r.text, kind: 'image', pages: 1, ocrPages: 1, confidence: r.confidence, annots: [], mrzText,
      layout: { kind: 'image', pages: [{ page: 1, w: orig.width, h: orig.height, scale: 1, words: sortWords(r.words), img: file }] },
    };
  }
  /* .docx = zip; the text lives in word/document.xml */
  async function inflateRaw(bytes) {
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([bytes]).stream().pipeThrough(ds);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  async function docxText(buf) {
    const b = new Uint8Array(buf);
    const dv = new DataView(buf);
    let eocd = -1;
    for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('Could not open this Word file — save it as PDF and upload again.');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    for (let n = 0; n < count; n++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true);
      const csize = dv.getUint32(p + 20, true);
      const nameLen = dv.getUint16(p + 28, true);
      const extraLen = dv.getUint16(p + 30, true);
      const commentLen = dv.getUint16(p + 32, true);
      const local = dv.getUint32(p + 42, true);
      const name = new TextDecoder().decode(b.subarray(p + 46, p + 46 + nameLen));
      if (name === 'word/document.xml') {
        const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
        const data = b.subarray(start, start + csize);
        const xml = new TextDecoder().decode(method === 0 ? data : await inflateRaw(data));
        return xml.replace(/<w:tab\/>/g, '\t').replace(/<\/w:p>/g, '\n').replace(/<w:br\/>/g, '\n').replace(/<[^>]+>/g, '')
          .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/\n{3,}/g, '\n\n').trim();
      }
      p += 46 + nameLen + extraLen + commentLen;
    }
    throw new Error('This Word file has no text.');
  }

  /** Read one File. @returns {Promise<{text, kind, ocrPages, confidence, annots, mrzText, layout}>} */
  RD.read = async function (file, opts) {
    opts = opts || {};
    const n = file.name.toLowerCase();
    if (n.endsWith('.pdf') || file.type === 'application/pdf') return readPdf(file, opts.progress, file.name);
    if (/\.(png|jpe?g|webp|bmp|gif)$/.test(n) || /^image\/(png|jpeg|webp|bmp|gif)$/.test(file.type)) return readImage(file);
    if (n.endsWith('.docx')) {
      const text = await docxText(await file.arrayBuffer());
      return { text, kind: 'docx', pages: 1, ocrPages: 0, confidence: 100, annots: [], mrzText: '', layout: { kind: 'text', pages: [], lines: text.split('\n') } };
    }
    if (n.endsWith('.txt')) {
      const text = await file.text();
      return { text, kind: 'text', pages: 1, ocrPages: 0, confidence: 100, annots: [], mrzText: '', layout: { kind: 'text', pages: [], lines: text.split('\n') } };
    }
    if (/\.(heic|heif)$/.test(n)) throw new Error('iPhone HEIC photos are not supported — export the photo as JPG and upload again.');
    throw new Error('Unsupported file type — upload PDF, JPG, PNG or Word (.docx).');
  };

  /** Page picture for snippets: stored image for scans/photos, re-rendered for text pages. */
  RD.pageImage = async function (file, p) {
    if (p.img) return createImageBitmap(p.img);
    const lib = await pdfjs();
    const doc = await lib.getDocument(pdfOpts(new Uint8Array(await file.arrayBuffer()))).promise;
    try {
      return await renderPage(await doc.getPage(p.page), p.scale);
    } finally {
      doc.destroy();
    }
  };
  RD.warmUp = function () {
    pdfjs().catch(() => {});
    acquire().then(release).catch(() => {});
  };
})(window.VFR);
