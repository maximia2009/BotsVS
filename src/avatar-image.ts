import UPNG from 'upng-js';
import { decode as decodeJpeg } from 'jpeg-js';
import { deflate, Inflate } from 'pako';

const MAX_INPUT_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 272 * 1024;
const MAX_DIMENSION = 256;
const MAX_JPEG_SCANS = 64;
const ERROR_MESSAGE = '头像图片无效，请使用不超过 256 KiB、尺寸不超过 256×256 的静态 PNG 或 JPEG（PNG 不支持交错）。';
const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});

function invalid(): never { throw new Error(ERROR_MESSAGE); }
function dimensions(width: number, height: number) {
  if (width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION) invalid();
  return { width, height };
}
function uint32(bytes: Uint8Array, offset: number) {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);
}
function uint16(bytes: Uint8Array, offset: number) { return bytes[offset] * 256 + bytes[offset + 1]; }
function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const value of bytes) crc = crcTable[(crc ^ value) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function concat(parts: Uint8Array[]) {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
}
function chunk(type: string, data: Uint8Array) {
  const result = new Uint8Array(data.length + 12);
  const view = new DataView(result.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) result[4 + i] = type.charCodeAt(i);
  result.set(data, 8);
  view.setUint32(result.length - 4, crc32(result.subarray(4, result.length - 4)));
  return result;
}

// pako's one-shot inflate has no output limit. Throw from onData before it can
// allocate/collect more than one 4 KiB block beyond the exact scanline budget.
function inflateScanlines(compressed: Uint8Array, expected: number, stride: number) {
  // PNG requires zlib/DEFLATE, without a preset dictionary or gzip wrapper.
  if (compressed.length < 6 || (compressed[0] & 15) !== 8 || (compressed[0] >>> 4) > 7 ||
      ((compressed[0] << 8) + compressed[1]) % 31 !== 0 || (compressed[1] & 32)) invalid();
  const raw = new Uint8Array(expected);
  const inflater = new Inflate({ chunkSize: 4096, windowBits: 15 });
  let size = 0;
  inflater.onData = block => {
    if (size + block.length > expected) invalid();
    raw.set(block, size);
    size += block.length;
  };
  // Do not force Z_FINISH: pako 1.x can report success for truncated streams
  // when the caller forces a finish. ended must come from a real stream end.
  if (!inflater.push(compressed, false) || !inflater.ended || inflater.err ||
      inflater.strm.avail_in !== 0 || size !== expected) invalid();
  for (let offset = 0; offset < raw.length; offset += stride) if (raw[offset] > 4) invalid();
}

function decodePng(input: Uint8Array) {
  let width = 0, height = 0, depth = 0, color = 0;
  let paletteSize = 0, transparency = false, idatSeen = false, idatEnded = false, endSeen = false;
  const core: Uint8Array[] = [PNG_SIGNATURE];
  const idat: Uint8Array[] = [];
  let offset = 8;
  while (offset < input.length) {
    if (offset + 12 > input.length) invalid();
    const length = uint32(input, offset);
    const end = offset + 12 + length;
    if (end > input.length) invalid();
    const type = String.fromCharCode(...input.subarray(offset + 4, offset + 8));
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type) ||
        crc32(input.subarray(offset + 4, end - 4)) !== uint32(input, end - 4)) invalid();
    const data = input.subarray(offset + 8, end - 4);
    if (offset === 8 && type !== 'IHDR') invalid();
    if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') invalid();
    if (idatSeen && type !== 'IDAT') idatEnded = true;
    if (type === 'IHDR') {
      if (offset !== 8 || length !== 13) invalid();
      width = uint32(data, 0); height = uint32(data, 4);
      dimensions(width, height);
      depth = data[8]; color = data[9];
      const legalDepths: Record<number, readonly number[]> = {
        0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16],
      };
      if (!legalDepths[color]?.includes(depth) || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) invalid();
    } else if (type === 'PLTE') {
      if (paletteSize || idatSeen || transparency || color === 0 || color === 4 ||
          length === 0 || length % 3 || length > 768 || (color === 3 && length / 3 > 2 ** depth)) invalid();
      paletteSize = length / 3;
    } else if (type === 'tRNS') {
      if (transparency || idatSeen) invalid();
      transparency = true;
      if (color === 3) {
        if (!paletteSize || length === 0 || length > paletteSize) invalid();
      } else if (color === 0 || color === 2) {
        if (length !== (color === 0 ? 2 : 6)) invalid();
        for (let sample = 0; sample < length; sample += 2) if (uint16(data, sample) >= 2 ** depth) invalid();
      } else invalid();
    } else if (type === 'IDAT') {
      if (idatEnded || (color === 3 && !paletteSize)) invalid();
      idatSeen = true;
      idat.push(data);
    } else if (type === 'IEND') {
      if (length !== 0 || !idatSeen || end !== input.length) invalid();
      endSeen = true;
    } else if ((input[offset + 4] & 32) === 0) invalid(); // Unknown critical chunk.

    // Never send text, ICC profiles, EXIF or other metadata to UPNG's parsers.
    if (['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(type)) core.push(input.subarray(offset, end));
    offset = end;
  }
  if (!endSeen) invalid();
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[color];
  const rowBytes = Math.ceil(width * channels * depth / 8);
  inflateScanlines(concat(idat), height * (rowBytes + 1), rowBytes + 1);
  // Full decode only sees a structurally checked, static, size-bounded stream.
  const decoded = UPNG.decode(concat(core).buffer);
  if (decoded.width !== width || decoded.height !== height) invalid();
  if (color === 3) {
    // UPNG silently maps missing palette entries to black; reject them instead.
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const index = (decoded.data[y * rowBytes + ((x * depth) >>> 3)] >>> (8 - depth - (x * depth % 8))) & ((1 << depth) - 1);
      if (index >= paletteSize) invalid();
    }
  }
  let rgba: Uint8Array;
  if (color === 0 && depth < 8) {
    // UPNG 2.1.0's packed grayscale conversion ignores padding at each row end.
    rgba = new Uint8Array(width * height * 4);
    const mask = (1 << depth) - 1;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const sample = (decoded.data[y * rowBytes + ((x * depth) >>> 3)] >>> (8 - depth - (x * depth % 8))) & mask;
      const at = (y * width + x) * 4;
      rgba[at] = rgba[at + 1] = rgba[at + 2] = sample * 255 / mask;
      rgba[at + 3] = sample === decoded.tabs.tRNS ? 0 : 255;
    }
  } else rgba = new Uint8Array(UPNG.toRGBA8(decoded)[0]);
  return { rgba, width, height };
}

// Walk every JPEG segment, including markers between progressive scans, before
// jpeg-js allocates frame buffers. Reject multiple frames and truncated bounds.
function inspectJpeg(input: Uint8Array) {
  let offset = 2, width = 0, height = 0, scans = 0, progressive = false;
  const components = new Set<number>();
  while (offset < input.length) {
    if (input[offset++] !== 255) invalid();
    while (input[offset] === 255) offset++;
    if (offset >= input.length) invalid();
    const marker = input[offset++];
    if (marker === 0xd9) {
      if (!width || !scans || offset !== input.length) invalid();
      return { width, height };
    }
    if (offset + 2 > input.length) invalid();
    const length = uint16(input, offset), end = offset + length, start = offset + 2;
    if (length < 2 || end > input.length) invalid();
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (width || length < 8 || input[start] !== 8) invalid();
      height = uint16(input, start + 1); width = uint16(input, start + 3);
      dimensions(width, height);
      progressive = marker === 0xc2;
      const count = input[start + 5];
      if (![1, 3, 4].includes(count) || length !== 8 + 3 * count) invalid();
      for (let at = start + 6; at < end; at += 3) {
        const id = input[at], h = input[at + 1] >>> 4, v = input[at + 1] & 15;
        if (components.has(id) || h < 1 || h > 4 || v < 1 || v > 4 || input[at + 2] > 3) invalid();
        components.add(id);
      }
    } else if (marker === 0xda) {
      if (!width || ++scans > MAX_JPEG_SCANS || length < 6) invalid();
      const count = input[start];
      if (count < 1 || count > components.size || length !== 6 + 2 * count) invalid();
      const selected = new Set<number>();
      for (let at = start + 1; at < end - 3; at += 2) {
        const id = input[at], table = input[at + 1];
        if (!components.has(id) || selected.has(id) || (table >>> 4) > 3 || (table & 15) > 3) invalid();
        selected.add(id);
      }
      const first = input[end - 3], last = input[end - 2], successive = input[end - 1];
      if (first > last || last > 63 || (!progressive && (first !== 0 || last !== 63 || successive !== 0)) ||
          (progressive && ((first === 0 && last !== 0) || (first > 0 && count !== 1) ||
          (successive >>> 4) > 13 || (successive & 15) > 13 ||
          ((successive >>> 4) !== 0 && (successive >>> 4) !== (successive & 15) + 1)))) invalid();
      offset = end;
      while (offset < input.length) {
        if (input[offset] !== 255) { offset++; continue; }
        const next = input[offset + 1];
        if (next === 0 || (next >= 0xd0 && next <= 0xd7)) { offset += 2; continue; }
        break;
      }
      continue;
    } else if (marker === 0xdb) {
      let at = start;
      while (at < end) {
        const spec = input[at++];
        if ((spec >>> 4) > 1 || (spec & 15) > 3) invalid();
        at += 64 * ((spec >>> 4) + 1);
      }
      if (at !== end || length === 2) invalid();
    } else if (marker === 0xc4) {
      let at = start;
      while (at < end) {
        const spec = input[at++];
        if ((spec >>> 4) > 1 || (spec & 15) > 3 || at + 16 > end) invalid();
        let count = 0, available = 1;
        for (let bit = 0; bit < 16; bit++) {
          const codes = input[at++];
          available = available * 2 - codes;
          if (available < 0) invalid();
          count += codes;
        }
        if (count === 0 || count > 256) invalid();
        at += count;
      }
      if (at !== end || length === 2) invalid();
    } else if (marker === 0xdd) {
      if (length !== 4) invalid();
    } else if (!(marker >= 0xe0 && marker <= 0xef) && marker !== 0xfe) invalid();
    offset = end;
  }
  invalid();
}

function encodePng(rgba: Uint8Array, width: number, height: number) {
  if (rgba.length !== width * height * 4) invalid();
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width); view.setUint32(4, height);
  header[8] = 8; header[9] = 6;
  const stride = width * 4 + 1;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * stride + 1);
  // Only encode new pixel data. A minimal PNG writer avoids UPNG 2.1.0's
  // undersized encode buffer for incompressible images and carries no metadata.
  const compressed = deflate(raw);
  if (compressed.length + 57 > MAX_OUTPUT_BYTES) invalid();
  return concat([PNG_SIGNATURE, chunk('IHDR', header), chunk('IDAT', compressed), chunk('IEND', new Uint8Array())]);
}

/**
 * Accept static PNG/JPEG <= 256 KiB and 1..256 px on each axis. PNG must be
 * noninterlaced; JPEG supports 8-bit baseline/extended/progressive, 1/3/4
 * components and <= 64 scans. Return an 8-bit RGBA PNG <= 272 KiB containing
 * only IHDR/IDAT/IEND. All rejected inputs throw the same displayable error.
 * Pure JavaScript: works in Bun and Workers with nodejs_compat.
 */
export function sanitizeAvatar(input: Uint8Array): { bytes: Uint8Array; width: number; height: number } {
  try {
    if (!(input instanceof Uint8Array) || input.length === 0 || input.length > MAX_INPUT_BYTES) invalid();
    // Own a bounded copy so the exact bytes checked are the bytes decoded.
    const bytes = new Uint8Array(input);
    let image: { rgba: Uint8Array; width: number; height: number };
    if (PNG_SIGNATURE.every((value, i) => bytes[i] === value)) image = decodePng(bytes);
    else if (bytes[0] === 255 && bytes[1] === 0xd8) {
      const size = inspectJpeg(bytes);
      const decoded = decodeJpeg(bytes, {
        useTArray: true,
        formatAsRGBA: true,
        tolerantDecoding: false,
        maxResolutionInMP: MAX_DIMENSION * MAX_DIMENSION / 1_000_000,
        maxMemoryUsageInMB: 16,
      });
      if (decoded.width !== size.width || decoded.height !== size.height) invalid();
      image = { ...size, rgba: decoded.data };
    } else invalid();
    return { bytes: encodePng(image.rgba, image.width, image.height), width: image.width, height: image.height };
  } catch {
    // No codec internals, supplied text, paths or parser errors reach the user.
    throw new Error(ERROR_MESSAGE);
  }
}
