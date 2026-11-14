// TypeScript reference implementation of the live-preview adjust math.
//
// This file exists for two reasons:
//   1. Pin numerical parity with the server (`server/src/repositories/
//      media.repository.ts → applyPrecomputedSliders / precomputeMask`).
//      If the math drifts on either side, "save" produces a photo that
//      doesn't match what the user dragged the sliders to.
//   2. Pin numerical parity with the GLSL shader in `adjust-shader.ts`.
//      The shader is hand-mirrored from this TS — if you change a formula
//      here, change it there too (and on the server).
//
// If you change ANY formula in this file, run the parity test and update
// the corresponding lines in:
//   - server/src/repositories/media.repository.ts (Node pixel loop)
//   - web/src/lib/managers/edit/adjust-shader.ts  (GLSL fragment)
//
// All math runs in linear-light. sRGB inputs are converted with the standard
// piecewise transfer function, and outputs converted back the same way.

import { BRUSH_MASK_RESOLUTION, type AdjustmentSliders, type LocalMask } from './adjust-webgl';
import {
  applyTone,
  baseMapFromGrid,
  compressGamut,
  downsample,
  encodeLightness,
  exposedBase,
  gridSize,
  isToneActive,
  luminance,
  type BaseMap,
  type ToneSliders,
} from './tone-v2';

const SRGB_TO_LINEAR_LUT = ((): Float32Array => {
  const lut = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const v = i / 255;
    lut[i] = v <= 0.040_45 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  }
  return lut;
})();

export const srgbToLinearByte = (b: number): number => SRGB_TO_LINEAR_LUT[b];

export const linearToSrgb8 = (v: number): number => {
  if (v <= 0) {
    return 0;
  }
  if (v >= 1) {
    return 255;
  }
  const s = v <= 0.003_130_8 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
  return Math.round(s * 255);
};

export const smoothstep = (edge0: number, edge1: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

// Smooth in-band/out-of-band gate on Rec.709 linear luminance. Returns 1
// inside [lo, hi], smoothly drops to 0 over a feather band of `feather`
// on each side. Mirrored byte-for-byte in
// server/src/repositories/media.repository.ts and adjust-shader.ts.
export const lumKey = (y: number, lo: number, hi: number, feather = 0.05): number => {
  const f = Math.max(0.001, feather);
  const inLow = smoothstep(lo - f, lo, y);
  const inHigh = 1 - smoothstep(hi, hi + f, y);
  return inLow * inHigh;
};

export const isLumGateActive = (lumLow: number, lumHigh: number): boolean => lumLow > 0 || lumHigh < 1;

export const applyContrastChannel = (v: number, k: number): number => {
  const clamped = v < 0 ? 0 : v > 1 ? 1 : v;
  if (k >= 0) {
    const s = clamped * clamped * (3 - 2 * clamped);
    return clamped * (1 - k) + s * k;
  }
  return clamped * (1 + k) + 0.5 * -k;
};

export interface RgbLinear {
  r: number;
  g: number;
  b: number;
}

// Apply the nine sliders to a single linear-light RGB triple. Order matches
// the server: WB → exposure → tonal masks → saturation → contrast.
export const applySliders = (rgb: RgbLinear, s: AdjustmentSliders): RgbLinear => {
  let { r, g, b } = rgb;

  if (s.warmth !== 0 || s.tint !== 0) {
    r *= 1 + s.warmth * 0.3;
    b /= 1 + s.warmth * 0.3;
    g *= 1 + s.tint * 0.2;
  }

  if (s.brightness !== 0) {
    const m = Math.pow(2, s.brightness * 2);
    r *= m;
    g *= m;
    b *= m;
  }

  if (s.highlights !== 0 || s.shadows !== 0 || s.whitePoint !== 0 || s.blackPoint !== 0) {
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const yc = y < 0 ? 0 : y > 1 ? 1 : y;
    const highMask = smoothstep(0.5, 1, yc);
    const shadMask = 1 - smoothstep(0, 0.5, yc);
    const whiteMask = smoothstep(0.75, 1, yc);
    const blackMask = 1 - smoothstep(0, 0.25, yc);
    const dy =
      s.highlights * 0.25 * highMask +
      s.shadows * 0.25 * shadMask +
      s.whitePoint * 0.15 * whiteMask +
      s.blackPoint * 0.15 * blackMask;
    if (dy !== 0) {
      if (y > 0.001) {
        const scale = (y + dy) / y;
        r *= scale;
        g *= scale;
        b *= scale;
      } else {
        r += dy;
        g += dy;
        b += dy;
      }
    }
  }

  if (s.saturation !== 0) {
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    r = y + (r - y) * (1 + s.saturation);
    g = y + (g - y) * (1 + s.saturation);
    b = y + (b - y) * (1 + s.saturation);
  }

  if (s.contrast !== 0) {
    r = applyContrastChannel(r, s.contrast);
    g = applyContrastChannel(g, s.contrast);
    b = applyContrastChannel(b, s.contrast);
  }

  return { r, g, b };
};

// Bilinear sample of a single-channel brush-mask buffer at fractional pixel
// coordinates. Mirrors the same name in `media.repository.ts`. The buffer is
// `mw × mh` bytes, result normalized to [0, 1]. UVs are clamped to the edge,
// matching the WebGL `CLAMP_TO_EDGE` wrap mode used by the renderer.
export const bilinearSampleBrush = (
  buffer: Uint8Array | Uint8ClampedArray,
  mw: number,
  mh: number,
  u: number,
  v: number,
): number => {
  const cu = Math.min(1, Math.max(0, u));
  const cv = Math.min(1, Math.max(0, v));
  const fx = cu * (mw - 1);
  const fy = cv * (mh - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(mw - 1, x0 + 1);
  const y1 = Math.min(mh - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const a = buffer[y0 * mw + x0] * (1 - tx) + buffer[y0 * mw + x1] * tx;
  const b = buffer[y1 * mw + x0] * (1 - tx) + buffer[y1 * mw + x1] * tx;
  return (a * (1 - ty) + b * ty) / 255;
};

// Per-mask context for brush masks. Linear and radial masks need only the
// DTO; brush masks need the decoded greyscale buffer alongside. PNG decoding
// is browser-side async work — callers pre-decode and pass the buffers in
// (one per mask, indexed parallel to `masks`).
export type BrushMaskBuffer = {
  buffer: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
};

// Per-pixel mask weight in [0, 1]. px is in pixel space.
export const maskWeight = (
  mask: LocalMask,
  px: number,
  py: number,
  width: number,
  height: number,
  brushBuffer?: BrushMaskBuffer | null,
): number => {
  if (mask.kind === 'brush') {
    if (!brushBuffer) {
      return 0;
    }
    return bilinearSampleBrush(
      brushBuffer.buffer,
      brushBuffer.width,
      brushBuffer.height,
      px / Math.max(1, width),
      py / Math.max(1, height),
    );
  }
  if (mask.kind === 'linear') {
    const ax = mask.ax * width;
    const ay = mask.ay * height;
    const bx = mask.bx * width;
    const by = mask.by * height;
    const vx = bx - ax;
    const vy = by - ay;
    const lenSq = vx * vx + vy * vy;
    if (lenSq < 1e-6) {
      return 0;
    }
    const t = ((px - ax) * vx + (py - ay) * vy) / lenSq;
    const c = t < 0 ? 0 : t > 1 ? 1 : t;
    const mid = Math.min(0.95, Math.max(0.05, mask.mid ?? 0.5));
    const r = c <= mid ? (c * 0.5) / mid : 0.5 + ((c - mid) * 0.5) / (1 - mid);
    return 1 - r * r * (3 - 2 * r);
  }

  const minDim = Math.min(width, height);
  const cx = mask.cx * width;
  const cy = mask.cy * height;
  const rx = Math.max(1, mask.rx * minDim);
  const ry = Math.max(1, mask.ry * minDim);
  const rad = (-mask.angle * Math.PI) / 180;
  const cosA = Math.cos(rad);
  const sinA = Math.sin(rad);
  const dx = px - cx;
  const dy = py - cy;
  const dxr = dx * cosA - dy * sinA;
  const dyr = dx * sinA + dy * cosA;
  const rxN = dxr / rx;
  const ryN = dyr / ry;
  const d = Math.sqrt(rxN * rxN + ryN * ryN);
  // Drawn ellipse = solid inner boundary (weight=1 anywhere inside). `feather`
  // is the width of the outer halo where weight transitions from 1 to 0,
  // measured in fractions of the semi-axis. `mid` biases where weight=0.5
  // lands within the falloff band — same piecewise-linear remap as linear.
  const featherSpan = Math.max(0.001, mask.feather / 100);
  const tRaw = (d - 1) / featherSpan;
  const t = tRaw < 0 ? 0 : tRaw > 1 ? 1 : tRaw;
  const mid = Math.min(0.95, Math.max(0.05, mask.mid ?? 0.5));
  const r = t <= mid ? (t * 0.5) / mid : 0.5 + ((t - mid) * 0.5) / (1 - mid);
  const w = 1 - r * r * (3 - 2 * r);
  return mask.invert ? 1 - w : w;
};

// Apply global sliders + masks to a single sRGB byte triple. Returns an sRGB
// byte triple. Mirrors the inner pixel loop in
// server/src/repositories/media.repository.ts → applyAdjustments.
//
// `brushBuffers` is parallel to `masks`; each entry is the decoded greyscale
// buffer for the corresponding mask if it is a brush mask, otherwise null /
// undefined. Linear and radial masks ignore the brush-buffer argument. If
// not provided at all, brush masks contribute nothing (treated as fully
// transparent).
export const applyAdjustToPixel = (
  rByte: number,
  gByte: number,
  bByte: number,
  globals: AdjustmentSliders,
  masks: LocalMask[],
  px: number,
  py: number,
  width: number,
  height: number,
  brushBuffers?: (BrushMaskBuffer | null | undefined)[],
): { r: number; g: number; b: number } => {
  let rgb: RgbLinear = {
    r: SRGB_TO_LINEAR_LUT[rByte],
    g: SRGB_TO_LINEAR_LUT[gByte],
    b: SRGB_TO_LINEAR_LUT[bByte],
  };

  rgb = applySliders(rgb, globals);
  rgb = applyMasks(rgb, masks, px, py, width, height, brushBuffers);

  return {
    r: linearToSrgb8(rgb.r),
    g: linearToSrgb8(rgb.g),
    b: linearToSrgb8(rgb.b),
  };
};

// Layer the local masks onto a linear-light pixel, in order (same maths for tone v1 and v2).
const applyMasks = (
  input: RgbLinear,
  masks: LocalMask[],
  px: number,
  py: number,
  width: number,
  height: number,
  brushBuffers?: (BrushMaskBuffer | null | undefined)[],
): RgbLinear => {
  let rgb = input;
  for (let i = 0; i < masks.length; i++) {
    const mask = masks[i];
    let w = maskWeight(mask, px, py, width, height, brushBuffers?.[i]);
    if (w > 0) {
      const lumLow = mask.lumLow ?? 0;
      const lumHigh = mask.lumHigh ?? 1;
      if (isLumGateActive(lumLow, lumHigh)) {
        // Sample luminance from the current linear-light RGB (after global +
        // any earlier masks) so the gate responds to "what's there now".
        const yLin = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
        const yClamped = yLin < 0 ? 0 : yLin > 1 ? 1 : yLin;
        w *= lumKey(yClamped, lumLow, lumHigh, mask.lumFeather ?? 0.05);
      }
    }
    if (w > 0) {
      const masked = applySliders(rgb, mask.params);
      rgb = {
        r: rgb.r + (masked.r - rgb.r) * w,
        g: rgb.g + (masked.g - rgb.g) * w,
        b: rgb.b + (masked.b - rgb.b) * w,
      };
    }
  }
  return rgb;
};

// ---- Tone v2 (adjust edits saved with `toneVersion: 2`) ----
//
// Mirrors applyAdjustmentsV2Raw in server/src/repositories/media.repository.ts, using the
// maths in ./tone-v2.ts (a verbatim copy of server/src/utils/tone-v2.ts). Per pixel:
//   white balance → exposure (v1 code) → tone (local highlights/shadows on the base layer,
//   whites/blacks/contrast on perceptual lightness) → saturation (v1) → masks (v1 maths)
//   → compressGamut → sRGB.
// The shader (adjust-shader.ts) mirrors this line for line when u_toneVersion == 2.

export const toneSlidersOf = (s: AdjustmentSliders): ToneSliders => ({
  highlights: s.highlights,
  shadows: s.shadows,
  whitePoint: s.whitePoint,
  blackPoint: s.blackPoint,
  contrast: s.contrast,
});

export const isToneV2Active = (s: AdjustmentSliders): boolean => isToneActive(toneSlidersOf(s));

/**
 * The tone-v2 base layer for an 8-bit sRGB image (RGB or RGBA, row-major, top row first), worked
 * out once per image: the source lightness P0 of every pixel, and the guided-filter coefficients
 * on the grid. The base at a pixel is then `baseAt(map, x, y, lightness[y * width + x])`.
 */
export const buildToneBase = (
  data: ArrayLike<number>,
  width: number,
  height: number,
  channels: number,
): { map: BaseMap; lightness: Float32Array } => {
  const lightness = new Float32Array(width * height);
  for (let i = 0, p = 0; p < lightness.length; i += channels, p++) {
    lightness[p] = encodeLightness(
      luminance(SRGB_TO_LINEAR_LUT[data[i]], SRGB_TO_LINEAR_LUT[data[i + 1]], SRGB_TO_LINEAR_LUT[data[i + 2]]),
    );
  }
  const { gw, gh } = gridSize(width, height);
  return { map: baseMapFromGrid(downsample(lightness, width, height, gw, gh), gw, gh, width, height), lightness };
};

/**
 * Tone v2 for one sRGB byte triple. `base` is the pixel's base before exposure
 * (`baseAt(map, px, py, p0)` from buildToneBase); it is only read when a tone slider is set.
 */
export const applyAdjustToPixelV2 = (
  rByte: number,
  gByte: number,
  bByte: number,
  globals: AdjustmentSliders,
  masks: LocalMask[],
  px: number,
  py: number,
  width: number,
  height: number,
  base: number,
  brushBuffers?: (BrushMaskBuffer | null | undefined)[],
): { r: number; g: number; b: number } => {
  // White balance and exposure only; tone and saturation come separately in v2.
  let rgb = applySliders(
    { r: SRGB_TO_LINEAR_LUT[rByte], g: SRGB_TO_LINEAR_LUT[gByte], b: SRGB_TO_LINEAR_LUT[bByte] },
    { ...globals, highlights: 0, shadows: 0, whitePoint: 0, blackPoint: 0, contrast: 0, saturation: 0 },
  );
  const tone = toneSlidersOf(globals);
  if (isToneActive(tone)) {
    const exposureMult = globals.brightness === 0 ? 1 : Math.pow(2, globals.brightness * 2);
    applyTone(rgb, exposedBase(base, exposureMult), tone);
  }
  if (globals.saturation !== 0) {
    const satMult = 1 + globals.saturation;
    const y = luminance(rgb.r, rgb.g, rgb.b);
    rgb = { r: y + (rgb.r - y) * satMult, g: y + (rgb.g - y) * satMult, b: y + (rgb.b - y) * satMult };
  }
  rgb = applyMasks(rgb, masks, px, py, width, height, brushBuffers);
  compressGamut(rgb);
  return {
    r: linearToSrgb8(rgb.r),
    g: linearToSrgb8(rgb.g),
    b: linearToSrgb8(rgb.b),
  };
};

// Build a default empty brush mask buffer (BRUSH_MASK_RESOLUTION² zeroes).
// Used as the initial backing store when the user enters paint mode.
export const emptyBrushMaskBuffer = (): BrushMaskBuffer => ({
  buffer: new Uint8ClampedArray(BRUSH_MASK_RESOLUTION * BRUSH_MASK_RESOLUTION),
  width: BRUSH_MASK_RESOLUTION,
  height: BRUSH_MASK_RESOLUTION,
});
