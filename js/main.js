/* Gallery-to PDF — main.js
 * NOTE: Eagle Plugin API calls (eagle.item.getSelected, eagle.item.get,
 * eagle.item.addFromPath, eagle.folder.getSelected, eagle.folder.getAll,
 * eagle.dialog.showOpenDialog) live only inside getSelectedImages(),
 * getCurrentFolderImages(), pickOutputFolder(), and the addFromPath call
 * inside exportNow(). If your Eagle version names these differently,
 * that's the only place to change — layout math and canvas rendering
 * are Eagle-independent.
 *
 * IMPORTANT: Eagle requires waiting for the `plugin-create` event before
 * any eagle.* data API is called. All such calls go through
 * pluginReadyPromise below.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { jsPDF } = window.jspdf;

const EXPORT_DPI = 200;   // desired render quality (auto-reduced for very large custom pages, see getEffectiveDpi)
const PREVIEW_DPI = 90;   // fast preview render (also auto-reduced)
const MM_PER_IN = 25.4;
const PAGE_MARGIN_MM = 6;
const CAPTION_MM = 6;     // reserved strip height per image when captions are on

// Safety limits to prevent runaway memory use / freezes on extreme custom
// page sizes or very large batches. Actual render DPI is scaled down
// automatically (never rejected outright) so the user still gets a result.
const MAX_PAGE_DIMENSION_PX = 6000;   // longest side of a single rendered page
const MAX_PAGE_PIXELS = 24_000_000;   // ~24 total megapixels per page
const MAX_PAGES = 300;                // hard cap on pages per export run

// Extensions the browser can render directly via <img>. Anything else
// (pdf, ai, eps, psd, tiff, video, sketch, fig, etc.) falls back to
// Eagle's generated thumbnail; if no thumbnail exists either, the item
// is dropped so no empty cell is left in the layout.
const RASTER_EXTS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg'];

const FIXED_PAGE_SIZES_IN = {
  letter: [8.5, 11],
  a4: [8.2677165, 11.6929134]
};

let currentImages = [];     // [{id, name, width, height, filePath}]
let previewCanvases = [];   // rendered preview <canvas> elements, one per page
let previewIndex = 0;
let cachedPreviewSettings = null; // settings snapshot used to build the preview

// ---------- wait for Eagle's plugin-create event ----------

const pluginReadyPromise = new Promise((resolve) => {
  if (typeof eagle !== 'undefined' && eagle.onPluginCreate) {
    eagle.onPluginCreate(() => resolve());
  } else {
    resolve();
  }
});

// ---------- generic helpers ----------

function mmToPx(mm, dpi) { return Math.round((mm / MM_PER_IN) * dpi); }
function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

function getPageDimsInches(settings) {
  let wIn, hIn;
  if (settings.pageSize === 'custom') {
    wIn = settings.customWidthMm / MM_PER_IN;
    hIn = settings.customHeightMm / MM_PER_IN;
  } else {
    [wIn, hIn] = FIXED_PAGE_SIZES_IN[settings.pageSize];
  }
  if (settings.orientation === 'landscape') [wIn, hIn] = [hIn, wIn];
  return { wIn, hIn };
}

function getPageDimsPx(settings, dpi) {
  const { wIn, hIn } = getPageDimsInches(settings);
  return { w: Math.round(wIn * dpi), h: Math.round(hIn * dpi) };
}

// Scales the desired DPI down (never up) so the rendered page never exceeds
// MAX_PAGE_DIMENSION_PX on its longest side or MAX_PAGE_PIXELS in total —
// this is what keeps an oversized custom page size from exhausting memory.
function getEffectiveDpi(settings, desiredDpi) {
  const { wIn, hIn } = getPageDimsInches(settings);
  const longSide = Math.max(wIn, hIn, 0.1);
  const maxDpiByDim = MAX_PAGE_DIMENSION_PX / longSide;
  const maxDpiByArea = Math.sqrt(MAX_PAGE_PIXELS / Math.max(wIn * hIn, 0.01));
  const capped = Math.min(desiredDpi, maxDpiByDim, maxDpiByArea);
  return Math.max(20, Math.floor(capped));
}

function readSettings() {
  return {
    source: document.querySelector('input[name="source"]:checked').value,
    includeSubfolders: document.getElementById('includeSubfolders').checked,
    pageSize: document.querySelector('input[name="pageSize"]:checked').value,
    customWidthMm: parseFloat(document.getElementById('customWidth').value) || 300,
    customHeightMm: parseFloat(document.getElementById('customHeight').value) || 225,
    orientation: document.querySelector('input[name="orientation"]:checked').value,
    cols: clamp(parseInt(document.getElementById('cols').value, 10) || 1, 1, 20),
    rows: clamp(parseInt(document.getElementById('rows').value, 10) || 1, 1, 20),
    layout: document.querySelector('input[name="layout"]:checked').value,
    crop: document.querySelector('input[name="crop"]:checked').value,
    spacingMm: parseInt(document.getElementById('spacing').value, 10) || 0,
    backgroundColor: document.getElementById('bgColor').value || '#ffffff',
    showCaptions: document.getElementById('showCaptions').checked
  };
}

function readFormat() {
  return document.querySelector('input[name="format"]:checked').value;
}

function toFileUrl(filePath) {
  let p = filePath.replace(/\\/g, '/');
  if (/^[A-Za-z]:/.test(p)) p = '/' + p; // windows drive letter
  return 'file://' + encodeURI(p);
}

function loadImage(filePath) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = (e) => reject(e);
    img.src = toFileUrl(filePath);
  });
}

function truncateToWidth(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = text.slice(0, mid) + '…';
    if (ctx.measureText(candidate).width <= maxWidth) lo = mid; else hi = mid - 1;
  }
  return lo > 0 ? text.slice(0, lo) + '…' : '…';
}

// ---------- resolve a renderable source per item (raster file, or Eagle thumbnail) ----------

function resolveRenderPath(filePath) {
  const ext = path.extname(filePath).toLowerCase().replace('.', '');
  if (RASTER_EXTS.includes(ext)) {
    return fs.existsSync(filePath) ? filePath : null;
  }
  // Non-raster (pdf, ai, eps, psd, tiff, vector/video formats, ...): use
  // Eagle's generated preview instead of the original file.
  const dir = path.dirname(filePath);
  const base = path.basename(filePath, path.extname(filePath));
  const candidates = [
    path.join(dir, `${base}_thumbnail.png`),
    path.join(dir, `${base}.thumbnail.png`),
    path.join(dir, 'thumbnail.png')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null; // no usable preview at all — caller drops this item
}

function toLite(items) {
  return (items || [])
    .map(it => {
      if (!it || !it.filePath) return null;
      const renderPath = resolveRenderPath(it.filePath);
      if (!renderPath) return null; // nothing renderable — skip, don't leave a gap
      return {
        id: it.id,
        name: it.name || path.basename(it.filePath),
        width: it.width || 1,
        height: it.height || 1,
        filePath: renderPath
      };
    })
    .filter(Boolean);
}

// ---------- Eagle data access (defensive: never throws past this layer) ----------

async function getSelectedImages() {
  await pluginReadyPromise;
  if (typeof eagle === 'undefined' || !eagle.item || !eagle.item.getSelected) return [];
  try {
    const items = await eagle.item.getSelected();
    return toLite(items);
  } catch (e) {
    console.error('getSelectedImages failed', e);
    return [];
  }
}

function findFolderNode(nodes, id) {
  for (const n of (nodes || [])) {
    if (n.id === id) return n;
    if (Array.isArray(n.children) && n.children.length) {
      const found = findFolderNode(n.children, id);
      if (found) return found;
    }
  }
  return null;
}

// Flattens a possibly-nested folder tree into a single array.
function flattenFolderTree(nodes, acc) {
  acc = acc || [];
  (nodes || []).forEach(n => {
    acc.push(n);
    if (Array.isArray(n.children) && n.children.length) flattenFolderTree(n.children, acc);
  });
  return acc;
}

// Works whether eagle.folder.getAll() returns a nested tree (children[])
// or a flat list where each folder points at its parent (parent/parentId).
function collectDescendantIds(allFolders, rootId) {
  const childrenMap = {};
  allFolders.forEach(f => {
    const parentId = f.parent || f.parentId || (f.parent === '' ? null : f.parent) || null;
    if (parentId) {
      childrenMap[parentId] = childrenMap[parentId] || [];
      childrenMap[parentId].push(f.id);
    }
  });

  const ids = [rootId];
  const queue = [rootId];
  while (queue.length) {
    const cur = queue.shift();
    // nested-tree path: also check the node's own children[] array directly
    const node = allFolders.find(f => f.id === cur);
    const nestedKids = (node && Array.isArray(node.children)) ? node.children.map(c => c.id) : [];
    const flatKids = childrenMap[cur] || [];
    const kids = Array.from(new Set([...nestedKids, ...flatKids]));
    kids.forEach(k => {
      if (!ids.includes(k)) { ids.push(k); queue.push(k); }
    });
  }
  return ids;
}

async function getActiveFolder() {
  await pluginReadyPromise;
  if (typeof eagle === 'undefined' || !eagle.folder || !eagle.folder.getSelected) return null;
  try {
    const selected = await eagle.folder.getSelected();
    return (selected && selected[0]) || null;
  } catch (e) {
    console.error('eagle.folder.getSelected failed', e);
    return null;
  }
}

// Returns the folder currently open/selected in Eagle (not a picker over
// every folder in the library) plus its images.
async function getCurrentFolderImages(includeSubfolders) {
  const activeFolder = await getActiveFolder();
  if (!activeFolder) return { folder: null, images: [], folderCount: 0 };

  let idsToQuery = [activeFolder.id];
  if (includeSubfolders) {
    try {
      const tree = await eagle.folder.getAll();
      const flat = flattenFolderTree(tree);
      if (!flat.find(f => f.id === activeFolder.id)) flat.push(activeFolder);
      idsToQuery = collectDescendantIds(flat, activeFolder.id);
    } catch (e) {
      console.error('eagle.folder.getAll failed, using active folder only', e);
    }
  }

  try {
    // Query each folder id separately and merge — some Eagle versions treat
    // a multi-id `folders` array as an intersection (item must be in every
    // listed folder) rather than a union, which would return nothing for a
    // normal parent/child folder structure.
    const seen = new Set();
    const merged = [];
    for (const fid of idsToQuery) {
      let items = [];
      try {
        items = await eagle.item.get({ folders: [fid] });
      } catch (e) {
        console.error('eagle.item.get failed for folder', fid, e);
      }
      (items || []).forEach(it => {
        if (it && it.id && !seen.has(it.id)) {
          seen.add(it.id);
          merged.push(it);
        }
      });
    }
    return { folder: activeFolder, images: toLite(merged), folderCount: idsToQuery.length };
  } catch (e) {
    console.error('getCurrentFolderImages failed', e);
    return { folder: activeFolder, images: [], folderCount: idsToQuery.length };
  }
}

async function refreshImages() {
  const settings = readSettings();
  const folderInfo = document.getElementById('currentFolderInfo');
  try {
    if (settings.source === 'selected') {
      currentImages = await getSelectedImages();
    } else {
      const { folder, images, folderCount } = await getCurrentFolderImages(settings.includeSubfolders);
      currentImages = images;
      if (!folder) {
        folderInfo.textContent = 'No folder is currently open in Eagle.';
      } else if (settings.includeSubfolders && folderCount > 1) {
        folderInfo.textContent = `Current folder: ${folder.name} (${folderCount} folders included)`;
      } else {
        folderInfo.textContent = `Current folder: ${folder.name}`;
      }
    }
  } catch (e) {
    console.error('refreshImages failed', e);
    currentImages = [];
  }
  document.getElementById('sourceCount').textContent = `${currentImages.length} images`;
}

async function pickOutputFolder() {
  await pluginReadyPromise;
  if (typeof eagle === 'undefined' || !eagle.dialog || !eagle.dialog.showOpenDialog) return null;
  const res = await eagle.dialog.showOpenDialog({ properties: ['openDirectory'] });
  if (!res) return null;
  if (Array.isArray(res)) return res[0] || null;
  if (res.canceled) return null;
  return (res.filePaths && res.filePaths[0]) || null;
}

// ---------- layout algorithms (geometry only) ----------
// Each cell: { img, x, y, w, h, imgH }
//   h    = total reserved height (image + caption strip, if any)
//   imgH = height available for the image itself (h - captionH when captions on)

function buildPages(images, settings, dpi) {
  const page = getPageDimsPx(settings, dpi);
  const captionH = settings.showCaptions ? mmToPx(CAPTION_MM, dpi) : 0;
  if (settings.layout === 'grid') return buildGridPages(images, page, settings, dpi, captionH);
  if (settings.layout === 'justified') return buildJustifiedPages(images, page, settings, dpi, captionH);
  return buildWaterfallPages(images, page, settings, dpi, captionH);
}

function buildGridPages(images, page, settings, dpi, captionH) {
  const spacing = mmToPx(settings.spacingMm, dpi);
  const margin = mmToPx(PAGE_MARGIN_MM, dpi);
  const contentW = page.w - margin * 2;
  const contentH = page.h - margin * 2;
  const cols = settings.cols, rows = settings.rows;
  const cellW = (contentW - spacing * (cols - 1)) / cols;
  const cellH = (contentH - spacing * (rows - 1)) / rows;
  const perPage = cols * rows;

  const pages = [];
  for (let i = 0; i < images.length; i += perPage) {
    const chunk = images.slice(i, i + perPage);
    const cells = chunk.map((img, idx) => {
      const c = idx % cols, r = Math.floor(idx / cols);
      return {
        img,
        x: margin + c * (cellW + spacing),
        y: margin + r * (cellH + spacing),
        w: cellW, h: cellH,
        imgH: cellH - captionH
      };
    });
    pages.push({ w: page.w, h: page.h, cells });
  }
  return pages.length ? pages : [{ w: page.w, h: page.h, cells: [] }];
}

function buildJustifiedPages(images, page, settings, dpi, captionH) {
  const spacing = mmToPx(settings.spacingMm, dpi);
  const margin = mmToPx(PAGE_MARGIN_MM, dpi);
  const contentW = page.w - margin * 2;
  const contentH = page.h - margin * 2;
  const targetImgH = contentW / settings.cols;

  const finalizeRow = (row, isLast) => {
    const totalW = row.reduce((s, c) => s + c.w, 0);
    const availW = contentW - spacing * (row.length - 1);
    let scale = availW / totalW;
    if (isLast) scale = Math.min(scale, 1);
    const imgH = targetImgH * scale;
    return { imgH, h: imgH + captionH, items: row.map(c => ({ img: c.img, w: c.w * scale })) };
  };

  const rows = [];
  let current = [], currentW = 0;
  images.forEach(img => {
    const ar = (img.width / img.height) || 1;
    const w = targetImgH * ar;
    current.push({ img, w });
    currentW += w + spacing;
    if (currentW - spacing >= contentW) {
      rows.push(finalizeRow(current, false));
      current = []; currentW = 0;
    }
  });
  if (current.length) rows.push(finalizeRow(current, true));

  const pages = [];
  let cy = margin, cellsForPage = [];
  rows.forEach(row => {
    if (cy + row.h > margin + contentH && cellsForPage.length) {
      pages.push({ w: page.w, h: page.h, cells: cellsForPage });
      cellsForPage = []; cy = margin;
    }
    let cx = margin;
    row.items.forEach(it => {
      cellsForPage.push({ img: it.img, x: cx, y: cy, w: it.w, h: row.h, imgH: row.imgH });
      cx += it.w + spacing;
    });
    cy += row.h + spacing;
  });
  if (cellsForPage.length) pages.push({ w: page.w, h: page.h, cells: cellsForPage });
  return pages.length ? pages : [{ w: page.w, h: page.h, cells: [] }];
}

function buildWaterfallPages(images, page, settings, dpi, captionH) {
  const spacing = mmToPx(settings.spacingMm, dpi);
  const margin = mmToPx(PAGE_MARGIN_MM, dpi);
  const contentW = page.w - margin * 2;
  const contentH = page.h - margin * 2;
  const cols = settings.cols;
  const colW = (contentW - spacing * (cols - 1)) / cols;

  const pages = [];
  let colHeights = new Array(cols).fill(0);
  let cellsForPage = [];

  images.forEach(img => {
    const ar = (img.width / img.height) || 1;
    const imgH = colW / ar;
    const totalH = imgH + captionH;
    let ci = 0;
    for (let i = 1; i < cols; i++) if (colHeights[i] < colHeights[ci]) ci = i;

    if (colHeights[ci] + totalH > contentH && cellsForPage.length) {
      pages.push({ w: page.w, h: page.h, cells: cellsForPage });
      cellsForPage = [];
      colHeights = new Array(cols).fill(0);
      ci = 0;
    }
    const x = margin + ci * (colW + spacing);
    const y = margin + colHeights[ci];
    cellsForPage.push({ img, x, y, w: colW, h: totalH, imgH });
    colHeights[ci] += totalH + spacing;
  });
  if (cellsForPage.length) pages.push({ w: page.w, h: page.h, cells: cellsForPage });
  return pages.length ? pages : [{ w: page.w, h: page.h, cells: [] }];
}

// ---------- pixel rendering ----------

async function drawCell(ctx, cell, settings, dpi) {
  let image;
  try {
    image = await loadImage(cell.img.filePath);
  } catch (e) {
    console.error('image load failed', cell.img.filePath, e);
    return;
  }

  const imgH = cell.imgH;

  if (settings.layout === 'grid' && settings.crop === 'fill') {
    const srcAr = image.width / image.height;
    const dstAr = cell.w / imgH;
    let sx, sy, sw, sh;
    if (srcAr > dstAr) { sh = image.height; sw = sh * dstAr; sx = (image.width - sw) / 2; sy = 0; }
    else { sw = image.width; sh = sw / dstAr; sx = 0; sy = (image.height - sh) / 2; }
    ctx.drawImage(image, sx, sy, sw, sh, cell.x, cell.y, cell.w, imgH);
  } else if (settings.layout === 'grid' && settings.crop === 'fit') {
    const srcAr = image.width / image.height;
    const dstAr = cell.w / imgH;
    let dw, dh;
    if (srcAr > dstAr) { dw = cell.w; dh = dw / srcAr; } else { dh = imgH; dw = dh * srcAr; }
    const dx = cell.x + (cell.w - dw) / 2;
    const dy = cell.y + (imgH - dh) / 2;
    ctx.drawImage(image, dx, dy, dw, dh);
  } else {
    // justified / waterfall: dimensions already match source aspect ratio
    ctx.drawImage(image, cell.x, cell.y, cell.w, imgH);
  }

  if (settings.showCaptions) {
    const captionH = cell.h - imgH;
    const fontPx = Math.max(9, Math.round(captionH * 0.45));
    ctx.fillStyle = '#333333';
    ctx.font = `${fontPx}px -apple-system, Helvetica, Arial, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const label = truncateToWidth(ctx, cell.img.name, cell.w - Math.round(dpi * 0.04));
    ctx.fillText(label, cell.x + cell.w / 2, cell.y + imgH + captionH / 2);
  }
}

async function renderPageCanvas(pageLayout, settings, dpi) {
  const canvas = document.createElement('canvas');
  canvas.width = pageLayout.w;
  canvas.height = pageLayout.h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = settings.backgroundColor || '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  for (const cell of pageLayout.cells) {
    await drawCell(ctx, cell, settings, dpi);
  }
  return canvas;
}

// ---------- step navigation ----------

function showStep(stepId) {
  document.querySelectorAll('.screen').forEach(el => el.classList.add('hidden'));
  document.getElementById(stepId).classList.remove('hidden');
}

function updatePageIndicator() {
  document.getElementById('pageIndicator').textContent =
    `Page ${previewCanvases.length ? previewIndex + 1 : 0} / ${previewCanvases.length}`;
  document.getElementById('prevPageBtn').disabled = previewIndex <= 0;
  document.getElementById('nextPageBtn').disabled = previewIndex >= previewCanvases.length - 1;
}

// Scales the full page canvas to fit entirely inside the preview box
// (never crops or shows only part of the page).
function showPreviewPage(idx) {
  if (!previewCanvases.length) return;
  previewIndex = clamp(idx, 0, previewCanvases.length - 1);
  const holder = document.getElementById('previewHolder');
  holder.innerHTML = '';
  const canvas = previewCanvases[previewIndex];
  const holderRect = holder.getBoundingClientRect();
  const pad = 12;
  const scale = Math.min(
    (holderRect.width - pad) / canvas.width,
    (holderRect.height - pad) / canvas.height
  );
  canvas.style.width = Math.round(canvas.width * scale) + 'px';
  canvas.style.height = Math.round(canvas.height * scale) + 'px';
  holder.appendChild(canvas);
  updatePageIndicator();
}

async function goToPreview() {
  const btn = document.getElementById('continueBtn');
  const status = document.getElementById('statusStep1');
  btn.disabled = true;
  status.textContent = 'Loading images…';

  try {
    await refreshImages();
    if (!currentImages.length) {
      status.textContent = 'No images found. Select images or choose a folder first.';
      return;
    }

    const settings = readSettings();
    cachedPreviewSettings = settings;
    const effectiveDpi = getEffectiveDpi(settings, PREVIEW_DPI);
    let pageLayouts = buildPages(currentImages, settings, effectiveDpi);
    const totalPages = pageLayouts.length;
    const capNote = totalPages > MAX_PAGES ? ` (capped at ${MAX_PAGES} of ${totalPages} pages)` : '';
    if (totalPages > MAX_PAGES) pageLayouts = pageLayouts.slice(0, MAX_PAGES);

    previewCanvases = [];
    for (let i = 0; i < pageLayouts.length; i++) {
      status.textContent = `Building preview: page ${i + 1}/${pageLayouts.length}${capNote}…`;
      const canvas = await renderPageCanvas(pageLayouts[i], settings, effectiveDpi);
      previewCanvases.push(canvas);
    }

    status.textContent = '';
    showStep('step2');
    showPreviewPage(0);
  } catch (err) {
    console.error(err);
    status.textContent = 'Error: ' + (err && err.message ? err.message : String(err));
  } finally {
    btn.disabled = false;
  }
}

function goBackToSettings() {
  document.getElementById('statusStep2').textContent = '';
  showStep('step1');
}

// ---------- export (full resolution, one page at a time, never overwrites) ----------

function buildExportPages(settings) {
  const dpi = getEffectiveDpi(settings, EXPORT_DPI);
  let pages = buildPages(currentImages, settings, dpi);
  const totalPages = pages.length;
  const truncated = totalPages > MAX_PAGES;
  if (truncated) pages = pages.slice(0, MAX_PAGES);
  return { pages, dpi, truncated, totalPages };
}

// Renders one page, extracts the data URL, then immediately releases the
// canvas's backing store — at no point do we hold more than one full-res
// page in memory.
async function renderPageDataUrl(pageLayout, settings, dpi, mime, quality) {
  const canvas = await renderPageCanvas(pageLayout, settings, dpi);
  const dataUrl = quality != null ? canvas.toDataURL(mime, quality) : canvas.toDataURL(mime);
  canvas.width = 0;
  canvas.height = 0;
  return dataUrl;
}

function reserveExclusive(filePath) {
  try {
    const fd = fs.openSync(filePath, 'wx'); // fails with EEXIST if the file is already there
    fs.closeSync(fd);
    return true;
  } catch (e) {
    return false;
  }
}

// Atomically reserves every filename in the export batch before any content
// is written. If any target already exists, the whole attempt is rolled
// back (only the placeholders *this* attempt created are removed — existing
// files are never touched) and retried under an incremented name, so a
// same-named file created concurrently can never be overwritten.
function reserveBatch(baseCandidate, buildPathsFn) {
  let base = baseCandidate;
  let n = 1;
  while (n <= 1000) {
    const paths = buildPathsFn(base);
    const created = [];
    let ok = true;
    for (const p of paths) {
      if (reserveExclusive(p)) {
        created.push(p);
      } else {
        ok = false;
        break;
      }
    }
    if (ok) return { base, paths };
    created.forEach(p => { try { fs.unlinkSync(p); } catch (e) { /* best effort */ } });
    base = `${baseCandidate} (${n})`;
    n++;
  }
  throw new Error('Could not find an available filename after many attempts.');
}

async function exportToDisk(settings, format, status) {
  const outDir = await pickOutputFolder();
  if (!outDir) { status.textContent = 'Cancelled.'; return; }

  const { pages, dpi, truncated, totalPages } = buildExportPages(settings);
  const capNote = truncated ? ` (capped at ${MAX_PAGES} of ${totalPages} pages)` : '';

  if (format === 'pdf') {
    const page = getPageDimsPx(settings, dpi);
    const orientation = settings.orientation === 'landscape' ? 'l' : 'p';
    const { paths } = reserveBatch('GalleryToPDF', (b) => [path.join(outDir, `${b}.pdf`)]);
    const outPath = paths[0];
    try {
      const doc = new jsPDF({ orientation, unit: 'px', format: [page.w, page.h], compress: true });
      for (let i = 0; i < pages.length; i++) {
        status.textContent = `Processing page ${i + 1}/${pages.length}${capNote}…`;
        const dataUrl = await renderPageDataUrl(pages[i], settings, dpi, 'image/jpeg', 0.92);
        if (i > 0) doc.addPage([page.w, page.h], orientation);
        doc.addImage(dataUrl, 'JPEG', 0, 0, page.w, page.h, undefined, 'FAST');
      }
      fs.writeFileSync(outPath, Buffer.from(doc.output('arraybuffer')));
      status.textContent = `Done — ${pages.length} page(s)${capNote}\n${outPath}`;
    } catch (err) {
      try { fs.unlinkSync(outPath); } catch (e) { /* best effort */ }
      throw err;
    }
  } else {
    const ext = format === 'png' ? 'png' : 'jpg';
    const mime = format === 'png' ? 'image/png' : 'image/jpeg';
    const { paths } = reserveBatch('GalleryToPDF', (b) => {
      const arr = [];
      for (let i = 1; i <= pages.length; i++) arr.push(path.join(outDir, `${b}_${String(i).padStart(2, '0')}.${ext}`));
      return arr;
    });
    try {
      for (let i = 0; i < pages.length; i++) {
        status.textContent = `Processing page ${i + 1}/${pages.length}${capNote}…`;
        const dataUrl = format === 'png'
          ? await renderPageDataUrl(pages[i], settings, dpi, mime)
          : await renderPageDataUrl(pages[i], settings, dpi, mime, 0.92);
        fs.writeFileSync(paths[i], Buffer.from(dataUrl.split(',')[1], 'base64'));
      }
      status.textContent = `Done — ${pages.length} ${ext.toUpperCase()} file(s)${capNote}\n${outDir}`;
    } catch (err) {
      // These paths were all newly created by this attempt (reserveBatch
      // guarantees that) — safe to remove on failure, never touches
      // pre-existing files.
      paths.forEach(p => { try { fs.unlinkSync(p); } catch (e) { /* best effort */ } });
      throw err;
    }
  }
}

async function exportIntoEagle(settings, format, status) {
  const activeFolder = await getActiveFolder();
  if (!activeFolder) {
    status.textContent = 'No active Eagle folder — falling back to external save…';
    await exportToDisk(settings, format, status);
    return;
  }
  if (typeof eagle === 'undefined' || !eagle.item || !eagle.item.addFromPath) {
    status.textContent = 'This Eagle version has no import API — falling back to external save…';
    await exportToDisk(settings, format, status);
    return;
  }

  const { pages, dpi, truncated, totalPages } = buildExportPages(settings);
  const capNote = truncated ? ` (capped at ${MAX_PAGES} of ${totalPages} pages)` : '';
  // Timestamped, so no collision risk with any existing file.
  const tmpDir = path.join(os.tmpdir(), `gallery-to-pdf-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  try {
    if (format === 'pdf') {
      const page = getPageDimsPx(settings, dpi);
      const orientation = settings.orientation === 'landscape' ? 'l' : 'p';
      const doc = new jsPDF({ orientation, unit: 'px', format: [page.w, page.h], compress: true });
      for (let i = 0; i < pages.length; i++) {
        status.textContent = `Processing page ${i + 1}/${pages.length}${capNote}…`;
        const dataUrl = await renderPageDataUrl(pages[i], settings, dpi, 'image/jpeg', 0.92);
        if (i > 0) doc.addPage([page.w, page.h], orientation);
        doc.addImage(dataUrl, 'JPEG', 0, 0, page.w, page.h, undefined, 'FAST');
      }
      const tmpPath = path.join(tmpDir, 'GalleryToPDF.pdf');
      fs.writeFileSync(tmpPath, Buffer.from(doc.output('arraybuffer')));

      status.textContent = `Adding to "${activeFolder.name}" in Eagle…`;
      await eagle.item.addFromPath(tmpPath, { name: 'Gallery to PDF', folders: [activeFolder.id] });
      status.textContent = `Done — added to "${activeFolder.name}" in Eagle (1 file)${capNote}`;
    } else {
      const ext = format === 'png' ? 'png' : 'jpg';
      const mime = format === 'png' ? 'image/png' : 'image/jpeg';
      for (let i = 0; i < pages.length; i++) {
        status.textContent = `Processing page ${i + 1}/${pages.length}${capNote}…`;
        const dataUrl = format === 'png'
          ? await renderPageDataUrl(pages[i], settings, dpi, mime)
          : await renderPageDataUrl(pages[i], settings, dpi, mime, 0.92);
        const num = String(i + 1).padStart(2, '0');
        const tmpPath = path.join(tmpDir, `GalleryToPDF_${num}.${ext}`);
        fs.writeFileSync(tmpPath, Buffer.from(dataUrl.split(',')[1], 'base64'));
        status.textContent = `Adding page ${i + 1}/${pages.length} to "${activeFolder.name}" in Eagle…`;
        await eagle.item.addFromPath(tmpPath, { name: `Gallery to PDF ${num}`, folders: [activeFolder.id] });
      }
      status.textContent = `Done — added ${pages.length} file(s) to "${activeFolder.name}" in Eagle${capNote}`;
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* best effort cleanup */ }
  }
}

async function exportNow() {
  const btn = document.getElementById('exportBtn');
  const status = document.getElementById('statusStep2');
  btn.disabled = true;

  try {
    const settings = cachedPreviewSettings || readSettings();
    const format = readFormat();
    const saveOutside = document.getElementById('saveOutsideEagle').checked;

    if (saveOutside) {
      status.textContent = 'Choose an output folder…';
      await exportToDisk(settings, format, status);
    } else {
      await exportIntoEagle(settings, format, status);
    }
  } catch (err) {
    console.error(err);
    status.textContent = 'Error: ' + (err && err.message ? err.message : String(err));
  } finally {
    btn.disabled = false;
  }
}

// ---------- wiring ----------

function updateCropVisibility() {
  const layout = document.querySelector('input[name="layout"]:checked').value;
  document.getElementById('cropBlock').style.display = layout === 'grid' ? '' : 'none';
}

function updateSourceVisibility() {
  const source = document.querySelector('input[name="source"]:checked').value;
  document.getElementById('folderExtra').classList.toggle('hidden', source !== 'folder');
}

function updatePageSizeVisibility() {
  const pageSize = document.querySelector('input[name="pageSize"]:checked').value;
  document.getElementById('customSizeBlock').classList.toggle('hidden', pageSize !== 'custom');
}

function updateGridHint() {
  const cols = clamp(parseInt(document.getElementById('cols').value, 10) || 1, 1, 20);
  const rows = clamp(parseInt(document.getElementById('rows').value, 10) || 1, 1, 20);
  document.getElementById('gridHint').textContent = `${cols * rows} images per page (Grid)`;
}

function init() {
  updateCropVisibility();
  updateSourceVisibility();
  updatePageSizeVisibility();
  updateGridHint();
  showStep('step1');

  document.getElementById('spacing').addEventListener('input', (e) => {
    document.getElementById('spacingVal').textContent = `${e.target.value} mm`;
  });

  document.getElementById('bgColor').addEventListener('input', (e) => {
    const hex = e.target.value.toUpperCase();
    document.getElementById('bgSwatchDisplay').style.background = hex;
    document.getElementById('bgColorLabel').textContent = hex;
  });

  ['cols', 'rows'].forEach(id => {
    document.getElementById(id).addEventListener('input', (e) => {
      e.target.value = clamp(parseInt(e.target.value, 10) || 1, 1, 20);
      updateGridHint();
    });
  });

  document.querySelectorAll('input[name="layout"]').forEach(el =>
    el.addEventListener('change', updateCropVisibility));

  document.querySelectorAll('input[name="pageSize"]').forEach(el =>
    el.addEventListener('change', updatePageSizeVisibility));

  document.querySelectorAll('.ratio-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const ratio = parseFloat(btn.dataset.ratio);
      const width = parseFloat(document.getElementById('customWidth').value) || 300;
      document.getElementById('customHeight').value = Math.round(width / ratio);
    });
  });

  document.querySelectorAll('input[name="source"]').forEach(el =>
    el.addEventListener('change', () => { updateSourceVisibility(); refreshImages(); }));

  document.getElementById('includeSubfolders').addEventListener('change', refreshImages);

  document.getElementById('continueBtn').addEventListener('click', goToPreview);
  document.getElementById('backBtn').addEventListener('click', goBackToSettings);
  document.getElementById('exportBtn').addEventListener('click', exportNow);
  document.getElementById('prevPageBtn').addEventListener('click', () => showPreviewPage(previewIndex - 1));
  document.getElementById('nextPageBtn').addEventListener('click', () => showPreviewPage(previewIndex + 1));

  window.addEventListener('resize', () => { if (previewCanvases.length) showPreviewPage(previewIndex); });

  // Eagle-dependent data loads only after plugin-create has fired
  pluginReadyPromise.then(() => { refreshImages(); });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
