import { writeFileSync } from 'node:fs';
import { AdjustParameters } from 'src/dtos/editing.dto';
import { applyAdjustmentsV2Raw } from 'src/repositories/media.repository';
import { decodeLightness, encodeLightness } from 'src/utils/tone-v2';

const blank: AdjustParameters = {
  brightness: 0,
  contrast: 0,
  saturation: 0,
  warmth: 0,
  tint: 0,
  highlights: 0,
  shadows: 0,
  whitePoint: 0,
  blackPoint: 0,
  toneVersion: 2,
};

/** An RGB image from a function of (x, y) → sRGB 0…255 grey or colour. */
const image = (w: number, h: number, f: (x: number, y: number) => [number, number, number]) => {
  const data = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b] = f(x, y);
      const i = (y * w + x) * 3;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
    }
  }
  return data;
};

const run = (data: Buffer, w: number, h: number, p: Partial<AdjustParameters>) =>
  applyAdjustmentsV2Raw(data, w, h, 3, { ...blank, ...p });

/** Mean green value over a rectangle. */
const mean = (data: Buffer, w: number, x0: number, x1: number, y0: number, y1: number) => {
  let sum = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      sum += data[(y * w + x) * 3 + 1];
      n++;
    }
  }
  return sum / n;
};

// Three wide bands: dark (sRGB 30), middle (118), bright (215), with a little texture.
const W = 300;
const H = 100;
const bands = image(W, H, (x, y) => {
  const level = x < 100 ? 30 : x < 200 ? 118 : 215;
  const v = level + ((x + y) % 2 === 0 ? 4 : -4);
  return [v, v, v];
});
const dark = (d: Buffer) => mean(d, W, 30, 70, 30, 70);
const middle = (d: Buffer) => mean(d, W, 130, 170, 30, 70);
const bright = (d: Buffer) => mean(d, W, 230, 270, 30, 70);

describe('tone v2', () => {
  it('lightness encoding round-trips, above white too', () => {
    for (const y of [0, 0.001, 0.02, 0.18, 0.5, 1, 1.4, 2]) {
      expect(decodeLightness(encodeLightness(y))).toBeCloseTo(y, 6);
    }
  });

  it('changes nothing with every slider at 0', async () => {
    const out = await run(bands, W, H, {});
    for (let i = 0; i < out.length; i++) {
      expect(Math.abs(out[i] - bands[i])).toBeLessThanOrEqual(1);
    }
  });

  it('shadows lifts the dark area and leaves the middle and bright areas nearly alone', async () => {
    const out = await run(bands, W, H, { shadows: 1 });
    expect(dark(out) - dark(bands)).toBeGreaterThan(30);
    // At full strength the middle grey moves ~12 levels (the v1 maths moved it ~43).
    expect(Math.abs(middle(out) - middle(bands))).toBeLessThan(14);
    expect(Math.abs(bright(out) - bright(bands))).toBeLessThan(2);
  });

  it('highlights pulls the bright area down and leaves the dark and middle areas nearly alone', async () => {
    const out = await run(bands, W, H, { highlights: -1 });
    expect(bright(bands) - bright(out)).toBeGreaterThan(25);
    expect(Math.abs(middle(out) - middle(bands))).toBeLessThan(8);
    expect(Math.abs(dark(out) - dark(bands))).toBeLessThan(2);
  });

  it('keeps texture while lifting shadows (local contrast survives)', async () => {
    const out = await run(bands, W, H, { shadows: 1 });
    // Neighbouring pixels in the dark band differed by 8 levels; lifted, they still differ clearly.
    const i = (50 * W + 50) * 3 + 1;
    expect(Math.abs(out[i] - out[i + 3])).toBeGreaterThanOrEqual(8);
  });

  it('leaves no halo: bright pixels at the edge of a dark area are not lifted', async () => {
    const out = await run(bands, W, H, { shadows: 1 });
    // The middle band right next to the dark band, against the middle band far from it.
    const nearEdge = mean(out, W, 100, 104, 30, 70);
    const far = mean(out, W, 160, 164, 30, 70);
    expect(Math.abs(nearEdge - far)).toBeLessThan(10);
  });

  it('whites and blacks move the ends; contrast spreads the middle', async () => {
    const whites = await run(bands, W, H, { whitePoint: 1 });
    expect(bright(whites)).toBeGreaterThan(bright(bands) + 8);
    expect(Math.abs(dark(whites) - dark(bands))).toBeLessThan(2);
    const blacks = await run(bands, W, H, { blackPoint: -1 });
    expect(dark(blacks)).toBeLessThan(dark(bands) - 8);
    const contrast = await run(bands, W, H, { contrast: 1 });
    expect(dark(contrast)).toBeLessThan(dark(bands));
    expect(bright(contrast)).toBeGreaterThan(bright(bands));
  });

  it('keeps the hue of a colour pushed past white', async () => {
    const orange = image(10, 10, () => [230, 140, 40]);
    const out = await run(orange, 10, 10, { brightness: 0.3 });
    // Brighter, still orange: red ≥ green ≥ blue, not flat white or a hue shift.
    expect(out[0]).toBeGreaterThanOrEqual(out[1]);
    expect(out[1]).toBeGreaterThan(out[2]);
  });

  // Reference outputs PhotoCull's preview is tested against (written when TONE_V2_GOLDEN is set).
  it('golden values for other implementations', async () => {
    const gw = 96;
    const gh = 64;
    const source = image(gw, gh, (x, y) => {
      const base = (x / (gw - 1)) * 220 + 15;
      const shade = y < gh / 2 ? 0 : -60;
      const texture = (x * 7 + y * 13) % 5 === 0 ? 12 : 0;
      const v = Math.max(0, Math.min(255, base + shade + texture));
      return [Math.min(255, v + 20), v, Math.max(0, v - 25)];
    });
    const cases: Partial<AdjustParameters>[] = [
      { shadows: 1 },
      { highlights: -1 },
      { shadows: 0.6, highlights: -0.5, contrast: 0.3 },
      { whitePoint: 0.7, blackPoint: -0.4 },
      { brightness: 0.4, saturation: 0.3, warmth: 0.3, contrast: -0.3 },
    ];
    const outputs = [];
    for (const c of cases) {
      outputs.push({ sliders: { ...blank, ...c }, pixels: [...(await run(source, gw, gh, c))] });
    }
    expect(outputs.length).toBe(cases.length);
    if (process.env.TONE_V2_GOLDEN) {
      writeFileSync(
        process.env.TONE_V2_GOLDEN,
        JSON.stringify({ width: gw, height: gh, source: [...source], outputs }),
      );
    }
  });
});
