// COPY of server/src/utils/tone-v2.ts (the spec). Keep the code below this header byte-identical to
// the server file — tone-v2.spec.ts checks it. The web uses it to build the base layer for the
// live WebGL preview (adjust-webgl.ts) and as the TS reference for the shader (adjust-math.ts).
//
// Tone engine v2: local highlights/shadows (edge-aware base layer, detail kept), and global
// whites/blacks/contrast on perceptual lightness. Used when an adjust edit carries
// `toneVersion: 2`; edits without it keep the v1 maths so their look never changes.
//
// The same spec is implemented in PhotoCull (iOS) for its live preview; keep them in lockstep.
// test/fixtures/tone-v2-golden.json holds reference outputs both sides are tested against.
//
// Order per pixel (linear light in, linear light out):
//   white balance → exposure (as v1) → TONE (this file) → saturation (as v1) → gamut compress
//
// TONE works on P = perceptual lightness of the pixel's luminance Y (the sRGB curve, extended
// linearly above 1 so brightened pixels can still be pulled back):
//   1. base q: the broad light of the area, edges kept. q0 = guided filter of the SOURCE
//      photo's lightness P0 (before any slider, so it's worked out once per photo), then moved
//      by exposure: q = encode(decode(q0) · 2^(2·brightness));
//   2. P' = P + 0.25·shadows·S(q) + 0.25·highlights·H(q)    (detail P − q is untouched)
//        S(q) = q(1−q)^6 / 0.056652  (peaks at q = 1/7, ~20 % of peak by the middle grey)
//        H(q) = q^8(1−q) / 0.043295  (peaks at q = 8/9, ~3 % of peak by the middle grey)
//   3. P'' = P' + 0.15·whitePoint·c^3 + 0.15·blackPoint·(1−c)^3,   c = clamp(P', 0, 1)
//   4. P''' = P'' + contrast·2·(P'' − 0.5)·d(1−d),                   d = clamp(P'', 0, 1)
//   5. RGB scaled by Y'/Y (hue kept), Y' = decode(P''').
//
// The base layer is a self-guided filter (He et al.) on a GRID downsampled from P (area
// average, long side GRID_SIDE), radius GRID_RADIUS, eps GRID_EPS; its coefficients are
// sampled bilinearly at full resolution and applied to the full-resolution P ("fast guided
// filter"), so edges stay sharp at any size.

export const GRID_SIDE = 384;
export const GRID_RADIUS = 12;
export const GRID_EPS = 0.01;

const LUMA_R = 0.2126;
const LUMA_G = 0.7152;
const LUMA_B = 0.0722;
const SLOPE_ABOVE_ONE = 1.055 / 2.4;

export type ToneSliders = {
  highlights: number;
  shadows: number;
  whitePoint: number;
  blackPoint: number;
  contrast: number;
};

export const isToneActive = (s: ToneSliders) =>
  s.highlights !== 0 || s.shadows !== 0 || s.whitePoint !== 0 || s.blackPoint !== 0 || s.contrast !== 0;

/** Linear luminance → perceptual lightness (sRGB curve; linear continuation above 1). */
export const encodeLightness = (y: number): number => {
  if (y <= 0) {
    return 0;
  }
  if (y <= 0.003_130_8) {
    return 12.92 * y;
  }
  if (y <= 1) {
    return 1.055 * Math.pow(y, 1 / 2.4) - 0.055;
  }
  return 1 + (y - 1) * SLOPE_ABOVE_ONE;
};

export const decodeLightness = (p: number): number => {
  if (p <= 0) {
    return 0;
  }
  if (p <= 0.040_45) {
    return p / 12.92;
  }
  if (p <= 1) {
    return Math.pow((p + 0.055) / 1.055, 2.4);
  }
  return 1 + (p - 1) / SLOPE_ABOVE_ONE;
};

export const luminance = (r: number, g: number, b: number) => LUMA_R * r + LUMA_G * g + LUMA_B * b;

export type BaseMap = { gw: number; gh: number; a: Float32Array; b: Float32Array; width: number; height: number };

/** Grid size for an image: long side GRID_SIDE (never more than the image), at least 1. */
export const gridSize = (width: number, height: number) => {
  const scale = Math.min(1, GRID_SIDE / Math.max(width, height));
  return { gw: Math.max(1, Math.round(width * scale)), gh: Math.max(1, Math.round(height * scale)) };
};

/** Mean over a (2r+1)² window, counting only pixels inside the grid. */
const boxMean = (src: Float32Array, w: number, h: number, r: number): Float32Array => {
  // Summed-area table in float64 for precision.
  const sat = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += src[y * w + x];
      sat[(y + 1) * (w + 1) + x + 1] = sat[y * (w + 1) + x + 1] + row;
    }
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(h - 1, y + r);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w - 1, x + r);
      const sum =
        sat[(y1 + 1) * (w + 1) + x1 + 1] -
        sat[y0 * (w + 1) + x1 + 1] -
        sat[(y1 + 1) * (w + 1) + x0] +
        sat[y0 * (w + 1) + x0];
      out[y * w + x] = sum / ((x1 - x0 + 1) * (y1 - y0 + 1));
    }
  }
  return out;
};

/** Area-average downsample of a full-resolution plane to the grid. */
export const downsample = (plane: Float32Array, width: number, height: number, gw: number, gh: number) => {
  const sums = new Float64Array(gw * gh);
  const counts = new Uint32Array(gw * gh);
  for (let y = 0; y < height; y++) {
    const gy = Math.min(gh - 1, Math.floor((y * gh) / height));
    for (let x = 0; x < width; x++) {
      const gx = Math.min(gw - 1, Math.floor((x * gw) / width));
      sums[gy * gw + gx] += plane[y * width + x];
      counts[gy * gw + gx]++;
    }
  }
  const out = new Float32Array(gw * gh);
  for (let i = 0; i < out.length; i++) {
    out[i] = counts[i] > 0 ? sums[i] / counts[i] : 0;
  }
  return out;
};

/** Guided-filter coefficients (mean a, mean b) for a grid of lightness. */
export const baseMapFromGrid = (grid: Float32Array, gw: number, gh: number, width: number, height: number): BaseMap => {
  const r = GRID_RADIUS;
  const mean = boxMean(grid, gw, gh, r);
  const sq = new Float32Array(grid.length);
  for (let i = 0; i < grid.length; i++) {
    sq[i] = grid[i] * grid[i];
  }
  const corr = boxMean(sq, gw, gh, r);
  const a = new Float32Array(grid.length);
  const b = new Float32Array(grid.length);
  for (let i = 0; i < grid.length; i++) {
    const variance = Math.max(0, corr[i] - mean[i] * mean[i]);
    a[i] = variance / (variance + GRID_EPS);
    b[i] = mean[i] - a[i] * mean[i];
  }
  return { gw, gh, a: boxMean(a, gw, gh, r), b: boxMean(b, gw, gh, r), width, height };
};

/** Bilinear sample of a grid plane at full-resolution pixel (x, y) (pixel centres aligned). */
const sampleGrid = (plane: Float32Array, map: BaseMap, x: number, y: number) => {
  const u = Math.min(map.gw - 1, Math.max(0, ((x + 0.5) * map.gw) / map.width - 0.5));
  const v = Math.min(map.gh - 1, Math.max(0, ((y + 0.5) * map.gh) / map.height - 0.5));
  const x0 = Math.floor(u);
  const y0 = Math.floor(v);
  const x1 = Math.min(map.gw - 1, x0 + 1);
  const y1 = Math.min(map.gh - 1, y0 + 1);
  const fx = u - x0;
  const fy = v - y0;
  const top = plane[y0 * map.gw + x0] * (1 - fx) + plane[y0 * map.gw + x1] * fx;
  const bottom = plane[y1 * map.gw + x0] * (1 - fx) + plane[y1 * map.gw + x1] * fx;
  return top * (1 - fy) + bottom * fy;
};

/** The base (broad light) at a pixel of the source, from the source pixel's lightness p0. */
export const baseAt = (map: BaseMap, x: number, y: number, p0: number) =>
  sampleGrid(map.a, map, x, y) * p0 + sampleGrid(map.b, map, x, y);

/** The base moved by exposure (multiplier on linear light). */
export const exposedBase = (q0: number, exposureMult: number) =>
  exposureMult === 1 ? q0 : encodeLightness(decodeLightness(q0) * exposureMult);

const SHADOW_PEAK = 0.056_652; // max of q(1−q)^6, at q = 1/7
const HIGHLIGHT_PEAK = 0.043_295; // max of q^8(1−q), at q = 8/9

/** Perceptual lightness p with base q → new lightness. */
export const toneCurve = (p: number, q: number, s: ToneSliders): number => {
  const qc = Math.min(1, Math.max(0, q));
  const inv = 1 - qc;
  let out = p;
  if (s.shadows !== 0) {
    const inv2 = inv * inv;
    out += (0.25 * s.shadows * qc * inv2 * inv2 * inv2) / SHADOW_PEAK;
  }
  if (s.highlights !== 0) {
    const q2 = qc * qc;
    const q4 = q2 * q2;
    out += (0.25 * s.highlights * q4 * q4 * inv) / HIGHLIGHT_PEAK;
  }
  if (s.whitePoint !== 0 || s.blackPoint !== 0) {
    const c = Math.min(1, Math.max(0, out));
    out += 0.15 * s.whitePoint * c * c * c + 0.15 * s.blackPoint * (1 - c) * (1 - c) * (1 - c);
  }
  if (s.contrast !== 0) {
    const d = Math.min(1, Math.max(0, out));
    out += s.contrast * 2 * (out - 0.5) * d * (1 - d);
  }
  return out;
};

/** Applies the tone to one linear pixel, given its base q. Writes into `rgb`. */
export const applyTone = (rgb: { r: number; g: number; b: number }, q: number, s: ToneSliders) => {
  const y = luminance(rgb.r, rgb.g, rgb.b);
  const p = encodeLightness(y);
  const y2 = decodeLightness(toneCurve(p, q, s));
  if (y > 1e-4) {
    const k = y2 / y;
    rgb.r *= k;
    rgb.g *= k;
    rgb.b *= k;
  } else {
    const d = y2 - y;
    rgb.r += d;
    rgb.g += d;
    rgb.b += d;
  }
};

/** Pulls a colour that went past white back toward its own grey, keeping hue, instead of clipping. */
export const compressGamut = (rgb: { r: number; g: number; b: number }) => {
  const max = Math.max(rgb.r, rgb.g, rgb.b);
  if (max <= 1) {
    return;
  }
  const y = luminance(rgb.r, rgb.g, rgb.b);
  if (y >= 1) {
    rgb.r = 1;
    rgb.g = 1;
    rgb.b = 1;
    return;
  }
  const t = (1 - y) / (max - y);
  rgb.r = y + (rgb.r - y) * t;
  rgb.g = y + (rgb.g - y) * t;
  rgb.b = y + (rgb.b - y) * t;
};
