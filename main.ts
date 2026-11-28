// png-squeeze 2.0.0 — squeeze 1280x720 screenshots into the smallest lossless PNG.
//
// make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty.
// The program answers every instance of a set in one run: it reads /input/<id>/image.png
// (a stored RGBA PNG) and writes /output/<id>/image.png, the same pixels exactly, in as
// few bytes as it can. Node 22, no dependencies, no network, deterministic: the same
// input always yields the same bytes.
//
// How it squeezes, in order of effect:
//   1. Colour-type reduction: a palette (type 3) when the image holds at most 256 colours,
//      grey (type 0) or grey+alpha (type 4) when every pixel is grey, RGB (type 2) or
//      RGBA (type 6) otherwise, and a tRNS key instead of an alpha channel when the image
//      is opaque except for one fully transparent colour.
//   2. Per-row PNG filters: every row filtered by the best of the five filters, chosen by
//      screening each candidate (fixed filters, minimum-sum and fewest-pairs heuristics,
//      and a brute-force search that compresses each row's five trials) with zlib.
//   3. Deflate: the winner re-compressed by an optimal-parsing DEFLATE (Pareto
//      match candidates + shortest-path parse + re-estimated Huffman costs),
//      with one cheap zlib pass as a safety net; the smallest stream wins.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants as zlibConstants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// PNG writing: signature, chunks, CRC-32, IHDR.
// ---------------------------------------------------------------------------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s: string): Uint8Array => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoding: 8-bit, non-interlaced, colour types 0, 2, 3, 4, 6.
// ---------------------------------------------------------------------------

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(bytes: Uint8Array): Decoded {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('chunk cut short');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (len !== 13) throw new Error('IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw new Error('unsupported IHDR');
      colourType = data[9];
      if (!Object.hasOwn(CHANNELS, colourType)) throw new Error('colour type ' + colourType);
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!ended || idat.length === 0) throw new Error('no IEND or no IDAT');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('inflated to ' + raw.length + ', not ' + expected);

  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('row ' + y + ' filter ' + ft);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }

  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = (palette as Uint8Array).length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = (palette as Uint8Array)[e * 3];
      lut[e * 4 + 1] = (palette as Uint8Array)[e * 3 + 1];
      lut[e * 4 + 2] = (palette as Uint8Array)[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index ' + e);
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Analysis: what the image holds, and the forms that can hold it exactly.
// ---------------------------------------------------------------------------

interface Colour {
  rgba: [number, number, number, number];
  word: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when more than 256 distinct colours
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [];
  for (const [word, count] of counts) {
    colours.push({ rgba: [word & 0xff, (word >>> 8) & 0xff, (word >>> 16) & 0xff, (word >>> 24) & 0xff], word, count });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS instead
// of an alpha channel: every pixel opaque or that exact value at alpha 0, and no
// opaque pixel of the same value. Null when there is none.
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: (number | string)[];
}

function paletteOrder(colours: Colour[], order: string): Colour[] {
  const lum = (c: Colour): number => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): Form {
  const entries = paletteOrder(colours, order);
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get((rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0) as number;
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, filters: [] };
}

const FILTERS_CHANNELS: (number | string)[] = [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];
const FILTERS_PALETTE: (number | string)[] = [0];
const FILTERS_PALETTE_LUM: (number | string)[] = [0, 'minsum', 'brute'];

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    const byCount = paletteForm(rgba, colours, 'count');
    byCount.filters = FILTERS_PALETTE;
    forms.push(byCount);
    const byLum = paletteForm(rgba, colours, 'luminance');
    byLum.filters = FILTERS_PALETTE_LUM;
    forms.push(byLum);
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS_CHANNELS });
  return forms;
}

// ---------------------------------------------------------------------------
// Filters: the five PNG row filters, the heuristics, and brute force.
// ---------------------------------------------------------------------------

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// The sum of a filtered row's bytes read as signed (-128 to 127), absolute.
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct pairs of neighbouring bytes a filtered row holds.
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function filtered(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: number | string,
  raw?: Uint8Array,
): Uint8Array {
  const stride = width * bpp;
  const out = raw ?? new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      out[at] = choice;
      filterRow(choice, cur, prev, bpp, out.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = out.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    out.set(trial[type], at);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Deflate: an optimal-parsing DEFLATE written for this entry (no dependencies).
// Hash-chain LZ77 match finding keeps, per position, the Pareto frontier of
// (length, distance) pairs — the shortest distance for each length, the way
// zopfli's "sublen" candidates do — then a shortest-path dynamic program
// parses the block with a Huffman cost model that is re-estimated from the
// parse itself (two re-parses). Blocks are 256 KiB; each block is written as
// a fixed or dynamic Huffman block, whichever is smaller in bits. The result
// is deterministic: no clock, environment or network input anywhere.
//
// The longest-match cache seeds the frontier with the match the previous
// position found (a run found at i also matches at i+1 with one less byte),
// and a good cached match shortens the chain walk (zlib's "good match" rule).
// `deflateBest` keeps one cheap zlib pass as a safety net and returns
// whichever stream is smallest.
// ---------------------------------------------------------------------------

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_BASES = [17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

function lengthSymbol(len) {
  if (len === 258) return 285;
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LENGTH_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return 257 + lo;
}
function distSymbol(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}

function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let floor = 0;
  for (;;) {
    const nodes = [];
    for (let s = 0; s < n; s++) if (freq[s] > 0) nodes.push({ f: freq[s] + floor, syms: [s] });
    if (nodes.length === 0) return lengths;
    if (nodes.length === 1) { lengths[nodes[0].syms[0]] = 1; return lengths; }
    const pool = nodes;
    const depth = new Uint8Array(n);
    while (pool.length > 1) {
      let i1 = 0, i2 = 1;
      if (pool[i2].f < pool[i1].f) { i1 = 1; i2 = 0; }
      for (let i = 2; i < pool.length; i++) {
        if (pool[i].f < pool[i1].f) { i2 = i1; i1 = i; }
        else if (pool[i].f < pool[i2].f) i2 = i;
      }
      const a = pool[i1], b = pool[i2];
      for (const s of a.syms) depth[s]++;
      for (const s of b.syms) depth[s]++;
      const merged = { f: a.f + b.f, syms: a.syms.concat(b.syms) };
      pool.splice(Math.max(i1, i2), 1);
      pool.splice(Math.min(i1, i2), 1);
      pool.push(merged);
    }
    let max = 0;
    for (let s = 0; s < n; s++) if (depth[s] > max) max = depth[s];
    if (max <= maxLen) return depth;
    floor = floor === 0 ? 1 : floor * 2;
  }
}

function canonicalCodes(lengths) {
  const n = lengths.length;
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  const blCount = new Uint16Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Uint16Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) { code = (code + blCount[bits - 1]) << 1; nextCode[bits] = code; }
  const codes = new Uint16Array(n);
  for (let i = 0; i < n; i++) { const len = lengths[i]; if (len > 0) codes[i] = nextCode[len]++; }
  return { codes, maxLen };
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

class BitWriter {
  constructor(capacity) { this.out = new Uint8Array(capacity); this.pos = 0; this.bitbuf = 0; this.bitcnt = 0; }
  writeBits(value, len) {
    this.bitbuf |= value << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) { this.out[this.pos++] = this.bitbuf & 0xff; this.bitbuf >>>= 8; this.bitcnt -= 8; }
  }
  writeCode(code, len) { this.writeBits(reverseBits(code, len), len); }
  align() { if (this.bitcnt > 0) { this.out[this.pos++] = this.bitbuf & 0xff; this.bitbuf = 0; this.bitcnt = 0; } }
  bytes() { return this.out.subarray(0, this.pos); }
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const MAXCAND = 6;

function squeezeDeflate(data, opts = {}) {
  const blockSize = opts.blockSize ?? 262144;
  const maxChain = opts.maxChain ?? 512;
  const iterations = opts.iterations ?? 1;
  const goodChain = opts.goodChain ?? 256;
  const niceChain = opts.niceChain ?? 64;
  const n = data.length;
  const w = new BitWriter(n + 65536);
  w.out[w.pos++] = 0x78; w.out[w.pos++] = 0x9c;

  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const aligned = new Uint8Array((n + 8 + 3) & ~3);
  aligned.set(data);
  const words = new Uint32Array(aligned.buffer, 0, aligned.length >>> 2);

  let totalTokens = 0;
  const t0 = Date.now();
  let matchMs = 0, parseMs = 0;

  for (let bStart = 0; bStart < n; bStart += blockSize) {
    const bEnd = Math.min(n, bStart + blockSize);
    const blen = bEnd - bStart;
    const isLast = bEnd === n;
    const candLen = new Uint16Array(blen * MAXCAND);
    const candDist = new Uint16Array(blen * MAXCAND);
    const candCount = new Uint8Array(blen);

    const tm0 = Date.now();
    // Longest-match cache: the run found at runStart covers [runStart,
    // runStart+runLen) at distance runDist, so a position inside it also
    // matches there with the remaining length. It seeds the frontier, and a
    // good cached match shrinks the chain walk (zlib's "good match" rule).
    let runStart = -1, runLen = 0, runDist = 0;
    const fLen = new Uint16Array(MAXCAND);
    const fDist = new Uint16Array(MAXCAND);
    let fCnt = 0;
    const insertFrontier = (len, dist) => {
      for (let q = 0; q < fCnt; q++) if (fDist[q] <= dist && fLen[q] >= len) return;
      let w2 = 0;
      for (let q = 0; q < fCnt; q++) {
        if (fDist[q] >= dist && fLen[q] <= len) continue;
        fLen[w2] = fLen[q]; fDist[w2] = fDist[q]; w2++;
      }
      fCnt = w2;
      if (fCnt < MAXCAND) { fLen[fCnt] = len; fDist[fCnt] = dist; fCnt++; }
    };
    for (let i = bStart; i < bEnd; i++) {
      if (i + 2 < n) {
        const h = (Math.imul(((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]) >>> 0, 2654435761) >>> 16) & 0xffff;
        prev[i] = head[h];
        head[h] = i;
      }
      if (i + 3 > n) continue;
      const maxLen = Math.min(258, n - i);
      const base = (i - bStart) * MAXCAND;
      let cachedLen = 0, cachedDist = 0;
      if (i > runStart && i < runStart + runLen) {
        cachedLen = runLen - (i - runStart);
        cachedDist = runDist;
      }
      const chainLimit = cachedLen >= 128 ? niceChain : cachedLen >= 32 ? goodChain : maxChain;
      fCnt = 0;
      let bestLen = 2;
      let bestDist = 0;
      let chain = 0;
      let j = prev[i];
      while (j >= 0 && i - j <= 32768 && chain < chainLimit) {
        chain++;
        if (bestLen < maxLen && data[j + bestLen] !== data[i + bestLen]) { j = prev[j]; continue; }
        let len = 0;
        if (((i - j) & 3) === 0) {
          while (len < maxLen && data[j + len] === data[i + len]) {
            len++;
            if (((i + len) & 3) === 0) break;
          }
          while (len + 4 <= maxLen && words[(i + len) >>> 2] === words[(j + len) >>> 2]) len += 4;
          while (len < maxLen && data[j + len] === data[i + len]) len++;
        } else {
          while (len < maxLen && data[j + len] === data[i + len]) len++;
        }
        if (len > bestLen) {
          if (fCnt < MAXCAND) { fLen[fCnt] = len; fDist[fCnt] = i - j; fCnt++; }
          bestLen = len;
          bestDist = i - j;
          if (len >= maxLen) break;
        }
        j = prev[j];
      }
      if (cachedLen >= 3) insertFrontier(cachedLen, cachedDist);
      let cnt = 0;
      for (let q = 0; q < fCnt; q++) { candLen[base + cnt] = fLen[q]; candDist[base + cnt] = fDist[q]; cnt++; }
      candCount[i - bStart] = cnt;
      if (bestLen >= 4) { runStart = i; runLen = bestLen; runDist = bestDist; }
      else if (cachedLen >= 4) { runStart = i; runLen = cachedLen; runDist = cachedDist; }
    }
    matchMs += Date.now() - tm0;

    let litLen = new Float64Array(288);
    let distLen = new Float64Array(30);
    for (let s = 0; s < 288; s++) litLen[s] = (s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8) * 256;
    for (let s = 0; s < 30; s++) distLen[s] = 5 * 256;

    let tokens = null;
    const tp0 = Date.now();
    for (let iter = 0; iter <= iterations; iter++) {
      const lenCost = new Float64Array(259);
      for (let l = 3; l <= 258; l++) {
        const ls = lengthSymbol(l);
        lenCost[l] = litLen[ls] + LENGTH_EXTRA[ls - 257] * 256;
      }
      const cost = new Float64Array(blen + 1).fill(Infinity);
      const choiceLen = new Uint16Array(blen + 1);
      const choiceDist = new Uint16Array(blen + 1);
      cost[0] = 0;
      for (let i = 0; i < blen; i++) {
        const c = cost[i];
        if (c === Infinity) continue;
        const pos = bStart + i;
        const lc = c + litLen[data[pos]];
        if (lc < cost[i + 1]) { cost[i + 1] = lc; choiceLen[i + 1] = 0; }
        const base = i * MAXCAND;
        const cc = candCount[i];
        for (let k = 0; k < cc; k++) {
          const ml = candLen[base + k];
          const md = candDist[base + k];
          const ds = distSymbol(md);
          const dc = distLen[ds] + DIST_EXTRA[ds] * 256;
          const top = Math.min(ml, blen - i);
          for (let l = 3; l <= top && l <= 16; l++) {
            const mc = c + lenCost[l] + dc;
            if (mc < cost[i + l]) { cost[i + l] = mc; choiceLen[i + l] = l; choiceDist[i + l] = md; }
          }
          if (top > 16) {
            for (let b = 0; b < LEN_BASES.length; b++) {
              const l = LEN_BASES[b];
              if (l <= 16 || l > top) continue;
              const mc = c + lenCost[l] + dc;
              if (mc < cost[i + l]) { cost[i + l] = mc; choiceLen[i + l] = l; choiceDist[i + l] = md; }
            }
            if (LEN_BASES.indexOf(top) < 0) {
              const mc = c + lenCost[top] + dc;
              if (mc < cost[i + top]) { cost[i + top] = mc; choiceLen[i + top] = top; choiceDist[i + top] = md; }
            }
          }
        }
      }
      tokens = [];
      let i = blen;
      while (i > 0) {
        const ml = choiceLen[i];
        if (ml === 0) { tokens.push({ lit: data[bStart + i - 1] }); i--; }
        else { tokens.push({ len: ml, dist: choiceDist[i] }); i -= ml; }
      }
      tokens.reverse();
      if (iter === iterations) break;
      const litFreq = new Uint32Array(288);
      const dFreq = new Uint32Array(30);
      for (const t of tokens) {
        if (t.lit !== undefined) litFreq[t.lit]++;
        else { litFreq[lengthSymbol(t.len)]++; dFreq[distSymbol(t.dist)]++; }
      }
      litFreq[256] = 1;
      const ll = huffmanLengths(litFreq, 15);
      const dl = huffmanLengths(dFreq, 15);
      litLen = new Float64Array(288);
      distLen = new Float64Array(30);
      for (let s = 0; s < 288; s++) litLen[s] = ll[s] === 0 ? Infinity : ll[s] * 256;
      for (let s = 0; s < 30; s++) distLen[s] = dl[s] === 0 ? Infinity : dl[s] * 256;
    }
    parseMs += Date.now() - tp0;
    totalTokens += tokens.length;

    const litFreq = new Uint32Array(288);
    const dFreq = new Uint32Array(30);
    for (const t of tokens) {
      if (t.lit !== undefined) litFreq[t.lit]++;
      else { litFreq[lengthSymbol(t.len)]++; dFreq[distSymbol(t.dist)]++; }
    }
    litFreq[256] = 1;
    const litLengths = huffmanLengths(litFreq, 15);
    const distLengths = huffmanLengths(dFreq, 15);
    let dUsed = 0; for (let s = 0; s < 30; s++) if (distLengths[s] > 0) dUsed++;
    if (dUsed === 0) distLengths[0] = 1;
    let hlit = 29;
    while (hlit > 0 && litLengths[256 + hlit] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
    const { codes: litCodes } = canonicalCodes(litLengths);
    const { codes: distCodes } = canonicalCodes(distLengths);

    const clLens = new Uint8Array(257 + hlit + hdist);
    for (let i = 0; i < 257 + hlit; i++) clLens[i] = litLengths[i];
    for (let i = 0; i < hdist; i++) clLens[257 + hlit + i] = distLengths[i];
    const clSyms = [];
    {
      let i = 0;
      const total = clLens.length;
      while (i < total) {
        const v = clLens[i];
        let run = 1;
        while (i + run < total && clLens[i + run] === v) run++;
        if (v === 0) {
          let r = run;
          while (r >= 11) { const take = Math.min(r, 138); clSyms.push({ sym: 18, extra: take - 11, bits: 7 }); r -= take; }
          if (r >= 3) { clSyms.push({ sym: 17, extra: r - 3, bits: 3 }); r = 0; }
          while (r > 0) { clSyms.push({ sym: 0 }); r--; }
        } else {
          clSyms.push({ sym: v });
          let r = run - 1;
          while (r >= 3) { const take = Math.min(r, 6); clSyms.push({ sym: 16, extra: take - 3, bits: 2 }); r -= take; }
          while (r > 0) { clSyms.push({ sym: v }); r--; }
        }
        i += run;
      }
    }
    const clFreq = new Uint32Array(19);
    for (const s of clSyms) clFreq[s.sym]++;
    const clLengths = huffmanLengths(clFreq, 7);
    let clUsed = 0, clOnly = -1;
    for (let s = 0; s < 19; s++) if (clLengths[s] > 0) { clUsed++; clOnly = s; }
    if (clUsed === 1) {
      const other = clOnly === 0 ? 1 : 0;
      clLengths[clOnly] = 1;
      clLengths[other] = 1;
    }
    const { codes: clCodes } = canonicalCodes(clLengths);
    const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
    let hclen = 19;
    while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;

    let fixedBits = 3 + 7;
    for (const t of tokens) {
      if (t.lit !== undefined) fixedBits += t.lit < 144 ? 8 : t.lit < 256 ? 9 : t.lit < 280 ? 7 : 8;
      else {
        const ls = lengthSymbol(t.len);
        fixedBits += (ls < 265 ? 8 : ls < 273 ? 9 : ls < 281 ? 7 : 8) + LENGTH_EXTRA[ls - 257] + 5 + DIST_EXTRA[distSymbol(t.dist)];
      }
    }
    let dynBits = 3 + 5 + 5 + 4 + hclen * 3;
    for (const s of clSyms) dynBits += clLengths[s.sym] + (s.bits || 0);
    for (const t of tokens) {
      if (t.lit !== undefined) dynBits += litLengths[t.lit];
      else {
        const ls = lengthSymbol(t.len);
        dynBits += litLengths[ls] + LENGTH_EXTRA[ls - 257] + distLengths[distSymbol(t.dist)] + DIST_EXTRA[distSymbol(t.dist)];
      }
    }
    dynBits += litLengths[256];

    const useFixed = fixedBits <= dynBits;
    w.writeBits(isLast ? 1 : 0, 1);
    if (useFixed) {
      w.writeBits(1, 2);
      for (const t of tokens) {
        if (t.lit !== undefined) {
          const s = t.lit;
          if (s < 144) w.writeCode(0x30 + s, 8);
          else if (s < 256) w.writeCode(0x190 + (s - 144), 9);
          else if (s < 280) w.writeCode(s - 256, 7);
          else w.writeCode(0xc0 + (s - 280), 8);
        } else {
          const ls = lengthSymbol(t.len);
          if (ls <= 279) w.writeCode(ls - 256, 7);
          else w.writeCode(0xc0 + (ls - 280), 8);
          if (LENGTH_EXTRA[ls - 257] > 0) w.writeBits(t.len - LENGTH_BASE[ls - 257], LENGTH_EXTRA[ls - 257]);
          const ds = distSymbol(t.dist);
          w.writeCode(ds, 5);
          if (DIST_EXTRA[ds] > 0) w.writeBits(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
        }
      }
      w.writeCode(0, 7);
    } else {
      w.writeBits(2, 2);
      w.writeBits(hlit, 5);
      w.writeBits(hdist - 1, 5);
      w.writeBits(hclen - 4, 4);
      for (let k = 0; k < hclen; k++) w.writeBits(clLengths[CL_ORDER[k]], 3);
      for (const s of clSyms) {
        w.writeCode(clCodes[s.sym], clLengths[s.sym]);
        if (s.bits) w.writeBits(s.extra, s.bits);
      }
      for (const t of tokens) {
        if (t.lit !== undefined) {
          w.writeCode(litCodes[t.lit], litLengths[t.lit]);
        } else {
          const ls = lengthSymbol(t.len);
          w.writeCode(litCodes[ls], litLengths[ls]);
          if (LENGTH_EXTRA[ls - 257] > 0) w.writeBits(t.len - LENGTH_BASE[ls - 257], LENGTH_EXTRA[ls - 257]);
          const ds = distSymbol(t.dist);
          w.writeCode(distCodes[ds], distLengths[ds]);
          if (DIST_EXTRA[ds] > 0) w.writeBits(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
        }
      }
      w.writeCode(litCodes[256], litLengths[256]);
    }
  }
  w.align();
  const ad = adler32(data);
  w.out[w.pos++] = (ad >>> 24) & 0xff;
  w.out[w.pos++] = (ad >>> 16) & 0xff;
  w.out[w.pos++] = (ad >>> 8) & 0xff;
  w.out[w.pos++] = ad & 0xff;
  return { bytes: w.bytes(), stats: { matchMs, parseMs, tokens: totalTokens, ms: Date.now() - t0 } };
}

// A single cheap zlib pass as a safety net: the custom deflate beat level 9
// on every practice instance, so this only catches a pathological regression.
const Z6 = { level: 6, memLevel: 8 };

function deflateBest(data: Uint8Array): Uint8Array {
  const mine = squeezeDeflate(data, { blockSize: 262144, maxChain: 128, iterations: 1, goodChain: 192, niceChain: 48 }).bytes;
  const z = deflateSync(data, Z6);
  return z.length < mine.length ? z : mine;
}

// ---------------------------------------------------------------------------
// The screen: every form, every filter choice, weighed by zlib at level 6;
// the winner written with `deflateBest`.
// ---------------------------------------------------------------------------

const SCREEN = { level: 4, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY };

function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

function squeeze(rgba: Uint8Array, width: number, height: number): Uint8Array {
  let best: { form: Form; data: Uint8Array; zlib: Uint8Array; bytes: number } | null = null;
  let spare: Uint8Array | null = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes } as typeof best;
      } else {
        spare = data;
      }
    }
  }
  const winner = best as NonNullable<typeof best>;
  return pngOfForm(width, height, winner.form, deflateBest(winner.data));
}

// ---------------------------------------------------------------------------
// Driver: every instance of the set, in one run.
// ---------------------------------------------------------------------------

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}
