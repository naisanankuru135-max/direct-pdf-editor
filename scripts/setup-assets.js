const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const https = require('https');

const ROOT = path.resolve(__dirname, '..');

// 1. Generate valid PNG icons at exact sizes (16, 48, 128)
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  const crcVal = crc32(Buffer.concat([typeBuf, data]));
  crcBuf.writeUInt32BE(crcVal, 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function createIconPng(size) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const rCorner = Math.max(2, Math.floor(size * 0.22));

  for (let y = 0; y < size; y++) {
    const rowOffset = y * (size * 4 + 1);
    raw[rowOffset] = 0; // filter type 0

    for (let x = 0; x < size; x++) {
      const px = rowOffset + 1 + x * 4;

      // Rounded rect mask
      let inside = true;
      let dx = 0;
      let dy = 0;
      if (x < rCorner && y < rCorner) {
        dx = rCorner - x;
        dy = rCorner - y;
      } else if (x >= size - rCorner && y < rCorner) {
        dx = x - (size - rCorner - 1);
        dy = rCorner - y;
      } else if (x < rCorner && y >= size - rCorner) {
        dx = rCorner - x;
        dy = y - (size - rCorner - 1);
      } else if (x >= size - rCorner && y >= size - rCorner) {
        dx = x - (size - rCorner - 1);
        dy = y - (size - rCorner - 1);
      }
      if (dx * dx + dy * dy > rCorner * rCorner) {
        inside = false;
      }

      if (!inside) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      // Red/Coral PDF gradient background (#DC2626 -> #991B1B)
      const grad = y / size;
      let r = Math.round(225 - grad * 45);
      let g = Math.round(45 - grad * 20);
      let b = Math.round(45 - grad * 20);

      // White inner document sheet
      const padX = Math.floor(size * 0.22);
      const padY = Math.floor(size * 0.18);
      if (x >= padX && x < size - padX && y >= padY && y < size - padY) {
        r = 255;
        g = 255;
        b = 255;

        // Horizontal text lines on document
        const relY = (y - padY) / (size - 2 * padY);
        const relX = (x - padX) / (size - 2 * padX);
        if (
          relX >= 0.15 &&
          relX <= 0.85 &&
          ((relY >= 0.24 && relY <= 0.34) ||
            (relY >= 0.46 && relY <= 0.56) ||
            (relY >= 0.68 && relY <= 0.78 && relX <= 0.6))
        ) {
          r = 37;
          g = 99;
          b = 235;
        }
      }

      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = 255;
    }
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

const iconsDir = path.join(ROOT, 'icons');
fs.mkdirSync(iconsDir, { recursive: true });
for (const size of [16, 48, 128]) {
  const file = path.join(iconsDir, `icon-${size}.png`);
  fs.writeFileSync(file, createIconPng(size));
  console.log(`Created ${file} (${size}x${size})`);
}

// 2. Copy vendor libraries into editor/lib
const libDir = path.join(ROOT, 'editor', 'lib');
fs.mkdirSync(libDir, { recursive: true });

const copies = [
  ['node_modules/pdf-lib/dist/pdf-lib.min.js', 'editor/lib/pdf-lib.min.js'],
  ['node_modules/@pdf-lib/fontkit/dist/fontkit.umd.min.js', 'editor/lib/fontkit.umd.min.js'],
  ['node_modules/pdfjs-dist/build/pdf.min.mjs', 'editor/lib/pdf.min.mjs'],
  ['node_modules/pdfjs-dist/build/pdf.worker.min.mjs', 'editor/lib/pdf.worker.min.mjs']
];

for (const [src, dest] of copies) {
  const srcPath = path.join(ROOT, src);
  const destPath = path.join(ROOT, dest);
  fs.copyFileSync(srcPath, destPath);
  console.log(`Copied ${src} -> ${dest}`);
}

// Also copy cmaps from pdfjs-dist so pdf.js can decode all CJK PDFs offline!
const cmapsSrc = path.join(ROOT, 'node_modules/pdfjs-dist/cmaps');
const cmapsDest = path.join(ROOT, 'editor/lib/cmaps');
if (fs.existsSync(cmapsSrc)) {
  fs.mkdirSync(cmapsDest, { recursive: true });
  for (const f of fs.readdirSync(cmapsSrc)) {
    fs.copyFileSync(path.join(cmapsSrc, f), path.join(cmapsDest, f));
  }
  console.log(`Copied ${fs.readdirSync(cmapsDest).length} CMap files to editor/lib/cmaps`);
}

const standardFontsSrc = path.join(ROOT, 'node_modules/pdfjs-dist/standard_fonts');
const standardFontsDest = path.join(ROOT, 'editor/lib/standard_fonts');
if (fs.existsSync(standardFontsSrc)) {
  fs.mkdirSync(standardFontsDest, { recursive: true });
  for (const f of fs.readdirSync(standardFontsSrc)) {
    fs.copyFileSync(path.join(standardFontsSrc, f), path.join(standardFontsDest, f));
  }
  console.log(`Copied standard_fonts to editor/lib/standard_fonts`);
}

// 3. Download a clean Japanese TTF font (BIZ UDPGothic Regular from Google Fonts GitHub) so Japanese embedding works 100% offline
function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return downloadFile(res.headers.location, dest).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      const fileStream = fs.createWriteStream(dest);
      res.pipe(fileStream);
      fileStream.on('finish', () => {
        fileStream.close(resolve);
      });
    });
    request.on('error', reject);
  });
}

async function ensureJapaneseFont() {
  const fontsDir = path.join(ROOT, 'assets', 'fonts');
  fs.mkdirSync(fontsDir, { recursive: true });
  const targetTtf = path.join(fontsDir, 'JapaneseGothic-Regular.ttf');
  if (fs.existsSync(targetTtf) && fs.statSync(targetTtf).size > 100000) {
    console.log('Japanese TTF font already exists.');
    return;
  }
  const url = 'https://raw.githubusercontent.com/google/fonts/main/ofl/bizudpgothic/BIZUDPGothic-Regular.ttf';
  console.log('Downloading BIZUDPGothic-Regular.ttf for offline Japanese PDF embedding...');
  await downloadFile(url, targetTtf);
  console.log(`Downloaded ${targetTtf} (${fs.statSync(targetTtf).size} bytes)`);
}

ensureJapaneseFont().catch((err) => {
  console.error('Failed to setup Japanese font:', err);
  process.exit(1);
});
