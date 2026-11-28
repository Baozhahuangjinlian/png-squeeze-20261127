// Squeeze screenshots into the smallest lossless PNG.
//
// One program, Node built-ins only. For each 1280x720 RGBA screenshot it
// picks the cheapest exact PNG form for that picture (palette / grey /
// RGB with a tRNS key / RGBA), chooses every row's filter by measurement,
// and writes the winner with zlib at level 9. Deterministic: no clock, no
// randomness, nothing read from the environment except the two directory
// variables, so two runs write byte-identical files.

import { constants, deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WIDTH = 1280;
const HEIGHT = 720;
const INSTANCE_IDS = ['i001', 'i002', 'i003', 'i004', 'i005', 'i006', 'i007', 'i008'];
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- PNG bits

const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Of(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Serialise chunks (each [type, data]) into a whole PNG file. */
function assemblePng(chunks: Array<[string, Uint8Array]>): Uint8Array {
  let total = PNG_SIGNATURE.length;
  for (const [, data] of chunks) total += 12 + data.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set(PNG_SIGNATURE, 0);
  let at = PNG_SIGNATURE.length;
  for (const [name, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = name.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32Of(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrData(width: number, height: number, colourType: number): Uint8Array {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8;
  data[9] = colourType;
  return data;
}

// ---------------------------------------------------------------- PNG input

interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

const SAMPLES_PER_PIXEL: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredictor(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  return pb <= pc ? up : upLeft;
}

/** Decode a bit-depth-8, non-interlaced PNG into RGBA. */
function decodePng(bytes: Uint8Array): DecodedImage {
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error('input is not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = PNG_SIGNATURE.length;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('input PNG has unsupported depth/interlace');
      colourType = data[9];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  const bpp = SAMPLES_PER_PIXEL[colourType];
  if (bpp === undefined) throw new Error('unsupported colour type ' + colourType);
  const joined = idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts);
  const raw = inflateSync(joined);
  const stride = width * bpp;
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? samples[dst + i - bpp] : 0;
      const above = y > 0 ? samples[up + i] : 0;
      const aboveLeft = y > 0 && i >= bpp ? samples[up + i - bpp] : 0;
      let pred = 0;
      if (filter === 1) pred = left;
      else if (filter === 2) pred = above;
      else if (filter === 3) pred = (left + above) >> 1;
      else if (filter === 4) pred = paethPredictor(left, above, aboveLeft);
      samples[dst + i] = (raw[src + i] + pred) & 0xff;
    }
  }
  const pixels = width * height;
  const rgba = new Uint8Array(pixels * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < pixels; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < pixels; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < pixels; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    if (palette === null) throw new Error('palette PNG without PLTE');
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < pixels; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- image facts

interface ColourEntry {
  word: number;
  r: number;
  g: number;
  b: number;
  a: number;
  count: number;
}

interface ImageFacts {
  opaque: boolean;
  grey: boolean;
  colours: ColourEntry[] | null; // null when more than 256 distinct colours
}

/** One pass over the pixels: opacity, greyness, and the colour census. */
function inspectImage(rgba: Uint8Array): ImageFacts {
  const pixels = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let tooMany = false;
  for (let i = 0, d = 0; i < pixels; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!tooMany) {
      const word = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
      const seen = counts.get(word);
      if (seen === undefined) {
        if (counts.size === 256) tooMany = true;
        else counts.set(word, 1);
      } else counts.set(word, seen + 1);
    }
  }
  let colours: ColourEntry[] | null = null;
  if (!tooMany) {
    colours = [...counts.entries()].map(([word, count]) => ({
      word,
      r: word & 0xff,
      g: (word >>> 8) & 0xff,
      b: (word >>> 16) & 0xff,
      a: (word >>> 24) & 0xff,
      count,
    }));
  }
  return { opaque, grey, colours };
}

/**
 * The single fully transparent value the picture may stand in for with a
 * tRNS key instead of an alpha channel: every non-opaque pixel is alpha 0
 * with this one RGB (or grey) value, and no opaque pixel shares the value.
 */
function findTransparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const value = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = value;
    else if (key !== value) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const value = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (value === key) return null;
  }
  return key;
}

// ---------------------------------------------------------------- candidate forms

interface CandidateForm {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  palette: Uint8Array | null;
  trns: Uint8Array | null;
  /** Bytes the PLTE and tRNS chunks add to the file (12 of framing each). */
  overhead: number;
}

/** The picture's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function channelSamples(rgba: Uint8Array, ct: number): Uint8Array {
  const pixels = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(pixels * ch);
  for (let i = 0, d = 0, s = 0; i < pixels; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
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

/** Order palette entries: transparent ones first (by alpha), then by rule. */
function orderPalette(colours: ColourEntry[], byLuminance: boolean): ColourEntry[] {
  const luma = (c: ColourEntry): number => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (byLuminance) return luma(x) - luma(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

/** Build one palette form: PLTE, tRNS (only over the transparent head) and indices. */
function paletteForm(rgba: Uint8Array, colours: ColourEntry[], byLuminance: boolean): CandidateForm {
  const entries = orderPalette(colours, byLuminance);
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const pixels = rgba.length >>> 2;
  const indices = new Uint8Array(pixels);
  for (let i = 0, d = 0; i < pixels; i++, d += 4) {
    const word = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
    indices[i] = index.get(word) as number;
  }
  const overhead = 12 + plte.length + (trns === null ? 0 : 12 + trns.length);
  return { colourType: 3, bpp: 1, samples: indices, palette: plte, trns, overhead };
}

/** Every exact form the picture can be written in, palette forms first. */
function listForms(rgba: Uint8Array, facts: ImageFacts): CandidateForm[] {
  const forms: CandidateForm[] = [];
  if (facts.colours !== null) {
    forms.push(paletteForm(rgba, facts.colours, false));
    forms.push(paletteForm(rgba, facts.colours, true));
    if (!facts.grey) return forms;
  }
  const key = facts.opaque ? null : findTransparentKey(rgba, facts.grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (facts.grey) {
    ct = facts.opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = facts.opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({
    colourType: ct,
    bpp,
    samples: channelSamples(rgba, ct),
    palette: null,
    trns,
    overhead: trns === null ? 0 : 12 + trns.length,
  });
  return forms;
}

// ---------------------------------------------------------------- row filters

/** Write `cur` filtered by `kind` into `out` (same length as cur). */
function filterRowInto(kind: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (kind === 0) {
    out.set(cur);
  } else if (kind === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
  } else if (kind === 2) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (prev === null ? 0 : prev[i])) & 0xff;
  } else if (kind === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const above = prev === null ? 0 : prev[i];
      out[i] = (cur[i] - ((left + above) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const above = prev === null ? 0 : prev[i];
      const aboveLeft = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paethPredictor(left, above, aboveLeft)) & 0xff;
    }
  }
}

/** Cost of a filtered row read as signed bytes, absolute: the min-sum rule. */
function signedAbsSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Cost of a filtered row: how many distinct neighbouring byte pairs it holds. */
function distinctPairs(row: Uint8Array, seen: Uint32Array, stamp: number): number {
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

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

/** Bytes of filtered data written before a brute-force row trial may look back. */
const BRUTE_CONTEXT = 32768;
/** The zlib level brute force weighs each row trial at. */
const BRUTE_LEVEL = 4;

/**
 * Filter every row of `samples` by `choice` into `raw` (one filter byte per
 * row, then the row's filtered bytes). Brute force compresses each row's five
 * trials with the filtered bytes already written as its dictionary.
 */
function filterWhole(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice, raw: Uint8Array): Uint8Array {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRowInto(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let kind = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedAbsSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = distinctPairs(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        kind = t;
      }
    }
    raw.set(trial[kind], at);
  }
  return raw;
}

// ---------------------------------------------------------------- screening

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY } as const;

/** Which filter choices each form is screened with (cheap ones only). */
function cheapChoices(form: CandidateForm, byLuminance: boolean): FilterChoice[] {
  if (form.colourType === 3) return [0, 'minsum'];
  return [0, 1, 2, 4, 'minsum', 'pairs'];
}

interface Screened {
  form: CandidateForm;
  choice: FilterChoice;
  filtered: Uint8Array;
  total: number; // zlib bytes at level 6 + the form's chunk overhead
}

function screenOne(form: CandidateForm, choice: FilterChoice): Screened {
  const size = HEIGHT * (WIDTH * form.bpp + 1);
  const filtered = filterWhole(form.samples, WIDTH, HEIGHT, form.bpp, choice, new Uint8Array(size));
  const stream = deflateSync(filtered, SCREEN_OPTS);
  return { form, choice, filtered, total: stream.length + form.overhead };
}

/** The final squeeze: level 9, memLevel 9, over the useful strategies, plus the optimal parser. */
function finalStream(filtered: Uint8Array): Uint8Array {
  let best: Uint8Array | null = null;
  for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED, constants.Z_RLE, constants.Z_HUFFMAN_ONLY]) {
    const stream = deflateSync(filtered, { level: 9, memLevel: 9, strategy });
    if (best === null || stream.length < best.length) best = stream;
  }
  const opt = optimalDeflate(filtered);
  if (opt.length < (best as Uint8Array).length) best = opt;
  return best as Uint8Array;
}

/** Squeeze one decoded picture into its smallest exact PNG. */
function squeezePicture(image: DecodedImage): Uint8Array {
  const facts = inspectImage(image.rgba);
  const forms = listForms(image.rgba, facts);
  let best: Screened | null = null;
  let formIndex = 0;
  for (const form of forms) {
    // The second palette form is the luminance order; the channel form is last.
    const byLuminance = form.colourType === 3 && formIndex === 1;
    for (const choice of cheapChoices(form, byLuminance)) {
      const screened = screenOne(form, choice);
      if (best === null || screened.total < best.total) best = screened;
    }
    formIndex++;
  }
  const winner = best as Screened;
  // Brute force on the winning form only: five real compressions per row.
  const brute = screenOne(winner.form, 'brute');
  const chosen = brute.total < winner.total ? brute : winner;
  const stream = finalStream(chosen.filtered);
  const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrData(image.width, image.height, chosen.form.colourType)]];
  if (chosen.form.palette !== null) chunks.push(['PLTE', chosen.form.palette]);
  if (chosen.form.trns !== null) chunks.push(['tRNS', chosen.form.trns]);
  chunks.push(['IDAT', stream]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return assemblePng(chunks);
}

// ---------------------------------------------------------------- optimal deflate
// A from-scratch optimal-parsing deflate: shortest-path LZ77 parsing against
// fixed-Huffman costs, then dynamic-Huffman blocks. Written for this entry;
// the idea follows the public zopfli approach, the code is my own.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lengthCodeOf(len: number): number {
  for (let k = 28; k > 0; k--) if (len >= LEN_BASE[k]) return k;
  return 0;
}

function distCodeOf(dist: number): number {
  for (let k = 29; k > 0; k--) if (dist >= DIST_BASE[k]) return k;
  return 0;
}

/** Fixed-Huffman bit cost of a literal/length symbol (RFC 1951 fixed table). */
function fixedLitLenBits(sym: number): number {
  if (sym < 144) return 8;
  if (sym < 256) return 9;
  if (sym < 280) return 7;
  return 8;
}

/** Adler-32 of data (zlib's checksum). */
function adler32Of(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; ) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** LSB-first bit writer over a growing byte list. */
class BitWriter {
  out: number[] = [];
  buf = 0;
  cnt = 0;
  put(value: number, len: number): void {
    this.buf |= (value & ((1 << len) - 1)) << this.cnt;
    this.cnt += len;
    while (this.cnt >= 8) {
      this.out.push(this.buf & 0xff);
      this.buf >>>= 8;
      this.cnt -= 8;
    }
  }
  align(): void {
    if (this.cnt > 0) {
      this.out.push(this.buf & 0xff);
      this.buf = 0;
      this.cnt = 0;
    }
  }
}

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) r = (r << 1) | ((code >>> i) & 1);
  return r;
}

/**
 * Huffman code lengths for `freqs`, each at most `maxBits`, by building a
 * Huffman tree and fixing any overflow the zlib way (clamp over-long codes
 * to maxBits, then move leaves down until the counts fit).
 */
function huffmanLengths(freqs: Uint32Array, maxBits: number): Uint8Array {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  interface HNode {
    freq: number;
    sym: number;
    left: number;
    right: number;
  }
  const nodes: HNode[] = syms.map((s) => ({ freq: freqs[s], sym: s, left: -1, right: -1 }));
  const active: number[] = nodes.map((_, i) => i);
  while (active.length > 1) {
    let m1 = 0;
    let m2 = 1;
    if (nodes[active[m1]].freq > nodes[active[m2]].freq) {
      const t = m1;
      m1 = m2;
      m2 = t;
    }
    for (let k = 2; k < active.length; k++) {
      const f = nodes[active[k]].freq;
      if (f < nodes[active[m1]].freq) {
        m2 = m1;
        m1 = k;
      } else if (f < nodes[active[m2]].freq) {
        m2 = k;
      }
    }
    const a = active[m1];
    const b = active[m2];
    nodes.push({ freq: nodes[a].freq + nodes[b].freq, sym: -1, left: a, right: b });
    active.splice(Math.max(m1, m2), 1);
    active.splice(Math.min(m1, m2), 1);
    active.push(nodes.length - 1);
  }
  const stack: Array<[number, number]> = [[active[0], 0]];
  while (stack.length > 0) {
    const [idx, depth] = stack.pop() as [number, number];
    const node = nodes[idx];
    if (node.sym >= 0) lengths[node.sym] = depth;
    else {
      stack.push([node.left, depth + 1]);
      stack.push([node.right, depth + 1]);
    }
  }
  const blCount = new Uint32Array(maxBits + 1);
  let overflow = 0;
  for (const s of syms) {
    const l = lengths[s];
    if (l > maxBits) {
      overflow++;
      blCount[maxBits]++;
    } else blCount[l]++;
  }
  while (overflow > 0) {
    let bits = maxBits - 1;
    while (blCount[bits] === 0) bits--;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    overflow -= 2;
  }
  // Reassign lengths from the fixed counts, shortest to the most frequent.
  const ordered = [...syms].sort((a, b) => freqs[b] - freqs[a] || a - b);
  let at = 0;
  for (let len = 1; len <= maxBits; len++) {
    for (let k = 0; k < blCount[len]; k++) lengths[ordered[at++]] = len;
  }
  return lengths;
}

/** Canonical Huffman codes for `lengths`, bit-reversed for LSB-first output. */
function canonicalCodes(lengths: Uint8Array): Uint32Array {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Uint32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let len = 1; len <= maxLen; len++) {
    code = (code + blCount[len - 1]) << 1;
    nextCode[len] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = reverseBits(nextCode[l]++, l);
  }
  return codes;
}

// ---------------------------------------------------------------- match finding

const OPT_MAX_CHAIN = 160;
const OPT_WINDOW = 32768;

interface MatchInfo {
  lenA: Uint16Array;
  distA: Uint16Array;
  lenB: Uint16Array;
  distB: Uint16Array;
}

/**
 * For every position, the longest match behind it (A) and the first match
 * found walking the hash chain, i.e. the nearest one (B), by hash chains.
 */
function findMatches(data: Uint8Array): MatchInfo {
  const n = data.length;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const lenA = new Uint16Array(n);
  const distA = new Uint16Array(n);
  const lenB = new Uint16Array(n);
  const distB = new Uint16Array(n);
  for (let i = 0; i + 2 < n; i++) {
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0x7fff;
    let j = head[h];
    let chain = 0;
    let bestLen = 0;
    let bestDist = 0;
    let nearLen = 0;
    let nearDist = 0;
    const maxLen = Math.min(258, n - i);
    let first = true;
    while (j >= 0 && chain < OPT_MAX_CHAIN && i - j <= OPT_WINDOW) {
      chain++;
      let len = 0;
      if (first) {
        first = false;
        while (len < maxLen && data[j + len] === data[i + len]) len++;
        if (len >= 3) {
          nearLen = len;
          nearDist = i - j;
        }
      } else if (bestLen < maxLen && data[j + bestLen] === data[i + bestLen]) {
        while (len < maxLen && data[j + len] === data[i + len]) len++;
      }
      if (len > bestLen) {
        bestLen = len;
        bestDist = i - j;
        if (len >= maxLen) break;
      }
      j = prev[j];
    }
    if (bestLen >= 3) {
      lenA[i] = bestLen;
      distA[i] = bestDist;
    }
    if (nearLen >= 3) {
      lenB[i] = nearLen;
      distB[i] = nearDist;
    }
    prev[i] = head[h];
    head[h] = i;
  }
  return { lenA, distA, lenB, distB };
}

// ---------------------------------------------------------------- shortest-path parse

interface TokenRun {
  count: number;
  isMatch: Uint8Array;
  tokLen: Uint16Array; // match length, or the literal byte when not a match
  tokDist: Uint16Array;
}

/**
 * Shortest-path parse of `data` with the given per-symbol bit costs. Within
 * one length code every length costs the same, so for each code only its
 * longest reachable length is tried (same cost, further position dominates).
 */
function optimalParse(data: Uint8Array, matches: MatchInfo, litCost: Float64Array, lenCost: Float64Array, distCost: Float64Array): TokenRun {
  const n = data.length;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const fromLen = new Uint16Array(n + 1);
  const fromDist = new Uint16Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const here = cost[i];
    if (here === Infinity) continue;
    const lit = here + litCost[data[i]];
    if (lit < cost[i + 1]) {
      cost[i + 1] = lit;
      fromLen[i + 1] = 0;
      fromDist[i + 1] = 0;
    }
    for (let cand = 0; cand < 2; cand++) {
      const matchLen = cand === 0 ? matches.lenA[i] : matches.lenB[i];
      const matchDist = cand === 0 ? matches.distA[i] : matches.distB[i];
      if (matchLen < 3) continue;
      if (cand === 1 && matchDist === matches.distA[i] && matchLen <= matches.lenA[i]) continue;
      const dc = distCodeOf(matchDist);
      const base = here + distCost[dc];
      for (let k = 0; k < 29; k++) {
        const lStart = LEN_BASE[k];
        if (lStart > matchLen) break;
        const lEnd = k === 28 ? 258 : LEN_BASE[k + 1] - 1;
        const lMax = matchLen < lEnd ? matchLen : lEnd;
        const total = base + lenCost[k];
        if (total < cost[i + lMax]) {
          cost[i + lMax] = total;
          fromLen[i + lMax] = lMax;
          fromDist[i + lMax] = matchDist;
        }
      }
    }
  }
  const isMatch = new Uint8Array(n);
  const tokLen = new Uint16Array(n);
  const tokDist = new Uint16Array(n);
  let count = 0;
  let p = n;
  while (p > 0) {
    const len = fromLen[p];
    if (len === 0) {
      isMatch[count] = 0;
      tokLen[count] = data[p - 1];
      tokDist[count] = 0;
      count++;
      p--;
    } else {
      isMatch[count] = 1;
      tokLen[count] = len;
      tokDist[count] = fromDist[p];
      count++;
      p -= len;
    }
  }
  // Reverse the token order (it was collected backwards).
  for (let a = 0, b = count - 1; a < b; a++, b--) {
    const m = isMatch[a];
    isMatch[a] = isMatch[b];
    isMatch[b] = m;
    const l = tokLen[a];
    tokLen[a] = tokLen[b];
    tokLen[b] = l;
    const d = tokDist[a];
    tokDist[a] = tokDist[b];
    tokDist[b] = d;
  }
  return { count, isMatch, tokLen, tokDist };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Emit one dynamic-Huffman deflate block for tokens [t0, t1). */
function emitBlock(bw: BitWriter, tokens: TokenRun, t0: number, t1: number, isFinal: boolean): void {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (let t = t0; t < t1; t++) {
    if (tokens.isMatch[t] === 0) litFreq[tokens.tokLen[t]]++;
    else {
      litFreq[257 + lengthCodeOf(tokens.tokLen[t])]++;
      distFreq[distCodeOf(tokens.tokDist[t])]++;
    }
  }
  litFreq[256]++;
  const litLen = huffmanLengths(litFreq, 15);
  let distUsed = 0;
  for (let i = 0; i < 30; i++) if (distFreq[i] > 0) distUsed++;
  const distLen = new Uint8Array(30);
  if (distUsed === 0) distLen[0] = 1;
  else distLen.set(huffmanLengths(distFreq, 15));
  let hlit = 257;
  for (let i = 285; i >= 257; i--) {
    if (litLen[i] > 0) {
      hlit = i + 1;
      break;
    }
  }
  let hdist = 1;
  for (let i = 29; i >= 1; i--) {
    if (distLen[i] > 0) {
      hdist = i + 1;
      break;
    }
  }
  const allLens = new Uint8Array(hlit + hdist);
  allLens.set(litLen.subarray(0, hlit), 0);
  allLens.set(distLen.subarray(0, hdist), hlit);
  const clSyms: number[] = [];
  const clExtra: number[] = [];
  let i = 0;
  while (i < allLens.length) {
    const v = allLens[i];
    if (v === 0) {
      let run = 0;
      while (i + run < allLens.length && allLens[i + run] === 0) run++;
      i += run;
      while (run >= 11) {
        const take = Math.min(run, 138);
        clSyms.push(18);
        clExtra.push(take - 11);
        run -= take;
      }
      if (run >= 3) {
        clSyms.push(17);
        clExtra.push(run - 3);
        run = 0;
      }
      while (run > 0) {
        clSyms.push(0);
        clExtra.push(0);
        run--;
      }
    } else {
      let run = 1;
      while (i + run < allLens.length && allLens[i + run] === v) run++;
      clSyms.push(v);
      clExtra.push(0);
      i += run;
      let rest = run - 1;
      while (rest >= 3) {
        const take = Math.min(rest, 6);
        clSyms.push(16);
        clExtra.push(take - 3);
        rest -= take;
      }
      for (let k = 0; k < rest; k++) {
        clSyms.push(v);
        clExtra.push(0);
      }
    }
  }
  const clFreq = new Uint32Array(19);
  for (const s of clSyms) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) {
    if (clLen[CL_ORDER[k]] > 0) {
      hclen = k + 1;
      break;
    }
  }
  const clCode = canonicalCodes(clLen);
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  bw.put(isFinal ? 1 : 0, 1);
  bw.put(2, 2);
  bw.put(hlit - 257, 5);
  bw.put(hdist - 1, 5);
  bw.put(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.put(clLen[CL_ORDER[k]], 3);
  for (let s = 0; s < clSyms.length; s++) {
    const sym = clSyms[s];
    bw.put(clCode[sym], clLen[sym]);
    if (sym === 16) bw.put(clExtra[s], 2);
    else if (sym === 17) bw.put(clExtra[s], 3);
    else if (sym === 18) bw.put(clExtra[s], 7);
  }
  for (let t = t0; t < t1; t++) {
    if (tokens.isMatch[t] === 0) {
      const sym = tokens.tokLen[t];
      bw.put(litCode[sym], litLen[sym]);
    } else {
      const len = tokens.tokLen[t];
      const lc = lengthCodeOf(len);
      const sym = 257 + lc;
      bw.put(litCode[sym], litLen[sym]);
      if (LEN_EXTRA[lc] > 0) bw.put(len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCodeOf(tokens.tokDist[t]);
      bw.put(distCode[dc], distLen[dc]);
      if (DIST_EXTRA[dc] > 0) bw.put(tokens.tokDist[t] - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  bw.put(litCode[256], litLen[256]);
}

/** One optimal-parsing deflate of `data`, wrapped as a zlib stream. */
function optimalDeflate(data: Uint8Array): Uint8Array {
  const matches = findMatches(data);
  const fixedLitCost = new Float64Array(286);
  for (let s = 0; s < 256; s++) fixedLitCost[s] = fixedLitLenBits(s);
  const fixedLenCost = new Float64Array(29);
  for (let k = 0; k < 29; k++) fixedLenCost[k] = (257 + k < 280 ? 7 : 8) + LEN_EXTRA[k];
  const fixedDistCost = new Float64Array(30);
  for (let k = 0; k < 30; k++) fixedDistCost[k] = 5 + DIST_EXTRA[k];
  let tokens = optimalParse(data, matches, fixedLitCost, fixedLenCost, fixedDistCost);
  // Further passes: re-parse against the dynamic Huffman costs the previous
  // pass implies, so the parse matches the tables the blocks will use.
  for (let pass = 0; pass < 2; pass++) {
    const litFreq = new Uint32Array(286);
    const distFreq = new Uint32Array(30);
    for (let t = 0; t < tokens.count; t++) {
      if (tokens.isMatch[t] === 0) litFreq[tokens.tokLen[t]]++;
      else {
        litFreq[257 + lengthCodeOf(tokens.tokLen[t])]++;
        distFreq[distCodeOf(tokens.tokDist[t])]++;
      }
    }
    litFreq[256]++;
    const dynLitLen = huffmanLengths(litFreq, 15);
    const dynDistLen = huffmanLengths(distFreq, 15);
    const dynLitCost = new Float64Array(286);
    for (let s = 0; s < 256; s++) dynLitCost[s] = dynLitLen[s] > 0 ? dynLitLen[s] : 30;
    const dynLenCost = new Float64Array(29);
    for (let k = 0; k < 29; k++) dynLenCost[k] = (dynLitLen[257 + k] > 0 ? dynLitLen[257 + k] : 30) + LEN_EXTRA[k];
    const dynDistCost = new Float64Array(30);
    for (let k = 0; k < 30; k++) dynDistCost[k] = (dynDistLen[k] > 0 ? dynDistLen[k] : 30) + DIST_EXTRA[k];
    tokens = optimalParse(data, matches, dynLitCost, dynLenCost, dynDistCost);
  }
  const bw = new BitWriter();
  const BLOCK_INPUT = 262144;
  let t = 0;
  while (t < tokens.count) {
    const blockStart = t;
    let covered = 0;
    while (t < tokens.count && covered < BLOCK_INPUT) {
      covered += tokens.isMatch[t] === 0 ? 1 : tokens.tokLen[t];
      t++;
    }
    emitBlock(bw, tokens, blockStart, t, t >= tokens.count);
  }
  bw.align();
  const body = Uint8Array.from(bw.out);
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  const adler = adler32Of(data);
  out[2 + body.length] = (adler >>> 24) & 0xff;
  out[2 + body.length + 1] = (adler >>> 16) & 0xff;
  out[2 + body.length + 2] = (adler >>> 8) & 0xff;
  out[2 + body.length + 3] = adler & 0xff;
  return out;
}

// ---------------------------------------------------------------- main

function run(): void {
  for (const id of INSTANCE_IDS) {
    const input = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
    if (input.width !== WIDTH || input.height !== HEIGHT) throw new Error(id + ' is not 1280x720');
    const png = squeezePicture(input);
    const dir = join(OUTPUT_DIR, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'image.png'), png);
  }
}

run();
