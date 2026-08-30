// Generates monochrome dreamProxy icons: white field, black hairline frame,
// black "d" glyph drawn on a pixel grid — no external deps (node zlib only).
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, '..', 'assets', 'images');
fs.mkdirSync(OUT, { recursive: true });

function crc32(buf) {
    let c, table = crc32.table;
    if (!table) {
        table = crc32.table = [];
        for (let n = 0; n < 256; n++) {
            c = n;
            for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
            table[n] = c >>> 0;
        }
    }
    c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}

function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
    return Buffer.concat([len, t, data, crc]);
}

function png(size) {
    const px = (x, y, v) => { /* paint later */ };
    const S = size, F = Math.max(1, Math.round(S / 16)); // frame width
    const g = Math.round(S / 8);                          // glyph margin scale

    // pixel canvas: 0 = white, 1 = black
    const c = new Uint8Array(S * S);
    const set = (x, y) => { if (x >= 0 && y >= 0 && x < S && y < S) c[y * S + x] = 1; };
    const rect = (x0, y0, w, h) => { for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) set(x, y); };

    // hairline frame
    rect(0, 0, S, F);
    rect(0, S - F, S, F);
    rect(0, 0, F, S);
    rect(S - F, 0, F, S);

    // "d" — vertical stem + bowl, drawn on a 5x7 grid scaled into the frame
    const gw = S - 2 * g, gh = S - 2 * g;
    const cellX = i => g + Math.round(i * gw / 5);
    const cellY = i => g + Math.round(i * gh / 7);
    const stem = Math.max(1, Math.round(gw / 5));

    // stem (right side of the bowl)
    rect(cellX(3), cellY(0), stem, cellY(7) - cellY(0));
    // bowl: rows 2..5, columns 0..3 (ring)
    const t = Math.max(1, Math.round(gw / 5));
    rect(cellX(0), cellY(2), cellX(4) - cellX(0), t);                       // top of bowl
    rect(cellX(0), cellY(5), cellX(4) - cellX(0), t);                       // bottom of bowl
    rect(cellX(0), cellY(2), t, cellY(6) - cellY(2));                       // left of bowl

    // raw scanlines: RGB, filter 0
    const raw = Buffer.alloc(S * (1 + S * 3));
    for (let y = 0; y < S; y++) {
        raw[y * (1 + S * 3)] = 0;
        for (let x = 0; x < S; x++) {
            const o = y * (1 + S * 3) + 1 + x * 3;
            const v = c[y * S + x] ? 0 : 255;
            raw[o] = v; raw[o + 1] = v; raw[o + 2] = v;
        }
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(S, 0);
    ihdr.writeUInt32BE(S, 4);
    ihdr[8] = 8;  // bit depth
    ihdr[9] = 2;  // color type RGB
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

for (const s of [16, 32, 48, 128]) {
    fs.writeFileSync(path.join(OUT, `icon${s}.png`), png(s));
    console.log(`icon${s}.png written`);
}
