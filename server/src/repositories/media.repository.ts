import { Injectable } from '@nestjs/common';
import { ExifDateTime, exiftool, WriteTags } from 'exiftool-vendored';
import ffmpeg, { FfprobeData } from 'fluent-ffmpeg';
import { Duration } from 'luxon';
import fs from 'node:fs/promises';
import { Writable } from 'node:stream';
import sharp from 'sharp';
import { ORIENTATION_TO_SHARP_ROTATION } from 'src/constants';
import { Exif } from 'src/database';
import {
  AdjustmentSliders,
  AdjustParameters,
  AssetEditActionItem,
  BRUSH_MASK_RESOLUTION,
  LensCorrectionParameters,
  LocalMask,
  LocalMaskKind,
} from 'src/dtos/editing.dto';
import { Colorspace, LogLevel, RawExtractedFormat } from 'src/enum';
import { LoggingRepository } from 'src/repositories/logging.repository';
import {
  DecodeToBufferOptions,
  GenerateThumbhashOptions,
  GenerateThumbnailOptions,
  ImageDimensions,
  ProbeOptions,
  TranscodeCommand,
  VideoInfo,
} from 'src/types';
import { handlePromiseError } from 'src/utils/misc';
import {
  applyTone,
  baseAt,
  baseMapFromGrid,
  compressGamut,
  downsample,
  encodeLightness,
  exposedBase,
  gridSize,
  isToneActive,
  luminance,
} from 'src/utils/tone-v2';
import { createAffineMatrix } from 'src/utils/transform';

const probe = (input: string, options: string[]): Promise<FfprobeData> =>
  new Promise((resolve, reject) =>
    ffmpeg.ffprobe(input, options, (error, data) => (error ? reject(error) : resolve(data))),
  );
sharp.concurrency(0);
sharp.cache({ files: 0 });

type ProgressEvent = {
  frames: number;
  currentFps: number;
  currentKbps: number;
  targetSize: number;
  timemark: string;
  percent?: number;
};

export type ExtractResult = {
  buffer: Buffer;
  format: RawExtractedFormat;
};

// 8-bit sRGB → linear-light lookup. Built once per process.
const SRGB_TO_LINEAR_LUT = ((): Float32Array => {
  const lut = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const v = i / 255;
    lut[i] = v <= 0.040_45 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  }
  return lut;
})();

const linearToSrgb8 = (v: number): number => {
  if (v <= 0) {
    return 0;
  }
  if (v >= 1) {
    return 255;
  }
  const s = v <= 0.003_130_8 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
  return Math.round(s * 255);
};

const smoothstep = (edge0: number, edge1: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

const isSlidersActive = (s: AdjustmentSliders): boolean =>
  s.brightness !== 0 ||
  s.contrast !== 0 ||
  s.saturation !== 0 ||
  s.warmth !== 0 ||
  s.tint !== 0 ||
  s.highlights !== 0 ||
  s.shadows !== 0 ||
  s.whitePoint !== 0 ||
  s.blackPoint !== 0;

const isAdjustActive = (p: AdjustParameters): boolean =>
  isSlidersActive(p) || (p.masks !== undefined && p.masks.length > 0);

// Per-channel contrast S-curve (positive) / flatten (negative) in linear space.
// k in [-1, 1]. k > 0: cubic smoothstep toward extremes. k < 0: mix toward mid-gray.
const applyContrast = (v: number, k: number): number => {
  const clamped = v < 0 ? 0 : v > 1 ? 1 : v;
  if (k >= 0) {
    const s = clamped * clamped * (3 - 2 * clamped);
    return clamped * (1 - k) + s * k;
  }
  return clamped * (1 + k) + 0.5 * -k;
};

type PrecomputedSliders = {
  active: boolean;
  hasWb: boolean;
  warmthR: number;
  warmthB: number;
  tintG: number;
  hasExposure: boolean;
  exposureMult: number;
  hasTonal: boolean;
  highAmp: number;
  shadAmp: number;
  whiteAmp: number;
  blackAmp: number;
  hasSat: boolean;
  satMult: number;
  hasContrast: boolean;
  contrastK: number;
};

const precomputeSliders = (s: AdjustmentSliders): PrecomputedSliders => {
  const exposureMult = s.brightness === 0 ? 1 : Math.pow(2, s.brightness * 2);
  const warmthR = 1 + s.warmth * 0.3;
  const warmthB = 1 / (1 + s.warmth * 0.3);
  const tintG = 1 + s.tint * 0.2;
  const hasWb = s.warmth !== 0 || s.tint !== 0;
  const hasExposure = exposureMult !== 1;
  const hasTonal = s.highlights !== 0 || s.shadows !== 0 || s.whitePoint !== 0 || s.blackPoint !== 0;
  const hasSat = s.saturation !== 0;
  const hasContrast = s.contrast !== 0;
  return {
    active: hasWb || hasExposure || hasTonal || hasSat || hasContrast,
    hasWb,
    warmthR,
    warmthB,
    tintG,
    hasExposure,
    exposureMult,
    hasTonal,
    highAmp: s.highlights * 0.25,
    shadAmp: s.shadows * 0.25,
    whiteAmp: s.whitePoint * 0.15,
    blackAmp: s.blackPoint * 0.15,
    hasSat,
    satMult: 1 + s.saturation,
    hasContrast,
    contrastK: s.contrast,
  };
};

// Scratch return container. Hot loop: 6M+ pixels × (1 + mask-count) calls,
// so allocating a fresh object per call is expensive — reuse one module-local.
// Single-threaded by Node semantics; safe here.
const rgbScratch = { r: 0, g: 0, b: 0 };

const applyPrecomputedSliders = (
  rIn: number,
  gIn: number,
  bIn: number,
  c: PrecomputedSliders,
): { r: number; g: number; b: number } => {
  let r = rIn;
  let g = gIn;
  let b = bIn;

  if (c.hasWb) {
    r *= c.warmthR;
    g *= c.tintG;
    b *= c.warmthB;
  }
  if (c.hasExposure) {
    r *= c.exposureMult;
    g *= c.exposureMult;
    b *= c.exposureMult;
  }
  if (c.hasTonal) {
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const yClamped = y < 0 ? 0 : y > 1 ? 1 : y;
    const highMask = smoothstep(0.5, 1, yClamped);
    const shadMask = 1 - smoothstep(0, 0.5, yClamped);
    const whiteMask = smoothstep(0.75, 1, yClamped);
    const blackMask = 1 - smoothstep(0, 0.25, yClamped);
    const deltaY = c.highAmp * highMask + c.shadAmp * shadMask + c.whiteAmp * whiteMask + c.blackAmp * blackMask;

    if (deltaY !== 0) {
      if (y > 0.001) {
        const scale = (y + deltaY) / y;
        r *= scale;
        g *= scale;
        b *= scale;
      } else {
        r += deltaY;
        g += deltaY;
        b += deltaY;
      }
    }
  }
  if (c.hasSat) {
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    r = y + (r - y) * c.satMult;
    g = y + (g - y) * c.satMult;
    b = y + (b - y) * c.satMult;
  }
  if (c.hasContrast) {
    r = applyContrast(r, c.contrastK);
    g = applyContrast(g, c.contrastK);
    b = applyContrast(b, c.contrastK);
  }

  rgbScratch.r = r;
  rgbScratch.g = g;
  rgbScratch.b = b;
  return rgbScratch;
};

type PrecomputedMask = {
  sliders: PrecomputedSliders;
  weight: (x: number, y: number) => number;
  // Optional luminance gate. When active, the spatial weight is multiplied by
  // lumKey(linear-luminance, lumLow, lumHigh, lumFeather). hasLumGate=false
  // means the gate is the identity (1) — so existing masks (no lumLow/lumHigh)
  // are byte-identical to the pre-feature behavior.
  hasLumGate: boolean;
  lumLow: number;
  lumHigh: number;
  lumFeather: number;
};

// Smooth in-band/out-of-band gate on Rec.709 linear luminance. Returns 1
// inside [lo, hi], smoothly drops to 0 over a feather band of `feather`
// on each side. Mirrored byte-for-byte in adjust-math.ts and adjust-shader.ts.
const lumKey = (y: number, lo: number, hi: number, feather = 0.05): number => {
  const f = Math.max(0.001, feather);
  const inLow = smoothstep(lo - f, lo, y);
  const inHigh = 1 - smoothstep(hi, hi + f, y);
  return inLow * inHigh;
};

const isLumGateActive = (lumLow: number, lumHigh: number): boolean => lumLow > 0 || lumHigh < 1;

// Bilinear sample of a single-channel mask buffer at fractional pixel
// coordinates. The buffer is treated as `mw × mh` bytes (one byte per pixel),
// the result is normalized to [0, 1]. Out-of-range UVs are clamped to the
// nearest edge (matching `CLAMP_TO_EDGE` on the WebGL side).
//
// Exported only for the spec — `applyAdjustments` calls into a closure that
// captures the buffer once per pixel loop, avoiding repeated lookups.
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
  const i00 = y0 * mw + x0;
  const i10 = y0 * mw + x1;
  const i01 = y1 * mw + x0;
  const i11 = y1 * mw + x1;
  const a = buffer[i00] * (1 - tx) + buffer[i10] * tx;
  const b = buffer[i01] * (1 - tx) + buffer[i11] * tx;
  return (a * (1 - ty) + b * ty) / 255;
};

// Strip a `data:image/png;base64,` prefix if present and decode the PNG to a
// `BRUSH_MASK_RESOLUTION × BRUSH_MASK_RESOLUTION` single-channel buffer. We
// always resize to the canonical resolution (clients are expected to send
// already-canonical PNGs, but resizing is cheap and forgiving). Returns null
// on any decoding failure — callers treat that as a no-op mask so a malformed
// brush stroke doesn't crash the whole save.
export const decodeBrushMask = async (encoded: string): Promise<Uint8Array | null> => {
  try {
    const base64 = encoded.startsWith('data:') ? encoded.slice(encoded.indexOf(',') + 1) : encoded;
    const png = Buffer.from(base64, 'base64');
    const { data } = await sharp(png)
      .resize(BRUSH_MASK_RESOLUTION, BRUSH_MASK_RESOLUTION, { fit: 'fill' })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  } catch {
    return null;
  }
};

// Build a per-pixel weight function from a LocalMask. Coordinates in the mask
// DTO are normalized: cx/ax/etc to [0,1] of image width; cy/ay/etc to [0,1] of
// image height. Radial rx/ry are normalized to min(W, H) so rx=ry renders as a
// circle regardless of image aspect. Brush masks are pre-decoded by the
// caller; the decoded buffer is passed in via `decodedBrushBuffer`.
const precomputeMask = (
  mask: LocalMask,
  width: number,
  height: number,
  decodedBrushBuffer?: Uint8Array | null,
): PrecomputedMask => {
  const sliders = precomputeSliders(mask.params);
  const lumLow = mask.lumLow ?? 0;
  const lumHigh = mask.lumHigh ?? 1;
  const lumFeather = mask.lumFeather ?? 0.05;
  const hasLumGate = isLumGateActive(lumLow, lumHigh);

  if (mask.kind === LocalMaskKind.Brush) {
    // No buffer (decoder failed or not painted yet) → contribute nothing.
    if (!decodedBrushBuffer) {
      return { sliders, weight: () => 0, hasLumGate, lumLow, lumHigh, lumFeather };
    }
    const buffer = decodedBrushBuffer;
    const mw = BRUSH_MASK_RESOLUTION;
    const mh = BRUSH_MASK_RESOLUTION;
    // Map image-space pixel coords → normalized [0,1] → bilinear sample of
    // the brush canvas. The brush canvas is square but stretches to fit the
    // image's aspect ratio; this matches what the user painted on top of the
    // (already aspect-correct) preview.
    const invW = 1 / Math.max(1, width);
    const invH = 1 / Math.max(1, height);
    return {
      sliders,
      hasLumGate,
      lumLow,
      lumHigh,
      lumFeather,
      weight: (x, y) => bilinearSampleBrush(buffer, mw, mh, x * invW, y * invH),
    };
  }

  if (mask.kind === LocalMaskKind.Linear) {
    const ax = mask.ax * width;
    const ay = mask.ay * height;
    const bx = mask.bx * width;
    const by = mask.by * height;
    const vx = bx - ax;
    const vy = by - ay;
    const lenSq = vx * vx + vy * vy;
    if (lenSq < 1e-6) {
      return { sliders, weight: () => 0, hasLumGate, lumLow, lumHigh, lumFeather };
    }
    const nx = vx / lenSq;
    const ny = vy / lenSq;
    // Falloff midpoint: t value where weight = 0.5. Default 0.5 = pure linear.
    // Off-center mid gives a piecewise-linear remap of t before the smoothstep
    // so the user can pull the soft transition closer to A or B.
    const mid = Math.min(0.95, Math.max(0.05, mask.mid ?? 0.5));
    const invMid = 0.5 / mid;
    const invComp = 0.5 / (1 - mid);
    return {
      sliders,
      hasLumGate,
      lumLow,
      lumHigh,
      lumFeather,
      weight: (x, y) => {
        const t = (x - ax) * nx + (y - ay) * ny;
        const clamped = t < 0 ? 0 : t > 1 ? 1 : t;
        const r = clamped <= mid ? clamped * invMid : 0.5 + (clamped - mid) * invComp;
        return 1 - r * r * (3 - 2 * r);
      },
    };
  }

  const minDim = Math.min(width, height);
  const cx = mask.cx * width;
  const cy = mask.cy * height;
  const rx = Math.max(1, mask.rx * minDim);
  const ry = Math.max(1, mask.ry * minDim);
  const rad = (-mask.angle * Math.PI) / 180;
  const cosA = Math.cos(rad);
  const sinA = Math.sin(rad);
  // featherStart < featherEnd; weight = 1 for d ≤ featherStart, 0 for d ≥ featherEnd.
  // The drawn ellipse is always the solid inner boundary (weight = 1 anywhere
  // inside). `feather` is the width of the falloff halo OUTSIDE the ellipse,
  // expressed as a fraction of the semi-axis.
  //   feather = 0   → sharp edge at the ellipse boundary
  //   feather = 1   → halo extends one full radius past the ellipse
  const featherStart = 1;
  const featherSpan = Math.max(0.001, mask.feather / 100);
  const featherEnd = 1 + featherSpan;
  const invert = mask.invert;
  // `mid` biases where weight = 0.5 lands within the falloff band. Same
  // piecewise-linear remap-then-smoothstep that the linear mask uses.
  const mid = Math.min(0.95, Math.max(0.05, mask.mid ?? 0.5));
  const invMid = 0.5 / mid;
  const invComp = 0.5 / (1 - mid);

  return {
    sliders,
    hasLumGate,
    lumLow,
    lumHigh,
    lumFeather,
    weight: (x, y) => {
      const dx = x - cx;
      const dy = y - cy;
      const dxr = dx * cosA - dy * sinA;
      const dyr = dx * sinA + dy * cosA;
      const rxN = dxr / rx;
      const ryN = dyr / ry;
      const d = Math.sqrt(rxN * rxN + ryN * ryN);
      // Normalized position in the falloff band, clamped to [0, 1].
      const tRaw = (d - featherStart) / featherSpan;
      const t = tRaw < 0 ? 0 : tRaw > 1 ? 1 : tRaw;
      const r = t <= mid ? t * invMid : 0.5 + (t - mid) * invComp;
      let w = 1 - r * r * (3 - 2 * r);
      if (invert) {
        w = 1 - w;
      }
      return w;
    },
  };
};

// Apply color/lighting adjustments by materializing the pipeline to an 8-bit
// sRGB raw buffer, doing per-pixel math in linear light (correct gamma), then
// re-ingesting. This gives us:
//   - channel-multiplier white balance for warmth/tint (matches web preview)
//   - exposure-style brightness (multiplicative in linear)
//   - range-selective highlights/shadows/whites/blacks via smooth luminance
//     masks, applied as hue-preserving RGB scales
//   - saturation and contrast in linear space so mid-tones don't get muddy
//   - optional local masks (linear gradient, radial ellipse) layered on top
const applyAdjustments = async (pipeline: sharp.Sharp, params: AdjustParameters): Promise<sharp.Sharp> => {
  const { data, info } = await pipeline.toColorspace('srgb').raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  if (channels < 3) {
    return sharp(data, { raw: { width, height, channels } });
  }
  if (params.toneVersion === 2) {
    return applyAdjustmentsV2(data, width, height, channels, params);
  }

  const globalSliders = precomputeSliders(params);
  // Decode any brush masks once up-front (PNG decode is async). Linear and
  // radial masks need no async work; we still parallelize for symmetry. Map
  // preserves the original mask order so the layered-stacking semantics are
  // unchanged.
  const rawMasks = params.masks ?? [];
  const decodedBrushBuffers = await Promise.all(
    rawMasks.map((m) => (m.kind === LocalMaskKind.Brush ? decodeBrushMask(m.mask) : Promise.resolve(null))),
  );
  const masks = rawMasks
    .map((m, i) => precomputeMask(m, width, height, decodedBrushBuffers[i]))
    .filter((m) => m.sliders.active);

  if (!globalSliders.active && masks.length === 0) {
    return sharp(data, { raw: { width, height, channels } });
  }

  const out = Buffer.alloc(data.length);
  const maskCount = masks.length;

  let pixelIndex = 0;
  for (let i = 0; i < data.length; i += channels, pixelIndex++) {
    const x = pixelIndex % width;
    const y = (pixelIndex / width) | 0;

    let r = SRGB_TO_LINEAR_LUT[data[i]];
    let g = SRGB_TO_LINEAR_LUT[data[i + 1]];
    let b = SRGB_TO_LINEAR_LUT[data[i + 2]];

    if (globalSliders.active) {
      const adj = applyPrecomputedSliders(r, g, b, globalSliders);
      r = adj.r;
      g = adj.g;
      b = adj.b;
    }

    for (let mi = 0; mi < maskCount; mi++) {
      const mask = masks[mi];
      let w = mask.weight(x, y);
      if (w > 0 && mask.hasLumGate) {
        // Sample luminance from the current linear-light RGB (after global +
        // any earlier masks) so the gate responds to "what's there now".
        const yLin = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const yClamped = yLin < 0 ? 0 : yLin > 1 ? 1 : yLin;
        w *= lumKey(yClamped, mask.lumLow, mask.lumHigh, mask.lumFeather);
      }
      if (w > 0) {
        const adj = applyPrecomputedSliders(r, g, b, mask.sliders);
        r = r + (adj.r - r) * w;
        g = g + (adj.g - g) * w;
        b = b + (adj.b - b) * w;
      }
    }

    out[i] = linearToSrgb8(r);
    out[i + 1] = linearToSrgb8(g);
    out[i + 2] = linearToSrgb8(b);
    if (channels === 4) {
      out[i + 3] = data[i + 3];
    }
  }

  return sharp(out, { raw: { width, height, channels } });
};

// Tone v2 (see utils/tone-v2.ts): white balance and exposure as v1, then local highlights/
// shadows on an edge-aware base layer and whites/blacks/contrast on perceptual lightness,
// then saturation as v1, then masks (v1 maths), then gamut compression instead of clipping.
export const applyAdjustmentsV2Raw = async (
  data: Buffer,
  width: number,
  height: number,
  channels: number,
  params: AdjustParameters,
): Promise<Buffer> => {
  const tone = {
    highlights: params.highlights,
    shadows: params.shadows,
    whitePoint: params.whitePoint,
    blackPoint: params.blackPoint,
    contrast: params.contrast,
  };
  // White balance and exposure only; tone and saturation come separately in v2.
  const light = precomputeSliders({ ...params, highlights: 0, shadows: 0, whitePoint: 0, blackPoint: 0, contrast: 0, saturation: 0 });
  const satMult = 1 + params.saturation;
  const toneActive = isToneActive(tone);

  const rawMasks = params.masks ?? [];
  const decodedBrushBuffers = await Promise.all(
    rawMasks.map((m) => (m.kind === LocalMaskKind.Brush ? decodeBrushMask(m.mask) : Promise.resolve(null))),
  );
  const masks = rawMasks
    .map((m, i) => precomputeMask(m, width, height, decodedBrushBuffers[i]))
    .filter((m) => m.sliders.active);

  const pixel = { r: 0, g: 0, b: 0 };
  const lit = (i: number) => {
    pixel.r = SRGB_TO_LINEAR_LUT[data[i]];
    pixel.g = SRGB_TO_LINEAR_LUT[data[i + 1]];
    pixel.b = SRGB_TO_LINEAR_LUT[data[i + 2]];
    if (light.active) {
      const adj = applyPrecomputedSliders(pixel.r, pixel.g, pixel.b, light);
      pixel.r = adj.r;
      pixel.g = adj.g;
      pixel.b = adj.b;
    }
  };

  // Pass 1: lightness of every source pixel, for the base layer.
  let lightness: Float32Array | undefined;
  let map: ReturnType<typeof baseMapFromGrid> | undefined;
  if (toneActive) {
    lightness = new Float32Array(width * height);
    for (let i = 0, p = 0; i < data.length; i += channels, p++) {
      lightness[p] = encodeLightness(
        luminance(SRGB_TO_LINEAR_LUT[data[i]], SRGB_TO_LINEAR_LUT[data[i + 1]], SRGB_TO_LINEAR_LUT[data[i + 2]]),
      );
    }
    const { gw, gh } = gridSize(width, height);
    map = baseMapFromGrid(downsample(lightness, width, height, gw, gh), gw, gh, width, height);
  }

  // Pass 2: everything.
  const out = Buffer.alloc(data.length);
  for (let i = 0, p = 0; i < data.length; i += channels, p++) {
    const x = p % width;
    const y = Math.trunc(p / width);
    lit(i);
    if (map && lightness) {
      applyTone(pixel, exposedBase(baseAt(map, x, y, lightness[p]), light.exposureMult), tone);
    }
    if (satMult !== 1) {
      const yl = luminance(pixel.r, pixel.g, pixel.b);
      pixel.r = yl + (pixel.r - yl) * satMult;
      pixel.g = yl + (pixel.g - yl) * satMult;
      pixel.b = yl + (pixel.b - yl) * satMult;
    }
    for (const mask of masks) {
      let w = mask.weight(x, y);
      if (w > 0 && mask.hasLumGate) {
        const yLin = luminance(pixel.r, pixel.g, pixel.b);
        w *= lumKey(Math.min(1, Math.max(0, yLin)), mask.lumLow, mask.lumHigh, mask.lumFeather);
      }
      if (w > 0) {
        const adj = applyPrecomputedSliders(pixel.r, pixel.g, pixel.b, mask.sliders);
        pixel.r += (adj.r - pixel.r) * w;
        pixel.g += (adj.g - pixel.g) * w;
        pixel.b += (adj.b - pixel.b) * w;
      }
    }
    compressGamut(pixel);
    out[i] = linearToSrgb8(pixel.r);
    out[i + 1] = linearToSrgb8(pixel.g);
    out[i + 2] = linearToSrgb8(pixel.b);
    if (channels === 4) {
      out[i + 3] = data[i + 3];
    }
  }
  return out;
};

const applyAdjustmentsV2 = async (
  data: Buffer,
  width: number,
  height: number,
  channels: sharp.Channels,
  params: AdjustParameters,
): Promise<sharp.Sharp> =>
  sharp(await applyAdjustmentsV2Raw(data, width, height, channels, params), { raw: { width, height, channels } });

// Catmull-Rom cubic kernel (B=0, C=0.5). Sharp without ringing for smooth
// gradients, which is the dominant content type for typical lens corrections.
const catmullRom = (t: number): number => {
  const at = t < 0 ? -t : t;
  if (at < 1) {
    return 1.5 * at * at * at - 2.5 * at * at + 1;
  }
  if (at < 2) {
    return -0.5 * at * at * at + 2.5 * at * at - 4 * at + 2;
  }
  return 0;
};

// Bicubic sample (Catmull-Rom) at fractional pixel coordinates. Out-of-range
// reads return 0 in every channel (transparent black) — the inverse remap may
// land outside the source rectangle at the corners after correction and we'd
// rather show a clean black border than mirror or clamp into nearby content.
//
// `data` is interleaved RGB or RGBA; `channels` is 3 or 4. Output is written
// into `out[outOff .. outOff + channels)`.
const bicubicSample = (
  data: Buffer | Uint8Array,
  width: number,
  height: number,
  channels: number,
  x: number,
  y: number,
  out: Buffer | Uint8Array,
  outOff: number,
): void => {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;

  // Reject samples whose 4×4 neighborhood is entirely outside the source.
  if (ix < -1 || iy < -1 || ix > width || iy > height) {
    out[outOff] = 0;
    out[outOff + 1] = 0;
    out[outOff + 2] = 0;
    if (channels === 4) {
      out[outOff + 3] = 0;
    }
    return;
  }

  // Pre-compute kernel weights along x and y so the inner loop is just
  // multiplies + adds.
  const wx0 = catmullRom(-1 - fx);
  const wx1 = catmullRom(-fx);
  const wx2 = catmullRom(1 - fx);
  const wx3 = catmullRom(2 - fx);
  const wy0 = catmullRom(-1 - fy);
  const wy1 = catmullRom(-fy);
  const wy2 = catmullRom(1 - fy);
  const wy3 = catmullRom(2 - fy);

  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumA = 0;
  let totalWeight = 0;

  const ys = [iy - 1, iy, iy + 1, iy + 2];
  const ws = [wy0, wy1, wy2, wy3];
  const xs = [ix - 1, ix, ix + 1, ix + 2];
  const wxArr = [wx0, wx1, wx2, wx3];

  for (let j = 0; j < 4; j++) {
    const sy = ys[j];
    if (sy < 0 || sy >= height) {
      continue;
    }
    const wy = ws[j];
    const rowBase = sy * width * channels;
    for (let i = 0; i < 4; i++) {
      const sx = xs[i];
      if (sx < 0 || sx >= width) {
        continue;
      }
      const w = wy * wxArr[i];
      const off = rowBase + sx * channels;
      sumR += data[off] * w;
      sumG += data[off + 1] * w;
      sumB += data[off + 2] * w;
      if (channels === 4) {
        sumA += data[off + 3] * w;
      }
      totalWeight += w;
    }
  }

  if (totalWeight <= 0) {
    out[outOff] = 0;
    out[outOff + 1] = 0;
    out[outOff + 2] = 0;
    if (channels === 4) {
      out[outOff + 3] = 0;
    }
    return;
  }

  // Renormalize against the actual covered area so partial-coverage samples at
  // the source edge don't lose energy.
  const inv = 1 / totalWeight;
  const clampByte = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));
  out[outOff] = clampByte(sumR * inv);
  out[outOff + 1] = clampByte(sumG * inv);
  out[outOff + 2] = clampByte(sumB * inv);
  if (channels === 4) {
    out[outOff + 3] = clampByte(sumA * inv);
  }
};

const isLensCorrectionActive = (p: LensCorrectionParameters): boolean => {
  // Strength gates the radial part; keystone is gated by its own values.
  const radial = p.distortionStrength > 0 && (p.k1 !== 0 || p.k2 !== 0 || p.k3 !== 0);
  const keystone = p.keystoneH !== 0 || p.keystoneV !== 0;
  return radial || keystone;
};

// Apply lens-distortion + keystone correction by materializing the Sharp
// pipeline to a raw RGB/RGBA buffer, then for each output pixel computing the
// source coordinate via an inverse map and bicubic-sampling. Output dimensions
// match the input — black borders may appear in regions where the inverse map
// lands outside the source frame; subsequent crop / inscribed-rectangle steps
// (handled in applyEdits' free-rotation block, when present) clean those up
// implicitly, but typical lens corrections produce small enough offsets that a
// follow-up crop is usually unnecessary.
//
// Math:
//   output pixel (u, v)
//   → normalize (u, v) about image center to coords where r=1 is half-diagonal
//   → apply keystone (output→source):
//       x' = x · (1 + keystoneV · y)
//       y' = y · (1 + keystoneH · x)
//   → apply radial (undistorted r → distorted r):
//       factor = 1 + s·(k1·r² + k2·r⁴ + k3·r⁶)
//       (x'', y'') = (x' · factor, y' · factor)
//     where s = distortionStrength
//   → denormalize and sample source bicubically
const applyLensCorrection = async (
  pipeline: sharp.Sharp,
  params: LensCorrectionParameters,
): Promise<sharp.Sharp> => {
  if (!isLensCorrectionActive(params)) {
    return pipeline;
  }

  const { data, info } = await pipeline.toColorspace('srgb').raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  if (channels < 3) {
    return sharp(data, { raw: { width, height, channels } });
  }

  const cx = width / 2;
  const cy = height / 2;
  const halfDiag = Math.hypot(cx, cy);
  const invHalfDiag = 1 / halfDiag;
  const s = params.distortionStrength;
  const { k1, k2, k3, keystoneH, keystoneV } = params;

  const out = Buffer.alloc(data.length);

  for (let y = 0; y < height; y++) {
    const yn = (y - cy) * invHalfDiag;
    for (let x = 0; x < width; x++) {
      const xn = (x - cx) * invHalfDiag;

      // Keystone: independent linear shears in normalized coords.
      const xk = xn * (1 + keystoneV * yn);
      const yk = yn * (1 + keystoneH * xn);

      // Radial distortion model evaluated forward (undistorted → distorted
      // source). `s` scales the auto coefficients without touching keystone.
      const r2 = xk * xk + yk * yk;
      const r4 = r2 * r2;
      const r6 = r4 * r2;
      const factor = 1 + s * (k1 * r2 + k2 * r4 + k3 * r6);

      const xs = cx + xk * factor * halfDiag;
      const ys = cy + yk * factor * halfDiag;

      const outOff = (y * width + x) * channels;
      bicubicSample(data, width, height, channels, xs, ys, out, outOff);
    }
  }

  return sharp(out, { raw: { width, height, channels } });
};

@Injectable()
export class MediaRepository {
  constructor(private logger: LoggingRepository) {
    this.logger.setContext(MediaRepository.name);
  }

  /**
   *
   * @param input file path to the input image
   * @returns ExtractResult if succeeded, or null if failed
   */
  async extract(input: string): Promise<ExtractResult | null> {
    try {
      const buffer = await exiftool.extractBinaryTagToBuffer('JpgFromRaw2', input);
      return { buffer, format: RawExtractedFormat.Jpeg };
    } catch (error: any) {
      this.logger.debug(`Could not extract JpgFromRaw2 buffer from image, trying JPEG from RAW next: ${error}`);
    }

    try {
      const buffer = await exiftool.extractBinaryTagToBuffer('JpgFromRaw', input);
      return { buffer, format: RawExtractedFormat.Jpeg };
    } catch (error: any) {
      this.logger.debug(`Could not extract JPEG buffer from image, trying PreviewJXL next: ${error}`);
    }

    try {
      const buffer = await exiftool.extractBinaryTagToBuffer('PreviewJXL', input);
      return { buffer, format: RawExtractedFormat.Jxl };
    } catch (error: any) {
      this.logger.debug(`Could not extract PreviewJXL buffer from image, trying PreviewImage next: ${error}`);
    }

    try {
      const buffer = await exiftool.extractBinaryTagToBuffer('PreviewImage', input);
      return { buffer, format: RawExtractedFormat.Jpeg };
    } catch (error: any) {
      this.logger.debug(`Could not extract preview buffer from image: ${error}`);
      return null;
    }
  }

  async writeExif(tags: Partial<Exif>, output: string): Promise<boolean> {
    try {
      const tagsToWrite: WriteTags = {
        ExifImageWidth: tags.exifImageWidth,
        ExifImageHeight: tags.exifImageHeight,
        DateTimeOriginal: tags.dateTimeOriginal && ExifDateTime.fromMillis(tags.dateTimeOriginal.getTime()),
        ModifyDate: tags.modifyDate && ExifDateTime.fromMillis(tags.modifyDate.getTime()),
        TimeZone: tags.timeZone,
        GPSLatitude: tags.latitude,
        GPSLongitude: tags.longitude,
        ProjectionType: tags.projectionType,
        City: tags.city,
        Country: tags.country,
        Make: tags.make,
        Model: tags.model,
        LensModel: tags.lensModel,
        Fnumber: tags.fNumber?.toFixed(1),
        FocalLength: tags.focalLength?.toFixed(1),
        ISO: tags.iso,
        ExposureTime: tags.exposureTime,
        ProfileDescription: tags.profileDescription,
        ColorSpace: tags.colorspace,
        Rating: tags.rating === null ? 0 : tags.rating,
        // specially convert Orientation to numeric Orientation# for exiftool
        'Orientation#': tags.orientation ? Number(tags.orientation) : undefined,
      };

      await exiftool.write(output, tagsToWrite, {
        ignoreMinorErrors: true,
        writeArgs: ['-overwrite_original'],
      });
      return true;
    } catch (error: any) {
      this.logger.warn(`Could not write exif data to image: ${error.message}`);
      return false;
    }
  }

  async copyTagGroup(tagGroup: string, source: string, target: string): Promise<boolean> {
    try {
      await exiftool.write(
        target,
        {},
        {
          ignoreMinorErrors: true,
          writeArgs: ['-TagsFromFile', source, `-${tagGroup}:all>${tagGroup}:all`, '-overwrite_original'],
        },
      );
      return true;
    } catch (error: any) {
      this.logger.warn(`Could not copy tag data to image: ${error.message}`);
      return false;
    }
  }

  async decodeImage(input: string | Buffer, options: DecodeToBufferOptions) {
    const pipeline = await this.getImageDecodingPipeline(input, options);
    return pipeline.raw().toBuffer({ resolveWithObject: true });
  }

  private async applyEdits(pipeline: sharp.Sharp, edits: AssetEditActionItem[]): Promise<sharp.Sharp> {
    const lensCorrectionEdit = edits.find((edit) => edit.action === 'lensCorrection');
    const crop = edits.find((edit) => edit.action === 'crop');
    const rotateEdit = edits.find((edit) => edit.action === 'rotate');
    const mirrorEdits = edits.filter((edit) => edit.action === 'mirror');
    const adjustEdit = edits.find((edit) => edit.action === 'adjust');

    // 0. Apply lens correction on the un-cropped, un-rotated sensor frame.
    // The radial coefficients are calibrated against the full original image
    // (r = 1 = half image diagonal), so any crop / rotate before this would
    // misalign the correction. Crop / rotate that follow operate on the
    // already-undistorted output unchanged.
    if (lensCorrectionEdit) {
      pipeline = await applyLensCorrection(pipeline, lensCorrectionEdit.parameters);
    }

    // 1. Apply crop
    if (crop) {
      pipeline = pipeline.extract({
        left: Math.round(crop.parameters.x),
        top: Math.round(crop.parameters.y),
        width: Math.round(crop.parameters.width),
        height: Math.round(crop.parameters.height),
      });
    }

    // 2. Apply mirrors
    for (const mirror of mirrorEdits) {
      if (mirror.parameters.axis === 'horizontal') {
        pipeline = pipeline.flop();
      } else {
        pipeline = pipeline.flip();
      }
    }

    // 3. Apply rotation
    if (rotateEdit) {
      const totalAngle = rotateEdit.parameters.angle;
      const normalizedAngle = ((totalAngle % 360) + 360) % 360;
      const angle90 = Math.round(normalizedAngle / 90) * 90;
      const freeAngle = normalizedAngle - angle90;

      // Apply 90° component (no canvas expansion, skip full 360° rotation)
      if (angle90 % 360 !== 0) {
        pipeline = pipeline.rotate(angle90);
      }

      // Apply free rotation component
      if (Math.abs(freeAngle) > 0.01) {
        // Materialize to get actual dimensions before free rotation
        const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
        const W = info.width;
        const H = info.height;

        // Rotate with black background, then crop inscribed rectangle
        const theta = Math.abs(freeAngle) * (Math.PI / 180);
        const cosT = Math.cos(theta);
        const sinT = Math.sin(theta);

        // Inscribed rectangle (no black corners)
        const cos2T = Math.cos(2 * theta);
        let iW: number;
        let iH: number;
        if (Math.abs(cos2T) > 0.001) {
          iW = Math.max(1, (W * cosT - H * sinT) / cos2T);
          iH = Math.max(1, (H * cosT - W * sinT) / cos2T);
        } else {
          const minDim = Math.min(W, H);
          iW = minDim / (cosT + sinT);
          iH = iW;
        }

        // Rotate and extract inscribed rectangle
        pipeline = sharp(data, { raw: { width: W, height: H, channels: info.channels } }).rotate(freeAngle, {
          background: { r: 0, g: 0, b: 0 },
        });

        // Get actual rotated dimensions and extract centered inscribed rect
        const rotated = await pipeline.raw().toBuffer({ resolveWithObject: true });
        const rW = rotated.info.width;
        const rH = rotated.info.height;

        const extractW = Math.min(Math.round(iW), rW);
        const extractH = Math.min(Math.round(iH), rH);
        const left = Math.max(0, Math.round((rW - extractW) / 2));
        const top = Math.max(0, Math.round((rH - extractH) / 2));

        pipeline = sharp(rotated.data, { raw: { width: rW, height: rH, channels: rotated.info.channels } }).extract({
          left,
          top,
          width: extractW,
          height: extractH,
        });
      }
    }

    // 4. Apply color/lighting adjustments
    if (adjustEdit && isAdjustActive(adjustEdit.parameters)) {
      pipeline = await applyAdjustments(pipeline, adjustEdit.parameters);
    }

    return pipeline;
  }

  async generateThumbnail(input: string | Buffer, options: GenerateThumbnailOptions, output: string): Promise<void> {
    const pipeline = await this.getImageDecodingPipeline(input, options);
    const decoded = pipeline.toFormat(options.format, {
      quality: options.quality,
      // this is default in libvips (except the threshold is 90), but we need to set it manually in sharp
      chromaSubsampling: options.quality >= 80 ? '4:4:4' : '4:2:0',
      progressive: options.progressive,
    });

    await decoded.toFile(output);
  }

  private async getImageDecodingPipeline(input: string | Buffer, options: DecodeToBufferOptions) {
    let pipeline = sharp(input, {
      // some invalid images can still be processed by sharp, but we want to fail on them by default to avoid crashes
      failOn: options.processInvalidImages ? 'none' : 'error',
      limitInputPixels: false,
      raw: options.raw,
      unlimited: true,
    })
      .pipelineColorspace(options.colorspace === Colorspace.Srgb ? 'srgb' : 'rgb16')
      .withIccProfile(options.colorspace);

    if (!options.raw) {
      const { angle, flip, flop } = options.orientation ? ORIENTATION_TO_SHARP_ROTATION[options.orientation] : {};
      pipeline = pipeline.rotate(angle);
      if (flip) {
        pipeline = pipeline.flip();
      }

      if (flop) {
        pipeline = pipeline.flop();
      }
    }

    if (options.edits && options.edits.length > 0) {
      pipeline = await this.applyEdits(pipeline, options.edits);
    }

    if (options.size !== undefined) {
      pipeline = pipeline.resize(options.size, options.size, { fit: 'outside', withoutEnlargement: true });
    }
    return pipeline;
  }

  async generateThumbhash(input: string | Buffer, options: GenerateThumbhashOptions): Promise<Buffer> {
    const [{ rgbaToThumbHash }, decodingPipeline] = await Promise.all([
      import('thumbhash'),
      this.getImageDecodingPipeline(input, {
        colorspace: options.colorspace,
        processInvalidImages: options.processInvalidImages,
        raw: options.raw,
        edits: options.edits,
      }),
    ]);

    const pipeline = decodingPipeline.resize(100, 100, { fit: 'inside' }).raw().ensureAlpha();

    const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });

    // Ensure dimensions are within thumbhash limits (100x100) after affine transforms
    if (info.width > 100 || info.height > 100) {
      const resized = sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } })
        .resize(100, 100, { fit: 'inside' })
        .raw()
        .ensureAlpha();
      const result = await resized.toBuffer({ resolveWithObject: true });
      return Buffer.from(rgbaToThumbHash(result.info.width, result.info.height, result.data));
    }

    return Buffer.from(rgbaToThumbHash(info.width, info.height, data));
  }

  async probe(input: string, options?: ProbeOptions): Promise<VideoInfo> {
    const results = await probe(input, options?.countFrames ? ['-count_packets'] : []); // gets frame count quickly: https://stackoverflow.com/a/28376817
    return {
      format: {
        formatName: results.format.format_name,
        formatLongName: results.format.format_long_name,
        duration: this.parseFloat(results.format.duration),
        bitrate: this.parseInt(results.format.bit_rate),
      },
      videoStreams: results.streams
        .filter((stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic)
        .map((stream) => {
          const height = this.parseInt(stream.height);
          const dar = this.getDar(stream.display_aspect_ratio);
          return {
            index: stream.index,
            height,
            width: dar ? Math.round(height * dar) : this.parseInt(stream.width),
            codecName: stream.codec_name === 'h265' ? 'hevc' : stream.codec_name,
            codecType: stream.codec_type,
            frameCount: this.parseInt(options?.countFrames ? stream.nb_read_packets : stream.nb_frames),
            rotation: this.parseInt(stream.rotation),
            isHDR: stream.color_transfer === 'smpte2084' || stream.color_transfer === 'arib-std-b67',
            bitrate: this.parseInt(stream.bit_rate),
            pixelFormat: stream.pix_fmt || 'yuv420p',
            colorPrimaries: stream.color_primaries,
            colorSpace: stream.color_space,
            colorTransfer: stream.color_transfer,
          };
        }),
      audioStreams: results.streams
        .filter((stream) => stream.codec_type === 'audio')
        .map((stream) => ({
          index: stream.index,
          codecType: stream.codec_type,
          codecName: stream.codec_name,
          bitrate: this.parseInt(stream.bit_rate),
        })),
    };
  }

  transcode(input: string, output: string | Writable, options: TranscodeCommand): Promise<void> {
    if (!options.twoPass) {
      return new Promise((resolve, reject) => {
        this.configureFfmpegCall(input, output, options)
          .on('error', reject)
          .on('end', () => resolve())
          .run();
      });
    }

    if (typeof output !== 'string') {
      throw new TypeError('Two-pass transcoding does not support writing to a stream');
    }

    // two-pass allows for precise control of bitrate at the cost of running twice
    // recommended for vp9 for better quality and compression
    return new Promise((resolve, reject) => {
      // first pass output is not saved as only the .log file is needed
      this.configureFfmpegCall(input, '/dev/null', options)
        .addOptions('-pass', '1')
        .addOptions('-passlogfile', output)
        .addOptions('-f null')
        .on('error', reject)
        .on('end', () => {
          // second pass
          this.configureFfmpegCall(input, output, options)
            .addOptions('-pass', '2')
            .addOptions('-passlogfile', output)
            .on('error', reject)
            .on('end', () => handlePromiseError(fs.unlink(`${output}-0.log`), this.logger))
            .on('end', () => handlePromiseError(fs.rm(`${output}-0.log.mbtree`, { force: true }), this.logger))
            .on('end', () => resolve())
            .run();
        })
        .run();
    });
  }

  async getImageMetadata(input: string | Buffer): Promise<ImageDimensions & { isTransparent: boolean }> {
    const { width = 0, height = 0, hasAlpha = false } = await sharp(input).metadata();
    return { width, height, isTransparent: hasAlpha };
  }

  private configureFfmpegCall(input: string, output: string | Writable, options: TranscodeCommand) {
    const ffmpegCall = ffmpeg(input, { niceness: 10 })
      .inputOptions(options.inputOptions)
      .outputOptions(options.outputOptions)
      .output(output)
      .on('start', (command: string) => this.logger.debug(command))
      .on('error', (error, _, stderr) => this.logger.error(stderr || error));

    const { frameCount, percentInterval } = options.progress;
    const frameInterval = Math.ceil(frameCount / (100 / percentInterval));
    if (this.logger.isLevelEnabled(LogLevel.Debug) && frameCount && frameInterval) {
      let lastProgressFrame: number = 0;
      ffmpegCall.on('progress', (progress: ProgressEvent) => {
        if (progress.frames - lastProgressFrame < frameInterval) {
          return;
        }

        lastProgressFrame = progress.frames;
        const percent = ((progress.frames / frameCount) * 100).toFixed(2);
        const ms = progress.currentFps ? Math.floor((frameCount - progress.frames) / progress.currentFps) * 1000 : 0;
        const duration = ms ? Duration.fromMillis(ms).rescale().toHuman({ unitDisplay: 'narrow' }) : '';
        const outputText = output instanceof Writable ? 'stream' : output.split('/').pop();
        this.logger.debug(
          `Transcoding ${percent}% done${duration ? `, estimated ${duration} remaining` : ''} for output ${outputText}`,
        );
      });
    }

    return ffmpegCall;
  }

  private parseInt(value: string | number | undefined): number {
    return Number.parseInt(value as string) || 0;
  }

  private parseFloat(value: string | number | undefined): number {
    return Number.parseFloat(value as string) || 0;
  }

  private getDar(dar: string | undefined): number {
    if (dar) {
      const [darW, darH] = dar.split(':').map(Number);
      if (darW && darH) {
        return darW / darH;
      }
    }

    return 0;
  }
}
