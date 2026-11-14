// Vertex + fragment shader for the live adjust preview.
//
// IMPORTANT: keep the math in lockstep with `applyAdjustments` (tone v1) and
// `applyAdjustmentsV2Raw` (tone v2, `u_toneVersion == 2`) in
// `server/src/repositories/media.repository.ts`, and with the TS references in
// adjust-math.ts / tone-v2.ts. If you change a formula here, update the server
// copy too — otherwise the preview drifts from what `save` produces and users
// see the photo "jump" on save.
//
// This is GLSL ES 3.00 (WebGL 2). Branchless where it would help; explicit
// `if` blocks where the ops are expensive enough that gating them helps.

export const VERTEX_SHADER = /* glsl */ `#version 300 es
in vec2 a_position;
in vec2 a_texCoord;
out vec2 v_texCoord;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
  v_texCoord = a_texCoord;
}
`;

// Mask data is packed into uniform arrays so we don't need WebGL2 struct
// arrays (which work but are awkward to set from JS via uniformXX calls).
//
// For each mask slot i in [0, MAX_MASKS):
//   u_maskKind[i]        : 0 = linear, 1 = radial, 2 = brush
//                          (only matters for i < u_maskCount)
//   u_maskGeomA[i]       : linear → (ax, ay, bx, by) all normalized [0,1]
//                          radial → (cx, cy, rx, ry); cx/cy normalized to W/H,
//                                    rx/ry normalized to min(W, H)
//                          brush  → unused
//   u_maskGeomB[i]       : linear → (mid, _, _, _)
//                          radial → (angleDeg, feather, invert?1:0, mid)
//                          brush  → unused
//   u_maskGeomC[i]       : (lumLow, lumHigh, lumFeather, _) — luminance gate, all kinds.
//                          lumFeather defaults to 0.05 (5% transition width).
//   u_maskSliders0[i]    : (brightness, contrast, saturation, warmth)
//   u_maskSliders1[i]    : (tint, highlights, shadows, whitePoint)
//   u_maskBlackPoint[i]  : blackPoint
//   u_brushMask[i]       : sampler2D bound to texture unit BRUSH_TEX_UNIT_BASE + i
//                          Sampled with normalized UV in [0, 1]; LINEAR
//                          filtering + CLAMP_TO_EDGE wrap. Only the red
//                          channel is used (greyscale upload).
export const FRAGMENT_SHADER = /* glsl */ `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 outColor;

uniform sampler2D u_image;
uniform vec2 u_imageSize;
// Source-image dimensions (in pixels) BEFORE the crop is applied. Used for
// lens-correction normalization (r=1 at the full sensor's image corner),
// which must operate on the un-cropped sensor frame to match the server.
// u_imageSize, by contrast, carries the cropped dimensions for mask math.
uniform vec2 u_sourceSize;
// Crop rect as (u0, v0, u1, v1) in texture-UV space [0,1]. When the user has
// a pending crop, this restricts sampling to that subregion so the canvas
// shows the post-crop view (matches what crop mode renders).
uniform vec4 u_cropRect;

// Lens correction. u_lensK = (k1, k2, k3) for r' = r·(1 + s·(k1·r² + k2·r⁴ + k3·r⁶)).
// u_lensStrength = s in [0, 1]. u_lensKeystone = (keystoneH, keystoneV) in [-1, 1].
// Identity defaults: u_lensStrength = 0, u_lensKeystone = (0, 0).
uniform vec3 u_lensK;
uniform float u_lensStrength;
uniform vec2 u_lensKeystone;

// Global sliders (same nine fields as AdjustmentSliders)
uniform float u_brightness;
uniform float u_contrast;
uniform float u_saturation;
uniform float u_warmth;
uniform float u_tint;
uniform float u_highlights;
uniform float u_shadows;
uniform float u_whitePoint;
uniform float u_blackPoint;

// Tone engine: 1 = original maths (also when the edit has no toneVersion), 2 = tone v2
// (see tone-v2.ts). v1 output is unchanged by anything below that is gated on v2.
uniform int u_toneVersion;
// Tone v2 base layer: guided-filter coefficients (a, b) on the grid, RG32F, row 0 = TOP row of
// the image. Read with texelFetch and bilinear-interpolated by hand (sampleGrid in tone-v2.ts),
// so it needs no float-linear filtering extension and matches the server's maths exactly.
// highp: the default sampler precision in fragment shaders is lowp.
uniform highp sampler2D u_toneBase;
// (gw, gh) of the base map; (0, 0) = no base map (pixels unreadable) → the base falls back to
// the pixel's own lightness.
uniform ivec2 u_toneGridSize;
// The image region the base map was built from, in top-down source UV: (x0, y0, 1/w, 1/h).
uniform vec4 u_toneRect;

// Local masks
const int MAX_MASKS = 8;
uniform int u_maskCount;
uniform int u_maskKind[MAX_MASKS];
uniform vec4 u_maskGeomA[MAX_MASKS];
uniform vec4 u_maskGeomB[MAX_MASKS];
uniform vec4 u_maskGeomC[MAX_MASKS];
uniform vec4 u_maskSliders0[MAX_MASKS];
uniform vec4 u_maskSliders1[MAX_MASKS];
uniform float u_maskBlackPoint[MAX_MASKS];
// One brush-mask sampler per slot. Slots whose kind is not 2 (brush) still
// have a 1×1 zeroed texture bound so the sampler is valid; the maskWeight
// branch only reads from these for kind==2 slots.
uniform sampler2D u_brushMask0;
uniform sampler2D u_brushMask1;
uniform sampler2D u_brushMask2;
uniform sampler2D u_brushMask3;
uniform sampler2D u_brushMask4;
uniform sampler2D u_brushMask5;
uniform sampler2D u_brushMask6;
uniform sampler2D u_brushMask7;

float smoothStepF(float edge0, float edge1, float x) {
  float t = clamp((x - edge0) / (edge1 - edge0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

// Smooth in-band/out-of-band gate on Rec.709 linear luminance. Mirrors
// lumKey() in adjust-math.ts and media.repository.ts. Feather band is
// parameterized; defaults (0, 1) ⇒ identity.
float lumKey(float y, float lo, float hi, float feather) {
  float f = max(0.001, feather);
  float inLow = smoothStepF(lo - f, lo, y);
  float inHigh = 1.0 - smoothStepF(hi, hi + f, y);
  return inLow * inHigh;
}

vec3 srgbToLinear(vec3 c) {
  vec3 cutoff = step(vec3(0.04045), c);
  vec3 lo = c / 12.92;
  vec3 hi = pow((c + 0.055) / 1.055, vec3(2.4));
  return mix(lo, hi, cutoff);
}

vec3 linearToSrgb(vec3 c) {
  c = clamp(c, vec3(0.0), vec3(1.0));
  vec3 cutoff = step(vec3(0.0031308), c);
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, cutoff);
}

float applyContrastChannel(float v, float k) {
  v = clamp(v, 0.0, 1.0);
  if (k >= 0.0) {
    float s = v * v * (3.0 - 2.0 * v);
    return v * (1.0 - k) + s * k;
  }
  return v * (1.0 + k) + 0.5 * (-k);
}

// Apply the same nine-slider math the server does. Mirrors
// applyPrecomputedSliders in media.repository.ts.
vec3 applySliders(
  vec3 rgb,
  float brightness, float contrast, float saturation, float warmth,
  float tint, float highlights, float shadows, float whitePoint, float blackPoint
) {
  if (warmth != 0.0 || tint != 0.0) {
    rgb.r *= 1.0 + warmth * 0.3;
    rgb.b /= 1.0 + warmth * 0.3;
    rgb.g *= 1.0 + tint * 0.2;
  }
  if (brightness != 0.0) {
    rgb *= pow(2.0, brightness * 2.0);
  }
  if (highlights != 0.0 || shadows != 0.0 || whitePoint != 0.0 || blackPoint != 0.0) {
    float y = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
    float yc = clamp(y, 0.0, 1.0);
    float highMask = smoothStepF(0.5, 1.0, yc);
    float shadMask = 1.0 - smoothStepF(0.0, 0.5, yc);
    float whiteMask = smoothStepF(0.75, 1.0, yc);
    float blackMask = 1.0 - smoothStepF(0.0, 0.25, yc);
    float dy = highlights * 0.25 * highMask
             + shadows * 0.25 * shadMask
             + whitePoint * 0.15 * whiteMask
             + blackPoint * 0.15 * blackMask;
    if (dy != 0.0) {
      if (y > 0.001) {
        rgb *= (y + dy) / y;
      } else {
        rgb += vec3(dy);
      }
    }
  }
  if (saturation != 0.0) {
    float y = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
    rgb = vec3(y) + (rgb - vec3(y)) * (1.0 + saturation);
  }
  if (contrast != 0.0) {
    rgb.r = applyContrastChannel(rgb.r, contrast);
    rgb.g = applyContrastChannel(rgb.g, contrast);
    rgb.b = applyContrastChannel(rgb.b, contrast);
  }
  return rgb;
}

// ---- Tone v2. Mirrors tone-v2.ts (encodeLightness, decodeLightness, sampleGrid/baseAt,
// exposedBase, toneCurve, applyTone, compressGamut) and applyAdjustmentsV2Raw. ----

float luminanceOf(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

const float SLOPE_ABOVE_ONE = 1.055 / 2.4;

float encodeLightness(float y) {
  if (y <= 0.0) return 0.0;
  if (y <= 0.0031308) return 12.92 * y;
  if (y <= 1.0) return 1.055 * pow(y, 1.0 / 2.4) - 0.055;
  return 1.0 + (y - 1.0) * SLOPE_ABOVE_ONE;
}

float decodeLightness(float p) {
  if (p <= 0.0) return 0.0;
  if (p <= 0.04045) return p / 12.92;
  if (p <= 1.0) return pow((p + 0.055) / 1.055, 2.4);
  return 1.0 + (p - 1.0) / SLOPE_ABOVE_ONE;
}

// Base (broad light) before exposure at source UV uv (texture space, Y up), given the source
// pixel's lightness p0: bilinear(a)·p0 + bilinear(b), pixel centres aligned as sampleGrid.
float toneBaseAt(vec2 uv, float p0) {
  if (u_toneGridSize.x <= 0 || u_toneGridSize.y <= 0) {
    return p0;
  }
  vec2 gs = vec2(u_toneGridSize);
  // Fraction across the base map's region, top-down (= (x + 0.5) / width on the server).
  vec2 f = (vec2(uv.x, 1.0 - uv.y) - u_toneRect.xy) * u_toneRect.zw;
  vec2 g = clamp(f * gs - 0.5, vec2(0.0), gs - 1.0);
  ivec2 i0 = ivec2(floor(g));
  ivec2 i1 = min(i0 + 1, u_toneGridSize - 1);
  vec2 t = g - vec2(i0);
  vec2 c00 = texelFetch(u_toneBase, i0, 0).rg;
  vec2 c10 = texelFetch(u_toneBase, ivec2(i1.x, i0.y), 0).rg;
  vec2 c01 = texelFetch(u_toneBase, ivec2(i0.x, i1.y), 0).rg;
  vec2 c11 = texelFetch(u_toneBase, i1, 0).rg;
  vec2 top = c00 * (1.0 - t.x) + c10 * t.x;
  vec2 bottom = c01 * (1.0 - t.x) + c11 * t.x;
  vec2 ab = top * (1.0 - t.y) + bottom * t.y;
  return ab.x * p0 + ab.y;
}

const float SHADOW_PEAK = 0.056652;
const float HIGHLIGHT_PEAK = 0.043295;

// Perceptual lightness p with base q → new lightness (global tone sliders).
float toneCurve(float p, float q) {
  float qc = clamp(q, 0.0, 1.0);
  float inv = 1.0 - qc;
  float outP = p;
  if (u_shadows != 0.0) {
    float inv2 = inv * inv;
    outP += (0.25 * u_shadows * qc * inv2 * inv2 * inv2) / SHADOW_PEAK;
  }
  if (u_highlights != 0.0) {
    float q2 = qc * qc;
    float q4 = q2 * q2;
    outP += (0.25 * u_highlights * q4 * q4 * inv) / HIGHLIGHT_PEAK;
  }
  if (u_whitePoint != 0.0 || u_blackPoint != 0.0) {
    float c = clamp(outP, 0.0, 1.0);
    outP += 0.15 * u_whitePoint * c * c * c + 0.15 * u_blackPoint * (1.0 - c) * (1.0 - c) * (1.0 - c);
  }
  if (u_contrast != 0.0) {
    float d = clamp(outP, 0.0, 1.0);
    outP += u_contrast * 2.0 * (outP - 0.5) * d * (1.0 - d);
  }
  return outP;
}

// Global sliders, tone v2: WB + exposure (v1 code) → tone → saturation (v1).
// src = the source pixel in linear light, uv = its source texture UV.
vec3 applyGlobalsV2(vec3 src, vec2 uv) {
  vec3 rgb = applySliders(src, u_brightness, 0.0, 0.0, u_warmth, u_tint, 0.0, 0.0, 0.0, 0.0);
  if (u_highlights != 0.0 || u_shadows != 0.0 || u_whitePoint != 0.0 || u_blackPoint != 0.0 || u_contrast != 0.0) {
    float q0 = toneBaseAt(uv, encodeLightness(luminanceOf(src)));
    float exposureMult = u_brightness == 0.0 ? 1.0 : pow(2.0, u_brightness * 2.0);
    float q = exposureMult == 1.0 ? q0 : encodeLightness(decodeLightness(q0) * exposureMult);
    float y = luminanceOf(rgb);
    float y2 = decodeLightness(toneCurve(encodeLightness(y), q));
    if (y > 1e-4) {
      rgb *= y2 / y;
    } else {
      rgb += vec3(y2 - y);
    }
  }
  if (u_saturation != 0.0) {
    float y = luminanceOf(rgb);
    rgb = vec3(y) + (rgb - vec3(y)) * (1.0 + u_saturation);
  }
  return rgb;
}

// Pulls a colour past white back toward its own grey, keeping hue, instead of clipping.
vec3 compressGamut(vec3 c) {
  float m = max(c.r, max(c.g, c.b));
  if (m <= 1.0) return c;
  float y = luminanceOf(c);
  if (y >= 1.0) return vec3(1.0);
  float t = (1.0 - y) / (m - y);
  return vec3(y) + (c - vec3(y)) * t;
}

// Sample the brush-mask texture for slot idx at normalized UV. GLSL ES 3.00
// disallows indexing a sampler array by a non-constant; an explicit if-chain
// is the standard workaround. Only the red channel (greyscale upload).
float sampleBrushMask(int idx, vec2 uv) {
  if (idx == 0) return texture(u_brushMask0, uv).r;
  if (idx == 1) return texture(u_brushMask1, uv).r;
  if (idx == 2) return texture(u_brushMask2, uv).r;
  if (idx == 3) return texture(u_brushMask3, uv).r;
  if (idx == 4) return texture(u_brushMask4, uv).r;
  if (idx == 5) return texture(u_brushMask5, uv).r;
  if (idx == 6) return texture(u_brushMask6, uv).r;
  return texture(u_brushMask7, uv).r;
}

// Per-pixel mask weight in [0, 1]. Mirrors precomputeMask in
// media.repository.ts. px is in pixel space.
float maskWeight(int idx, vec2 px) {
  if (u_maskKind[idx] == 2) {
    // Brush mask: sample the bound texture by image-space UV. CLAMP_TO_EDGE
    // wrap + LINEAR filter on the texture handle the bilinear interpolation
    // the math reference uses explicitly.
    return sampleBrushMask(idx, px / u_imageSize);
  }
  if (u_maskKind[idx] == 0) {
    vec2 a = u_maskGeomA[idx].xy * u_imageSize;
    vec2 b = u_maskGeomA[idx].zw * u_imageSize;
    vec2 v = b - a;
    float lenSq = dot(v, v);
    if (lenSq < 1e-6) return 0.0;
    float t = clamp(dot(px - a, v) / lenSq, 0.0, 1.0);
    // Falloff midpoint (0..1, default 0.5). Piecewise-linear remap so that
    // t == mid maps to 0.5, then the smoothstep below shapes the curve.
    float mid = clamp(u_maskGeomB[idx].x, 0.05, 0.95);
    float r = t <= mid ? (t * 0.5) / mid : 0.5 + ((t - mid) * 0.5) / (1.0 - mid);
    return 1.0 - r * r * (3.0 - 2.0 * r);
  }
  float minDim = min(u_imageSize.x, u_imageSize.y);
  vec2 c = u_maskGeomA[idx].xy * u_imageSize;
  float rx = max(1.0, u_maskGeomA[idx].z * minDim);
  float ry = max(1.0, u_maskGeomA[idx].w * minDim);
  float angleDeg = u_maskGeomB[idx].x;
  float feather = u_maskGeomB[idx].y;
  bool invert = u_maskGeomB[idx].z > 0.5;
  float rmid = clamp(u_maskGeomB[idx].w, 0.05, 0.95);
  float rad = -angleDeg * 3.14159265358979323846 / 180.0;
  float cosA = cos(rad);
  float sinA = sin(rad);
  vec2 d = px - c;
  vec2 dr = vec2(d.x * cosA - d.y * sinA, d.x * sinA + d.y * cosA);
  float dist = length(vec2(dr.x / rx, dr.y / ry));
  // Drawn ellipse = solid inner boundary (weight=1 anywhere inside). The
  // feather param is the width of the outer halo where weight transitions
  // from 1 to 0, measured in fractions of the semi-axis. The mid param
  // biases where weight=0.5 lands inside that band (piecewise-linear remap
  // before the cubic smoothstep, matching the linear mask).
  float featherSpan = max(0.001, feather / 100.0);
  float t = clamp((dist - 1.0) / featherSpan, 0.0, 1.0);
  float r = (t <= rmid) ? (t * 0.5 / rmid) : (0.5 + (t - rmid) * 0.5 / (1.0 - rmid));
  float w = 1.0 - r * r * (3.0 - 2.0 * r);
  return invert ? 1.0 - w : w;
}

// Lens correction output->source remap. Given a UV position in the corrected
// (un-cropped) image, returns the source UV to sample from. Identity when
// strength=0 and keystone=(0,0) -- pre-existing render path is byte-stable.
// Mirrors applyLensCorrection in server/src/repositories/media.repository.ts.
vec2 applyLensCorrectionInverse(vec2 uv) {
  if (u_lensStrength <= 0.0 && u_lensKeystone.x == 0.0 && u_lensKeystone.y == 0.0) {
    return uv;
  }
  // Convert UV → centered normalized coords where r=1 at the source's
  // image-corner (so the polynomial is unit-scaled regardless of aspect).
  vec2 px = uv * u_sourceSize;
  vec2 ctr = u_sourceSize * 0.5;
  float halfDiag = length(u_sourceSize) * 0.5;
  vec2 n = (px - ctr) / halfDiag;

  // Keystone (linear shears in normalized coords). keystone.x = horizontal,
  // .y = vertical. Order matches the server (independent shears, both small).
  vec2 nk;
  nk.x = n.x * (1.0 + u_lensKeystone.y * n.y);
  nk.y = n.y * (1.0 + u_lensKeystone.x * n.x);

  // Radial: forward-evaluate the polynomial (output→source map).
  float r2 = dot(nk, nk);
  float r4 = r2 * r2;
  float r6 = r4 * r2;
  float factor = 1.0 + u_lensStrength * (u_lensK.x * r2 + u_lensK.y * r4 + u_lensK.z * r6);
  vec2 ns = nk * factor;

  // Denormalize back to UV.
  vec2 srcPx = ns * halfDiag + ctr;
  return srcPx / u_sourceSize;
}

void main() {
  // Sample within the crop rect — v_texCoord is the canvas's [0,1] but the
  // texture coords go through the crop region. Lens correction is applied
  // BEFORE crop server-side, so here we run the inverse remap on the
  // un-cropped UV to find the source pixel.
  vec2 uvUncropped = mix(u_cropRect.xy, u_cropRect.zw, v_texCoord);
  vec2 uv = applyLensCorrectionInverse(uvUncropped);
  vec4 srcRgba = texture(u_image, uv);
  vec3 lin = srgbToLinear(srcRgba.rgb);

  if (u_toneVersion == 2) {
    lin = applyGlobalsV2(lin, uv);
  } else {
    lin = applySliders(
      lin,
      u_brightness, u_contrast, u_saturation, u_warmth,
      u_tint, u_highlights, u_shadows, u_whitePoint, u_blackPoint
    );
  }

  // v_texCoord runs (0,0) at the BOTTOM-left of the canvas (WebGL Y-up
  // convention) while the mask DTO and SVG overlay use Y top-to-bottom
  // (also the server's pixel-buffer iteration order). Flip Y here so the
  // live preview's affected area lines up with the red overlay and matches
  // what the server produces on save.
  vec2 px = vec2(v_texCoord.x, 1.0 - v_texCoord.y) * u_imageSize;
  for (int i = 0; i < MAX_MASKS; ++i) {
    if (i >= u_maskCount) break;
    float w = maskWeight(i, px);
    if (w > 0.0) {
      // Optional luminance gate. Defaults (0, 1) make lumKey == 1 over the
      // entire image so unset gates are byte-identical to pre-feature behavior.
      float lumLow = u_maskGeomC[i].x;
      float lumHigh = u_maskGeomC[i].y;
      if (lumLow > 0.0 || lumHigh < 1.0) {
        // Sample luminance from the current linear-light RGB (after global +
        // any earlier masks) so the gate responds to "what's there now".
        float yLin = clamp(dot(lin, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
        float lumFeather = u_maskGeomC[i].z;
        w *= lumKey(yLin, lumLow, lumHigh, lumFeather > 0.0 ? lumFeather : 0.05);
      }
    }
    if (w > 0.0) {
      vec4 s0 = u_maskSliders0[i];
      vec4 s1 = u_maskSliders1[i];
      vec3 masked = applySliders(lin, s0.x, s0.y, s0.z, s0.w, s1.x, s1.y, s1.z, s1.w, u_maskBlackPoint[i]);
      lin = mix(lin, masked, w);
    }
  }

  if (u_toneVersion == 2) {
    lin = compressGamut(lin);
  }
  outColor = vec4(linearToSrgb(lin), srcRgba.a);
}
`;
