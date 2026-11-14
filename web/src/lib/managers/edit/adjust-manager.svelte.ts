import { BRUSH_MASK_RESOLUTION, type LocalMask } from '$lib/managers/edit/adjust-webgl';
import type { EditAction, EditActions, EditToolManager } from '$lib/managers/edit/edit-manager.svelte';
import type { AssetResponseDto } from '@immich/sdk';

export interface AdjustmentValues {
  brightness: number;
  contrast: number;
  saturation: number;
  warmth: number;
  tint: number;
  highlights: number;
  shadows: number;
  whitePoint: number;
  blackPoint: number;
}

export type { LocalMask } from '$lib/managers/edit/adjust-webgl';

const defaultValues: AdjustmentValues = {
  brightness: 0,
  contrast: 0,
  saturation: 0,
  warmth: 0,
  tint: 0,
  highlights: 0,
  shadows: 0,
  whitePoint: 0,
  blackPoint: 0,
};

// Tone maths an adjust edit renders with on the server (AdjustParameters.toneVersion). Edits
// saved before tone v2 have no toneVersion and keep the original maths (1); new edits use 2.
export const NEW_EDIT_TONE_VERSION = 2;

export type AdjustParametersWithMasks = AdjustmentValues & { masks?: LocalMask[]; toneVersion?: number };

const slidersActive = (v: AdjustmentValues): boolean =>
  v.brightness !== 0 ||
  v.contrast !== 0 ||
  v.saturation !== 0 ||
  v.warmth !== 0 ||
  v.tint !== 0 ||
  v.highlights !== 0 ||
  v.shadows !== 0 ||
  v.whitePoint !== 0 ||
  v.blackPoint !== 0;

// Defaults for newly-added masks. Centered, ~30% of image dimensions, no
// adjustments yet — the user picks sliders after creation.
// lumLow=0, lumHigh=1 are the identity values for the luminance gate (gate is
// inactive). Set explicitly so the saved JSON round-trips cleanly through the
// UI, but absence in older saved data still defaults to the same identity.
const defaultLinearMask = (): LocalMask => ({
  kind: 'linear',
  ax: 0.5,
  ay: 0.2,
  bx: 0.5,
  by: 0.6,
  mid: 0.5,
  lumLow: 0,
  lumHigh: 1,
  params: { ...defaultValues },
});

const defaultRadialMask = (): LocalMask => ({
  kind: 'radial',
  cx: 0.5,
  cy: 0.5,
  rx: 0.25,
  ry: 0.25,
  angle: 0,
  feather: 20,
  invert: false,
  lumLow: 0,
  lumHigh: 1,
  params: { ...defaultValues },
});

// An empty (fully unpainted) brush mask: BRUSH_MASK_RESOLUTION² transparent
// pixels, encoded as a PNG data URL. We render once via a transient canvas
// to keep the rasterized format identical to what the brush overlay produces
// later (so committed-then-edited state stays byte-identical).
//
// Browsers always have `document` available (this manager is mounted from
// editor-panel.svelte, which is web-only). The fallback never runs in
// practice but lets the manager be imported in test environments without
// crashing on module load.
const emptyBrushMaskDataUrl = (): string => {
  if (typeof document === 'undefined') {
    return '';
  }
  const c = document.createElement('canvas');
  c.width = BRUSH_MASK_RESOLUTION;
  c.height = BRUSH_MASK_RESOLUTION;
  return c.toDataURL('image/png');
};

export const defaultBrushMask = (): LocalMask => ({
  kind: 'brush',
  mask: emptyBrushMaskDataUrl(),
  lumLow: 0,
  lumHigh: 1,
  params: { ...defaultValues },
});

export class AdjustManager implements EditToolManager {
  values = $state<AdjustmentValues>({ ...defaultValues });
  masks = $state<LocalMask[]>([]);
  // null = editing globals; index = editing that mask's params via the slider panel.
  selectedMaskIndex = $state<number | null>(null);
  // Geometry edit: when set, that mask shows handles + red affected-area
  // overlay. Separate from selection so a user can adjust sliders for a
  // mask without the visual clutter, and only enter geometry edit on demand.
  editingMaskIndex = $state<number | null>(null);
  // When set, the next click-drag on the photo creates a mask of this kind
  // (Lightroom-style draw flow). null = drawing inactive.
  // 'subject-box' is the Smart Subject mode: user drags a box, server
  // SAM-segments it, the result becomes a brush mask.
  pendingMaskKind = $state<'linear' | 'radial' | 'brush' | 'subject-box' | null>(null);
  // Lifecycle flag for Smart Subject — true between sending the box to the
  // server and receiving the mask back. The mask-overlay can show a spinner
  // and disable further input during this window.
  segmentInFlight = $state(false);
  // Latest error from a segment-from-box call, surfaced in the editor panel.
  segmentError = $state<string | null>(null);

  // Smart-Subject masks come from the server as SOFT sigmoid PNGs (anti-
  // aliased boundary). Cached client-side so the per-mask Size slider can
  // re-binarize at a different threshold on every drag tick without a
  // server round-trip. Keyed by mask index; cleared on mask removal.
  // Transient — only persists for the current editor session.
  smartMaskSoft = $state(new Map<number, string>());
  // Per-mask Size shift in [-100, 100]. 0 = SAM's natural boundary;
  // positive shifts dilate the mask (include more), negative shifts erode
  // (include less). Implemented as a byte offset applied to the soft mask
  // before re-encoding, which is equivalent to shifting the binarization
  // threshold up or down in the soft sigmoid's confidence curve.
  smartMaskSize = $state(new Map<number, number>());
  // Per-mask "hide red overlay" flag. Absent key = visible (the default
  // immediately after a mask is created). User toggles via the eye icon
  // next to each mask in the masks list. Decoupled from selectedMaskIndex
  // so the red overlay no longer auto-hides when the user just selects a
  // mask to adjust its sliders — the eye is the dedicated control.
  maskHidden = $state(new Map<number, boolean>());
  // Which tone maths the edit uses (and the live preview renders with): kept from a loaded
  // edit (absent = 1) so existing edits look unchanged; NEW_EDIT_TONE_VERSION otherwise.
  toneVersion = $state(NEW_EDIT_TONE_VERSION);
  private initialToneVersion = $state(NEW_EDIT_TONE_VERSION);
  private initialValues = $state<AdjustmentValues>({ ...defaultValues });
  private initialMasks = $state<LocalMask[]>([]);

  // Sliders panel binding: when a mask is selected, the panel reads/writes
  // its params; otherwise it reads/writes the global values.
  activeSliders = $derived.by((): AdjustmentValues => {
    if (this.selectedMaskIndex !== null && this.masks[this.selectedMaskIndex]) {
      return this.masks[this.selectedMaskIndex].params;
    }
    return this.values;
  });

  hasChanges = $derived(
    this.values.brightness !== this.initialValues.brightness ||
      this.values.contrast !== this.initialValues.contrast ||
      this.values.saturation !== this.initialValues.saturation ||
      this.values.warmth !== this.initialValues.warmth ||
      this.values.tint !== this.initialValues.tint ||
      this.values.highlights !== this.initialValues.highlights ||
      this.values.shadows !== this.initialValues.shadows ||
      this.values.whitePoint !== this.initialValues.whitePoint ||
      this.values.blackPoint !== this.initialValues.blackPoint ||
      this.toneVersion !== this.initialToneVersion ||
      JSON.stringify(this.masks) !== JSON.stringify(this.initialMasks),
  );

  canReset = $derived(slidersActive(this.values) || this.masks.length > 0);

  edits = $derived.by((): EditAction[] => {
    if (!slidersActive(this.values) && this.masks.length === 0) {
      return [];
    }

    const parameters: AdjustParametersWithMasks = { ...this.values };
    if (this.masks.length > 0) {
      parameters.masks = [...this.masks];
    }
    // v1 is the server's default, so it is left out (as edits saved before v2 had it).
    if (this.toneVersion !== 1) {
      parameters.toneVersion = this.toneVersion;
    }

    return [{ action: 'adjust' as const, parameters }];
  });

  /**
   * SVG filter attributes for real-time preview.
   * Uses feComponentTransfer for per-channel control (slope/intercept/gamma).
   */
  svgFilterParams = $derived.by(() => {
    // Start with identity: slope=1, intercept=0, gamma=1
    let slope = 1;
    let intercept = 0;
    let gamma = 1;

    // Brightness: offset all channels
    if (this.values.brightness !== 0) {
      intercept += this.values.brightness * 0.4;
    }

    // Contrast: scale around midpoint
    if (this.values.contrast !== 0) {
      const factor = 1 + this.values.contrast;
      slope *= factor;
      intercept = intercept * factor + 0.5 * (1 - factor);
    }

    // Highlights: adjust gamma (lower gamma = brighter highlights)
    if (this.values.highlights !== 0) {
      gamma *= 1 / (1 + this.values.highlights * 0.5);
    }

    // Shadows: lift dark areas via intercept
    if (this.values.shadows !== 0) {
      slope *= 1 - this.values.shadows * 0.15;
      intercept += this.values.shadows * 0.15;
    }

    // White point: scale max brightness
    if (this.values.whitePoint !== 0) {
      slope *= 1 + this.values.whitePoint * 0.5;
    }

    // Black point: raise the floor
    if (this.values.blackPoint !== 0) {
      intercept += this.values.blackPoint * 0.2;
    }

    // Per-channel offsets for warmth and tint
    let rSlope = slope,
      gSlope = slope,
      bSlope = slope;
    let rIntercept = intercept,
      gIntercept = intercept,
      bIntercept = intercept;

    // Warmth: shift red up, blue down
    if (this.values.warmth !== 0) {
      rIntercept += this.values.warmth * 0.15;
      gIntercept += this.values.warmth * 0.06;
      bIntercept -= this.values.warmth * 0.15;
    }

    // Tint: shift green vs magenta
    if (this.values.tint !== 0) {
      rIntercept -= this.values.tint * 0.08;
      gIntercept += this.values.tint * 0.15;
      bIntercept -= this.values.tint * 0.08;
    }

    return {
      r: { slope: rSlope, intercept: rIntercept, gamma },
      g: { slope: gSlope, intercept: gIntercept, gamma },
      b: { slope: bSlope, intercept: bIntercept, gamma },
      saturation: this.values.saturation,
    };
  });

  async onActivate(_asset: AssetResponseDto, edits: EditActions): Promise<void> {
    this.selectedMaskIndex = null;
    this.editingMaskIndex = null;
    this.pendingMaskKind = null;
    this.smartMaskSoft = new Map();
    this.smartMaskSize = new Map();
    // Re-initialised below after the masks are loaded so we can hide every
    // pre-existing one by default — they weren't freshly created in this
    // session and would otherwise drown the photo in red overlays on open.
    this.maskHidden = new Map();
    const adjustEdit = edits.find((edit) => edit.action === 'adjust');
    if (adjustEdit) {
      const params = adjustEdit.parameters as AdjustParametersWithMasks;
      const { masks, toneVersion, ...sliders } = params;
      this.values = { ...sliders };
      this.initialValues = { ...sliders };
      this.masks = masks ? [...masks] : [];
      this.initialMasks = masks ? [...masks] : [];
      this.toneVersion = toneVersion ?? 1;
      this.initialToneVersion = this.toneVersion;
    } else {
      this.values = { ...defaultValues };
      this.initialValues = { ...defaultValues };
      this.masks = [];
      this.initialMasks = [];
      this.toneVersion = NEW_EDIT_TONE_VERSION;
      this.initialToneVersion = NEW_EDIT_TONE_VERSION;
    }
    // Default any pre-existing masks to hidden — only freshly-created masks
    // auto-show.
    if (this.masks.length > 0) {
      const hidden = new Map<number, boolean>();
      for (let i = 0; i < this.masks.length; i++) {
        hidden.set(i, true);
      }
      this.maskHidden = hidden;
    }
  }

  onDeactivate(): void {
    // no cleanup needed
  }

  async resetAllChanges(): Promise<void> {
    this.values = { ...defaultValues };
    this.initialValues = { ...defaultValues };
    this.masks = [];
    this.initialMasks = [];
    // Reset clears the adjust edit entirely, so whatever is dialled in next is a new edit.
    this.toneVersion = NEW_EDIT_TONE_VERSION;
    this.initialToneVersion = NEW_EDIT_TONE_VERSION;
    this.selectedMaskIndex = null;
    this.editingMaskIndex = null;
    this.pendingMaskKind = null;
    this.smartMaskSoft = new Map();
    this.smartMaskSize = new Map();
    this.maskHidden = new Map();
  }

  setValue(key: keyof AdjustmentValues, value: number) {
    // Slider drags are "unrelated to inspecting a mask region": hide the red
    // overlays so the user can see the actual tonal effect on the photo. The
    // eye icon next to each mask is the explicit show/hide control if they
    // want a particular mask's outline visible.
    //
    // We deliberately do NOT touch editingMaskIndex here (we used to, which
    // made the pencil button feel broken — slider drags silently exited
    // edit mode, and clicking the pencil to "exit" actually re-entered).
    this.hideAllMasks();
    if (this.selectedMaskIndex !== null && this.masks[this.selectedMaskIndex]) {
      const idx = this.selectedMaskIndex;
      this.masks = this.masks.map((m, i) =>
        i === idx ? ({ ...m, params: { ...m.params, [key]: value } } as LocalMask) : m,
      );
      return;
    }
    this.values = { ...this.values, [key]: value };
  }

  addLinearMask(): void {
    this.hideAllMasks();
    this.masks = [...this.masks, defaultLinearMask()];
    const idx = this.masks.length - 1;
    this.selectedMaskIndex = idx;
    this.editingMaskIndex = idx;
  }

  addRadialMask(): void {
    this.hideAllMasks();
    this.masks = [...this.masks, defaultRadialMask()];
    const idx = this.masks.length - 1;
    this.selectedMaskIndex = idx;
    this.editingMaskIndex = idx;
  }

  // Lightroom-style draw flow: arm draw mode and let the overlay component
  // listen for pointer events on the photo. The mask is materialized on
  // pointerup with the user-drawn geometry, not on this call.
  startDrawingMask(kind: 'linear' | 'radial' | 'brush' | 'subject-box'): void {
    if (this.masks.length >= 8) {
      return;
    }
    this.pendingMaskKind = kind;
    this.segmentError = null;
  }

  cancelDrawingMask(): void {
    this.pendingMaskKind = null;
  }

  // Called by the overlay on pointerup with linear endpoints already in
  // normalized [0,1] image-W/H coordinates.
  commitDrawnLinearMask(ax: number, ay: number, bx: number, by: number): void {
    if (this.pendingMaskKind !== 'linear') {
      return;
    }
    this.hideAllMasks();
    const mask: LocalMask = {
      kind: 'linear',
      ax,
      ay,
      bx,
      by,
      mid: 0.5,
      lumLow: 0,
      lumHigh: 1,
      params: { ...defaultValues },
    };
    this.masks = [...this.masks, mask];
    const idx = this.masks.length - 1;
    this.selectedMaskIndex = idx;
    this.editingMaskIndex = idx;
    this.pendingMaskKind = null;
  }

  // Called when the user clicks the Brush button. The brush mask is
  // committed immediately as an empty (transparent) 512×512 PNG; the brush
  // overlay then renders for that mask and accepts paint strokes that update
  // the mask in place via `updateMask`.
  commitDrawnBrushMask(maskBase64: string): void {
    if (this.pendingMaskKind !== 'brush') {
      return;
    }
    this.hideAllMasks();
    const mask: LocalMask = {
      kind: 'brush',
      mask: maskBase64,
      params: { ...defaultValues },
    };
    this.masks = [...this.masks, mask];
    const idx = this.masks.length - 1;
    this.selectedMaskIndex = idx;
    this.editingMaskIndex = idx;
    this.pendingMaskKind = null;
  }

  // Add a brush mask whose pixels were pre-painted by the AI subject-detection
  // pipeline (Masks → Auto Subject). The data URL must already be a 512×512
  // grayscale PNG — same format the brush overlay produces — so it round-trips
  // through the existing decode path in media.repository.ts without
  // re-encoding. Returns the new mask's index, or null if at capacity.
  //
  // If `softMaskDataUrl` is provided (Smart-Subject flow), the original
  // anti-aliased SAM output is cached so the per-mask Size slider can
  // re-binarize at different thresholds without re-querying the server.
  addSubjectMask(maskDataUrl: string, softMaskDataUrl?: string): number | null {
    if (this.masks.length >= 8) {
      return null;
    }
    this.hideAllMasks();
    const mask: LocalMask = {
      kind: 'brush',
      mask: maskDataUrl,
      params: { ...defaultValues },
    };
    this.masks = [...this.masks, mask];
    const idx = this.masks.length - 1;
    this.selectedMaskIndex = idx;
    // Don't enter geometry-edit mode on AI masks — they're already shaped
    // correctly; the user picks the brush button explicitly to refine them.
    this.editingMaskIndex = null;
    if (softMaskDataUrl) {
      const softCopy = new Map(this.smartMaskSoft);
      softCopy.set(idx, softMaskDataUrl);
      this.smartMaskSoft = softCopy;
      const sizeCopy = new Map(this.smartMaskSize);
      sizeCopy.set(idx, 0);
      this.smartMaskSize = sizeCopy;
    }
    return idx;
  }

  // Re-binarize the cached soft mask at a new threshold (encoded as a byte
  // shift). Called by the Size slider in the editor panel. Positive shift =
  // include more borderline pixels (mask grows); negative = include fewer
  // (mask shrinks). Sigmoid mid-confidence pixels are around byte 128, so
  // a shift of ±64 moves the threshold by 25 % of the dynamic range.
  async setSmartMaskSize(index: number, shift: number): Promise<void> {
    const soft = this.smartMaskSoft.get(index);
    if (!soft || typeof document === 'undefined') {
      return;
    }
    const clampedShift = Math.max(-128, Math.min(128, shift));
    const sizeCopy = new Map(this.smartMaskSize);
    sizeCopy.set(index, clampedShift);
    this.smartMaskSize = sizeCopy;

    const img = new Image();
    img.src = soft;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = BRUSH_MASK_RESOLUTION;
    canvas.height = BRUSH_MASK_RESOLUTION;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return;
    }
    ctx.drawImage(img, 0, 0, BRUSH_MASK_RESOLUTION, BRUSH_MASK_RESOLUTION);
    const imgData = ctx.getImageData(0, 0, BRUSH_MASK_RESOLUTION, BRUSH_MASK_RESOLUTION);
    const data = imgData.data;
    // The brush-mask PNG is opaque grayscale (R=G=B=value, A=255). Shifting
    // the grayscale on all three channels keeps the brush-overlay's re-key
    // happy (it copies R into alpha) and matches the server's
    // `.greyscale()` decode.
    for (let i = 0; i < data.length; i += 4) {
      const v = Math.max(0, Math.min(255, data[i] + clampedShift));
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v;
    }
    ctx.putImageData(imgData, 0, 0);
    const shifted = canvas.toDataURL('image/png');
    this.masks = this.masks.map((m, i) => (i === index && m.kind === 'brush' ? { ...m, mask: shifted } : m));
  }

  // Smart Subject commit: take the user-drawn box (normalized to image W/H,
  // top-left + bottom-right), POST it to the server's SAM segmentation
  // endpoint, and on success add the returned silhouette as a brush mask.
  // Sets/clears segmentInFlight and segmentError so the UI can render
  // appropriate feedback during the ~1 s server round-trip.
  async commitDrawnSubjectBox(assetId: string, x0: number, y0: number, x1: number, y1: number): Promise<void> {
    if (this.pendingMaskKind !== 'subject-box') {
      return;
    }
    // Normalize ordering and clamp.
    const nx0 = Math.max(0, Math.min(x0, x1));
    const ny0 = Math.max(0, Math.min(y0, y1));
    const nx1 = Math.min(1, Math.max(x0, x1));
    const ny1 = Math.min(1, Math.max(y0, y1));
    if (nx1 - nx0 < 0.01 || ny1 - ny0 < 0.01) {
      // Too small (a stray click) — exit draw mode without erroring.
      this.pendingMaskKind = null;
      return;
    }
    this.pendingMaskKind = null;
    this.segmentInFlight = true;
    this.segmentError = null;
    try {
      const { segmentAssetFromBox } = await import('@immich/sdk');
      const res = await segmentAssetFromBox({
        id: assetId,
        assetSegmentFromBoxDto: { x0: nx0, y0: ny0, x1: nx1, y1: ny1 },
      });
      // The server returns a SOFT sigmoid mask — pass it as both the
      // displayed mask AND the cached soft source so the Size slider
      // can re-binarize without a server round-trip.
      this.addSubjectMask(res.maskDataUrl, res.maskDataUrl);
    } catch (error) {
      console.error('Smart subject segmentation failed', error);
      this.segmentError = 'Segmentation failed. Try drawing a different box, or retry.';
    } finally {
      this.segmentInFlight = false;
    }
  }

  // Called by the overlay on pointerup. cx/cy in normalized image-W/H.
  // rx/ry already converted to the DTO's min(W, H)-relative units by the
  // overlay (which owns the aspect ratio knowledge).
  commitDrawnRadialMask(cx: number, cy: number, rx: number, ry: number): void {
    if (this.pendingMaskKind !== 'radial') {
      return;
    }
    this.hideAllMasks();
    const mask: LocalMask = {
      kind: 'radial',
      cx,
      cy,
      rx: Math.max(0.02, rx),
      ry: Math.max(0.02, ry),
      angle: 0,
      feather: 20,
      invert: false,
      lumLow: 0,
      lumHigh: 1,
      params: { ...defaultValues },
    };
    this.masks = [...this.masks, mask];
    const idx = this.masks.length - 1;
    this.selectedMaskIndex = idx;
    this.editingMaskIndex = idx;
    this.pendingMaskKind = null;
  }

  removeMask(index: number): void {
    this.masks = this.masks.filter((_, i) => i !== index);
    const fixIndex = (current: number | null) => {
      if (current === index) return null;
      if (current !== null && current > index) return current - 1;
      return current;
    };
    this.selectedMaskIndex = fixIndex(this.selectedMaskIndex);
    this.editingMaskIndex = fixIndex(this.editingMaskIndex);
    // Reindex the smart-mask caches: drop the removed entry and shift
    // everything above it down by one so the Maps stay in sync with the
    // new array indices.
    const reindex = <T>(src: Map<number, T>): Map<number, T> => {
      const out = new Map<number, T>();
      for (const [k, v] of src) {
        if (k === index) {
          continue;
        }
        out.set(k > index ? k - 1 : k, v);
      }
      return out;
    };
    this.smartMaskSoft = reindex(this.smartMaskSoft);
    this.smartMaskSize = reindex(this.smartMaskSize);
    this.maskHidden = reindex(this.maskHidden);
  }

  updateMask(index: number, mask: LocalMask): void {
    this.masks = this.masks.map((m, i) => (i === index ? mask : m));
  }

  // Flip the sense of a mask: pixels that were affected become unaffected and
  // vice versa. Behaviour depends on mask kind:
  //   - brush:  decode the PNG → invert greyscale → re-encode (data URL)
  //   - linear: swap endpoint A and B so the gradient direction flips
  //   - radial: toggle the existing `invert` boolean
  //
  // The async branch (brush) goes through an HTMLCanvas to do the byte flip
  // entirely client-side — same data path the brush overlay already uses to
  // re-hydrate masks, so format compatibility is guaranteed.
  async invertMaskAt(index: number): Promise<void> {
    const mask = this.masks[index];
    if (!mask) {
      return;
    }
    if (mask.kind === 'linear') {
      this.masks = this.masks.map((m, i) =>
        i === index && m.kind === 'linear' ? { ...m, ax: m.bx, ay: m.by, bx: m.ax, by: m.ay } : m,
      );
      return;
    }
    if (mask.kind === 'radial') {
      this.masks = this.masks.map((m, i) => (i === index && m.kind === 'radial' ? { ...m, invert: !m.invert } : m));
      return;
    }
    if (mask.kind === 'brush') {
      if (typeof document === 'undefined') {
        return;
      }
      const src = mask.mask;
      const url = src.startsWith('data:') ? src : `data:image/png;base64,${src}`;
      const img = new Image();
      img.src = url;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = BRUSH_MASK_RESOLUTION;
      canvas.height = BRUSH_MASK_RESOLUTION;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        return;
      }
      ctx.drawImage(img, 0, 0, BRUSH_MASK_RESOLUTION, BRUSH_MASK_RESOLUTION);
      const imgData = ctx.getImageData(0, 0, BRUSH_MASK_RESOLUTION, BRUSH_MASK_RESOLUTION);
      const data = imgData.data;
      // The brush-mask PNG is opaque grayscale (R=G=B=value, A=255). Inverting
      // the grayscale on all three channels keeps alpha intact and produces a
      // valid round-trip through both the shader's `.r` sample and the
      // server's `.greyscale()` decode.
      for (let i = 0; i < data.length; i += 4) {
        data[i] = 255 - data[i];
        data[i + 1] = 255 - data[i + 1];
        data[i + 2] = 255 - data[i + 2];
      }
      ctx.putImageData(imgData, 0, 0);
      const inverted = canvas.toDataURL('image/png');
      this.masks = this.masks.map((m, i) => (i === index && m.kind === 'brush' ? { ...m, mask: inverted } : m));
    }
  }

  // Set the luminance gate for a mask, clamping to [0, 1] and enforcing
  // lumLow ≤ lumHigh so the server's class-validator never has to reject.
  setLumGate(index: number, lumLow: number, lumHigh: number): void {
    const lo = Math.min(1, Math.max(0, lumLow));
    const hi = Math.min(1, Math.max(0, lumHigh));
    const orderedLo = Math.min(lo, hi);
    const orderedHi = Math.max(lo, hi);
    this.masks = this.masks.map((m, i) =>
      i === index ? ({ ...m, lumLow: orderedLo, lumHigh: orderedHi } as LocalMask) : m,
    );
  }

  setLumFeather(index: number, feather: number): void {
    const f = Math.min(0.5, Math.max(0.01, feather));
    this.masks = this.masks.map((m, i) => (i === index ? ({ ...m, lumFeather: f } as LocalMask) : m));
  }

  selectMask(index: number | null): void {
    if (index === null) {
      this.selectedMaskIndex = null;
      this.editingMaskIndex = null;
      return;
    }
    if (index < 0 || index >= this.masks.length) {
      return;
    }
    this.selectedMaskIndex = index;
  }

  toggleEditingMask(index: number): void {
    if (this.editingMaskIndex === index) {
      this.editingMaskIndex = null;
    } else {
      this.editingMaskIndex = index;
      this.selectedMaskIndex = index;
    }
  }

  // Toggle the per-mask "hide red overlay" flag. Absent key = visible.
  toggleMaskHidden(index: number): void {
    const next = new Map(this.maskHidden);
    next.set(index, !next.get(index));
    this.maskHidden = next;
  }

  // Hide every mask's red overlay. Called automatically whenever the user
  // does something unrelated to inspecting a mask region: adjusting any
  // slider, entering crop, rotating, etc. The user's manual eye toggle can
  // bring any mask back; the auto-hide is just a clean default so the photo
  // isn't drowned in red tints while doing global edits.
  hideAllMasks(): void {
    const next = new Map(this.maskHidden);
    for (let i = 0; i < this.masks.length; i++) {
      next.set(i, true);
    }
    this.maskHidden = next;
  }
}

export const adjustManager = new AdjustManager();
