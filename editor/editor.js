import * as pdfjsLib from './lib/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./lib/pdf.worker.min.mjs', import.meta.url).href;

const CMAP_URL = new URL('./lib/cmaps/', import.meta.url).href;
const STANDARD_FONT_URL = new URL('./lib/standard_fonts/', import.meta.url).href;
const JAPANESE_FONT_URL = new URL('../assets/fonts/JapaneseGothic-Regular.ttf', import.meta.url).href;

const { PDFLib, fontkit, DirectPdfEngine } = window;

// Application State
const state = {
  fileName: 'document.pdf',
  originalPdfBytes: null,
  japaneseFontBytes: null,
  zoom: 1.25,
  activePageIndex: 0,
  pageOrder: [],
  pageEdits: {},
  currentViewport: null,
  activeTarget: null, // { type: 'existing' | 'added-text' | 'added-stamp', item, element }
  undoStack: []
};

// DOM Elements
const els = {
  pdfFileInput: document.getElementById('pdfFileInput'),
  mergePdfInput: document.getElementById('mergePdfInput'),
  imageFileInput: document.getElementById('imageFileInput'),
  openPdfBtn: document.getElementById('openPdfBtn'),
  emptyOpenPdfBtn: document.getElementById('emptyOpenPdfBtn'),
  loadSamplePdfBtn: document.getElementById('loadSamplePdfBtn'),
  inspectTextBtn: document.getElementById('inspectTextBtn'),
  savePdfBtn: document.getElementById('savePdfBtn'),
  fontSizeInput: document.getElementById('fontSizeInput'),
  fontColorInput: document.getElementById('fontColorInput'),
  undoBtn: document.getElementById('undoBtn'),
  openStampModalBtn: document.getElementById('openStampModalBtn'),
  pageCountBadge: document.getElementById('pageCountBadge'),
  pageList: document.getElementById('pageList'),
  mergePdfBtn: document.getElementById('mergePdfBtn'),
  viewport: document.getElementById('viewport'),
  emptyState: document.getElementById('emptyState'),
  pageStageWrapper: document.getElementById('pageStageWrapper'),
  pageStage: document.getElementById('pageStage'),
  pdfCanvas: document.getElementById('pdfCanvas'),
  pdfOverlay: document.getElementById('pdfOverlay'),
  zoomOutBtn: document.getElementById('zoomOutBtn'),
  zoomInBtn: document.getElementById('zoomInBtn'),
  zoomLabel: document.getElementById('zoomLabel'),
  inspectorModal: document.getElementById('inspectorModal'),
  inspectorTextarea: document.getElementById('inspectorTextarea'),
  closeInspectorModalBtn: document.getElementById('closeInspectorModalBtn'),
  closeInspectorBtn2: document.getElementById('closeInspectorBtn2'),
  copyInspectorTextBtn: document.getElementById('copyInspectorTextBtn'),
  stampModal: document.getElementById('stampModal'),
  closeStampModalBtn: document.getElementById('closeStampModalBtn'),
  cancelStampBtn: document.getElementById('cancelStampBtn'),
  stampTextInput: document.getElementById('stampTextInput'),
  stampShapeSelect: document.getElementById('stampShapeSelect'),
  stampColorInput: document.getElementById('stampColorInput'),
  stampPreviewCanvas: document.getElementById('stampPreviewCanvas'),
  uploadCustomImageBtn: document.getElementById('uploadCustomImageBtn'),
  insertStampBtn: document.getElementById('insertStampBtn'),
  toast: document.getElementById('toast')
};

let toastTimer = null;
function showToast(message) {
  els.toast.textContent = message;
  els.toast.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.remove('show');
  }, 2800);
}

async function ensureJapaneseFontLoaded() {
  if (state.japaneseFontBytes) return state.japaneseFontBytes;
  try {
    const res = await fetch(JAPANESE_FONT_URL);
    const buf = await res.arrayBuffer();
    state.japaneseFontBytes = new Uint8Array(buf);
    return state.japaneseFontBytes;
  } catch (err) {
    console.error('Failed to load bundled Japanese font:', err);
    return null;
  }
}

function pushUndoSnapshot() {
  const snapshot = JSON.stringify({
    activePageIndex: state.activePageIndex,
    pageOrder: state.pageOrder,
    pageEdits: Object.fromEntries(
      Object.entries(state.pageEdits).map(([k, v]) => [
        k,
        {
          textItems: v.textItems.map((t) => ({ ...t })),
          addedTexts: v.addedTexts.map((t) => ({ ...t })),
          addedStamps: v.addedStamps.map((s) => ({ ...s }))
        }
      ])
    )
  });
  if (state.undoStack[state.undoStack.length - 1] !== snapshot) {
    state.undoStack.push(snapshot);
    if (state.undoStack.length > 40) state.undoStack.shift();
  }
  els.undoBtn.disabled = state.undoStack.length === 0;
}

async function performUndo() {
  if (state.undoStack.length === 0) return;
  const raw = state.undoStack.pop();
  const parsed = JSON.parse(raw);
  state.activePageIndex = parsed.activePageIndex;
  state.pageOrder = parsed.pageOrder;

  // Restore pngBytes Uint8Arrays on stamps if any
  for (const [k, v] of Object.entries(parsed.pageEdits)) {
    const prevStamps = state.pageEdits[k]?.addedStamps || [];
    v.addedStamps = v.addedStamps.map((s, idx) => ({
      ...s,
      pngBytes: prevStamps[idx]?.pngBytes || new Uint8Array(Object.values(s.pngBytes || {}))
    }));
  }
  state.pageEdits = parsed.pageEdits;
  els.undoBtn.disabled = state.undoStack.length === 0;
  renderPageSidebar();
  await renderActivePage();
  showToast('↩️ 元に戻しました');
}

// Merge horizontally adjacent text items on the same line so sentences aren't split into tiny fragments
function mergeAdjacentLineItems(rawItems) {
  if (rawItems.length <= 1) return rawItems;

  // Sort top-to-bottom, then left-to-right
  const sorted = [...rawItems].sort((a, b) => {
    const dy = b.y - a.y;
    if (Math.abs(dy) > Math.min(a.fontSize, b.fontSize) * 0.4) return dy;
    return a.x - b.x;
  });

  const merged = [];
  for (const item of sorted) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      Math.abs(prev.y - item.y) <= Math.min(prev.fontSize, item.fontSize) * 0.35 &&
      Math.abs(prev.fontSize - item.fontSize) <= 2.5 &&
      prev.detectedColor === item.detectedColor &&
      item.x >= prev.x - 2 &&
      item.x - (prev.x + prev.width) <= prev.fontSize * 0.75
    ) {
      const gap = item.x - (prev.x + prev.width);
      const spacer = gap > prev.fontSize * 0.3 ? ' ' : '';
      prev.originalStr += spacer + item.originalStr;
      prev.currentStr = prev.originalStr;
      prev.width = Math.max(prev.width, item.x + item.width - prev.x);
      prev.matchedOpIds = Array.from(
        new Set([...(prev.matchedOpIds || []), ...(item.matchedOpIds || [])])
      );
    } else {
      merged.push({ ...item });
    }
  }

  return merged.map((it, idx) => ({ ...it, id: idx }));
}

// Load a PDF byte array into the workspace
async function loadPdfDocument(pdfBytes, fileName = 'document.pdf') {
  try {
    showToast('PDFを読み込んでいます...');
    await ensureJapaneseFontLoaded();

    state.fileName = fileName;
    state.originalPdfBytes = new Uint8Array(pdfBytes);
    state.pageEdits = {};
    state.pageOrder = [];
    state.activePageIndex = 0;
    state.undoStack = [];
    state.activeTarget = null;
    els.undoBtn.disabled = true;

    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(state.originalPdfBytes),
      cMapUrl: CMAP_URL,
      cMapPacked: true,
      standardFontDataUrl: STANDARD_FONT_URL
    });
    const pdfJsDoc = await loadingTask.promise;
    const pdfLibDoc = await PDFLib.PDFDocument.load(state.originalPdfBytes, {
      ignoreEncryption: true
    });
    const pdfLibPages = pdfLibDoc.getPages();

    for (let i = 0; i < pdfJsDoc.numPages; i++) {
      state.pageOrder.push({ originalIndex: i, rotationDelta: 0 });
      const pdfPage = await pdfJsDoc.getPage(i + 1);
      const tc = await pdfPage.getTextContent();

      const rawItems = [];
      let idCounter = 0;
      for (const item of tc.items) {
        if (!item.str || item.str.length === 0) continue;
        const fontSize = Math.hypot(item.transform[2], item.transform[3]) || 12;
        rawItems.push({
          id: idCounter++,
          originalStr: item.str,
          currentStr: item.str,
          deleted: false,
          x: item.transform[4],
          y: item.transform[5],
          width: Math.max(item.width || fontSize, fontSize),
          height: item.height || fontSize,
          fontSize,
          color: null,
          detectedColor: '#000000'
        });
      }

      // Detect original text colors and map to content stream operators
      try {
        const libPage = pdfLibPages[i];
        const contents = libPage.node.Contents();
        if (contents) {
          const { PDFArray, PDFRawStream, PDFRef, decodePDFRawStream } = PDFLib;
          const decodeOne = (entry) => {
            const s = entry instanceof PDFRef ? pdfLibDoc.context.lookup(entry) : entry;
            return s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : new Uint8Array(0);
          };
          let streamBytes = new Uint8Array(0);
          if (contents instanceof PDFArray) {
            const parts = [];
            let len = 0;
            for (let k = 0; k < contents.size(); k++) {
              const b = decodeOne(contents.get(k));
              parts.push(b);
              len += b.length + 1;
            }
            streamBytes = new Uint8Array(len);
            let off = 0;
            for (const p of parts) {
              streamBytes.set(p, off);
              off += p.length;
              streamBytes[off++] = 0x0a;
            }
          } else {
            streamBytes = decodeOne(contents);
          }
          let latin1 = '';
          const chunk = 0x8000;
          for (let k = 0; k < streamBytes.length; k += chunk) {
            latin1 += String.fromCharCode.apply(null, streamBytes.subarray(k, k + chunk));
          }
          const streamOps = DirectPdfEngine.parseTextOperations(latin1);
          DirectPdfEngine.mapPdfJsItemsToStreamOps(rawItems, streamOps);
        }
      } catch (streamErr) {
        console.warn('Stream color detection warning:', streamErr);
      }

      const mergedItems = mergeAdjacentLineItems(rawItems);

      state.pageEdits[i] = {
        textItems: mergedItems,
        addedTexts: [],
        addedStamps: []
      };
    }

    els.emptyState.style.display = 'none';
    els.pageStageWrapper.style.display = 'flex';
    els.inspectTextBtn.disabled = false;
    els.savePdfBtn.disabled = false;
    els.mergePdfBtn.disabled = false;
    els.openStampModalBtn.disabled = false;

    renderPageSidebar();
    await renderActivePage();
    showToast(`「${fileName}」を開きました`);
  } catch (err) {
    console.error('Failed to load PDF:', err);
    showToast('PDFの読み込みに失敗しました: ' + err.message);
  }
}

function renderPageSidebar() {
  els.pageList.innerHTML = '';
  els.pageCountBadge.textContent = `${state.pageOrder.length} ページ`;

  state.pageOrder.forEach((pageEntry, idx) => {
    const card = document.createElement('div');
    card.className = `page-card ${idx === state.activePageIndex ? 'active' : ''}`;

    const header = document.createElement('div');
    header.className = 'page-card-header';

    const title = document.createElement('span');
    title.textContent = `ページ ${idx + 1}`;
    if (pageEntry.rotationDelta) {
      title.textContent += ` (${pageEntry.rotationDelta}°)`;
    }

    const actions = document.createElement('div');
    actions.className = 'page-card-actions';

    const upBtn = document.createElement('button');
    upBtn.className = 'icon-btn-sm';
    upBtn.textContent = '↑';
    upBtn.disabled = idx === 0;
    upBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (idx === 0) return;
      pushUndoSnapshot();
      const tmp = state.pageOrder[idx - 1];
      state.pageOrder[idx - 1] = state.pageOrder[idx];
      state.pageOrder[idx] = tmp;
      state.activePageIndex = idx - 1;
      renderPageSidebar();
      await renderActivePage();
    });

    const downBtn = document.createElement('button');
    downBtn.className = 'icon-btn-sm';
    downBtn.textContent = '↓';
    downBtn.disabled = idx === state.pageOrder.length - 1;
    downBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (idx >= state.pageOrder.length - 1) return;
      pushUndoSnapshot();
      const tmp = state.pageOrder[idx + 1];
      state.pageOrder[idx + 1] = state.pageOrder[idx];
      state.pageOrder[idx] = tmp;
      state.activePageIndex = idx + 1;
      renderPageSidebar();
      await renderActivePage();
    });

    const rotBtn = document.createElement('button');
    rotBtn.className = 'icon-btn-sm';
    rotBtn.textContent = '↻';
    rotBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      pushUndoSnapshot();
      pageEntry.rotationDelta = ((pageEntry.rotationDelta || 0) + 90) % 360;
      renderPageSidebar();
      await renderActivePage();
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'icon-btn-sm';
    delBtn.textContent = '🗑️';
    delBtn.disabled = state.pageOrder.length <= 1;
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (state.pageOrder.length <= 1) return;
      pushUndoSnapshot();
      state.pageOrder.splice(idx, 1);
      if (state.activePageIndex >= state.pageOrder.length) {
        state.activePageIndex = state.pageOrder.length - 1;
      }
      renderPageSidebar();
      await renderActivePage();
    });

    actions.append(upBtn, downBtn, rotBtn, delBtn);
    header.append(title, actions);
    card.appendChild(header);

    card.addEventListener('click', async () => {
      if (state.activePageIndex === idx) return;
      state.activePageIndex = idx;
      renderPageSidebar();
      await renderActivePage();
    });

    els.pageList.appendChild(card);
  });
}

// Render the graphics-only PDF background once per page view, and place seamless borderless text on top
async function renderActivePage() {
  if (!state.originalPdfBytes || state.pageOrder.length === 0) return;

  els.zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`;

  const pageEntry = state.pageOrder[state.activePageIndex];
  const origPageIdx = pageEntry.originalIndex;
  const editState = state.pageEdits[origPageIdx];

  // Render the PDF page background (tables, colored boxes, lines, images) with static text stripped
  // so our live borderless text layer has zero double-rendering and zero flicker on click!
  const bgPdfBytes = await DirectPdfEngine.applyDirectEditsToPdf(
    state.originalPdfBytes,
    { [origPageIdx]: editState },
    {
      PDFLib,
      fontkit,
      japaneseFontBytes: null,
      canvasBackgroundOnly: true,
      stripAllTextForBackground: true
    }
  );

  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(bgPdfBytes),
    cMapUrl: CMAP_URL,
    cMapPacked: true,
    standardFontDataUrl: STANDARD_FONT_URL
  });
  const pdfDoc = await loadingTask.promise;
  const pdfPage = await pdfDoc.getPage(origPageIdx + 1);

  const baseRotation = pdfPage.rotate || 0;
  const totalRotation = (baseRotation + (pageEntry.rotationDelta || 0)) % 360;
  const viewport = pdfPage.getViewport({ scale: state.zoom, rotation: totalRotation });
  state.currentViewport = viewport;

  const dpr = window.devicePixelRatio || 1;
  els.pdfCanvas.width = Math.floor(viewport.width * dpr);
  els.pdfCanvas.height = Math.floor(viewport.height * dpr);
  els.pdfCanvas.style.width = `${Math.floor(viewport.width)}px`;
  els.pdfCanvas.style.height = `${Math.floor(viewport.height)}px`;

  els.pageStage.style.width = `${Math.floor(viewport.width)}px`;
  els.pageStage.style.height = `${Math.floor(viewport.height)}px`;

  const ctx = els.pdfCanvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  await pdfPage.render({ canvasContext: ctx, viewport }).promise;

  els.pdfOverlay.innerHTML = '';

  // 1. Render existing PDF text as completely borderless, live editable text
  for (const item of editState.textItems) {
    if (item.deleted || !item.currentStr) continue;
    createBorderlessExistingTextDom(item, viewport);
  }

  // 2. Render user-added text at clicked coordinates (also completely borderless!)
  for (const added of editState.addedTexts) {
    if (!added.text) continue;
    createBorderlessAddedTextDom(added, viewport, editState, false);
  }

  // 3. Render stamps / images
  for (const stamp of editState.addedStamps) {
    createAddedStampDom(stamp, viewport, editState);
  }
}

function createBorderlessExistingTextDom(item, viewport) {
  const [vx, vy] = viewport.convertToViewportPoint(item.x, item.y);
  const scaledFontSize = item.fontSize * state.zoom;

  const span = document.createElement('div');
  span.className = 'live-text';
  span.contentEditable = 'plaintext-only';
  span.spellcheck = false;
  span.textContent = item.currentStr;
  span.style.left = `${vx}px`;
  span.style.top = `${vy - scaledFontSize * 0.88}px`;
  span.style.fontSize = `${scaledFontSize}px`;
  span.style.color = item.color || item.detectedColor || '#000000';

  let snapshotTakenForSession = false;

  span.addEventListener('focus', () => {
    snapshotTakenForSession = false;
    state.activeTarget = { type: 'existing', item, element: span };
    els.fontSizeInput.value = Math.round(item.fontSize);
    els.fontColorInput.value = item.color || item.detectedColor || '#000000';
  });

  span.addEventListener('input', () => {
    if (!snapshotTakenForSession) {
      pushUndoSnapshot();
      snapshotTakenForSession = true;
    }
    const val = span.textContent || '';
    if (val.length === 0) {
      item.deleted = true;
      item.currentStr = '';
    } else {
      item.deleted = false;
      item.currentStr = val;
    }
  });

  span.addEventListener('blur', () => {
    const val = span.textContent || '';
    if (val.length === 0) {
      item.deleted = true;
      item.currentStr = '';
      span.remove();
    }
  });

  els.pdfOverlay.appendChild(span);
  return span;
}

function createBorderlessAddedTextDom(added, viewport, editState, autoFocus = false) {
  const [vx, vy] = viewport.convertToViewportPoint(added.x, added.y);
  const scaledSize = (added.fontSize || 14) * state.zoom;

  const span = document.createElement('div');
  span.className = 'live-text';
  span.contentEditable = 'plaintext-only';
  span.spellcheck = false;
  span.textContent = added.text || '';
  span.style.left = `${vx}px`;
  span.style.top = `${vy - scaledSize * 0.88}px`;
  span.style.fontSize = `${scaledSize}px`;
  span.style.color = added.color || '#000000';

  let snapshotTaken = false;

  span.addEventListener('focus', () => {
    snapshotTaken = false;
    state.activeTarget = { type: 'added-text', item: added, element: span };
    els.fontSizeInput.value = Math.round(added.fontSize || 14);
    els.fontColorInput.value = added.color || '#000000';
  });

  span.addEventListener('input', () => {
    if (!snapshotTaken) {
      pushUndoSnapshot();
      snapshotTaken = true;
    }
    added.text = span.textContent || '';
  });

  span.addEventListener('blur', () => {
    const val = span.textContent || '';
    if (val.length === 0) {
      editState.addedTexts = editState.addedTexts.filter((t) => t !== added);
      span.remove();
    }
  });

  els.pdfOverlay.appendChild(span);
  if (autoFocus) {
    span.focus();
  }
  return span;
}

function createAddedStampDom(stamp, viewport, editState) {
  const [vx, vy] = viewport.convertToViewportPoint(stamp.x, stamp.y + stamp.height);
  const scaledW = stamp.width * state.zoom;
  const scaledH = stamp.height * state.zoom;

  const wrapper = document.createElement('div');
  wrapper.className = 'added-stamp';
  wrapper.tabIndex = 0;
  wrapper.style.left = `${vx}px`;
  wrapper.style.top = `${vy}px`;
  wrapper.style.width = `${scaledW}px`;
  wrapper.style.height = `${scaledH}px`;

  const img = document.createElement('img');
  img.className = 'added-stamp-img';
  img.src = stamp.dataUrl;

  const resizeHandle = document.createElement('div');
  resizeHandle.className = 'resize-handle';

  wrapper.addEventListener('mousedown', (e) => {
    e.stopPropagation();
    state.activeTarget = { type: 'added-stamp', item: stamp, element: wrapper };
    wrapper.focus();
  });

  wrapper.addEventListener('keydown', (e) => {
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      pushUndoSnapshot();
      editState.addedStamps = editState.addedStamps.filter((s) => s !== stamp);
      wrapper.remove();
    }
  });

  // Drag stamp
  wrapper.addEventListener('mousedown', (e) => {
    if (e.target === resizeHandle) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const origLeft = parseFloat(wrapper.style.left) || 0;
    const origTop = parseFloat(wrapper.style.top) || 0;

    const onMove = (moveEv) => {
      const nextLeft = origLeft + (moveEv.clientX - startX);
      const nextTop = origTop + (moveEv.clientY - startY);
      wrapper.style.left = `${nextLeft}px`;
      wrapper.style.top = `${nextTop}px`;
      const [pdfX, pdfY] = viewport.convertToPdfPoint(nextLeft, nextTop + wrapper.offsetHeight);
      stamp.x = pdfX;
      stamp.y = pdfY;
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });

  // Resize stamp
  resizeHandle.addEventListener('mousedown', (e) => {
    e.stopPropagation();
    e.preventDefault();
    const startX = e.clientX;
    const startW = wrapper.offsetWidth;
    const startH = wrapper.offsetHeight;
    const aspect = startH / startW;

    const onMove = (moveEv) => {
      const nextW = Math.max(24, startW + (moveEv.clientX - startX));
      const nextH = nextW * aspect;
      wrapper.style.width = `${nextW}px`;
      wrapper.style.height = `${nextH}px`;
      stamp.width = nextW / state.zoom;
      stamp.height = nextH / state.zoom;
      const [pdfX, pdfY] = viewport.convertToPdfPoint(
        parseFloat(wrapper.style.left),
        parseFloat(wrapper.style.top) + nextH
      );
      stamp.x = pdfX;
      stamp.y = pdfY;
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });

  wrapper.append(img, resizeHandle);
  els.pdfOverlay.appendChild(wrapper);
}

async function buildFinalPdfBytes() {
  await ensureJapaneseFontLoaded();
  return await DirectPdfEngine.applyDirectEditsToPdf(state.originalPdfBytes, state.pageEdits, {
    PDFLib,
    fontkit,
    japaneseFontBytes: state.japaneseFontBytes,
    pageOrder: state.pageOrder,
    canvasBackgroundOnly: false,
    stripAllTextForBackground: false
  });
}

function renderStampPreview() {
  const canvas = els.stampPreviewCanvas;
  const ctx = canvas.getContext('2d');
  const text = (els.stampTextInput.value || '承認').trim();
  const shape = els.stampShapeSelect.value;
  const color = els.stampColorInput.value || '#dc2626';

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const cx = canvas.width / 2;
  const cy = canvas.height / 2;

  if (shape === 'circle') {
    const r = 48;
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();

    const chars = Array.from(text.slice(0, 4));
    const fontSize = chars.length <= 2 ? 32 : chars.length === 3 ? 24 : 20;
    ctx.font = `bold ${fontSize}px "BIZ UDPMincho", "Yu Mincho", "MS Mincho", serif`;
    const totalH = chars.length * (fontSize * 1.05);
    const startY = cy - totalH / 2 + fontSize * 0.52;
    chars.forEach((ch, idx) => {
      ctx.fillText(ch, cx, startY + idx * fontSize * 1.05);
    });
  } else if (shape === 'date') {
    const r = 50;
    ctx.lineWidth = 3.5;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();

    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx - 44, cy - 15);
    ctx.lineTo(cx + 44, cy - 15);
    ctx.moveTo(cx - 44, cy + 15);
    ctx.lineTo(cx + 44, cy + 15);
    ctx.stroke();

    const now = new Date();
    const dateStr = `${now.getFullYear()}.${String(now.getMonth() + 1).padStart(2, '0')}.${String(now.getDate()).padStart(2, '0')}`;
    ctx.font = 'bold 14px "BIZ UDPGothic", sans-serif';
    ctx.fillText('承認・確認', cx, cy - 30);
    ctx.font = 'bold 14px monospace';
    ctx.fillText(dateStr, cx, cy);
    ctx.font = 'bold 18px "BIZ UDPMincho", serif';
    ctx.fillText(text.slice(0, 4), cx, cy + 31);
  } else if (shape === 'square') {
    const size = 94;
    const x0 = cx - size / 2;
    const y0 = cy - size / 2;
    ctx.lineWidth = 4.5;
    ctx.strokeRect(x0, y0, size, size);
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x0 + 4, y0 + 4, size - 8, size - 8);

    const chars = Array.from(text.slice(0, 6));
    const fontSize = chars.length <= 2 ? 32 : 24;
    ctx.font = `bold ${fontSize}px "BIZ UDPMincho", serif`;
    if (chars.length <= 3) {
      const totalH = chars.length * (fontSize * 1.08);
      const startY = cy - totalH / 2 + fontSize * 0.54;
      chars.forEach((ch, i) => ctx.fillText(ch, cx, startY + i * fontSize * 1.08));
    } else {
      const rightCol = chars.slice(0, Math.ceil(chars.length / 2));
      const leftCol = chars.slice(Math.ceil(chars.length / 2));
      rightCol.forEach((ch, i) => ctx.fillText(ch, cx + 18, cy - 22 + i * 24));
      leftCol.forEach((ch, i) => ctx.fillText(ch, cx - 18, cy - 22 + i * 24));
    }
  }
}

async function addStampFromDataUrl(dataUrl, widthPt = 54, heightPt = 54) {
  if (!state.originalPdfBytes) return;
  pushUndoSnapshot();
  const res = await fetch(dataUrl);
  const buf = await res.arrayBuffer();
  const pngBytes = new Uint8Array(buf);

  const origPageIdx = state.pageOrder[state.activePageIndex].originalIndex;
  const stampItem = {
    pngBytes,
    dataUrl,
    x: 420,
    y: 660,
    width: widthPt,
    height: heightPt
  };
  state.pageEdits[origPageIdx].addedStamps.push(stampItem);
  await renderActivePage();
}

async function generateAndLoadSamplePdf() {
  try {
    showToast('サンプル請求書PDFを生成しています...');
    const fontBytes = await ensureJapaneseFontLoaded();
    const doc = await PDFLib.PDFDocument.create();
    doc.registerFontkit(fontkit);
    const font = await doc.embedFont(fontBytes, { subset: true });

    const page = doc.addPage([595, 842]);
    const { rgb } = PDFLib;

    page.drawRectangle({ x: 45, y: 755, width: 505, height: 42, color: rgb(0.12, 0.25, 0.55) });
    page.drawText('御 請 求 書 (INVOICE)', { x: 60, y: 769, size: 18, font, color: rgb(1, 1, 1) });

    page.drawText('株式会社サンプル商事 御中', { x: 50, y: 715, size: 15, font, color: rgb(0.05, 0.05, 0.05) });
    page.drawText('請求日：2026年10月01日', { x: 375, y: 720, size: 11.5, font, color: rgb(0.15, 0.15, 0.15) });
    page.drawText('請求番号：INV-2026-0042', { x: 375, y: 700, size: 11.5, font, color: rgb(0.15, 0.15, 0.15) });

    page.drawRectangle({
      x: 50,
      y: 635,
      width: 300,
      height: 44,
      color: rgb(0.93, 0.96, 1.0),
      borderColor: rgb(0.23, 0.51, 0.96),
      borderWidth: 1.5
    });
    page.drawText('ご請求金額（税込）： ¥108,000 -', {
      x: 65,
      y: 651,
      size: 15,
      font,
      color: rgb(0.08, 0.18, 0.45)
    });

    const tableTop = 585;
    const rowH = 32;
    page.drawRectangle({ x: 50, y: tableTop, width: 495, height: rowH, color: rgb(0.2, 0.3, 0.45) });
    page.drawText('品名・作業内容', { x: 65, y: tableTop + 10, size: 11.5, font, color: rgb(1, 1, 1) });
    page.drawText('数量', { x: 340, y: tableTop + 10, size: 11.5, font, color: rgb(1, 1, 1) });
    page.drawText('金額（税込）', { x: 430, y: tableTop + 10, size: 11.5, font, color: rgb(1, 1, 1) });

    const rows = [
      ['Webサイトデザイン制作一式', '1 式', '¥80,000'],
      ['バナー画像作成（修正前の仮テキスト）', '2 点', '¥28,000'],
      ['不要な文字はそのままBackspaceで消せます', '-', '¥0']
    ];

    rows.forEach((r, idx) => {
      const y = tableTop - (idx + 1) * rowH;
      const bgColor = idx % 2 === 0 ? rgb(0.96, 0.98, 1.0) : rgb(0.9, 0.94, 0.99);
      page.drawRectangle({
        x: 50,
        y,
        width: 495,
        height: rowH,
        color: bgColor,
        borderColor: rgb(0.75, 0.82, 0.9),
        borderWidth: 1
      });
      const textColor = idx === 2 ? rgb(0.82, 0.12, 0.12) : rgb(0.1, 0.1, 0.15);
      page.drawText(r[0], { x: 65, y: y + 10, size: 11.5, font, color: textColor });
      page.drawText(r[1], { x: 345, y: y + 10, size: 11.5, font, color: textColor });
      page.drawText(r[2], { x: 435, y: y + 10, size: 11.5, font, color: textColor });
    });

    page.drawText('備考：お振込期限は 2026年10月31日 となります。', {
      x: 50,
      y: 445,
      size: 11.5,
      font,
      color: rgb(0.2, 0.2, 0.2)
    });

    const sampleBytes = await doc.save();
    await loadPdfDocument(sampleBytes, 'サンプル請求書_2026.pdf');
  } catch (err) {
    console.error('Failed to generate sample PDF:', err);
    showToast('サンプルの生成に失敗しました: ' + err.message);
  }
}

function initEventListeners() {
  els.openPdfBtn.addEventListener('click', () => els.pdfFileInput.click());
  els.emptyOpenPdfBtn.addEventListener('click', () => els.pdfFileInput.click());
  els.loadSamplePdfBtn.addEventListener('click', () => generateAndLoadSamplePdf());

  els.pdfFileInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const buf = await file.arrayBuffer();
    await loadPdfDocument(new Uint8Array(buf), file.name);
    els.pdfFileInput.value = '';
  });

  els.mergePdfBtn.addEventListener('click', () => els.mergePdfInput.click());
  els.mergePdfInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file || !state.originalPdfBytes) return;
    try {
      showToast('PDFを結合しています...');
      const currentCompiledBytes = await buildFinalPdfBytes();
      const incomingBuf = await file.arrayBuffer();

      const mergedDoc = await PDFLib.PDFDocument.load(currentCompiledBytes, {
        ignoreEncryption: true
      });
      const incomingDoc = await PDFLib.PDFDocument.load(incomingBuf, {
        ignoreEncryption: true
      });
      const copiedPages = await mergedDoc.copyPages(incomingDoc, incomingDoc.getPageIndices());
      for (const p of copiedPages) {
        mergedDoc.addPage(p);
      }
      const mergedBytes = await mergedDoc.save();
      await loadPdfDocument(mergedBytes, state.fileName.replace(/\.pdf$/i, '_結合済.pdf'));
      showToast(`「${file.name}」を結合しました！`);
    } catch (err) {
      console.error('Failed to merge PDF:', err);
      showToast('PDF結合エラー: ' + err.message);
    }
    els.mergePdfInput.value = '';
  });

  // Drag & Drop PDF anywhere
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    els.emptyState.classList.add('dragover');
  });
  window.addEventListener('dragleave', () => {
    els.emptyState.classList.remove('dragover');
  });
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    els.emptyState.classList.remove('dragover');
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
      const buf = await file.arrayBuffer();
      await loadPdfDocument(new Uint8Array(buf), file.name);
    } else if (file.type.startsWith('image/') && state.originalPdfBytes) {
      const reader = new FileReader();
      reader.onload = async () => {
        await addStampFromDataUrl(reader.result, 70, 70);
      };
      reader.readAsDataURL(file);
    }
  });

  // Clicking anywhere on empty PDF area immediately places a blinking caret at that exact spot!
  els.pdfOverlay.addEventListener('mousedown', (e) => {
    if (e.target !== els.pdfOverlay || !state.currentViewport) return;
    e.preventDefault();

    const rect = els.pdfOverlay.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const clickY = e.clientY - rect.top;

    const fontSize = Number(els.fontSizeInput.value) || 12;
    const color = els.fontColorInput.value || '#000000';
    const [pdfX, pdfY] = state.currentViewport.convertToPdfPoint(
      clickX,
      clickY + fontSize * state.zoom * 0.4
    );

    const origPageIdx = state.pageOrder[state.activePageIndex].originalIndex;
    const editState = state.pageEdits[origPageIdx];

    const newTextObj = {
      text: '',
      x: pdfX,
      y: pdfY,
      fontSize,
      color
    };
    editState.addedTexts.push(newTextObj);
    createBorderlessAddedTextDom(newTextObj, state.currentViewport, editState, true);
  });

  // Font size & color controls
  els.fontSizeInput.addEventListener('input', () => {
    if (!state.activeTarget) return;
    const newSize = Math.max(6, Math.min(96, Number(els.fontSizeInput.value) || 14));
    const { item, element } = state.activeTarget;
    item.fontSize = newSize;
    element.style.fontSize = `${newSize * state.zoom}px`;
  });

  els.fontColorInput.addEventListener('input', () => {
    if (!state.activeTarget) return;
    const newColor = els.fontColorInput.value;
    const { item, element } = state.activeTarget;
    item.color = newColor;
    element.style.color = newColor;
  });

  els.undoBtn.addEventListener('click', () => performUndo());

  // Stamp Modal
  els.openStampModalBtn.addEventListener('click', () => {
    renderStampPreview();
    els.stampModal.classList.add('open');
  });
  els.closeStampModalBtn.addEventListener('click', () => els.stampModal.classList.remove('open'));
  els.cancelStampBtn.addEventListener('click', () => els.stampModal.classList.remove('open'));
  els.stampTextInput.addEventListener('input', renderStampPreview);
  els.stampShapeSelect.addEventListener('change', renderStampPreview);
  els.stampColorInput.addEventListener('input', renderStampPreview);

  els.insertStampBtn.addEventListener('click', async () => {
    const dataUrl = els.stampPreviewCanvas.toDataURL('image/png');
    els.stampModal.classList.remove('open');
    await addStampFromDataUrl(dataUrl, 52, 52);
  });

  els.uploadCustomImageBtn.addEventListener('click', () => {
    els.imageFileInput.click();
  });

  els.imageFileInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      els.stampModal.classList.remove('open');
      await addStampFromDataUrl(reader.result, 80, 50);
    };
    reader.readAsDataURL(file);
    els.imageFileInput.value = '';
  });

  // Copy-Paste / Internal Text Inspector Modal
  els.inspectTextBtn.addEventListener('click', async () => {
    if (!state.originalPdfBytes) return;
    try {
      els.inspectorTextarea.value = '保存後のPDF内部データを解析中...';
      els.inspectorModal.classList.add('open');

      const compiledBytes = await buildFinalPdfBytes();
      const loadingTask = pdfjsLib.getDocument({
        data: new Uint8Array(compiledBytes),
        cMapUrl: CMAP_URL,
        cMapPacked: true,
        standardFontDataUrl: STANDARD_FONT_URL
      });
      const pdfDoc = await loadingTask.promise;
      const reportLines = [];

      for (let p = 1; p <= pdfDoc.numPages; p++) {
        const page = await pdfDoc.getPage(p);
        const tc = await page.getTextContent();
        const strs = tc.items.map((i) => i.str).filter((s) => s.trim().length > 0);
        reportLines.push(`=== ページ ${p} の内部テキストデータ（コピペ・検索結果） ===`);
        if (strs.length === 0) {
          reportLines.push('（テキストデータなし）');
        } else {
          reportLines.push(...strs);
        }
        reportLines.push('');
      }

      els.inspectorTextarea.value = reportLines.join('\n');
    } catch (err) {
      console.error('Failed to inspect PDF text:', err);
      els.inspectorTextarea.value = '解析エラー: ' + err.message;
    }
  });

  els.closeInspectorModalBtn.addEventListener('click', () =>
    els.inspectorModal.classList.remove('open')
  );
  els.closeInspectorBtn2.addEventListener('click', () =>
    els.inspectorModal.classList.remove('open')
  );
  els.copyInspectorTextBtn.addEventListener('click', async () => {
    await navigator.clipboard.writeText(els.inspectorTextarea.value);
    showToast('📋 抽出テキストをクリップボードにコピーしました！');
  });

  // Zoom controls
  els.zoomOutBtn.addEventListener('click', async () => {
    state.zoom = Math.max(0.5, Math.round((state.zoom - 0.25) * 100) / 100);
    await renderActivePage();
  });
  els.zoomInBtn.addEventListener('click', async () => {
    state.zoom = Math.min(3.0, Math.round((state.zoom + 0.25) * 100) / 100);
    await renderActivePage();
  });

  // Save PDF (Download)
  const triggerSavePdf = async () => {
    if (!state.originalPdfBytes) return;
    try {
      els.savePdfBtn.disabled = true;
      showToast('PDFを保存しています...');
      const finalBytes = await buildFinalPdfBytes();
      const blob = new Blob([finalBytes], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const outName = state.fileName.replace(/\.pdf$/i, '') + '_edited.pdf';
      a.href = url;
      a.download = outName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      showToast(`💾 「${outName}」を保存しました！`);
    } catch (err) {
      console.error('Failed to save PDF:', err);
      showToast('保存エラー: ' + err.message);
    } finally {
      els.savePdfBtn.disabled = false;
    }
  };

  els.savePdfBtn.addEventListener('click', triggerSavePdf);

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      if (state.originalPdfBytes) {
        e.preventDefault();
        triggerSavePdf();
      }
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      if (state.undoStack.length > 0 && document.activeElement === document.body) {
        e.preventDefault();
        performUndo();
      }
    }
  });
}

async function initFromQueryParams() {
  const params = new URLSearchParams(window.location.search);
  const pdfUrl = params.get('url');
  if (!pdfUrl) return;
  try {
    showToast('タブのPDFを読み込んでいます...');
    const res = await fetch(pdfUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    const urlPath = new URL(pdfUrl).pathname;
    const guessedName = decodeURIComponent(urlPath.split('/').pop() || 'document.pdf');
    await loadPdfDocument(new Uint8Array(buf), guessedName);
  } catch (err) {
    console.warn('Could not auto-fetch PDF URL:', err);
    showToast('「📂 PDFを開く」からファイルを選択してください');
  }
}

initEventListeners();
ensureJapaneseFontLoaded();
initFromQueryParams();
