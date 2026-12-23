/** Small GIF89a encoder with one global palette. Enough for flat terminal frames. */

const key = (d, i) => ((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3);

function palette(frames) {
  const count = new Map();
  for (const { data } of frames) for (let i = 0; i < data.length; i += 4) count.set(key(data, i), (count.get(key(data, i)) ?? 0) + 1);
  const top = [...count].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  const rgb = (k) => [(k >> 10) & 31, (k >> 5) & 31, k & 31].map((v) => (v << 3) | (v >> 2));
  const colours = top.slice(0, 256).map(rgb);
  const lookup = new Map(
    top.map((k, i) => {
      if (i < 256) return [k, i];
      const [r, g, b] = rgb(k);
      let best = 0;
      let distance = Number.POSITIVE_INFINITY;
      for (const [j, c] of colours.entries()) {
        const d = (c[0] - r) ** 2 + (c[1] - g) ** 2 + (c[2] - b) ** 2;
        if (d < distance) [best, distance] = [j, d];
      }
      return [k, best];
    }),
  );
  return { colours, lookup };
}

function lzw(pixels) {
  const bytes = [];
  let [bits, held] = [0, 0];
  let size = 9;
  const emit = (code) => {
    bits |= code << held;
    held += size;
    while (held >= 8) {
      bytes.push(bits & 255);
      bits >>>= 8;
      held -= 8;
    }
  };
  let table = new Map();
  let next = 258;
  emit(256);
  let prefix = pixels[0];
  for (let i = 1; i < pixels.length; i += 1) {
    const k = (prefix << 8) | pixels[i];
    const known = table.get(k);
    if (known !== undefined) {
      prefix = known;
      continue;
    }
    emit(prefix);
    if (next < 4096) {
      table.set(k, next);
      if (next === 1 << size && size < 12) size += 1;
      next += 1;
    } else {
      emit(256);
      table = new Map();
      next = 258;
      size = 9;
    }
    prefix = pixels[i];
  }
  emit(prefix);
  emit(257);
  if (held) bytes.push(bits & 255);
  return bytes;
}

const u16 = (n) => [n & 255, n >> 8];

export function encodeGif(width, height, frames) {
  const { colours, lookup } = palette(frames);
  const parts = [Buffer.from('GIF89a'), Buffer.from([...u16(width), ...u16(height), 0xf7, 0, 0])];
  parts.push(Buffer.from(Array.from({ length: 256 }, (_, i) => colours[i] ?? [0, 0, 0]).flat()));
  parts.push(Buffer.from([0x21, 0xff, 11]), Buffer.from('NETSCAPE2.0'), Buffer.from([3, 1, 0, 0, 0]));
  let last;
  for (const { data, delay } of frames) {
    const full = new Uint8Array(width * height);
    for (let i = 0; i < full.length; i += 1) full[i] = lookup.get(key(data, i * 4));
    // Only the rows that changed are stored.
    let [top, bottom] = [0, height - 1];
    if (last) {
      const same = (y) => full.subarray(y * width, (y + 1) * width).every((v, x) => v === last[y * width + x]);
      while (top < bottom && same(top)) top += 1;
      while (bottom > top && same(bottom)) bottom -= 1;
    }
    last = full;
    const body = lzw(full.subarray(top * width, (bottom + 1) * width));
    parts.push(
      Buffer.from([0x21, 0xf9, 4, 4, ...u16(Math.round(delay / 10)), 0, 0]),
      Buffer.from([0x2c, 0, 0, ...u16(top), ...u16(width), ...u16(bottom - top + 1), 0, 8]),
    );
    for (let i = 0; i < body.length; i += 255) {
      const chunk = body.slice(i, i + 255);
      parts.push(Buffer.from([chunk.length, ...chunk]));
    }
    parts.push(Buffer.from([0]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}
