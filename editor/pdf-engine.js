// Direct PDF Editor - Core PDF Content Stream Surgery Engine
// Truly removes/replaces text operators (Tj, TJ, ', ") inside PDF content streams
// without white-box masking, preserving background graphics, table lines, and copy-paste reading order.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.DirectPdfEngine = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function () {
  'use strict';

  function multiplyMatrix(m1, m2) {
    return [
      m1[0] * m2[0] + m1[1] * m2[2],
      m1[0] * m2[1] + m1[1] * m2[3],
      m1[2] * m2[0] + m1[3] * m2[2],
      m1[2] * m2[1] + m1[3] * m2[3],
      m1[4] * m2[0] + m1[5] * m2[2] + m2[4],
      m1[4] * m2[1] + m1[5] * m2[3] + m2[5]
    ];
  }

  function invertMatrix(m) {
    const det = m[0] * m[3] - m[1] * m[2];
    if (Math.abs(det) < 1e-12) return [1, 0, 0, 1, 0, 0];
    const invDet = 1 / det;
    const a = m[3] * invDet;
    const b = -m[1] * invDet;
    const c = -m[2] * invDet;
    const d = m[0] * invDet;
    const e = (m[2] * m[5] - m[3] * m[4]) * invDet;
    const f = (m[1] * m[4] - m[0] * m[5]) * invDet;
    return [a, b, c, d, e, f];
  }

  function bytesToLatin1(bytes) {
    const chunk = 0x8000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += chunk) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunk)));
    }
    return parts.join('');
  }

  function latin1ToBytes(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) {
      out[i] = str.charCodeAt(i) & 0xff;
    }
    return out;
  }

  function isWhitespace(code) {
    return (
      code === 0x00 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d ||
      code === 0x20
    );
  }

  function isDelimiter(code) {
    return (
      code === 0x28 || // (
      code === 0x29 || // )
      code === 0x3c || // <
      code === 0x3e || // >
      code === 0x5b || // [
      code === 0x5d || // ]
      code === 0x7b || // {
      code === 0x7d || // }
      code === 0x2f || // /
      code === 0x25    // %
    );
  }

  // Tokenize a PDF content stream (latin1 string) with exact byte offsets [start, end]
  function tokenizeContentStream(src) {
    const tokens = [];
    const len = src.length;
    let i = 0;

    while (i < len) {
      const ch = src.charCodeAt(i);

      if (isWhitespace(ch)) {
        i++;
        continue;
      }

      // Comment %...
      if (ch === 0x25) {
        while (i < len && src.charCodeAt(i) !== 0x0a && src.charCodeAt(i) !== 0x0d) {
          i++;
        }
        continue;
      }

      // Literal string (...) with balanced parens and escapes
      if (ch === 0x28) {
        const start = i;
        let depth = 1;
        i++;
        while (i < len && depth > 0) {
          const c = src.charCodeAt(i);
          if (c === 0x5c) {
            i += 2; // skip escaped char
            continue;
          }
          if (c === 0x28) depth++;
          else if (c === 0x29) depth--;
          i++;
        }
        tokens.push({ type: 'string', raw: src.slice(start, i), start, end: i });
        continue;
      }

      // Dict << ... >> or Hex string <...>
      if (ch === 0x3c) {
        if (i + 1 < len && src.charCodeAt(i + 1) === 0x3c) {
          tokens.push({ type: 'dict_open', raw: '<<', start: i, end: i + 2 });
          i += 2;
          continue;
        }
        const start = i;
        i++;
        while (i < len && src.charCodeAt(i) !== 0x3e) {
          i++;
        }
        if (i < len) i++;
        tokens.push({ type: 'hex_string', raw: src.slice(start, i), start, end: i });
        continue;
      }

      if (ch === 0x3e && i + 1 < len && src.charCodeAt(i + 1) === 0x3e) {
        tokens.push({ type: 'dict_close', raw: '>>', start: i, end: i + 2 });
        i += 2;
        continue;
      }

      // Array [ ... ] (note: we parse nested array tokens as a single grouped 'array' token for TJ operands)
      if (ch === 0x5b) {
        const start = i;
        let depth = 1;
        i++;
        while (i < len && depth > 0) {
          const c = src.charCodeAt(i);
          if (c === 0x28) {
            // literal string inside array
            let sDepth = 1;
            i++;
            while (i < len && sDepth > 0) {
              const sc = src.charCodeAt(i);
              if (sc === 0x5c) {
                i += 2;
                continue;
              }
              if (sc === 0x28) sDepth++;
              else if (sc === 0x29) sDepth--;
              i++;
            }
            continue;
          }
          if (c === 0x5b) depth++;
          else if (c === 0x5d) depth--;
          i++;
        }
        tokens.push({ type: 'array', raw: src.slice(start, i), start, end: i });
        continue;
      }

      // Name /...
      if (ch === 0x2f) {
        const start = i;
        i++;
        while (i < len && !isWhitespace(src.charCodeAt(i)) && !isDelimiter(src.charCodeAt(i))) {
          i++;
        }
        tokens.push({ type: 'name', raw: src.slice(start, i), start, end: i });
        continue;
      }

      // Number or Keyword/Operator
      const start = i;
      while (i < len && !isWhitespace(src.charCodeAt(i)) && !isDelimiter(src.charCodeAt(i))) {
        i++;
      }
      const raw = src.slice(start, i);

      // Handle inline image BI ... ID <binary> EI safely so binary data isn't misparsed as operators
      if (raw === 'ID') {
        tokens.push({ type: 'op', raw, start, end: i });
        // Skip single whitespace after ID, then scan until whitespace + 'EI' + whitespace/delimiter
        if (i < len && isWhitespace(src.charCodeAt(i))) i++;
        const dataStart = i;
        while (i + 2 < len) {
          if (
            isWhitespace(src.charCodeAt(i)) &&
            src.charCodeAt(i + 1) === 0x45 && // 'E'
            src.charCodeAt(i + 2) === 0x49 && // 'I'
            (i + 3 >= len || isWhitespace(src.charCodeAt(i + 3)) || isDelimiter(src.charCodeAt(i + 3)))
          ) {
            tokens.push({ type: 'inline_image_data', raw: '', start: dataStart, end: i });
            tokens.push({ type: 'op', raw: 'EI', start: i + 1, end: i + 3 });
            i += 3;
            break;
          }
          i++;
        }
        continue;
      }

      if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(raw)) {
        tokens.push({ type: 'number', value: parseFloat(raw), raw, start, end: i });
      } else {
        tokens.push({ type: 'op', raw, start, end: i });
      }
    }

    return tokens;
  }

  function estimateGlyphAdvanceCount(rawToken) {
    if (!rawToken) return 1;
    if (rawToken.startsWith('<')) {
      const hex = rawToken.slice(1, -1).replace(/\s+/g, '');
      // 4 hex chars per CID glyph, or 2 per byte
      return Math.max(1, hex.length >= 4 ? Math.ceil(hex.length / 4) : Math.ceil(hex.length / 2));
    }
    if (rawToken.startsWith('(')) {
      const inner = rawToken.slice(1, -1);
      return Math.max(1, inner.length);
    }
    return 1;
  }

  function estimateArrayWidthFactor(arrayRaw) {
    // Returns estimated width in ems for a TJ array
    const inner = arrayRaw.slice(1, -1);
    const subTokens = tokenizeContentStream(inner);
    let ems = 0;
    for (const t of subTokens) {
      if (t.type === 'number') {
        ems -= t.value / 1000;
      } else if (t.type === 'string' || t.type === 'hex_string') {
        ems += estimateGlyphAdvanceCount(t.raw) * 0.8;
      }
    }
    return Math.max(0.5, ems);
  }

  // Parse all text-showing operators in a content stream with full Graphics & Text State tracking
  function parseTextOperations(src) {
    const tokens = tokenizeContentStream(src);
    const textOps = [];
    const stateStack = [];

    let ctm = [1, 0, 0, 1, 0, 0];
    let fillColor = [0, 0, 0];
    let inText = false;
    let tm = [1, 0, 0, 1, 0, 0];
    let tlm = [1, 0, 0, 1, 0, 0];
    let fontName = '/F1';
    let fontSize = 12;
    let leading = 0;
    let charSpace = 0;
    let wordSpace = 0;
    let hScale = 1;
    let textRise = 0;

    let operands = [];

    for (let idx = 0; idx < tokens.length; idx++) {
      const tok = tokens[idx];

      if (tok.type !== 'op') {
        operands.push(tok);
        continue;
      }

      const op = tok.raw;

      switch (op) {
        case 'q':
          stateStack.push({
            ctm: [...ctm],
            fillColor: [...fillColor],
            fontName,
            fontSize,
            leading,
            charSpace,
            wordSpace,
            hScale,
            textRise
          });
          break;

        case 'Q':
          if (stateStack.length > 0) {
            const prev = stateStack.pop();
            ctm = prev.ctm;
            fillColor = prev.fillColor;
            fontName = prev.fontName;
            fontSize = prev.fontSize;
            leading = prev.leading;
            charSpace = prev.charSpace;
            wordSpace = prev.wordSpace;
            hScale = prev.hScale;
            textRise = prev.textRise;
          }
          break;

        case 'cm':
          if (operands.length >= 6) {
            const m = operands.slice(-6).map((o) => Number(o.value ?? o.raw) || 0);
            ctm = multiplyMatrix(m, ctm);
          }
          break;

        case 'g':
          if (operands.length >= 1) {
            const g = Math.max(0, Math.min(1, Number(operands[operands.length - 1].value ?? 0)));
            fillColor = [g, g, g];
          }
          break;

        case 'rg':
          if (operands.length >= 3) {
            const [r, g, b] = operands.slice(-3).map((o) => Math.max(0, Math.min(1, Number(o.value ?? 0))));
            fillColor = [r, g, b];
          }
          break;

        case 'k':
          if (operands.length >= 4) {
            const [c, m, y, k] = operands.slice(-4).map((o) => Math.max(0, Math.min(1, Number(o.value ?? 0))));
            fillColor = [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)];
          }
          break;

        case 'sc':
        case 'scn':
          if (operands.length === 3) {
            const [r, g, b] = operands.map((o) => Math.max(0, Math.min(1, Number(o.value ?? 0))));
            fillColor = [r, g, b];
          } else if (operands.length === 1 && operands[0].type === 'number') {
            const g = Math.max(0, Math.min(1, Number(operands[0].value ?? 0)));
            fillColor = [g, g, g];
          }
          break;

        case 'BT':
          inText = true;
          tm = [1, 0, 0, 1, 0, 0];
          tlm = [1, 0, 0, 1, 0, 0];
          break;

        case 'ET':
          inText = false;
          break;

        case 'Tf':
          if (operands.length >= 2) {
            fontName = operands[operands.length - 2].raw;
            fontSize = Number(operands[operands.length - 1].value ?? operands[operands.length - 1].raw) || 12;
          }
          break;

        case 'TL':
          if (operands.length >= 1) {
            leading = Number(operands[operands.length - 1].value ?? 0) || 0;
          }
          break;

        case 'Tc':
          if (operands.length >= 1) {
            charSpace = Number(operands[operands.length - 1].value ?? 0) || 0;
          }
          break;

        case 'Tw':
          if (operands.length >= 1) {
            wordSpace = Number(operands[operands.length - 1].value ?? 0) || 0;
          }
          break;

        case 'Tz':
          if (operands.length >= 1) {
            hScale = (Number(operands[operands.length - 1].value ?? 100) || 100) / 100;
          }
          break;

        case 'Ts':
          if (operands.length >= 1) {
            textRise = Number(operands[operands.length - 1].value ?? 0) || 0;
          }
          break;

        case 'Td':
          if (operands.length >= 2) {
            const tx = Number(operands[operands.length - 2].value ?? 0) || 0;
            const ty = Number(operands[operands.length - 1].value ?? 0) || 0;
            tlm = multiplyMatrix([1, 0, 0, 1, tx, ty], tlm);
            tm = [...tlm];
          }
          break;

        case 'TD':
          if (operands.length >= 2) {
            const tx = Number(operands[operands.length - 2].value ?? 0) || 0;
            const ty = Number(operands[operands.length - 1].value ?? 0) || 0;
            leading = -ty;
            tlm = multiplyMatrix([1, 0, 0, 1, tx, ty], tlm);
            tm = [...tlm];
          }
          break;

        case 'Tm':
          if (operands.length >= 6) {
            const m = operands.slice(-6).map((o) => Number(o.value ?? o.raw) || 0);
            tm = [...m];
            tlm = [...m];
          }
          break;

        case 'T*':
          tlm = multiplyMatrix([1, 0, 0, 1, 0, -leading], tlm);
          tm = [...tlm];
          break;

        case 'Tj':
        case 'TJ':
        case "'":
        case '"': {
          if (operands.length === 0) break;

          if (op === "'") {
            tlm = multiplyMatrix([1, 0, 0, 1, 0, -leading], tlm);
            tm = [...tlm];
          } else if (op === '"' && operands.length >= 3) {
            wordSpace = Number(operands[operands.length - 3].value ?? 0) || 0;
            charSpace = Number(operands[operands.length - 2].value ?? 0) || 0;
            tlm = multiplyMatrix([1, 0, 0, 1, 0, -leading], tlm);
            tm = [...tlm];
          }

          const neededOperands = op === '"' ? Math.min(3, operands.length) : 1;
          const firstOperand = operands[operands.length - neededOperands];
          const textOperand = operands[operands.length - 1];

          const worldMatrix = multiplyMatrix(tm, ctm);
          const userX = worldMatrix[4];
          const userY = worldMatrix[5];
          const scaleY = Math.hypot(worldMatrix[2], worldMatrix[3]) || 1;
          const effectiveFontSize = Math.abs(fontSize) * scaleY;

          const tmBefore = [...tm];
          const tlmBefore = [...tlm];

          let estWidthEms = 1;
          if (op === 'TJ' && textOperand.type === 'array') {
            estWidthEms = estimateArrayWidthFactor(textOperand.raw);
          } else {
            estWidthEms = estimateGlyphAdvanceCount(textOperand.raw) * 0.8;
          }

          const advanceLocalX = estWidthEms * fontSize * hScale;
          tm = multiplyMatrix([1, 0, 0, 1, advanceLocalX, 0], tm);

          textOps.push({
            id: textOps.length,
            op,
            spanStart: firstOperand.start,
            spanEnd: tok.end,
            operandRaw: textOperand.raw,
            x: userX,
            y: userY,
            effectiveFontSize,
            estWidthUser: estWidthEms * effectiveFontSize,
            inText,
            ctm: [...ctm],
            tmBefore,
            tlmBefore,
            tmAfter: [...tm],
            tlmAfter: [...tlm],
            fontName,
            fontSize,
            leading,
            charSpace,
            wordSpace,
            hScale,
            textRise,
            fillColor: [...fillColor],
            extraOperands: op === '"' ? operands.slice(-3, -1).map((o) => o.raw) : []
          });
          break;
        }
      }

      operands = [];
    }

    return textOps;
  }

  // Helper to get uncompressed content stream bytes from a PDFPage
  function getPageUncompressedStream(pdfDoc, page, PDFLib) {
    const { PDFArray, PDFRawStream, PDFRef, decodePDFRawStream } = PDFLib;
    const contents = page.node.Contents();
    if (!contents) return new Uint8Array(0);

    const decodeOne = (item) => {
      const stream = item instanceof PDFRef ? pdfDoc.context.lookup(item) : item;
      if (stream instanceof PDFRawStream) {
        return decodePDFRawStream(stream).decode();
      }
      return new Uint8Array(0);
    };

    if (contents instanceof PDFArray) {
      const chunks = [];
      let total = 0;
      for (let i = 0; i < contents.size(); i++) {
        const bytes = decodeOne(contents.get(i));
        if (bytes.length > 0) {
          chunks.push(bytes);
          total += bytes.length + 1;
        }
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.length;
        merged[offset++] = 0x0a; // newline separator
      }
      return merged;
    }

    return decodeOne(contents);
  }

  function setPageCompressedStream(pdfDoc, page, uncompressedBytes, PDFLib) {
    const { PDFName } = PDFLib;
    const newStream = pdfDoc.context.flateStream(uncompressedBytes);
    const ref = pdfDoc.context.register(newStream);
    page.node.set(PDFName.of('Contents'), pdfDoc.context.obj([ref]));
  }

  function rgbToHex(rgbArr) {
    if (!Array.isArray(rgbArr) || rgbArr.length < 3) return '#000000';
    const toHex = (v) =>
      Math.max(0, Math.min(255, Math.round(v * 255)))
        .toString(16)
        .padStart(2, '0');
    return `#${toHex(rgbArr[0])}${toHex(rgbArr[1])}${toHex(rgbArr[2])}`;
  }

  function hexToRgbNormalized(hex) {
    const clean = (hex || '#000000').replace('#', '');
    if (clean.length !== 6) return [0, 0, 0];
    return [
      parseInt(clean.slice(0, 2), 16) / 255,
      parseInt(clean.slice(2, 4), 16) / 255,
      parseInt(clean.slice(4, 6), 16) / 255
    ];
  }

  function formatNum(n) {
    if (!Number.isFinite(n)) return '0';
    const fixed = n.toFixed(4);
    return fixed.replace(/\.?0+$/, '') || '0';
  }

  // Match pdf.js text items on a page to the PDF Content Stream text operators
  function mapPdfJsItemsToStreamOps(pdfJsItems, streamOps) {
    // Each pdfJsItem has: { id, str, x, y, width, height, fontSize }
    // Returns mapping: opId -> array of pdfJsItems, and attaches matchedOpIds & color to each pdfJsItem
    const opToItems = new Map();
    for (const op of streamOps) {
      opToItems.set(op.id, []);
    }

    for (const item of pdfJsItems) {
      item.matchedOpIds = [];
      const itemH = Math.max(4, item.fontSize || item.height || 12);
      const yTol = itemH * 0.85;
      const itemLeft = item.x - itemH * 0.6;
      const itemRight = item.x + Math.max(item.width || itemH, itemH * 0.5) + itemH * 0.6;

      // 1. Find all streamOps on the same baseline whose x falls within [itemLeft, itemRight]
      const directMatches = streamOps.filter((op) => {
        const dy = Math.abs(op.y - item.y);
        if (dy > yTol) return false;
        return op.x >= itemLeft && op.x <= itemRight;
      });

      if (directMatches.length > 0) {
        for (const op of directMatches) {
          item.matchedOpIds.push(op.id);
          opToItems.get(op.id).push(item);
        }
        item.detectedColor = rgbToHex(directMatches[0].fillColor);
        continue;
      }

      // 2. Fallback: find closest streamOp on the same baseline whose horizontal span covers item.x
      let bestOp = null;
      let bestDist = Infinity;
      for (const op of streamOps) {
        const dy = Math.abs(op.y - item.y);
        if (dy > yTol * 1.4) continue;
        const dx = item.x >= op.x ? item.x - op.x : (op.x - item.x) * 2.5;
        const score = dy * 3 + dx;
        if (score < bestDist && dx <= Math.max(op.estWidthUser * 2.5, 250)) {
          bestDist = score;
          bestOp = op;
        }
      }

      if (bestOp) {
        item.matchedOpIds.push(bestOp.id);
        opToItems.get(bestOp.id).push(item);
        item.detectedColor = rgbToHex(bestOp.fillColor);
      } else {
        item.detectedColor = '#000000';
      }
    }

    return opToItems;
  }

  /**
   * Apply direct text edits, true text deletions, added text, and stamps to a PDF document.
   *
   * @param {Uint8Array} originalPdfBytes - Original PDF file bytes
   * @param {Object} pageEditsMap - Map of pageIndex (0-based) -> {
   *   textItems: Array<{ id, originalStr, currentStr, deleted, x, y, width, height, fontSize, color }>,
   *   addedTexts: Array<{ text, x, y, fontSize, color }>,
   *   addedStamps: Array<{ pngBytes, x, y, width, height }>
   * }
   * @param {Object} options - { PDFLib, fontkit, japaneseFontBytes, pageOrder }
   */
  async function applyDirectEditsToPdf(originalPdfBytes, pageEditsMap, options) {
    const {
      PDFLib,
      fontkit,
      japaneseFontBytes,
      pageOrder,
      canvasBackgroundOnly = false,
      stripAllTextForBackground = false
    } = options;
    const { PDFDocument, PDFName, degrees } = PDFLib;

    const pdfDoc = await PDFDocument.load(originalPdfBytes, { ignoreEncryption: true });
    if (fontkit && !canvasBackgroundOnly) {
      pdfDoc.registerFontkit(fontkit);
    }

    let customFont = null;
    const ensureCustomFont = async () => {
      if (canvasBackgroundOnly) return null;
      if (!customFont && japaneseFontBytes) {
        customFont = await pdfDoc.embedFont(japaneseFontBytes, { subset: true });
      }
      return customFont;
    };

    const pages = pdfDoc.getPages();

    for (let pageIdx = 0; pageIdx < pages.length; pageIdx++) {
      const editState = pageEditsMap[pageIdx];
      if (!editState) continue;

      const page = pages[pageIdx];
      const textItems = editState.textItems || [];
      const addedTexts = editState.addedTexts || [];
      const addedStamps = editState.addedStamps || [];

      if (stripAllTextForBackground) {
        // Strip all matched text operators so the canvas renders only tables/lines/graphics
        const rawBytes = getPageUncompressedStream(pdfDoc, page, PDFLib);
        const srcLatin1 = bytesToLatin1(rawBytes);
        const streamOps = parseTextOperations(srcLatin1);
        const opsReverse = [...streamOps].sort((a, b) => b.spanStart - a.spanStart);
        let modifiedLatin1 = srcLatin1;
        for (const op of opsReverse) {
          let rep = '() Tj';
          if (op.op === "'") rep = 'T* () Tj';
          else if (op.op === '"') {
            const [aw = '0', ac = '0'] = op.extraOperands;
            rep = `${aw} Tw ${ac} Tc T* () Tj`;
          }
          modifiedLatin1 =
            modifiedLatin1.slice(0, op.spanStart) + rep + modifiedLatin1.slice(op.spanEnd);
        }
        setPageCompressedStream(pdfDoc, page, latin1ToBytes(modifiedLatin1), PDFLib);
        continue;
      }

      const modifiedOrDeletedItems = textItems.filter(
        (it) =>
          it.deleted ||
          (canvasBackgroundOnly && it.isFocused) ||
          (typeof it.currentStr === 'string' && it.currentStr !== it.originalStr)
      );

      if (modifiedOrDeletedItems.length > 0) {
        const rawBytes = getPageUncompressedStream(pdfDoc, page, PDFLib);
        const srcLatin1 = bytesToLatin1(rawBytes);
        const streamOps = parseTextOperations(srcLatin1);
        const opToItems = mapPdfJsItemsToStreamOps(textItems, streamOps);

        // Identify all stream operator IDs affected by modified/deleted items
        const affectedOpIds = new Set();
        for (const item of modifiedOrDeletedItems) {
          for (const opId of item.matchedOpIds || []) {
            affectedOpIds.add(opId);
          }
        }

        if (affectedOpIds.size > 0) {
          const font = await ensureCustomFont();
          let fontResourceKey = null;

          if (font) {
            // Register the embedded font in this page's /Resources -> /Font dictionary
            page.node.normalize();
            const resources = page.node.Resources();
            let fontDict = resources.lookup(PDFName.of('Font'));
            if (!fontDict) {
              fontDict = pdfDoc.context.obj({});
              resources.set(PDFName.of('Font'), fontDict);
            }
            fontResourceKey = '/F_DPE_JP';
            fontDict.set(PDFName.of('F_DPE_JP'), font.ref);
          }

          // For each affected streamOp, determine which items mapped to it should be rendered at that stream position.
          // To avoid duplicating an item that mapped to multiple ops, assign each item to its FIRST matched affected opId.
          const opIdToRenderItems = new Map();
          for (const opId of affectedOpIds) {
            opIdToRenderItems.set(opId, []);
          }

          // Any item (modified OR unedited sibling) that shares an affectedOpId must be accounted for
          const itemsSharingAffectedOps = new Set();
          for (const opId of affectedOpIds) {
            for (const item of opToItems.get(opId) || []) {
              itemsSharingAffectedOps.add(item);
            }
          }

          for (const item of itemsSharingAffectedOps) {
            if (item.deleted) continue;
            const textToDraw =
              typeof item.currentStr === 'string' ? item.currentStr : item.originalStr;
            if (!textToDraw || textToDraw.length === 0) continue;

            const primaryOpId = (item.matchedOpIds || []).find((id) => affectedOpIds.has(id));
            if (primaryOpId !== undefined) {
              opIdToRenderItems.get(primaryOpId).push(item);
            }
          }

          // Build replacements sorted in reverse order of spanStart so byte offsets remain valid
          const opsToReplace = streamOps
            .filter((op) => affectedOpIds.has(op.id))
            .sort((a, b) => b.spanStart - a.spanStart);

          let modifiedLatin1 = srcLatin1;

          for (const op of opsToReplace) {
            const itemsToEmit = opIdToRenderItems.get(op.id) || [];
            const pieces = [];

            // Preserve line-feed side effects of ' and " operators
            if (op.op === "'") {
              pieces.push('T* () Tj');
            } else if (op.op === '"') {
              const [aw = '0', ac = '0'] = op.extraOperands;
              pieces.push(`${aw} Tw ${ac} Tc T* () Tj`);
            } else {
              pieces.push('() Tj');
            }

            // Emit replacement text items right in-place inside the BT...ET block!
            if (itemsToEmit.length > 0 && font && fontResourceKey) {
              const invCtm = invertMatrix(op.ctm);

              for (const item of itemsToEmit) {
                const textStr =
                  typeof item.currentStr === 'string' ? item.currentStr : item.originalStr;
                const lines = textStr.split(/\r?\n/);
                const [r, g, b] = hexToRgbNormalized(item.color || item.detectedColor || '#000000');

                // Convert User Space (item.x, item.y) to current CTM local space
                const localX = item.x * invCtm[0] + item.y * invCtm[2] + invCtm[4];
                const localY = item.x * invCtm[1] + item.y * invCtm[3] + invCtm[5];
                const ctmScaleY = Math.hypot(op.ctm[2], op.ctm[3]) || 1;
                const localFontSize = (item.fontSize || op.effectiveFontSize || 12) / ctmScaleY;

                pieces.push(
                  `${fontResourceKey} ${formatNum(localFontSize)} Tf`,
                  `${formatNum(r)} ${formatNum(g)} ${formatNum(b)} rg`,
                  `0 Tc 0 Tw 100 Tz 0 Ts`
                );

                for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
                  const lineText = lines[lineIdx];
                  if (!lineText) continue;
                  const hexEncoded = font.encodeText(lineText).toString();
                  const lineY = localY - lineIdx * localFontSize * 1.25;
                  pieces.push(`1 0 0 1 ${formatNum(localX)} ${formatNum(lineY)} Tm`);
                  pieces.push(`${hexEncoded} Tj`);
                }
              }

              // Restore exact text & graphics state for subsequent operators in this BT...ET block
              const [fr, fg, fb] = op.fillColor;
              pieces.push(
                `${op.fontName} ${formatNum(op.fontSize)} Tf`,
                `${formatNum(fr)} ${formatNum(fg)} ${formatNum(fb)} rg`,
                `${formatNum(op.charSpace)} Tc ${formatNum(op.wordSpace)} Tw ${formatNum(op.hScale * 100)} Tz ${formatNum(op.textRise)} Ts`,
                `${op.tlmAfter.map(formatNum).join(' ')} Tm`
              );

              // Also restore any horizontal offset between tlmAfter and tmAfter
              const invTlm = invertMatrix(op.tlmAfter);
              const relMatrix = multiplyMatrix(op.tmAfter, invTlm);
              const dxLocal = relMatrix[4];
              if (Math.abs(dxLocal) > 0.01 && Math.abs(op.fontSize) > 0.001) {
                const tjAdjust = -Math.round((dxLocal / (op.fontSize * op.hScale)) * 1000);
                if (tjAdjust !== 0) {
                  pieces.push(`[ ${tjAdjust} ] TJ`);
                }
              }
            } else {
              // Pure deletion: preserve horizontal advance in case the next Tj has no explicit Td/Tm
              const invTlm = invertMatrix(op.tlmBefore);
              const relAfter = multiplyMatrix(op.tmAfter, invTlm);
              const relBefore = multiplyMatrix(op.tmBefore, invTlm);
              const advanceDx = relAfter[4] - relBefore[4];
              if (Math.abs(advanceDx) > 0.01 && Math.abs(op.fontSize) > 0.001) {
                const tjAdjust = -Math.round((advanceDx / (op.fontSize * op.hScale)) * 1000);
                if (tjAdjust !== 0) {
                  pieces.push(`[ ${tjAdjust} ] TJ`);
                }
              }
            }

            const replacementChunk = pieces.join(' ');
            modifiedLatin1 =
              modifiedLatin1.slice(0, op.spanStart) +
              replacementChunk +
              modifiedLatin1.slice(op.spanEnd);
          }

          setPageCompressedStream(pdfDoc, page, latin1ToBytes(modifiedLatin1), PDFLib);
        }
      }

      // Draw newly added free text boxes
      if (!canvasBackgroundOnly && addedTexts.length > 0) {
        const font = await ensureCustomFont();
        for (const item of addedTexts) {
          if (!item.text || !item.text.trim()) continue;
          const [r, g, b] = hexToRgbNormalized(item.color || '#000000');
          const size = item.fontSize || 14;
          const lines = item.text.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            if (!lines[i]) continue;
            page.drawText(lines[i], {
              x: item.x,
              y: item.y - i * size * 1.25,
              size,
              font,
              color: PDFLib.rgb(r, g, b)
            });
          }
        }
      }

      // Draw added stamps / images
      if (!canvasBackgroundOnly && addedStamps.length > 0) {
        for (const stamp of addedStamps) {
          if (!stamp.pngBytes) continue;
          const pngImage = await pdfDoc.embedPng(stamp.pngBytes);
          page.drawImage(pngImage, {
            x: stamp.x,
            y: stamp.y,
            width: stamp.width,
            height: stamp.height
          });
        }
      }
    }

    // Apply page reordering, rotation, or deletion if specified in pageOrder
    // pageOrder is an array of { originalIndex, rotationDelta }
    if (Array.isArray(pageOrder) && pageOrder.length > 0) {
      const outDoc = await PDFDocument.create();
      const sourceIndices = pageOrder.map((p) => p.originalIndex);
      const copiedPages = await outDoc.copyPages(pdfDoc, sourceIndices);
      for (let i = 0; i < copiedPages.length; i++) {
        const p = copiedPages[i];
        const rotDelta = pageOrder[i].rotationDelta || 0;
        if (rotDelta !== 0) {
          const currentRot = p.getRotation().angle || 0;
          p.setRotation(degrees((currentRot + rotDelta) % 360));
        }
        outDoc.addPage(p);
      }
      return await outDoc.save();
    }

    return await pdfDoc.save();
  }

  return {
    tokenizeContentStream,
    parseTextOperations,
    mapPdfJsItemsToStreamOps,
    applyDirectEditsToPdf,
    rgbToHex,
    hexToRgbNormalized
  };
});
