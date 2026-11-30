// One shader draws every shape type as an instanced quad + signed distance field.
// Pass 0 draws shapes, pass 1 draws selection / hover outlines on top.
// VS is the POC shader, unchanged; the fragment shader is built from the current font atlas. VS_REMOTE adds remote drag preview slots (ADR 0501); the renderer
// links it lazily and uses it only while a remote slot is live, so the default GPU path stays identical.

import { FONT, SDF_PAD, SDF_CUTOFF } from './font.ts';
import { GLYPH_OVERHANG } from './prims.ts';

const glsl = (v: number) => (Number.isInteger(v) ? v.toFixed(1) : String(v));
const floats = (a: Float32Array) => Array.from(a, (v) => glsl(Math.round(v * 1000) / 1000)).join(', ');

function starVerts(): string {
  const pts: [number, number][] = [];
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const r = i % 2 ? 0.382 : 1;
    pts.push([Math.cos(a) * r, Math.sin(a) * r]);
  }
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const x0 = Math.min(...xs);
  const x1 = Math.max(...xs);
  const y0 = Math.min(...ys);
  const y1 = Math.max(...ys);
  return pts
    .map(([x, y]) => {
      const nx = ((x - x0) / (x1 - x0)) * 2 - 1;
      const ny = ((y - y0) / (y1 - y0)) * 2 - 1;
      return `vec2(${nx.toFixed(6)}, ${ny.toFixed(6)})`;
    })
    .join(', ');
}

/** VS_REMOTE only: remote slot uniforms. */
const REMOTE_UNIFORMS = `// remote drag previews (ADR 0501): bit s of u_rxMask = slot s live, with affine u_rxA/S/T[s]
uniform int u_rxMask;
uniform vec2 u_rxA[4];
uniform vec2 u_rxS[4];
uniform vec2 u_rxT[4];
`;

/** VS_REMOTE only: a peer's drag preview; flags byte 1 = 1 + slot (0 = none). Same math as the local preview. */
const REMOTE_BRANCH = `  else if (u_rxMask != 0) {
    int rs = int(a_flags.y) - 1;
    if (rs >= 0 && rs < 4 && ((u_rxMask >> rs) & 1) != 0) {
      vec2 xA = u_rxA[rs];
      vec2 xS = u_rxS[rs];
      vec2 xT = u_rxT[rs];
      if (isLine) {
        vec2 d = vec2(cos(rot), sin(rot)) * (w * 0.5);
        vec2 p0 = xA + (c - d - xA) * xS + xT;
        vec2 p1 = xA + (c + d - xA) * xS + xT;
        vec2 e = p1 - p0;
        c = (p0 + p1) * 0.5;
        w = length(e);
        if (w > 0.0) rot = atan(e.y, e.x);
      } else {
        c = xA + (c - xA) * xS + xT;
        w *= abs(xS.x);
        h *= abs(xS.y);
        bool sym = type == 0 || type == 1;
        if (xS.x < 0.0) rot = -rot;
        if (xS.y < 0.0) rot = sym ? -rot : 3.14159265 - rot;
      }
    }
  }
`;

function vertexShader(remote: boolean): string {
  return `#version 300 es
precision highp float;
precision highp int;

layout(location=0) in vec2 a_corner;
layout(location=1) in vec4 a_geom;   // cx, cy, w, h
layout(location=2) in vec3 a_geom2;  // rot, strokeWidth, radius
layout(location=3) in uvec2 a_colors; // fill, stroke (RGBA8 packed)
layout(location=5) in uvec4 a_meta;  // type, opacity
layout(location=6) in uvec4 a_flags; // bit0 selected, bit1 hidden

uniform vec2 u_camHi;
uniform vec2 u_camLo;
uniform float u_zoom;
uniform vec2 u_view;
uniform float u_px;
uniform int u_pass;
uniform int u_xfOn;
uniform vec2 u_xfA;
uniform vec2 u_xfS;
uniform vec2 u_xfT;
uniform ivec2 u_hover;
uniform int u_base;
${remote ? REMOTE_UNIFORMS : ''}
// keep varyings small: with millions of tiny instances, vertex output bandwidth dominates
out vec2 v_local;
flat out vec4 v_dim;
flat out uvec2 v_colors;
flat out vec3 v_misc; // type, opacity, outline width

void main() {
  uint fl = a_flags.x;
  int type = int(a_meta.x);
  bool sel = (fl & 1u) != 0u;
  int idx = u_base + gl_InstanceID;
  bool hov = idx >= u_hover.x && idx < u_hover.y;
  // text layers get their hover / selection box from the overlay, not per glyph
  if ((fl & 2u) != 0u || (u_pass == 1 && ((!sel && !hov) || type == 7))) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec2 c = a_geom.xy;
  float w = a_geom.z;
  float h = a_geom.w;
  float rot = a_geom2.x;
  float sw = a_geom2.y;
  bool isLine = type == 2 || type == 3;

  // Live transform of the selection (drag / resize) - zero CPU cost per frame.
  if (sel && u_xfOn == 1) {
    if (isLine) {
      vec2 d = vec2(cos(rot), sin(rot)) * (w * 0.5);
      vec2 p0 = u_xfA + (c - d - u_xfA) * u_xfS + u_xfT;
      vec2 p1 = u_xfA + (c + d - u_xfA) * u_xfS + u_xfT;
      vec2 e = p1 - p0;
      c = (p0 + p1) * 0.5;
      w = length(e);
      if (w > 0.0) rot = atan(e.y, e.x);
    } else {
      c = u_xfA + (c - u_xfA) * u_xfS + u_xfT;
      w *= abs(u_xfS.x);
      h *= abs(u_xfS.y);
      bool sym = type == 0 || type == 1;
      if (u_xfS.x < 0.0) rot = -rot;
      if (u_xfS.y < 0.0) rot = sym ? -rot : 3.14159265 - rot;
    }
  }
${remote ? REMOTE_BRANCH : ''}
  vec2 ext;
  if (type == 2) ext = vec2(w * 0.5 + sw * 0.5, sw * 0.5);
  else if (type == 3) ext = vec2(w * 0.5 + sw * 0.5, max(sw * 0.5, max(8.0, sw * 4.0) * 0.5 + sw * 0.5));
  else if (type == 7) ext = vec2(w * 0.5 + h * ${glsl(GLYPH_OVERHANG)}, h * 0.5);
  else ext = vec2(w, h) * 0.5;

  float cssPx = 1.0 / u_zoom;
  // LOD: outlines of shapes smaller than ~3px on screen are noise and cost a lot of fill rate
  if (u_pass == 1 && !hov && max(ext.x, ext.y) * 2.0 * u_zoom < 3.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float margin = u_px + (u_pass == 1 ? cssPx * 2.0 : 0.0);
  vec2 local = a_corner * (ext + margin);
  float cs = cos(rot);
  float sn = sin(rot);
  // camera split into hi/lo parts keeps precision far from the origin
  vec2 rel = (c - u_camHi) - u_camLo + vec2(local.x * cs - local.y * sn, local.x * sn + local.y * cs);
  vec2 clip = rel * u_zoom / u_view * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);

  v_local = local;
  v_dim = vec4(w * 0.5, h * 0.5, sw, a_geom2.z);
  v_colors = a_colors;
  v_misc = vec3(float(type), float(a_meta.y) / 255.0, (hov ? 2.0 : 1.0) * cssPx);
}
`;
}

export const VS = vertexShader(false);
export const VS_REMOTE = vertexShader(true);

/** Fragment shader for the current atlas (glyph advances and ink are compiled in as constants). */
export function fragmentShader(): string {
  return `#version 300 es
precision highp float;
precision highp int;

in vec2 v_local;
flat in vec4 v_dim;
flat in uvec2 v_colors;
flat in vec3 v_misc;

uniform float u_px;
uniform int u_pass;
uniform vec4 u_selColor;
uniform sampler2D u_atlas;

out vec4 outColor;

const int ATLAS_COLS = ${FONT.cols};
const vec2 ATLAS_CELL = vec2(${glsl(FONT.cellW)}, ${glsl(FONT.cellH)});
const vec2 ATLAS_INV = vec2(${1 / FONT.width}, ${1 / FONT.height});
const float ATLAS_LINE = ${glsl(FONT.line)};
// greeked text: an x-height bar, centered this far below the line-box center (fraction of half-height)
const float GREEK_Y = ${glsl(Math.round(((FONT.baseline - FONT.xHeight / 2) / FONT.line - 0.5) * 2000) / 1000)};
const float GREEK_H = ${glsl(Math.round((FONT.xHeight / FONT.line) * 1000) / 1000)};
const float SDF_PAD = ${glsl(SDF_PAD)};
const float SDF_CUTOFF = ${glsl(SDF_CUTOFF)};
const float GLYPH_ADV[${FONT.adv.length}] = float[${FONT.adv.length}](${floats(FONT.adv)});
const float GLYPH_INK[${FONT.ink.length}] = float[${FONT.ink.length}](${floats(FONT.ink)});

const vec2 STAR[10] = vec2[10](${starVerts()});

float sdRoundBox(vec2 p, vec2 b, float r) {
  r = min(r, min(b.x, b.y));
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

float sdEllipse(vec2 p, vec2 ab) {
  ab = max(ab, vec2(1e-5));
  float k0 = length(p / ab);
  float k1 = length(p / (ab * ab));
  return k1 > 0.0 ? k0 * (k0 - 1.0) / k1 : -min(ab.x, ab.y);
}

float sdSegment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-12), 0.0, 1.0);
  return length(pa - ba * h);
}

float sdPoly(vec2 p, vec2 v[10], int n) {
  float d = dot(p - v[0], p - v[0]);
  float s = 1.0;
  int j = n - 1;
  for (int i = 0; i < 10; i++) {
    if (i >= n) break;
    vec2 e = v[j] - v[i];
    vec2 w = p - v[i];
    vec2 b = w - e * clamp(dot(w, e) / max(dot(e, e), 1e-12), 0.0, 1.0);
    d = min(d, dot(b, b));
    bvec3 cond = bvec3(p.y >= v[i].y, p.y < v[j].y, e.x * w.y > e.y * w.x);
    if (all(cond) || all(not(cond))) s = -s;
    j = i;
  }
  return s * sqrt(d);
}

float sdTriangle(vec2 p, vec2 hb) {
  vec2 v[10];
  for (int i = 0; i < 10; i++) v[i] = vec2(0.0);
  v[0] = vec2(0.0, -hb.y);
  v[1] = vec2(hb.x, hb.y);
  v[2] = vec2(-hb.x, hb.y);
  return sdPoly(p, v, 3);
}

float sdStar(vec2 p, vec2 hb) {
  vec2 v[10];
  for (int i = 0; i < 10; i++) v[i] = STAR[i] * hb;
  return sdPoly(p, v, 10);
}

vec4 unpackColor(uint c) {
  return vec4(float(c & 255u), float((c >> 8) & 255u), float((c >> 16) & 255u), float(c >> 24)) / 255.0;
}

void main() {
  vec2 p = v_local;
  float px = u_px;
  int v_type = int(v_misc.x + 0.5);
  float v_opacity = v_misc.y;
  float v_outline = v_misc.z;

  if (v_type == 2 || v_type == 3) {
    float hl = v_dim.x;
    float sw = v_dim.z;
    float dc = sdSegment(p, vec2(-hl, 0.0), vec2(hl, 0.0));
    if (v_type == 3) {
      float H = max(8.0, sw * 4.0);
      vec2 tip = vec2(hl, 0.0);
      dc = min(dc, sdSegment(p, tip, tip + vec2(-0.8660254, 0.5) * H));
      dc = min(dc, sdSegment(p, tip, tip + vec2(-0.8660254, -0.5) * H));
    }
    if (u_pass == 1) {
      float oc = clamp((v_outline * 0.5 - dc) / px + 0.5, 0.0, 1.0);
      outColor = u_selColor * oc;
      return;
    }
    // hairlines thinner than a pixel: draw 1px wide, fade by true width (area-correct)
    float swE = max(sw, px);
    float cov = clamp(0.5 - (dc - swE * 0.5) / px, 0.0, 1.0) * (sw / swE);
    vec4 lc = unpackColor(v_colors.y);
    outColor = vec4(lc.rgb * lc.a, lc.a) * (cov * v_opacity);
    return;
  }

  vec2 hb = v_dim.xy;

  if (v_type == 7) {
    // Text glyph. Line-box height in device px decides between the SDF and "greeked" text
    // (box filled at the glyph's average ink density, area-correct), crossfading in between.
    int gi = int(v_dim.w + 0.5);
    float hpx = hb.y * 2.0 / px;
    float a = 0.0;
    if (hpx < 6.5) {
      // same ink, concentrated in an x-height bar (density compensated so the area stays correct)
      vec2 gb = vec2(hb.x, hb.y * GREEK_H);
      vec2 gbE = max(gb, vec2(px * 0.5));
      float thin = (gb.x / gbE.x) * (gb.y / gbE.y);
      vec2 q = abs(p - vec2(0.0, hb.y * GREEK_Y)) - gbE;
      float bd = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
      a = clamp(0.5 - bd / px, 0.0, 1.0) * thin * min(1.0, GLYPH_INK[gi] / GREEK_H);
    }
    if (hpx > 4.0) {
      vec2 k = vec2(2.0 * hb.x / max(GLYPH_ADV[gi], 1.0), 2.0 * hb.y / ATLAS_LINE); // world per atlas px
      vec2 cell = vec2(float(gi % ATLAS_COLS), float(gi / ATLAS_COLS)) * ATLAS_CELL;
      vec2 ap = clamp(cell + SDF_PAD + (p + hb) / k, cell + 0.5, cell + ATLAS_CELL - 0.5);
      float s = textureLod(u_atlas, ap * ATLAS_INV, 0.0).r;
      float kk = min(k.x, k.y);
      float d = (1.0 - SDF_CUTOFF - s) * SDF_PAD * kk;
      // the field only spans +-SDF_PAD/2 atlas px: once a device pixel is wider than that, ramp over
      // the whole field instead, or "far outside" would still get a few % coverage (gray boxes)
      float sdf = clamp(0.5 - d / min(px, SDF_PAD * kk), 0.0, 1.0);
      a = hpx < 6.5 ? mix(a, sdf, smoothstep(4.0, 6.5, hpx)) : sdf;
    }
    vec4 tc = unpackColor(v_colors.x);
    outColor = vec4(tc.rgb * tc.a, tc.a) * (a * v_opacity);
    return;
  }

  // sub-pixel shapes: rasterize at >= 1px and fade by true area, so zoomed-out density is
  // correct (and matches the LOD impostors) instead of every speck looking half a pixel big
  vec2 hbE = u_pass == 1 ? hb : max(hb, vec2(px * 0.5));
  float thin = (hb.x / hbE.x) * (hb.y / hbE.y);
  float d;
  if (v_type == 0) d = sdRoundBox(p, hbE, v_dim.w);
  else if (v_type == 1) d = sdEllipse(p, hbE);
  else if (v_type == 4) d = sdTriangle(p, hbE);
  else d = sdStar(p, hbE);

  if (u_pass == 1) {
    float oc = clamp((v_outline * 0.5 - abs(d)) / px + 0.5, 0.0, 1.0);
    outColor = u_selColor * oc;
    return;
  }

  // Inside stroke: fill everywhere d<0, stroke composited over fill in the band -sw<d<0.
  float outer = clamp(0.5 - d / px, 0.0, 1.0);
  float sw = v_dim.z;
  float inner = sw > 0.0 ? clamp(0.5 - (d + sw) / px, 0.0, 1.0) : outer;
  vec4 fc = unpackColor(v_colors.x);
  vec4 sc = unpackColor(v_colors.y);
  vec4 F = vec4(fc.rgb * fc.a, fc.a);
  vec4 S = vec4(sc.rgb * sc.a, sc.a);
  vec4 SF = S + F * (1.0 - S.a);
  outColor = (F * inner + SF * (outer - inner)) * (v_opacity * thin);
}
`;
}

/**
 * TRANSFORM bake (ADR 0505): a transform-feedback pass over instances (one point each, rasterizer
 * off) that writes them back with (u_d) added to their centre: all of them, or (u_sel) only those
 * whose flags have the selected bit. The outputs are the 10 words of an instance in order.
 */
export const VS_BAKE = `#version 300 es
precision highp float;
precision highp int;
layout(location=1) in vec4 a_geom;
layout(location=2) in vec3 a_geom2;
layout(location=3) in uvec2 a_colors;
layout(location=4) in uint a_meta;
layout(location=6) in uint a_flags;
uniform vec2 u_d;
uniform int u_sel;
out vec4 o_geom;
out vec3 o_geom2;
flat out uvec2 o_colors;
flat out uint o_meta;
void main() {
  bool move = u_sel == 0 || (a_flags & 1u) != 0u;
  o_geom = vec4(move ? a_geom.xy + u_d : a_geom.xy, a_geom.zw);
  o_geom2 = a_geom2;
  o_colors = a_colors;
  o_meta = a_meta;
  gl_Position = vec4(0.0, 0.0, 0.0, 1.0);
  gl_PointSize = 1.0;
}
`;

export const FS_BAKE = `#version 300 es
precision lowp float;
out vec4 o;
void main() {
  o = vec4(0.0);
}
`;
