"use strict";

const BATCH = 50_000;
const UPDATE_MS = 180;
const MAX_SIDE = 1024;
const presetSizes = { landscape: [960, 640], stars: [700, 900], gradient: [768, 768] };
const background = [247, 242, 235];
const linear = Float32Array.from({ length: 256 }, (_, i) => {
  const x = i / 255;
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
});
const roots = Float32Array.from({ length: 8193 }, (_, i) => Math.cbrt(i / 8192));

let width, height, count, rgba, sourceLab, targetLab, xs, ys, permutation, inverse;
let alpha, mode, limit, attempts, swaps, colorError, paused, done, timer;
let outstanding = false;
let reusable;
let lastUpdate = 0;
let initial = false;
let dirty = false;
let seed = 0x102893af;

function random() {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 4294967296;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function createPreset(name, ctx, w, h) {
  const ramp = (stops, x = 0, y = h) => {
    const gradient = ctx.createLinearGradient(0, 0, x, y);
    for (const [offset, color] of stops) gradient.addColorStop(offset, color);
    return gradient;
  };
  if (name === "gradient") {
    ctx.fillStyle = ramp([[0, "#1f4b70"], [0.3, "#7a9dac"], [0.55, "#f3e5c7"], [0.7, "#edb355"], [1, "#853449"]], w, h);
    ctx.fillRect(0, 0, w, h);
    return;
  }
  if (name === "stars") {
    ctx.fillStyle = ramp([[0, "#0c102f"], [0.42, "#292b61"], [0.72, "#5d4272"], [1, "#cf7c83"]]);
    ctx.fillRect(0, 0, w, h);
    const nebula = ctx.createRadialGradient(w * 0.52, h * 0.41, 0, w * 0.52, h * 0.41, w * 0.67);
    nebula.addColorStop(0, "#bba1f086");
    nebula.addColorStop(1, "#a7aaf000");
    ctx.fillStyle = nebula;
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = "#ffecdb";
    for (let i = 0; i < 950; i++) {
      ctx.globalAlpha = 0.22 + random() * 0.78;
      const size = Math.max(0.5, w / 450 * random() ** 3 * 2.3);
      ctx.fillRect(random() * w, random() * h, size, size);
    }
    ctx.globalAlpha = 1;
    return;
  }

  ctx.fillStyle = ramp([[0, "#f7f1e6"], [0.42, "#f7edda"], [0.64, "#efc77c"], [1, "#bf8d5c"]]);
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#fff6d8";
  ctx.beginPath();
  ctx.arc(w * 0.71, h * 0.32, w * 0.068, 0, Math.PI * 2);
  ctx.fill();
  const ridges = [
    [0.48, 0.13, "#ecc26c", "#d49a45"],
    [0.62, 0.15, "#dfab51", "#be803e"],
    [0.77, 0.14, "#cf9348", "#985c36"],
    [0.9, 0.12, "#906541", "#593d2c"],
  ];
  for (let layer = 0; layer < ridges.length; layer++) {
    const [level, height, top, bottom] = ridges[layer];
    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let i = 0; i <= 22; i++) {
      const x = i / 22;
      const ridge = level - height * (Math.sin(x * 8 + layer * 2) * 0.62 + random() * 0.67);
      ctx.lineTo(x * w, ridge * h);
    }
    ctx.lineTo(w, h);
    ctx.closePath();
    ctx.fillStyle = ramp([[0.3, top], [1, bottom]]);
    ctx.fill();
  }
}

function makeCanvas(w, h) {
  const canvas = new OffscreenCanvas(w, h);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("浏览器无法在 Worker 中读取图像。");
  context.imageSmoothingQuality = "high";
  return { canvas, context };
}

function edgeColor(bitmap) {
  const { context } = makeCanvas(32, 32);
  context.drawImage(bitmap, 0, 0, 32, 32);
  const pixels = context.getImageData(0, 0, 32, 32).data;
  const channels = [[], [], []];
  for (let y = 1; y < 31; y++) {
    for (let x = 1; x < 31; x++) {
      if (x !== 1 && x !== 30 && y !== 1 && y !== 30) continue;
      const i = (y * 32 + x) * 4;
      if (pixels[i + 3] < 192) continue;
      for (let c = 0; c < 3; c++) channels[c].push(pixels[i + c]);
    }
  }
  return channels.map((values, i) => values.sort((a, b) => a - b)[values.length >> 1] ?? background[i]);
}

async function decodeTarget(targetFile) {
  if (targetFile) {
    try {
      return await createImageBitmap(targetFile);
    } catch {
      throw new Error("无法解码基准图，请使用 PNG、JPEG 或 WebP。");
    }
  }
  const response = await fetch("./target.png");
  if (!response.ok) throw new Error("无法加载内置基准图，请刷新后重试。");
  return createImageBitmap(await response.blob());
}

async function initialize({ file, preset, maxSide, weight, preview, targetFile }) {
  alpha = weight;
  mode = preview;
  paused = false;
  done = false;
  attempts = 0;
  swaps = 0;
  const decodeSource = file ? createImageBitmap(file).catch(() => {
    throw new Error("无法解码源图片，请尝试 PNG、JPEG 或 WebP。");
  }) : Promise.resolve(null);
  const [source, target] = await Promise.all([decodeSource, decodeTarget(targetFile)]);
  const [originalWidth, originalHeight] = source ? [source.width, source.height] : presetSizes[preset];
  const scale = maxSide / Math.max(originalWidth, originalHeight);
  width = Math.max(1, Math.round(originalWidth * scale));
  height = Math.max(1, Math.round(originalHeight * scale));
  count = width * height;

  const { context: sourceContext } = makeCanvas(width, height);
  if (source) {
    sourceContext.drawImage(source, 0, 0, width, height);
    source.close();
  } else {
    createPreset(preset, sourceContext, width, height);
  }
  rgba = sourceContext.getImageData(0, 0, width, height).data;

  const { context: targetContext } = makeCanvas(width, height);
  const matte = edgeColor(target);
  targetContext.fillStyle = `rgb(${matte.join(" ")})`;
  targetContext.fillRect(0, 0, width, height);
  const fit = Math.min(width / target.width, height / target.height);
  const tw = target.width * fit;
  const th = target.height * fit;
  targetContext.drawImage(target, (width - tw) / 2, (height - th) / 2, tw, th);
  target.close();
  const targetPixels = targetContext.getImageData(0, 0, width, height).data;

  xs = Float32Array.from({ length: width }, (_, x) => (x + 0.5) / width);
  ys = Float32Array.from({ length: height }, (_, y) => (y + 0.5) / height);
  const start = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    start[i * 3] = xs[i % width];
    start[i * 3 + 1] = ys[(i / width) | 0];
    start[i * 3 + 2] = random();
  }
  const colors = rgba.slice();
  postMessage({ type: "image", width, height, start, colors }, [start.buffer, colors.buffer]);

  sourceLab = toLab(rgba, matte);
  targetLab = toLab(targetPixels, matte);
  buildMapping();
  limit = alpha === 1 || count === 1 ? 0 : Math.max(600_000, count * 24);
  done = limit === 0;
  initial = true;
  dirty = true;
  publish(true);
  schedule();
}

function toLab(pixels, matte) {
  const lab = new Float32Array(count * 3);
  const [mr, mg, mb] = matte.map(value => linear[value]);
  for (let i = 0, j = 0; i < pixels.length; i += 4, j += 3) {
    const a = pixels[i + 3] / 255;
    const r = linear[pixels[i]] * a + mr * (1 - a);
    const g = linear[pixels[i + 1]] * a + mg * (1 - a);
    const b = linear[pixels[i + 2]] * a + mb * (1 - a);
    const l = cubeRoot(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = cubeRoot(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = cubeRoot(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    lab[j] = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
    lab[j + 1] = (1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s) * 1.25;
    lab[j + 2] = (0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s) * 1.25;
  }
  return lab;
}

function cubeRoot(value) {
  // Interpolate the lookup table, including dark values close to zero.
  const scaled = Math.min(value * 8192, 8191.999999);
  const low = scaled | 0;
  return roots[low] + (roots[low + 1] - roots[low]) * (scaled - low);
}

function interleave(value) {
  value = (value | value << 8) & 0x00ff00ff;
  value = (value | value << 4) & 0x0f0f0f0f;
  value = (value | value << 2) & 0x33333333;
  return (value | value << 1) & 0x55555555;
}

function radixOrder(lab, xBits, yBits, spatialBits) {
  const keys = new Uint32Array(count);
  let order = new Uint32Array(count);
  let scratch = new Uint32Array(count);
  const lowBits = 20 - spatialBits;
  const mask = (1 << lowBits) - 1;
  for (let i = 0, j = 0; i < count; i++, j += 3) {
    const morton = xBits[i % width] | yBits[(i / width) | 0];
    const light = clamp((lab[j] * 95 + 0.5) | 0, 0, 95);
    const chromaA = clamp(((lab[j + 1] + 0.16) * 9) | 0, 0, 2);
    const chromaB = clamp(((lab[j + 2] + 0.16) * 9) | 0, 0, 2);
    const color = light * 9 + chromaA * 3 + chromaB;
    keys[i] = (morton >>> lowBits) << (lowBits + 10) | color << lowBits | morton & mask;
    order[i] = i;
  }
  const buckets = new Uint32Array(1024);
  for (let shift = 0; shift < 30; shift += 10) {
    buckets.fill(0);
    for (let i = 0; i < count; i++) buckets[(keys[order[i]] >>> shift) & 1023]++;
    let offset = 0;
    for (let i = 0; i < buckets.length; i++) {
      const size = buckets[i];
      buckets[i] = offset;
      offset += size;
    }
    for (let i = 0; i < count; i++) {
      const index = order[i];
      scratch[buckets[(keys[index] >>> shift) & 1023]++] = index;
    }
    [order, scratch] = [scratch, order];
  }
  return order;
}

function buildMapping() {
  permutation = new Uint32Array(count);
  inverse = new Uint32Array(count);
  if (alpha === 1) {
    for (let i = 0; i < count; i++) permutation[i] = inverse[i] = i;
  } else {
    const xBits = Uint32Array.from(xs, x => interleave((x * MAX_SIDE) | 0));
    const yBits = Uint32Array.from(ys, y => interleave((y * MAX_SIDE) | 0) << 1);
    const spatialBits = Math.floor(alpha * 5) * 2;
    const sourceOrder = radixOrder(sourceLab, xBits, yBits, spatialBits);
    const targetOrder = radixOrder(targetLab, xBits, yBits, spatialBits);
    for (let i = 0; i < count; i++) {
      permutation[sourceOrder[i]] = targetOrder[i];
      inverse[targetOrder[i]] = sourceOrder[i];
    }
  }
  colorError = 0;
  for (let i = 0; i < count; i++) {
    const a = i * 3;
    const b = permutation[i] * 3;
    const l = sourceLab[a] - targetLab[b];
    const u = sourceLab[a + 1] - targetLab[b + 1];
    const v = sourceLab[a + 2] - targetLab[b + 2];
    colorError += l * l + u * u + v * v;
  }
}

function iterate() {
  timer = undefined;
  if (paused || done) return;
  const fraction = attempts / limit;
  const spread = 0.74 * 0.008 ** fraction;
  const rx = Math.max(1, Math.ceil(width * spread));
  const ry = Math.max(1, Math.ceil(height * spread));
  const globalChance = 0.38 * (1 - fraction) + 0.04;
  const batch = Math.min(BATCH, limit - attempts);

  for (let i = 0; i < batch; i++) {
    const a = (random() * count) | 0;
    const pa = permutation[a];
    let b;
    if (random() < globalChance) {
      b = (random() * count) | 0;
    } else {
      const x = clamp(pa % width + ((random() * (rx * 2 + 1)) | 0) - rx, 0, width - 1);
      const y = clamp(((pa / width) | 0) + ((random() * (ry * 2 + 1)) | 0) - ry, 0, height - 1);
      b = inverse[y * width + x];
    }
    if (a === b) continue;
    const pb = permutation[b];
    const sa = a * 3;
    const sb = b * 3;
    const ta = pa * 3;
    const tb = pb * 3;
    // For squared distances, the swap delta is twice the dot product of the differences.
    const color = (sourceLab[sa] - sourceLab[sb]) * (targetLab[ta] - targetLab[tb])
      + (sourceLab[sa + 1] - sourceLab[sb + 1]) * (targetLab[ta + 1] - targetLab[tb + 1])
      + (sourceLab[sa + 2] - sourceLab[sb + 2]) * (targetLab[ta + 2] - targetLab[tb + 2]);
    const spatial = (xs[a % width] - xs[b % width]) * (xs[pa % width] - xs[pb % width])
      + (ys[(a / width) | 0] - ys[(b / width) | 0]) * (ys[(pa / width) | 0] - ys[(pb / width) | 0]);
    if ((1 - alpha) * color + alpha * spatial >= -1e-12) continue;
    permutation[a] = pb;
    permutation[b] = pa;
    inverse[pa] = b;
    inverse[pb] = a;
    colorError += 2 * color;
    swaps++;
  }
  attempts += batch;
  done = attempts === limit;
  dirty = true;
  publish(done);
  schedule();
}

function schedule() {
  if (!paused && !done && timer === undefined) timer = setTimeout(iterate, 0);
}

function publish(force = false) {
  if (!initial || !dirty || outstanding) return;
  const now = performance.now();
  if (!force && now - lastUpdate < UPDATE_MS) return;
  lastUpdate = now;
  dirty = false;
  const message = {
    type: "mapping",
    swaps,
    fraction: limit ? attempts / limit : 1,
    similarity: clamp(1 - Math.sqrt(Math.max(0, colorError) / count), 0, 1),
    paused,
    done,
  };
  if (mode === "silent" && !done) {
    postMessage(message);
    return;
  }
  const positions = reusable ?? new Float32Array(count * 2);
  reusable = undefined;
  for (let i = 0; i < count; i++) {
    const dest = permutation[i];
    positions[i * 2] = xs[dest % width];
    positions[i * 2 + 1] = ys[(dest / width) | 0];
  }
  message.positions = positions;
  outstanding = true;
  postMessage(message, [positions.buffer]);
}

function makeBlockPlan(positions, gridWidth, gridHeight) {
  const size = gridWidth * gridHeight;
  const required = new Uint32Array(size);
  const owners = new Uint32Array(size);
  const locations = new Uint32Array(size);
  const swaps = new Uint32Array(2 * size);
  const blockOrder = new Uint8Array(16);
  const offsets = new Uint32Array(9);
  let cursor = 0;
  let ordered = 0;

  for (let pixel = 0; pixel < size; pixel++) {
    const x = Math.floor(positions[pixel * 2] * gridWidth);
    const y = Math.floor(positions[pixel * 2 + 1] * gridHeight);
    required[y * gridWidth + x] = pixel;
    owners[pixel] = locations[pixel] = pixel;
  }

  for (let group = 0; group < 8; group++) {
    for (const block of [group, 15 - group]) {
      blockOrder[ordered++] = block;
      const column = block % 4;
      const row = Math.floor(block / 4);
      const left = Math.floor(column * gridWidth / 4);
      const right = Math.floor((column + 1) * gridWidth / 4);
      const top = Math.floor(row * gridHeight / 4);
      const bottom = Math.floor((row + 1) * gridHeight / 4);
      for (let y = top; y < bottom; y++) {
        for (let x = left; x < right; x++) {
          const cell = y * gridWidth + x;
          const incoming = required[cell];
          const from = locations[incoming];
          if (from === cell) continue;
          const displaced = owners[cell];
          owners[cell] = incoming;
          owners[from] = displaced;
          locations[incoming] = cell;
          locations[displaced] = from;
          swaps[cursor++] = cell;
          swaps[cursor++] = from;
        }
      }
    }
    offsets[group + 1] = cursor;
  }

  return {
    blockOrder,
    swaps: swaps.subarray(0, cursor),
    offsets,
  };
}

function makeScanPlan(positions, gridWidth, gridHeight, motionWindow) {
  const size = gridWidth * gridHeight;
  const stages = new Float32Array(size);
  const pairs = new Uint32Array(size * 2);
  const pairStages = new Float32Array(size);
  const destination = pixel => Math.floor(positions[2 * pixel] * gridWidth)
    + Math.floor(positions[2 * pixel + 1] * gridHeight) * gridWidth;
  let count = 0;
  for (let pixel = 0; pixel < size; pixel++) {
    const next = destination(pixel);
    if (next === pixel) continue;
    const reciprocal = destination(next) === pixel;
    if (reciprocal && next < pixel) continue;
    const start = (pixel / size) * (1 - motionWindow);
    stages[pixel] = start;
    if (reciprocal) stages[next] = start;
    pairs[count * 2] = pixel;
    pairs[count * 2 + 1] = next;
    pairStages[count++] = start;
  }
  return { stages, pairs: pairs.subarray(0, count * 2), pairStages: pairStages.subarray(0, count) };
}

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value >>> 0;
});

function pngChunk(type, bytes) {
  const chunk = new Uint8Array(bytes.length + 12);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, bytes.length);
  for (let i = 0; i < 4; i++) chunk[i + 4] = type.charCodeAt(i);
  chunk.set(bytes, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < chunk.length - 4; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ chunk[i]) & 255];
  view.setUint32(chunk.length - 4, crc ^ 0xffffffff);
  return chunk;
}

async function encodeEndpoint(positions) {
  // Read the same RGBA bytes used by the renderer without canvas alpha round-tripping.
  const stride = width * 4 + 1;
  const rows = new Uint8Array(height * stride);
  const pixels = new Uint32Array(rgba.buffer);
  for (let i = 0; i < count; i++) {
    const x = positions ? Math.floor(positions[i * 2] * width) : i % width;
    const y = positions ? Math.floor(positions[i * 2 + 1] * height) : (i / width) | 0;
    const offset = y * stride + x * 4 + 1;
    const pixel = pixels[i];
    // A byte copy keeps the original channel order on any platform.
    if (littleEndian) {
      rows[offset] = pixel;
      rows[offset + 1] = pixel >>> 8;
      rows[offset + 2] = pixel >>> 16;
      rows[offset + 3] = pixel >>> 24;
    } else {
      rows.set(rgba.subarray(i * 4, i * 4 + 4), offset);
    }
  }
  const compressed = new Blob([rows]).stream().pipeThrough(new CompressionStream("deflate"));
  const data = new Uint8Array(await new Response(compressed).arrayBuffer());
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([8, 6], 8);
  return new Blob([
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
    pngChunk("IHDR", header),
    pngChunk("sRGB", Uint8Array.of(0)),
    pngChunk("IDAT", data),
    pngChunk("IEND", new Uint8Array()),
  ], { type: "image/png" });
}

const littleEndian = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;

self.onmessage = ({ data }) => {
  switch (data.type) {
    case "start":
      initialize(data).catch(error => postMessage({ type: "error", message: error.message }));
      break;
    case "pause":
      paused = data.value;
      if (paused) {
        clearTimeout(timer);
        timer = undefined;
      }
      dirty = true;
      publish(true);
      schedule();
      break;
    case "mode":
      mode = data.value;
      dirty = true;
      publish(true);
      break;
    case "ack":
      outstanding = false;
      reusable = data.recycled;
      publish(done || paused);
      break;
    case "refresh":
      dirty = true;
      publish(true);
      break;
    case "block-plan": {
      const { positions } = data;
      const output = makeBlockPlan(positions, width, height);
      postMessage({ type: "block-plan", positions, ...output }, [
        positions.buffer, output.swaps.buffer, output.offsets.buffer,
      ]);
      break;
    }
    case "scan-plan": {
      const { positions } = data;
      const output = makeScanPlan(positions, width, height, data.motionWindow);
      postMessage({ type: "scan-plan", positions, ...output }, [
        positions.buffer, output.stages.buffer, output.pairs.buffer, output.pairStages.buffer,
      ]);
      break;
    }
    case "png":
      encodeEndpoint(data.positions).then(
        blob => postMessage({ type: "png", id: data.id, blob }),
        error => postMessage({ type: "png", id: data.id, message: error.message }),
      );
      break;
  }
};
