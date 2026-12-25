/* ============================================================================
   AMZEICHNEN.CH — QR-CODE & A6 300g/m² ARCHIVZERTIFIKAT PDF GENERATOR
   Reines Browser-JS ohne externe Abhängigkeiten (100% offline/PWA-fähig).
   ============================================================================ */
(function (global) {
  'use strict';

  // --------------------------------------------------------------------------
  // 1. PURE-JS ISO/IEC 18004 QR-CODE ENCODER (BYTE MODE, EC LEVEL M, v1..v10)
  // --------------------------------------------------------------------------
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (function initGalois() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_EXP[i + 255] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(ecLen) {
    let poly = [1];
    for (let i = 0; i < ecLen; i++) {
      const next = new Array(poly.length + 1).fill(0);
      const root = GF_EXP[i];
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], root);
      }
      poly = next;
    }
    return poly;
  }

  function rsComputeEc(dataBytes, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const work = new Uint8Array(dataBytes.length + ecLen);
    work.set(dataBytes, 0);
    for (let i = 0; i < dataBytes.length; i++) {
      const coef = work[i];
      if (coef !== 0) {
        for (let j = 0; j < gen.length; j++) {
          work[i + j] ^= gfMul(gen[j], coef);
        }
      }
    }
    return work.slice(dataBytes.length);
  }

  // Version 1..10 bei Error Correction Level M (ISO 18004)
  // Jeder Eintrag: { blocks: [[total, data], ...], align: [...] }
  const QR_M_SPECS = {
    1:  { blocks: [[26, 16]], align: [] },
    2:  { blocks: [[44, 28]], align: [6, 18] },
    3:  { blocks: [[70, 44]], align: [6, 22] },
    4:  { blocks: [[50, 32], [50, 32]], align: [6, 26] },
    5:  { blocks: [[67, 43], [67, 43]], align: [6, 30] },
    6:  { blocks: [[43, 27], [43, 27], [43, 27], [43, 27]], align: [6, 34] },
    7:  { blocks: [[49, 31], [49, 31], [49, 31], [49, 31]], align: [6, 22, 38] },
    8:  { blocks: [[60, 38], [60, 38], [61, 39], [61, 39]], align: [6, 24, 42] },
    9:  { blocks: [[58, 36], [58, 36], [58, 36], [59, 37], [59, 37]], align: [6, 26, 46] },
    10: { blocks: [[69, 43], [69, 43], [69, 43], [69, 43], [70, 44]], align: [6, 28, 50] }
  };

  // Vorberechnete BCH(15,5) Format-Info für EC Level M (0b00) + Maske 0..7
  const FORMAT_M_BITS = [0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0];
  // Vorberechnete BCH(18,6) Version-Info für Version 7..10
  const VERSION_BITS = { 7: 0x7c94, 8: 0x85bc, 9: 0x9a99, 10: 0xa4d3 };

  function pushBits(buf, val, bitLen) {
    for (let i = bitLen - 1; i >= 0; i--) {
      buf.push((val >>> i) & 1);
    }
  }

  function encodeQrDataCodewords(utf8Bytes) {
    let chosenVer = 0;
    let totalDataCodewords = 0;
    for (let v = 1; v <= 10; v++) {
      const dataSum = QR_M_SPECS[v].blocks.reduce((acc, b) => acc + b[1], 0);
      const countBits = v < 10 ? 8 : 16;
      const neededBits = 4 + countBits + utf8Bytes.length * 8;
      if (dataSum * 8 >= neededBits) {
        chosenVer = v;
        totalDataCodewords = dataSum;
        break;
      }
    }
    if (!chosenVer) {
      throw new Error('QR-Text überschreitet Version-10-Kapazität (max. ~213 Bytes).');
    }

    const bits = [];
    const countBits = chosenVer < 10 ? 8 : 16;
    pushBits(bits, 0b0100, 4); // Byte Mode
    pushBits(bits, utf8Bytes.length, countBits);
    for (let i = 0; i < utf8Bytes.length; i++) {
      pushBits(bits, utf8Bytes[i], 8);
    }

    const maxBits = totalDataCodewords * 8;
    const termLen = Math.min(4, maxBits - bits.length);
    for (let i = 0; i < termLen; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const dataBytes = [];
    for (let i = 0; i < bits.length; i += 8) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
      dataBytes.push(b);
    }

    let padIdx = 0;
    while (dataBytes.length < totalDataCodewords) {
      dataBytes.push(padIdx % 2 === 0 ? 0xec : 0x11);
      padIdx++;
    }

    // In RS-Blöcke aufteilen & EC berechnen
    const spec = QR_M_SPECS[chosenVer];
    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;
    let maxDataLen = 0;
    let maxEcLen = 0;
    for (let i = 0; i < spec.blocks.length; i++) {
      const [totalCount, dataCount] = spec.blocks[i];
      const ecCount = totalCount - dataCount;
      const dBlock = new Uint8Array(dataBytes.slice(offset, offset + dataCount));
      offset += dataCount;
      const eBlock = rsComputeEc(dBlock, ecCount);
      dataBlocks.push(dBlock);
      ecBlocks.push(eBlock);
      if (dataCount > maxDataLen) maxDataLen = dataCount;
      if (ecCount > maxEcLen) maxEcLen = ecCount;
    }

    // Codewords interleaven
    const streamBytes = [];
    for (let i = 0; i < maxDataLen; i++) {
      for (let b = 0; b < dataBlocks.length; b++) {
        if (i < dataBlocks[b].length) streamBytes.push(dataBlocks[b][i]);
      }
    }
    for (let i = 0; i < maxEcLen; i++) {
      for (let b = 0; b < ecBlocks.length; b++) {
        if (i < ecBlocks[b].length) streamBytes.push(ecBlocks[b][i]);
      }
    }

    const streamBits = [];
    for (let i = 0; i < streamBytes.length; i++) {
      pushBits(streamBits, streamBytes[i], 8);
    }

    return { version: chosenVer, streamBits };
  }

  function applyQrMaskCheck(maskIdx, r, c) {
    switch (maskIdx) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2 + (r * c) % 3) === 0;
      case 6: return ((r * c) % 2 + (r * c) % 3) % 2 === 0;
      case 7: return ((r + c) % 2 + (r * c) % 3) % 2 === 0;
      default: return false;
    }
  }

  function buildQrMatrixForMask(version, streamBits, maskIdx) {
    const N = 17 + 4 * version;
    const mod = Array.from({ length: N }, () => new Uint8Array(N));
    const res = Array.from({ length: N }, () => new Uint8Array(N));

    function setFunc(r, c, dark) {
      if (r >= 0 && r < N && c >= 0 && c < N) {
        mod[r][c] = dark ? 1 : 0;
        res[r][c] = 1;
      }
    }

    function placeFinder(top, left) {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = top + dr;
          const c = left + dc;
          if (r < 0 || r >= N || c < 0 || c >= N) continue;
          const inCore = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
          const dark = inCore && (
            dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
          );
          setFunc(r, c, dark);
        }
      }
    }

    placeFinder(0, 0);
    placeFinder(0, N - 7);
    placeFinder(N - 7, 0);

    // Alignment Patterns
    const coords = QR_M_SPECS[version].align;
    for (let i = 0; i < coords.length; i++) {
      for (let j = 0; j < coords.length; j++) {
        const cr = coords[i];
        const cc = coords[j];
        if (res[cr][cc]) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
            setFunc(cr + dr, cc + dc, dark);
          }
        }
      }
    }

    // Timing Patterns
    for (let i = 8; i <= N - 9; i++) {
      if (!res[6][i]) setFunc(6, i, i % 2 === 0);
      if (!res[i][6]) setFunc(i, 6, i % 2 === 0);
    }

    // Format Info (EC Level M)
    const fmt = FORMAT_M_BITS[maskIdx];
    for (let i = 0; i < 15; i++) {
      const dark = ((fmt >>> i) & 1) === 1;
      if (i < 6) setFunc(i, 8, dark);
      else if (i < 8) setFunc(i + 1, 8, dark);
      else setFunc(N - 15 + i, 8, dark);

      if (i < 8) setFunc(8, N - i - 1, dark);
      else if (i < 9) setFunc(8, 15 - i, dark);
      else setFunc(8, 15 - i - 1, dark);
    }
    setFunc(N - 8, 8, true);

    // Version Info (>= 7)
    if (version >= 7) {
      const vBits = VERSION_BITS[version];
      for (let i = 0; i < 18; i++) {
        const dark = ((vBits >>> i) & 1) === 1;
        const a = Math.floor(i / 3);
        const b = (i % 3) + N - 11;
        setFunc(a, b, dark);
        setFunc(b, a, dark);
      }
    }

    // Datenbits im Zig-Zag einfügen + Maske direkt anwenden
    let bitIdx = 0;
    let inc = -1;
    let row = N - 1;
    let col = N - 1;
    while (col > 0) {
      if (col === 6) col--;
      while (true) {
        for (let cOffset = 0; cOffset < 2; cOffset++) {
          const cc = col - cOffset;
          if (!res[row][cc]) {
            let bit = bitIdx < streamBits.length ? streamBits[bitIdx] : 0;
            bitIdx++;
            if (applyQrMaskCheck(maskIdx, row, cc)) bit ^= 1;
            mod[row][cc] = bit;
          }
        }
        row += inc;
        if (row < 0 || row >= N) {
          row -= inc;
          inc = -inc;
          break;
        }
      }
      col -= 2;
    }

    return mod;
  }

  function scoreQrPenalty(mod) {
    const N = mod.length;
    let penalty = 0;

    // Regel 1: >= 5 gleiche Module in Folge (Zeilen & Spalten)
    for (let r = 0; r < N; r++) {
      let runRow = 1;
      let runCol = 1;
      for (let c = 1; c < N; c++) {
        if (mod[r][c] === mod[r][c - 1]) {
          runRow++;
          if (runRow === 5) penalty += 3;
          else if (runRow > 5) penalty += 1;
        } else {
          runRow = 1;
        }
        if (mod[c][r] === mod[c - 1][r]) {
          runCol++;
          if (runCol === 5) penalty += 3;
          else if (runCol > 5) penalty += 1;
        } else {
          runCol = 1;
        }
      }
    }

    // Regel 2: 2x2 Blöcke gleicher Farbe
    for (let r = 0; r < N - 1; r++) {
      for (let c = 0; c < N - 1; c++) {
        const v = mod[r][c];
        if (v === mod[r][c + 1] && v === mod[r + 1][c] && v === mod[r + 1][c + 1]) {
          penalty += 3;
        }
      }
    }

    // Regel 3: 1:1:3:1:1 Finder-ähnliche Muster (1011101 + 4 hell davor/danach)
    function hasPattern(arr) {
      let count = 0;
      for (let i = 0; i <= N - 11; i++) {
        const m1 = arr[i] === 1 && arr[i + 1] === 0 && arr[i + 2] === 1 && arr[i + 3] === 1 &&
          arr[i + 4] === 1 && arr[i + 5] === 0 && arr[i + 6] === 1 &&
          arr[i + 7] === 0 && arr[i + 8] === 0 && arr[i + 9] === 0 && arr[i + 10] === 0;
        const m2 = arr[i] === 0 && arr[i + 1] === 0 && arr[i + 2] === 0 && arr[i + 3] === 0 &&
          arr[i + 4] === 1 && arr[i + 5] === 0 && arr[i + 6] === 1 &&
          arr[i + 7] === 1 && arr[i + 8] === 1 && arr[i + 9] === 0 && arr[i + 10] === 1;
        if (m1 || m2) count++;
      }
      return count;
    }
    const colTmp = new Uint8Array(N);
    for (let r = 0; r < N; r++) {
      penalty += hasPattern(mod[r]) * 40;
      for (let k = 0; k < N; k++) colTmp[k] = mod[k][r];
      penalty += hasPattern(colTmp) * 40;
    }

    // Regel 4: Dunkel-Anteil
    let darkCount = 0;
    for (let r = 0; r < N; r++) {
      for (let c = 0; c < N; c++) darkCount += mod[r][c];
    }
    const ratio = (darkCount * 100) / (N * N);
    const prev5 = Math.abs(Math.floor(ratio / 5) * 5 - 50) / 5;
    const next5 = Math.abs(Math.ceil(ratio / 5) * 5 - 50) / 5;
    penalty += Math.min(prev5, next5) * 10;

    return penalty;
  }

  function encodeQrMatrix(text) {
    const utf8 = new TextEncoder().encode(String(text || 'https://amzeichnen.ch/'));
    const { version, streamBits } = encodeQrDataCodewords(utf8);
    let bestMod = null;
    let bestPenalty = Infinity;
    for (let m = 0; m < 8; m++) {
      const candidate = buildQrMatrixForMask(version, streamBits, m);
      const pen = scoreQrPenalty(candidate);
      if (pen < bestPenalty) {
        bestPenalty = pen;
        bestMod = candidate;
      }
    }
    return { version, size: bestMod.length, modules: bestMod };
  }

  function createQrDataUrl(text, modulePx = 6, quietModules = 2) {
    const { size, modules } = encodeQrMatrix(text);
    const total = (size + quietModules * 2) * modulePx;
    const c = document.createElement('canvas');
    c.width = total;
    c.height = total;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, total, total);
    ctx.fillStyle = '#000000';
    for (let r = 0; r < size; r++) {
      for (let col = 0; col < size; col++) {
        if (modules[r][col]) {
          ctx.fillRect(
            (quietModules + col) * modulePx,
            (quietModules + r) * modulePx,
            modulePx,
            modulePx
          );
        }
      }
    }
    return c.toDataURL('image/png');
  }

  function drawQrOnCanvas(ctx, text, x, y, boxSizePx, quietModules = 2) {
    const { size, modules } = encodeQrMatrix(text);
    const totalModules = size + quietModules * 2;
    const modPx = Math.max(1, Math.floor(boxSizePx / totalModules));
    const drawnSize = totalModules * modPx;
    const ox = Math.round(x + (boxSizePx - drawnSize) / 2);
    const oy = Math.round(y + (boxSizePx - drawnSize) / 2);

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(x, y, boxSizePx, boxSizePx);
    ctx.fillStyle = '#000000';
    for (let r = 0; r < size; r++) {
      for (let col = 0; col < size; col++) {
        if (modules[r][col]) {
          ctx.fillRect(
            ox + (quietModules + col) * modPx,
            oy + (quietModules + r) * modPx,
            modPx,
            modPx
          );
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // 2. SAUBERER %PDF-1.4 BUILDER (EXAKTE MM-MASSE FÜR DRUCK)
  // --------------------------------------------------------------------------
  function buildSingleImagePdf(jpegDataUrl, imgPxW, imgPxH, pageWmm, pageHmm) {
    const PT_PER_MM = 72 / 25.4;
    const pageW = (pageWmm * PT_PER_MM).toFixed(3);
    const pageH = (pageHmm * PT_PER_MM).toFixed(3);

    const b64 = jpegDataUrl.split(',')[1];
    const binStr = atob(b64);
    const jpegBytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) jpegBytes[i] = binStr.charCodeAt(i);

    const contentStream = `q\n${pageW} 0 0 ${pageH} 0 0 cm\n/Im1 Do\nQ\n`;
    const enc = new TextEncoder();
    const parts = [];
    const offsets = [0];
    let byteLen = 0;

    function pushBytes(u8) {
      parts.push(u8);
      byteLen += u8.length;
    }
    function pushStr(s) {
      pushBytes(enc.encode(s));
    }

    pushStr('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');

    offsets.push(byteLen);
    pushStr('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

    offsets.push(byteLen);
    pushStr('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');

    offsets.push(byteLen);
    pushStr(
      `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] ` +
      `/Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n`
    );

    offsets.push(byteLen);
    pushStr(
      `4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${imgPxW} /Height ${imgPxH} ` +
      `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`
    );
    pushBytes(jpegBytes);
    pushStr('\nendstream\nendobj\n');

    const contentBytes = enc.encode(contentStream);
    offsets.push(byteLen);
    pushStr(`5 0 obj\n<< /Length ${contentBytes.length} >>\nstream\n`);
    pushBytes(contentBytes);
    pushStr('\nendstream\nendobj\n');

    const xrefStart = byteLen;
    pushStr(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
    for (let i = 1; i < offsets.length; i++) {
      pushStr(String(offsets[i]).padStart(10, '0') + ' 00000 n \n');
    }
    pushStr(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`);

    return new Blob(parts, { type: 'application/pdf' });
  }

  // --------------------------------------------------------------------------
  // 3. A6 300g/m² ARCHIVZERTIFIKAT RENDERER (300 DPI: 1240 x 1748 px)
  // --------------------------------------------------------------------------
  async function loadSafeCanvasImage(url) {
    if (!url || typeof url !== 'string') return null;
    try {
      if (url.startsWith('data:image/')) {
        return await new Promise((resolve) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = () => resolve(null);
          img.src = url;
        });
      }
      let res = await fetch(url, { mode: 'cors' }).catch(() => null);
      if (!res || !res.ok || res.type === 'opaque') {
        const bustUrl = `${url}${url.includes('?') ? '&' : '?'}cors_t=${Date.now()}`;
        res = await fetch(bustUrl, { mode: 'cors', cache: 'no-store' });
      }
      if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : 'err'));
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      const img = await new Promise((resolve) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => resolve(null);
        el.src = objUrl;
      });
      URL.revokeObjectURL(objUrl);
      return img;
    } catch (_e) {
      return await new Promise((resolve) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => resolve(img);
        img.onerror = () => resolve(null);
        img.src = url;
      });
    }
  }

  function wrapLines(ctx, text, maxWidth, maxLines = 3) {
    const str = String(text || '-').replace(/\s+/g, ' ').trim();
    if (!str) return ['-'];
    const words = str.split(' ');
    const lines = [];
    let current = '';
    for (let i = 0; i < words.length; i++) {
      const candidate = current ? current + ' ' + words[i] : words[i];
      if (ctx.measureText(candidate).width <= maxWidth) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        current = words[i];
        // Falls ein einzelnes langes Wort breiter als maxWidth ist, hart kürzen
        while (ctx.measureText(current).width > maxWidth && current.length > 3) {
          let split = current.length - 1;
          while (split > 1 && ctx.measureText(current.slice(0, split)).width > maxWidth) split--;
          lines.push(current.slice(0, split));
          current = current.slice(split);
          if (lines.length >= maxLines) break;
        }
      }
      if (lines.length >= maxLines) break;
    }
    if (current && lines.length < maxLines) lines.push(current);
    if (lines.length === maxLines && words.length > 0) {
      const joined = lines.join(' ');
      if (joined.length < str.length) {
        let last = lines[maxLines - 1];
        while (last.length > 2 && ctx.measureText(last + '…').width > maxWidth) {
          last = last.slice(0, -1);
        }
        lines[maxLines - 1] = last + '…';
      }
    }
    return lines;
  }

  async function renderA6ArchivalCardCanvas(art, options = {}) {
    const PX_PER_MM = 300 / 25.4; // 11.8110236 px/mm
    const mm = (v) => Math.round(v * PX_PER_MM);
    const W = mm(105); // 1240 px
    const H = mm(148); // 1748 px

    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    const ctx = c.getContext('2d');

    // Reines Weiss für neutrales Bedrucken auf 300g/m² Natur-/Büttenpapier
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);

    const pad = mm(6);
    const innerW = W - pad * 2;
    const fontMono = '"Courier Prime", "JetBrains Mono", "Space Mono", monospace';
    const orderCtx = options.orderCtx || null;

    // Äusserer Archiv-Rahmen
    ctx.strokeStyle = '#141414';
    ctx.lineWidth = 2.5;
    ctx.strokeRect(pad, pad, innerW, H - pad * 2);

    // 1. KOPFBEREICH (Logo + Atelier + Werk-ID-Badge)
    const headerTop = pad + mm(2.5);
    const logoSize = mm(10.5);
    const logoImg = await loadSafeCanvasImage(options.logoUrl || './assets/logo-si.png');
    if (logoImg) {
      ctx.drawImage(logoImg, pad + mm(3), headerTop, logoSize, logoSize);
    } else {
      ctx.strokeStyle = '#141414';
      ctx.lineWidth = 2;
      ctx.strokeRect(pad + mm(3), headerTop, logoSize, logoSize);
      ctx.fillStyle = '#141414';
      ctx.font = `bold ${mm(4.5)}px ${fontMono}`;
      ctx.fillText('si', pad + mm(5.8), headerTop + mm(6.8));
    }

    const tx = pad + mm(15.5);
    ctx.fillStyle = '#141414';
    ctx.font = `bold ${mm(3.3)}px ${fontMono}`;
    ctx.fillText('ATELIER AMZEICHNEN.CH // SIMON ODERMATT', tx, headerTop + mm(3.2));

    ctx.fillStyle = '#444444';
    ctx.font = `${mm(2.2)}px ${fontMono}`;
    ctx.fillText('REUSSINSEL 38 • CH-6003 LUZERN • SIMON@AMZEICHNEN.CH', tx, headerTop + mm(6.3));

    ctx.fillStyle = '#141414';
    ctx.font = `bold ${mm(2.35)}px ${fontMono}`;
    ctx.fillText('ARCHIV-ECHTHEITSZERTIFIKAT (300g/m² BÜTTEN)', tx, headerTop + mm(9.6));

    // Werk-ID Box oben rechts
    const badgeW = mm(23);
    const badgeH = mm(10.5);
    const badgeX = W - pad - mm(3) - badgeW;
    ctx.fillStyle = '#141414';
    ctx.fillRect(badgeX, headerTop, badgeW, badgeH);
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.font = `${mm(1.9)}px ${fontMono}`;
    ctx.fillText('WERK-ID', badgeX + badgeW / 2, headerTop + mm(3.5));
    ctx.font = `bold ${mm(3.2)}px ${fontMono}`;
    ctx.fillText(String(art.artwork_code || '-').slice(0, 11), badgeX + badgeW / 2, headerTop + mm(8.2));
    ctx.textAlign = 'left';

    // Trennlinie nach Kopf
    const rule1Y = pad + mm(15.5);
    ctx.strokeStyle = '#141414';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(pad, rule1Y);
    ctx.lineTo(W - pad, rule1Y);
    ctx.stroke();

    // 2. ZWEISPALTIGER HAUPTBEREICH: TECHNISCHE DATEN (LINKS) + DITHER & QR (RECHTS)
    const bodyTop = rule1Y + mm(3.5);
    const leftX = pad + mm(3);
    const rightColW = mm(34);
    const rightX = W - pad - mm(3) - rightColW;
    const leftValX = leftX + mm(18.5);
    const leftMaxValW = rightX - mm(3) - leftValX;

    const editionLabel = `${String(art.edition_type || 'Unikat').toUpperCase()} (${art.edition_size || 1})`;
    const specRows = [
      ['WERK-ID', art.artwork_code || '-'],
      ['COA-HASH', orderCtx?.coaHash || `ATELIER-${art.artwork_code || 'CoA'}`],
      ...(orderCtx ? [['BELEG / SAMMLER', `${orderCtx.receiptNo || ''} • ${orderCtx.customerName || ''}`.replace(/^\s*•\s*/, '')]] : []),
      ['TITEL', art.title_de || '-'],
      ['SERIE', art.series_name || '-'],
      ['DATUM', options.artworkDate || '-'],
      ['MEDIUM', art.medium || '-'],
      ['TRÄGER', options.materialDisplay || '-'],
      ['RAHMUNG', options.framingDisplay || '-'],
      ['FORMAT', art.dimensions_mm || '-'],
      ['EDITION', editionLabel]
    ];

    let curY = bodyTop;
    const rowFontPx = mm(2.3);
    const lineH = mm(3.15);
    for (let i = 0; i < specRows.length; i++) {
      const [label, val] = specRows[i];
      if (curY > mm(84)) break;
      ctx.font = `bold ${rowFontPx}px ${fontMono}`;
      ctx.fillStyle = '#444444';
      ctx.fillText(label + ':', leftX, curY + mm(2.2));

      ctx.font = `${i <= 2 ? 'bold ' : ''}${rowFontPx}px ${fontMono}`;
      ctx.fillStyle = '#141414';
      const wrapped = wrapLines(ctx, val, leftMaxValW, i === 3 ? 2 : 1);
      for (let l = 0; l < wrapped.length; l++) {
        ctx.fillText(wrapped[l], leftValX, curY + mm(2.2) + l * lineH);
      }
      curY += Math.max(lineH + mm(0.9), wrapped.length * lineH + mm(0.9));
    }

    // Rechte Spalte: 1-Bit Dither Bild + QR-Code
    const ditherBoxSize = mm(34);
    ctx.strokeStyle = '#141414';
    ctx.lineWidth = 1.8;
    ctx.strokeRect(rightX, bodyTop, ditherBoxSize, ditherBoxSize);

    const ditherImg = await loadSafeCanvasImage(options.ditherSrc);
    if (ditherImg) {
      ctx.save();
      ctx.imageSmoothingEnabled = false;
      const ratio = Math.min(
        (ditherBoxSize - mm(1.5)) / (ditherImg.width || 1),
        (ditherBoxSize - mm(1.5)) / (ditherImg.height || 1)
      );
      const dw = (ditherImg.width || 1) * ratio;
      const dh = (ditherImg.height || 1) * ratio;
      ctx.drawImage(
        ditherImg,
        rightX + (ditherBoxSize - dw) / 2,
        bodyTop + (ditherBoxSize - dh) / 2,
        dw,
        dh
      );
      ctx.restore();
    }

    ctx.fillStyle = '#444444';
    ctx.font = `${mm(1.85)}px ${fontMono}`;
    ctx.textAlign = 'center';
    ctx.fillText('1-BIT DITHER ARCHIV-PROOF', rightX + ditherBoxSize / 2, bodyTop + ditherBoxSize + mm(2.6));

    // QR-Code darunter
    const permalink = `https://amzeichnen.ch/?id=${encodeURIComponent(art.artwork_code || '')}`;
    const qrBoxSize = mm(21);
    const qrX = rightX + (rightColW - qrBoxSize) / 2;
    const qrY = bodyTop + ditherBoxSize + mm(4.2);
    drawQrOnCanvas(ctx, permalink, qrX, qrY, qrBoxSize, 2);
    ctx.strokeStyle = '#141414';
    ctx.lineWidth = 1.2;
    ctx.strokeRect(qrX, qrY, qrBoxSize, qrBoxSize);

    ctx.fillStyle = '#141414';
    ctx.font = `bold ${mm(1.8)}px ${fontMono}`;
    ctx.fillText('SCAN -> WERK-PERMALINK', rightX + ditherBoxSize / 2, qrY + qrBoxSize + mm(2.5));
    ctx.textAlign = 'left';

    // 3. FELD FÜR PHYSISCHEN ABSTRICH / PROBESTREIFEN
    const swatchTop = mm(87.5);
    const swatchBoxX = pad + mm(3);
    const swatchBoxW = innerW - mm(6);
    const swatchBoxH = mm(22.5);

    ctx.fillStyle = '#141414';
    ctx.font = `bold ${mm(2.2)}px ${fontMono}`;
    ctx.fillText('PHYSISCHER FINGERABDRUCK // FARBABSTRICH / PROBESTREIFEN', swatchBoxX, swatchTop);

    const sRectY = swatchTop + mm(2);
    ctx.save();
    ctx.setLineDash([mm(1.2), mm(1.2)]);
    ctx.strokeStyle = '#666666';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(swatchBoxX, sRectY, swatchBoxW, swatchBoxH);
    ctx.restore();

    // Kleine Eckmarkierungen in der Farbabstrich-Box
    const tick = mm(2.5);
    ctx.strokeStyle = '#141414';
    ctx.lineWidth = 1.8;
    [
      [swatchBoxX, sRectY, 1, 1],
      [swatchBoxX + swatchBoxW, sRectY, -1, 1],
      [swatchBoxX, sRectY + swatchBoxH, 1, -1],
      [swatchBoxX + swatchBoxW, sRectY + swatchBoxH, -1, -1]
    ].forEach(([cx, cy, dx, dy]) => {
      ctx.beginPath();
      ctx.moveTo(cx, cy + dy * tick);
      ctx.lineTo(cx, cy);
      ctx.lineTo(cx + dx * tick, cy);
      ctx.stroke();
    });

    ctx.fillStyle = '#999999';
    ctx.font = `${mm(2.0)}px ${fontMono}`;
    ctx.textAlign = 'center';
    ctx.fillText('Hier Original-Farbstift-Abstrich oder Cyanotypie-Teststreifen anbringen', W / 2, sRectY + swatchBoxH / 2 + mm(0.7));
    ctx.textAlign = 'left';

    // 4. PFLEGEHINWEIS & PERMALINK
    const careY = sRectY + swatchBoxH + mm(4.2);
    ctx.fillStyle = '#444444';
    ctx.font = `${mm(2.0)}px ${fontMono}`;
    const isCyanotype =
      String(art.category || '').toLowerCase() === 'cyanotype' ||
      /cyanotyp/i.test(String(art.medium || '')) ||
      /^CYA/i.test(String(art.artwork_code || ''));
    const careNote = isCyanotype
      ? 'PFLEGEHINWEIS: Vor dauerhafter direkter Sonneneinstrahlung schützen. Cyanotypien regenerieren im Dunkeln durch Luftoxidation.'
      : 'PFLEGEHINWEIS: Vor dauerhafter direkter Sonneneinstrahlung schützen.';
    const careLines = wrapLines(
      ctx,
      careNote,
      swatchBoxW,
      2
    );
    careLines.forEach((line, idx) => {
      ctx.fillText(line, swatchBoxX, careY + idx * mm(2.8));
    });
    ctx.fillStyle = '#141414';
    ctx.font = `bold ${mm(2.1)}px ${fontMono}`;
    ctx.fillText('PERMALINK: ' + permalink, swatchBoxX, careY + mm(6.5));

    // Trennlinie vor Signaturblock
    const sigRuleY = H - pad - mm(21);
    ctx.strokeStyle = '#141414';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(pad, sigRuleY);
    ctx.lineTo(W - pad, sigRuleY);
    ctx.stroke();

    // 5. ATELIER-STEMPEL & HANDSIGNATUR
    const stampCx = pad + mm(15);
    const stampCy = H - pad - mm(10.5);
    const stampR = mm(7.5);
    ctx.save();
    ctx.setLineDash([mm(0.9), mm(0.9)]);
    ctx.strokeStyle = '#777777';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(stampCx, stampCy, stampR, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = '#999999';
    ctx.textAlign = 'center';
    ctx.font = `bold ${mm(1.8)}px ${fontMono}`;
    ctx.fillText('ATELIER-', stampCx, stampCy - mm(0.8));
    ctx.fillText('STEMPEL', stampCx, stampCy + mm(1.8));
    ctx.textAlign = 'left';

    const sigX = pad + mm(28);
    const sigEndX = W - pad - mm(4);
    ctx.fillStyle = '#141414';
    ctx.font = `${mm(2.2)}px ${fontMono}`;
    ctx.fillText('ORT & DATUM:   Luzern, _______________________', sigX, sigRuleY + mm(5.5));

    ctx.strokeStyle = '#141414';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(sigX, H - pad - mm(6.2));
    ctx.lineTo(sigEndX, H - pad - mm(6.2));
    ctx.stroke();

    ctx.font = `bold ${mm(2.05)}px ${fontMono}`;
    ctx.fillText('HANDSIGNATUR KÜNSTLER (SIMON ODERMATT)', sigX, H - pad - mm(2.6));

    return c;
  }

  function wrapCardOnA4SheetCanvas(cardCanvas) {
    const PX_PER_MM = 300 / 25.4;
    const mm = (v) => Math.round(v * PX_PER_MM);
    const A4W = mm(210); // 2480 px
    const A4H = mm(297); // 3508 px

    const sheet = document.createElement('canvas');
    sheet.width = A4W;
    sheet.height = A4H;
    const ctx = sheet.getContext('2d');

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, A4W, A4H);

    const cardX = Math.round((A4W - cardCanvas.width) / 2);
    const cardY = Math.round((A4H - cardCanvas.height) / 2);
    ctx.drawImage(cardCanvas, cardX, cardY);

    // Exakte Ecke-Schnittmarken ausserhalb des A6-Formats (2 mm Abstand, 6 mm Schenkel)
    const gap = mm(2);
    const arm = mm(6);
    ctx.strokeStyle = '#222222';
    ctx.lineWidth = 1.8;

    const corners = [
      [cardX, cardY, -1, -1],
      [cardX + cardCanvas.width, cardY, 1, -1],
      [cardX, cardY + cardCanvas.height, -1, 1],
      [cardX + cardCanvas.width, cardY + cardCanvas.height, 1, 1]
    ];
    corners.forEach(([cx, cy, dx, dy]) => {
      ctx.beginPath();
      ctx.moveTo(cx + dx * gap, cy);
      ctx.lineTo(cx + dx * (gap + arm), cy);
      ctx.moveTo(cx, cy + dy * gap);
      ctx.lineTo(cx, cy + dy * (gap + arm));
      ctx.stroke();
    });

    ctx.fillStyle = '#666666';
    ctx.textAlign = 'center';
    ctx.font = `${mm(2.6)}px "Courier Prime", "JetBrains Mono", monospace`;
    ctx.fillText(
      'AMZEICHNEN.CH • A6 ARCHIVKARTE (105 × 148 mm) • ENTLANG SCHNITTMARKEN ZUSCHNEIDEN (100% SKALIERUNG DRUCKEN)',
      A4W / 2,
      cardY - mm(10)
    );

    return sheet;
  }

  async function downloadA6ArchivalCertificatePdf(art, options = {}) {
    const pageMode = options.pageMode === 'a4-crop' ? 'a4-crop' : 'a6';
    const cardCanvas = await renderA6ArchivalCardCanvas(art, options);
    const exportCanvas = pageMode === 'a4-crop' ? wrapCardOnA4SheetCanvas(cardCanvas) : cardCanvas;
    const pageWmm = pageMode === 'a4-crop' ? 210 : 105;
    const pageHmm = pageMode === 'a4-crop' ? 297 : 148;

    const jpegDataUrl = exportCanvas.toDataURL('image/jpeg', 0.95);
    const blob = buildSingleImagePdf(jpegDataUrl, exportCanvas.width, exportCanvas.height, pageWmm, pageHmm);

    const safeCode = String(art.artwork_code || 'WERK').replace(/[^A-Za-z0-9_-]/g, '');
    const suffix = pageMode === 'a4-crop' ? 'A4-Bogen-mit-Schnittmarken' : 'A6-Archivkarte';
    const filename = `CoA-${safeCode}-${suffix}.pdf`;

    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.download = filename;
    link.href = url;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 15000);
    return { filename, pageMode };
  }

  global.AmZeichnenCoA = {
    encodeQrMatrix,
    createQrDataUrl,
    drawQrOnCanvas,
    buildSingleImagePdf,
    renderA6ArchivalCardCanvas,
    downloadA6ArchivalCertificatePdf
  };
})(window);
