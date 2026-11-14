import { writeFileSync } from 'node:fs';
import { AssetEditActionItem } from 'src/dtos/editing.dto';
import { Colorspace } from 'src/enum';
import { MediaRepository } from 'src/repositories/media.repository';
import { getOutputDimensions } from 'src/utils/transform';

// Reference outputs of the server's crop / mirror / rotate pipeline (applyEdits), for other
// implementations to be tested against: PhotoCull (iOS) renders the same edits on the same
// source and must match. Written to $ROTATION_GOLDEN when it is set.

const logger = { setContext: () => {}, debug: () => {}, warn: () => {}, log: () => {}, error: () => {} };
const media = new MediaRepository(logger as never);

const W = 160;
const H = 100;
// Smooth everywhere (so resampling differences stay small), different along each axis (so a
// wrong turn, flip or offset shows), and never flat (so a shift shows too).
const source = Buffer.alloc(W * H * 3);
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 3;
    source[i] = Math.round(20 + (215 * x) / (W - 1));
    source[i + 1] = Math.round(20 + (215 * y) / (H - 1));
    source[i + 2] = Math.round(128 + 90 * Math.sin(x / 17) * Math.cos(y / 13));
  }
}

const crop = (x: number, y: number, width: number, height: number): AssetEditActionItem =>
  ({ action: 'crop', parameters: { x, y, width, height } }) as AssetEditActionItem;
const rotate = (angle: number): AssetEditActionItem => ({ action: 'rotate', parameters: { angle } }) as AssetEditActionItem;
const mirror = (axis: 'horizontal' | 'vertical'): AssetEditActionItem =>
  ({ action: 'mirror', parameters: { axis } }) as AssetEditActionItem;

const cases: { name: string; edits: AssetEditActionItem[] }[] = [
  { name: 'crop', edits: [crop(20, 10, 100, 60)] },
  { name: 'quarter turn', edits: [rotate(90)] },
  { name: 'crop, three quarter turns', edits: [crop(10, 5, 120, 80), rotate(270)] },
  { name: 'crop, 7° clockwise', edits: [crop(30, 15, 100, 70), rotate(7)] },
  { name: 'crop, mirror, 7° anticlockwise', edits: [crop(30, 15, 100, 70), mirror('horizontal'), rotate(353)] },
  { name: 'crop, quarter turn and 7°', edits: [crop(25, 10, 70, 80), rotate(97)] },
  { name: 'mirror', edits: [mirror('horizontal')] },
  // A free rotation always comes with the crop widened to the frame's bounding box (as the web
  // editor and PhotoCull send it); without one, applyEdits and getOutputDimensions disagree.
  { name: 'crop, vertical mirror, 30°', edits: [crop(47, 22, 67, 56), mirror('vertical'), rotate(30)] },
  { name: 'crop, mirror, half turn less 20.5°', edits: [crop(40, 20, 90, 70), mirror('horizontal'), rotate(159.5)] },
  { name: 'crop, 40° anticlockwise', edits: [crop(51, 22, 58, 55), rotate(320)] },
];

describe('rotation golden', () => {
  it('renders every case, at the size getOutputDimensions says', async () => {
    const outputs = [];
    for (const c of cases) {
      const { data, info } = await media.decodeImage(source, {
        raw: { width: W, height: H, channels: 3 },
        edits: c.edits,
        colorspace: Colorspace.Srgb,
        processInvalidImages: false,
      });
      const expected = getOutputDimensions(c.edits, { width: W, height: H });
      // Within a pixel: the dimension formula rounds once, the pipeline twice.
      expect(Math.abs(expected.width - info.width)).toBeLessThanOrEqual(1);
      expect(Math.abs(expected.height - info.height)).toBeLessThanOrEqual(1);
      outputs.push({
        name: c.name,
        edits: c.edits,
        width: info.width,
        height: info.height,
        channels: info.channels,
        pixels: [...data],
      });
    }
    if (process.env.ROTATION_GOLDEN) {
      writeFileSync(process.env.ROTATION_GOLDEN, JSON.stringify({ width: W, height: H, source: [...source], outputs }));
    }
  });
});
