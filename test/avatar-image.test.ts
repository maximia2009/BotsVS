import { describe, expect, spyOn, test } from 'bun:test';
import { deflateSync, inflateSync } from 'node:zlib';
import * as jpeg from 'jpeg-js';
import UPNG from 'upng-js';
import { sanitizeAvatar } from '../src/avatar-image';

const SIGNATURE = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
const text = (value: string) => new TextEncoder().encode(value);
const join = (...parts: Uint8Array[]) => {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.length; }
  return bytes;
};
// Bit-at-a-time fixture CRC is independent of the implementation's lookup table.
function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array = new Uint8Array()) {
  const bytes = join(new Uint8Array(4), text(type), data, new Uint8Array(4));
  const view = new DataView(bytes.buffer);
  view.setUint32(0, data.length);
  view.setUint32(bytes.length - 4, crc32(bytes.subarray(4, bytes.length - 4)));
  return bytes;
}
function header(width: number, height: number, depth = 8, color = 6, interlace = 0) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width); view.setUint32(4, height);
  data.set([depth, color, 0, 0, interlace], 8);
  return chunk('IHDR', data);
}
function png(options: {
  width?: number; height?: number; depth?: number; color?: number; interlace?: number;
  raw?: Uint8Array; compressed?: Uint8Array; before?: Uint8Array[]; after?: Uint8Array[];
} = {}) {
  const { width = 1, height = 1, depth = 8, color = 6, interlace = 0 } = options;
  const raw = options.raw ?? Uint8Array.from([0, 255, 0, 127, 200]);
  return join(SIGNATURE, header(width, height, depth, color, interlace), ...(options.before ?? []),
    chunk('IDAT', options.compressed ?? deflateSync(raw)), ...(options.after ?? []), chunk('IEND'));
}
function chunks(bytes: Uint8Array) {
  expect([...bytes.subarray(0, 8)]).toEqual([...SIGNATURE]);
  const result: { type: string; data: Uint8Array }[] = [];
  let offset = 8;
  while (offset < bytes.length) {
    const length = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);
    const end = offset + length + 12;
    expect(end).toBeLessThanOrEqual(bytes.length);
    expect(new DataView(bytes.buffer, bytes.byteOffset + end - 4, 4).getUint32(0)).toBe(crc32(bytes.subarray(offset + 4, end - 4)));
    result.push({ type: new TextDecoder().decode(bytes.subarray(offset + 4, offset + 8)), data: bytes.subarray(offset + 8, end - 4) });
    offset = end;
  }
  expect(offset).toBe(bytes.length);
  return result;
}
function output(input: Uint8Array, width = 1, height = 1) {
  const result = sanitizeAvatar(input);
  expect({ width: result.width, height: result.height }).toEqual({ width, height });
  expect(result.bytes.length).toBeLessThanOrEqual(272 * 1024);
  const parts = chunks(result.bytes);
  expect(parts.map(part => part.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
  expect(parts[0].data[8]).toBe(8);
  expect(parts[0].data[9]).toBe(6);
  const raw = inflateSync(parts[1].data);
  expect(raw.length).toBe(height * (width * 4 + 1));
  const decoded = UPNG.decode(new Uint8Array(result.bytes).buffer);
  expect(decoded.width).toBe(width);
  expect(decoded.height).toBe(height);
  const rgba = new Uint8Array(UPNG.toRGBA8(decoded)[0]);
  expect(rgba.length).toBe(width * height * 4);
  return { ...result, rgba, raw };
}
function rejected(input: Uint8Array) {
  expect(() => sanitizeAvatar(input)).toThrow('头像图片无效');
}
function segment(marker: number, data: Uint8Array) {
  const bytes = new Uint8Array(4 + data.length);
  bytes.set([255, marker]);
  new DataView(bytes.buffer).setUint16(2, data.length + 2);
  bytes.set(data, 4);
  return bytes;
}
function jpegFixture(width = 3, height = 2) {
  const rgba = new Uint8Array(width * height * 4);
  for (let at = 0; at < rgba.length; at += 4) rgba.set([50, 110, 180, 255], at);
  return new Uint8Array(jpeg.encode({ width, height, data: rgba }, 90).data);
}
function sofOffset(bytes: Uint8Array) {
  let offset = 2;
  while (offset < bytes.length) {
    if ([0xc0, 0xc1, 0xc2].includes(bytes[offset + 1])) return offset;
    offset += 2 + uint16(bytes, offset + 2);
  }
  throw new Error('fixture has no SOF');
}
function uint16(bytes: Uint8Array, offset: number) { return bytes[offset] * 256 + bytes[offset + 1]; }

// A complete hand-built progressive grayscale JPEG, with a DC scan followed by
// an AC scan. The zero coefficients reconstruct a constant mid-gray block.
function progressiveJpeg() {
  const quantization = join(Uint8Array.of(0), new Uint8Array(64).fill(1));
  const counts = Uint8Array.from([1, ...new Uint8Array(15)]);
  const huffman = join(Uint8Array.of(0), counts, Uint8Array.of(0), Uint8Array.of(0x10), counts, Uint8Array.of(0));
  return join(Uint8Array.of(255, 0xd8), segment(0xdb, quantization),
    segment(0xc2, Uint8Array.of(8, 0, 1, 0, 1, 1, 1, 0x11, 0)), segment(0xc4, huffman),
    segment(0xda, Uint8Array.of(1, 1, 0, 0, 0, 0)), Uint8Array.of(0x7f),
    segment(0xda, Uint8Array.of(1, 1, 0, 1, 63, 0)), Uint8Array.of(0x7f, 255, 0xd9));
}

describe('sanitizeAvatar PNG', () => {
  test('decodes actual RGBA pixels and returns an independently decodable static PNG', () => {
    const source = png();
    const original = source.slice();
    expect([...output(source).rgba]).toEqual([255, 0, 127, 200]);
    expect(source).toEqual(original);
    expect(sanitizeAvatar(sanitizeAvatar(source).bytes).bytes).toEqual(sanitizeAvatar(source).bytes);
  });

  test('respects Uint8Array offsets and ignores bytes outside the supplied view', () => {
    const source = png();
    const padded = join(Uint8Array.of(9, 8, 7), source, Uint8Array.of(6, 5));
    expect([...output(padded.subarray(3, 3 + source.length)).rgba]).toEqual([255, 0, 127, 200]);
  });

  test('strips text, compressed text, ICC, EXIF and physical metadata before full decoding', () => {
    const secret = 'private-avatar-metadata';
    const baseline = sanitizeAvatar(png()).bytes;
    const metadata = [
      chunk('tEXt', text(`Author\0${secret}`)),
      chunk('iTXt', text(`Note\0\0\0\0\0${secret}`)),
      chunk('zTXt', join(text('Note\0\0'), deflateSync(text(secret)))),
      chunk('iCCP', join(text('Profile\0\0'), deflateSync(text(secret)))),
      chunk('eXIf', text(secret)), chunk('pHYs', new Uint8Array(9)),
    ];
    const result = output(png({ before: metadata }));
    expect(result.bytes).toEqual(baseline);
    expect(new TextDecoder().decode(result.bytes)).not.toContain(secret);
  });

  test('never parses discarded malformed text or compressed metadata bombs', () => {
    const bomb = deflateSync(new Uint8Array(2 * 1024 * 1024));
    const result = output(png({ before: [chunk('tEXt', text('unterminated')), chunk('iCCP', join(text('p\0\0'), bomb))] }));
    expect([...result.rgba]).toEqual([255, 0, 127, 200]);
  });

  test('accepts indexed transparency and multiple consecutive IDAT chunks', () => {
    const compressed = deflateSync(Uint8Array.of(0, 0x40)); // 2 pixels, 1-bit indices: 0, 1.
    const source = join(SIGNATURE, header(2, 1, 1, 3), chunk('PLTE', Uint8Array.of(255, 0, 0, 0, 255, 0)),
      chunk('tRNS', Uint8Array.of(0, 180)), chunk('IDAT', compressed.subarray(0, 3)),
      chunk('IDAT', compressed.subarray(3)), chunk('IEND'));
    expect([...output(source, 2, 1).rgba]).toEqual([255, 0, 0, 0, 0, 255, 0, 180]);
  });

  test('handles row padding in packed grayscale and transparency', () => {
    const result = output(png({ width: 3, height: 2, color: 0, depth: 1, raw: Uint8Array.of(0, 0x40, 0, 0xa0),
      before: [chunk('tRNS', Uint8Array.of(0, 0))] }), 3, 2);
    expect([...result.rgba]).toEqual([
      0, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 0,
      255, 255, 255, 255, 0, 0, 0, 0, 255, 255, 255, 255,
    ]);
  });

  test('supports grayscale, truecolor and alpha at 8 and 16 bits', () => {
    for (const fixture of [
      { color: 0, depth: 8, raw: [0, 87], rgba: [87, 87, 87, 255] },
      { color: 0, depth: 16, raw: [0, 87, 9], rgba: [87, 87, 87, 255] },
      { color: 2, depth: 8, raw: [0, 10, 20, 30], rgba: [10, 20, 30, 255] },
      { color: 2, depth: 16, raw: [0, 10, 1, 20, 2, 30, 3], rgba: [10, 20, 30, 255] },
      { color: 4, depth: 8, raw: [0, 87, 120], rgba: [87, 87, 87, 120] },
      { color: 4, depth: 16, raw: [0, 87, 1, 120, 2], rgba: [87, 87, 87, 120] },
      { color: 6, depth: 16, raw: [0, 10, 1, 20, 2, 30, 3, 120, 4], rgba: [10, 20, 30, 120] },
    ]) expect([...output(png({ ...fixture, raw: Uint8Array.from(fixture.raw) })).rgba]).toEqual(fixture.rgba);
  });

  test('supports all five scanline filters', () => {
    // Every reconstructed row is [10, 20, 30, 255].
    const raw = Uint8Array.from([
      0, 10, 20, 30, 255, 1, 10, 20, 30, 255, 2, 0, 0, 0, 0,
      3, 5, 10, 15, 128, 4, 0, 0, 0, 0,
    ]);
    expect([...output(png({ height: 5, raw }), 1, 5).rgba]).toEqual(Array.from({ length: 5 }, () => [10, 20, 30, 255]).flat());
  });

  test('allows exact dimension and input limits', () => {
    const source = png({ width: 256, height: 256, raw: new Uint8Array(256 * (256 * 4 + 1)) });
    output(source, 256, 256);
    const padding = new Uint8Array(256 * 1024 - png().length - 12);
    const exact = png({ before: [chunk('vpAg', padding)] });
    expect(exact.length).toBe(256 * 1024);
    output(exact);
  });

  test('keeps large incompressible RGBA output complete within its size bound', () => {
    // RGB16 input fits 256 KiB after compression; downconversion can produce a
    // larger RGBA PNG. This also exercises output beyond UPNG's encode buffer.
    const width = 256, height = 256;
    const raw = new Uint8Array(height * (1 + width * 6));
    let state = 12345;
    for (let y = 0; y < height; y++) for (let x = 0; x < width * 3; x++) {
      state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
      raw[y * (1 + width * 6) + 1 + x * 2] = state & 255;
    }
    const source = png({ width, height, color: 2, depth: 16, raw });
    expect(source.length).toBeLessThanOrEqual(256 * 1024);
    const result = output(source, width, height);
    expect([...result.rgba.subarray(0, 4)]).toEqual([raw[1], raw[3], raw[5], 255]);
    expect([...result.rgba.subarray(-4)]).toEqual([raw[raw.length - 6], raw[raw.length - 4], raw[raw.length - 2], 255]);
  });

  test('rejects each APNG control/data chunk even for a single frame', () => {
    for (const [type, size] of [['acTL', 8], ['fcTL', 26], ['fdAT', 4]] as const) {
      rejected(png({ before: [chunk(type, new Uint8Array(size))] }));
      rejected(png({ after: [chunk(type, new Uint8Array(size))] }));
    }
  });

  test('rejects oversize, zero-sized, interlaced and illegal IHDR formats', () => {
    for (const options of [{ width: 257 }, { height: 257 }, { width: 0 }, { height: 0 },
      { width: 0xffffffff }, { interlace: 1 }, { interlace: 2 }, { depth: 3 },
      { color: 1 }, { color: 5 }, { color: 2, depth: 4 }, { color: 3, depth: 16 }]) rejected(png(options));
    for (const field of [10, 11]) {
      const data = Uint8Array.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
      data[field] = 1;
      rejected(join(SIGNATURE, chunk('IHDR', data), chunk('IDAT', deflateSync(Uint8Array.of(0, 1, 2, 3, 4))), chunk('IEND')));
    }
    rejected(new Uint8Array(256 * 1024 + 1));
  });

  test('rejects bad CRC on image and discarded metadata chunks', () => {
    const source = png();
    source[29] ^= 1;
    rejected(source);
    const metadata = chunk('tEXt', text('key\0value'));
    metadata[metadata.length - 1] ^= 1;
    rejected(png({ before: [metadata] }));
  });

  test('rejects malformed boundaries, ordering, missing chunks and trailing bytes', () => {
    const valid = png();
    for (const cut of [0, 1, 7, 8, 12, 20, valid.length - 12, valid.length - 1]) rejected(valid.subarray(0, cut));
    const hugeChunk = valid.slice();
    new DataView(hugeChunk.buffer).setUint32(33, 0xffffffff);
    rejected(hugeChunk);
    rejected(join(valid, Uint8Array.of(0)));
    rejected(join(SIGNATURE, chunk('IEND')));
    rejected(png({ before: [header(1, 1)] }));
    rejected(png({ before: [chunk('ABCD')] }));
    rejected(png({ before: [chunk('abcd')] })); // Reserved chunk-name bit.
    rejected(png({ after: [chunk('IEND', Uint8Array.of(1))] }));
    const compressed = deflateSync(Uint8Array.of(0, 1, 2, 3, 4));
    rejected(join(SIGNATURE, header(1, 1), chunk('IDAT', compressed.subarray(0, 3)),
      chunk('tEXt', text('key\0value')), chunk('IDAT', compressed.subarray(3)), chunk('IEND')));
  });

  test('rejects invalid palettes and transparency instead of manufacturing pixels', () => {
    rejected(png({ color: 3, depth: 1, raw: Uint8Array.of(0, 0) }));
    for (const before of [
      [chunk('PLTE', Uint8Array.of(1, 2))],
      [chunk('PLTE', Uint8Array.of(1, 2, 3)), chunk('PLTE', Uint8Array.of(1, 2, 3))],
      [chunk('tRNS', Uint8Array.of(0))],
      [chunk('PLTE', Uint8Array.of(1, 2, 3)), chunk('tRNS', Uint8Array.of(0, 1))],
    ]) rejected(png({ color: 3, depth: 1, raw: Uint8Array.of(0, 0), before }));
    rejected(png({ color: 3, depth: 1, raw: Uint8Array.of(0, 128), before: [chunk('PLTE', Uint8Array.of(1, 2, 3))] }));
    rejected(png({ before: [chunk('tRNS', Uint8Array.of(0, 0))] }));
    rejected(png({ color: 0, raw: Uint8Array.of(0, 12), before: [chunk('PLTE', Uint8Array.of(1, 2, 3))] }));
  });

  test('rejects IDAT bombs before UPNG decode and requires exact scanline lengths', () => {
    const bomb = deflateSync(new Uint8Array(8 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(256 * 1024);
    const decode = spyOn(UPNG, 'decode');
    try {
      rejected(png({ compressed: bomb }));
      expect(decode).not.toHaveBeenCalled();
    } finally { decode.mockRestore(); }
    rejected(png({ raw: Uint8Array.of(0, 1, 2, 3) }));
    rejected(png({ raw: Uint8Array.of(0, 1, 2, 3, 4, 5) }));
    rejected(png({ raw: Uint8Array.of(5, 1, 2, 3, 4) }));
    const compressed = deflateSync(Uint8Array.of(0, 1, 2, 3, 4));
    for (let cut = 1; cut <= 5; cut++) rejected(png({ compressed: compressed.subarray(0, compressed.length - cut) }));
    const corrupt = compressed.slice(); corrupt[corrupt.length - 1] ^= 1;
    rejected(png({ compressed: corrupt }));
    rejected(png({ compressed: join(compressed, Uint8Array.of(0)) }));
    rejected(png({ compressed: join(compressed, compressed) }));
  });
});

describe('sanitizeAvatar JPEG', () => {
  test('fully decodes baseline JPEG and emits corresponding opaque pixels', () => {
    const source = jpegFixture();
    const expected = jpeg.decode(source, { useTArray: true, formatAsRGBA: true, tolerantDecoding: false,
      maxResolutionInMP: 0.065536, maxMemoryUsageInMB: 16 });
    expect([...output(source, 3, 2).rgba]).toEqual([...expected.data]);
  });

  test('supports progressive grayscale JPEG', () => {
    expect([...output(progressiveJpeg()).rgba]).toEqual([128, 128, 128, 255]);
  });

  test('strips EXIF, comments and application metadata', () => {
    const source = jpegFixture();
    const tagged = join(source.subarray(0, 2), segment(0xe1, text('Exif\0\0private-exif')),
      segment(0xfe, text('private-comment')), segment(0xe2, text('private-icc')), source.subarray(2));
    expect(output(tagged, 3, 2).bytes).toEqual(sanitizeAvatar(source).bytes);
  });

  test('supports the maximum JPEG dimensions under explicit decoder limits', () => {
    output(jpegFixture(256, 256), 256, 256);
  });

  test('prechecks both SOF axes, frame multiplicity and sampling limits', () => {
    const source = jpegFixture();
    const sof = sofOffset(source);
    for (const [field, value] of [[sof + 5, 257], [sof + 7, 257], [sof + 5, 0], [sof + 7, 65535]]) {
      const invalid = source.slice();
      new DataView(invalid.buffer).setUint16(field, value);
      rejected(invalid);
    }
    const end = sof + 2 + uint16(source, sof + 2);
    rejected(join(source.subarray(0, end), source.subarray(sof, end), source.subarray(end)));
    const badSampling = source.slice(); badSampling[sof + 11] = 0xf1;
    rejected(badSampling);
    const precision = source.slice(); precision[sof + 4] = 12;
    rejected(precision);
  });

  test('rejects malformed markers, segment bounds, truncation, extra frames and trailing data', () => {
    const source = jpegFixture();
    for (const cut of [2, 6, source.length - 2, source.length - 1]) rejected(source.subarray(0, cut));
    const length = source.slice(); length[4] = 0xff; length[5] = 0xff;
    rejected(length);
    rejected(join(source, Uint8Array.of(0)));
    rejected(join(source, source));
    rejected(Uint8Array.of(255, 0xd8, 255, 0xd9));
    rejected(join(Uint8Array.of(255, 0xd8), segment(0xc3, new Uint8Array(8)), Uint8Array.of(255, 0xd9)));
  });

  test('rejects entropy that passes segment checks but fails actual JPEG decoding', () => {
    const source = progressiveJpeg();
    const sos = source.findIndex((value, at) => value === 255 && source[at + 1] === 0xda);
    source[sos + 10] = 0xbf; // The validated table only defines Huffman code 0.
    rejected(source);
  });

  test('rejects malformed Huffman tables and excessive progressive scans', () => {
    const source = progressiveJpeg();
    const dht = source.findIndex((value, at) => value === 255 && source[at + 1] === 0xc4);
    const corrupt = source.slice(); corrupt[dht + 5] = 255;
    rejected(corrupt);
    const sos = source.findIndex((value, at) => value === 255 && source[at + 1] === 0xda);
    const scan = source.subarray(sos, sos + 11);
    rejected(join(source.subarray(0, sos), ...Array.from({ length: 65 }, () => scan), Uint8Array.of(255, 0xd9)));
  });
});

test('all unsupported and broken image inputs expose only the generic validation error', () => {
  const inputs = [new Uint8Array(), text('<svg onload="private-detail"/>'), text('GIF89a'),
    text('RIFFprivate-detailWEBP'), Uint8Array.of(137, 80, 78, 71), Uint8Array.of(255, 0xd8), png({ raw: new Uint8Array() })];
  const errors = inputs.map(input => { try { sanitizeAvatar(input); throw new Error('unexpected success'); } catch (error) { return (error as Error).message; } });
  expect(new Set(errors).size).toBe(1);
  expect(errors[0]).toContain('头像图片无效');
  expect(errors[0]).not.toContain('private-detail');
});

test('sanitizes PNG and JPEG without a global Buffer', () => {
  const source = jpegFixture();
  const original = globalThis.Buffer;
  try {
    globalThis.Buffer = undefined as unknown as typeof Buffer;
    expect([...output(png()).rgba]).toEqual([255, 0, 127, 200]);
    output(source, 3, 2);
  } finally { globalThis.Buffer = original; }
});
