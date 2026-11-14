// Parity of the web's tone v2 (live preview) with the server's.
//
//   1. tone-v2.ts is a verbatim copy of server/src/utils/tone-v2.ts (checked when the server
//      source is next to the web, as in the repo).
//   2. applyAdjustToPixelV2 + buildToneBase (the TS reference the shader mirrors) reproduce the
//      server's golden outputs (test-data/tone-v2-golden.json, written by the server's
//      tone-v2.spec.ts) byte for byte.
//   3. The shader's UV-space lookup of the base map (toneBaseAt in adjust-shader.ts) lands on
//      the same values as the server's pixel-space sampleGrid.

import { applyAdjustToPixelV2, buildToneBase } from '$lib/managers/edit/adjust-math';
import type { AdjustmentSliders } from '$lib/managers/edit/adjust-webgl';
import { baseAt, toneCurve, type BaseMap } from '$lib/managers/edit/tone-v2';
import golden from '@test-data/tone-v2-golden.json';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.codePointAt(0) ?? 0);

const serverFile = path.resolve(import.meta.dirname, '../../../../../server/src/utils/tone-v2.ts');
const webFile = path.resolve(import.meta.dirname, 'tone-v2.ts');

describe('tone v2 — web copy of the server spec', () => {
  it.skipIf(!existsSync(serverFile))('tone-v2.ts matches server/src/utils/tone-v2.ts below its header', () => {
    const server = readFileSync(serverFile, 'utf8');
    const web = readFileSync(webFile, 'utf8');
    expect(web.endsWith(server)).toBe(true);
  });

  it('toneCurve: identity at 0, and the documented reach of each slider', () => {
    const zero = { highlights: 0, shadows: 0, whitePoint: 0, blackPoint: 0, contrast: 0 };
    for (const p of [0, 0.1, 0.5, 0.9, 1.2]) {
      expect(toneCurve(p, p, zero)).toBe(p);
    }
    // Shadows peaks at q = 1/7 with +0.25 at full strength; highlights peaks at q = 8/9.
    expect(toneCurve(0.2, 1 / 7, { ...zero, shadows: 1 }) - 0.2).toBeCloseTo(0.25, 3);
    expect(toneCurve(0.8, 8 / 9, { ...zero, highlights: -1 }) - 0.8).toBeCloseTo(-0.25, 3);
    // Whites/blacks: 0.15 at the ends; contrast leaves middle grey and the ends alone.
    expect(toneCurve(1, 1, { ...zero, whitePoint: 1 })).toBeCloseTo(1.15, 6);
    expect(toneCurve(0, 0, { ...zero, blackPoint: 1 })).toBeCloseTo(0.15, 6);
    expect(toneCurve(0.5, 0.5, { ...zero, contrast: 1 })).toBe(0.5);
    expect(toneCurve(0.25, 0.25, { ...zero, contrast: 1 })).toBeCloseTo(0.25 - 2 * 0.25 * 0.25 * 0.75, 6);
  });
});

describe('tone v2 — TS reference matches the server golden outputs', () => {
  const { width, height } = golden;
  const source = bytes(golden.source);
  const { map, lightness } = buildToneBase(source, width, height, 3);

  for (const [index, output] of golden.outputs.entries()) {
    it(`case ${index}: ${JSON.stringify(output.sliders)}`, () => {
      const expected = bytes(output.pixels);
      const sliders = output.sliders as AdjustmentSliders;
      let mismatches = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const p = y * width + x;
          const i = p * 3;
          const base = baseAt(map, x, y, lightness[p]);
          const out = applyAdjustToPixelV2(
            source[i],
            source[i + 1],
            source[i + 2],
            sliders,
            [],
            x,
            y,
            width,
            height,
            base,
          );
          if (out.r !== expected[i] || out.g !== expected[i + 1] || out.b !== expected[i + 2]) {
            mismatches++;
          }
        }
      }
      // Same maths in the same (double) precision: identical bytes.
      expect(mismatches).toBe(0);
    });
  }
});

// The shader's lookup (toneBaseAt in adjust-shader.ts), transcribed: the fragment's source
// texture UV (Y up, as the image is uploaded with UNPACK_FLIP_Y) → top-down fraction of the
// base map's region (u_toneRect) → grid coords → manual bilinear of texelFetch reads.
const shaderBaseAt = (
  map: BaseMap,
  uv: { x: number; y: number },
  p0: number,
  rect: [number, number, number, number],
) => {
  const fx = (uv.x - rect[0]) * rect[2];
  const fy = (1 - uv.y - rect[1]) * rect[3];
  const gx = Math.min(map.gw - 1, Math.max(0, fx * map.gw - 0.5));
  const gy = Math.min(map.gh - 1, Math.max(0, fy * map.gh - 0.5));
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const x1 = Math.min(map.gw - 1, x0 + 1);
  const y1 = Math.min(map.gh - 1, y0 + 1);
  const tx = gx - x0;
  const ty = gy - y0;
  const fetch = (plane: Float32Array, xx: number, yy: number) => plane[yy * map.gw + xx];
  const lerp2 = (plane: Float32Array) => {
    const top = fetch(plane, x0, y0) * (1 - tx) + fetch(plane, x1, y0) * tx;
    const bottom = fetch(plane, x0, y1) * (1 - tx) + fetch(plane, x1, y1) * tx;
    return top * (1 - ty) + bottom * ty;
  };
  return lerp2(map.a) * p0 + lerp2(map.b);
};

describe('tone v2 — shader base-map lookup', () => {
  it('UV-space lookup equals the server pixel-space sampleGrid (full image)', () => {
    const { width, height } = golden;
    const { map, lightness } = buildToneBase(bytes(golden.source), width, height, 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        // Fragment centre of canvas row (height − 1 − y) when the canvas is the image size.
        const uv = { x: (x + 0.5) / width, y: 1 - (y + 0.5) / height };
        expect(shaderBaseAt(map, uv, lightness[p], [0, 0, 1, 1])).toBeCloseTo(baseAt(map, x, y, lightness[p]), 9);
      }
    }
  });

  it('UV-space lookup within a crop region equals sampleGrid on the cropped image', () => {
    const W = 96;
    const H = 64;
    const full = bytes(golden.source);
    // Crop rect in pixels, as AdjustGLRenderer.ensureToneBase rounds it.
    const [x0, y0, cw, ch] = [10, 6, 70, 50];
    const cropped = new Uint8Array(cw * ch * 3);
    for (let y = 0; y < ch; y++) {
      cropped.set(full.subarray(((y + y0) * W + x0) * 3, ((y + y0) * W + x0 + cw) * 3), y * cw * 3);
    }
    const { map, lightness } = buildToneBase(cropped, cw, ch, 3);
    const rect: [number, number, number, number] = [x0 / W, y0 / H, W / cw, H / ch];
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        const p = y * cw + x;
        const uv = { x: (x0 + x + 0.5) / W, y: 1 - (y0 + y + 0.5) / H };
        expect(shaderBaseAt(map, uv, lightness[p], rect)).toBeCloseTo(baseAt(map, x, y, lightness[p]), 9);
      }
    }
  });
});
