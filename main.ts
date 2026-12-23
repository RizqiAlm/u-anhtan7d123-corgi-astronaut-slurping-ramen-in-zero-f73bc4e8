// Love at First Slurp — a corgi astronaut, a cup of instant ramen,
// and noodles that refuse to behave in zero gravity.
//
// The frozen moment: the little corgi floats in the station cabin
// beside a big round window over blue Earth, chopsticks ready,
// slurping with total concentration. The noodles have escaped the
// cup and looped themselves into a perfect heart on the way to his
// mouth. A narutomaki and a spring-onion ring drift past. He has
// never been happier.
//
// Drawn entirely in code: a small signed-distance rasteriser (no
// dependencies, no image assets) renders the scene at 2x,
// downsamples, and encodes the 1024x1024 PNG itself. Writes to
// /output/entry.png, or $MAKEFUN_OUTPUT_DIR/entry.png when set.
// Deterministic: every run is byte-identical.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

const W = 1024;
const SS = 2;
const SW = W * SS;

type RGB = [number, number, number];
type Paint = RGB | ((x: number, y: number) => RGB);

interface Shape {
  // Signed distance in output pixels: negative inside.
  d: (x: number, y: number) => number;
  paint: Paint;
  bbox: [number, number, number, number];
  alpha?: (x: number, y: number) => number;
}

const shapes: Shape[] = [];

function hex(s: string): RGB {
  return [
    parseInt(s.slice(1, 3), 16),
    parseInt(s.slice(3, 5), 16),
    parseInt(s.slice(5, 7), 16),
  ];
}

function mix(a: RGB, b: RGB, t: number): RGB {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

// Vertical gradient paint between two y stops.
function vgrad(top: string, bottom: string, y0: number, y1: number): Paint {
  const a = hex(top);
  const b = hex(bottom);
  return (_x, y) => mix(a, b, clamp01((y - y0) / (y1 - y0)));
}

// Radial gradient paint, centre to rim.
function rgrad(
  inner: string,
  outer: string,
  cx: number,
  cy: number,
  r: number,
): Paint {
  const a = hex(inner);
  const b = hex(outer);
  return (x, y) =>
    mix(a, b, clamp01(Math.hypot(x - cx, y - cy) / r));
}

function add(
  d: Shape['d'],
  paint: Paint,
  bbox: Shape['bbox'],
  alpha?: Shape['alpha'],
): void {
  shapes.push({ d, paint, bbox, alpha });
}

// --- distance primitives -------------------------------------------

function circleD(cx: number, cy: number, r: number): Shape['d'] {
  return (x, y) => Math.hypot(x - cx, y - cy) - r;
}

function ellipseD(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
): Shape['d'] {
  const m = Math.min(rx, ry);
  return (x, y) => {
    const qx = (x - cx) / rx;
    const qy = (y - cy) / ry;
    return (Math.hypot(qx, qy) - 1) * m;
  };
}

function capsuleD(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  r: number,
): Shape['d'] {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  return (x, y) => {
    let t = len2 === 0 ? 0 : ((x - ax) * dx + (y - ay) * dy) / len2;
    t = clamp01(t);
    return Math.hypot(x - (ax + dx * t), y - (ay + dy * t)) - r;
  };
}

function rboxD(
  cx: number,
  cy: number,
  hw: number,
  hh: number,
  r: number,
): Shape['d'] {
  return (x, y) => {
    const qx = Math.abs(x - cx) - (hw - r);
    const qy = Math.abs(y - cy) - (hh - r);
    const ox = Math.max(qx, 0);
    const oy = Math.max(qy, 0);
    return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
  };
}

// Ring stroke: circle outline of half-width hw.
function ringD(cx: number, cy: number, r: number, hw: number): Shape['d'] {
  return (x, y) => Math.abs(Math.hypot(x - cx, y - cy) - r) - hw;
}

// Arc stroke from angle a0 to a1 (radians, y down), round caps.
function arcD(
  cx: number,
  cy: number,
  r: number,
  hw: number,
  a0: number,
  a1: number,
): Shape['d'] {
  const p0x = cx + r * Math.cos(a0);
  const p0y = cy + r * Math.sin(a0);
  const p1x = cx + r * Math.cos(a1);
  const p1y = cy + r * Math.sin(a1);
  return (x, y) => {
    let ang = Math.atan2(y - cy, x - cx);
    // Normalise into [a0, a0 + 2pi) so the sweep test is simple.
    while (ang < a0) ang += Math.PI * 2;
    while (ang >= a0 + Math.PI * 2) ang -= Math.PI * 2;
    if (ang <= a1) {
      return Math.abs(Math.hypot(x - cx, y - cy) - r) - hw;
    }
    return (
      Math.min(Math.hypot(x - p0x, y - p0y), Math.hypot(x - p1x, y - p1y)) -
      hw
    );
  };
}

// Polygon signed distance (even-odd inside test).
function polyD(pts: [number, number][]): Shape['d'] {
  return (x, y) => {
    let best = Infinity;
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i];
      const [xj, yj] = pts[j];
      // Distance to this edge.
      const dx = xj - xi;
      const dy = yj - yi;
      const len2 = dx * dx + dy * dy;
      let t = len2 === 0 ? 0 : ((x - xi) * dx + (y - yi) * dy) / len2;
      t = clamp01(t);
      const dd = Math.hypot(x - (xi + dx * t), y - (yi + dy * t));
      if (dd < best) best = dd;
      // Ray crossing.
      if (yi > y !== yj > y) {
        const xInt = xi + ((y - yi) / (yj - yi)) * dx;
        if (x < xInt) inside = !inside;
      }
    }
    return inside ? -best : best;
  };
}

// Union of several distance fields.
function unionD(...ds: Shape['d'][]): Shape['d'] {
  return (x, y) => {
    let m = Infinity;
    for (const d of ds) {
      const v = d(x, y);
      if (v < m) m = v;
    }
    return m;
  };
}

// Polyline stroke of half-width hw through the given points.
function pathD(pts: [number, number][], hw: number): Shape['d'] {
  return (x, y) => {
    let best = Infinity;
    for (let i = 0; i + 1 < pts.length; i++) {
      const [ax, ay] = pts[i];
      const [bx, by] = pts[i + 1];
      const dx = bx - ax;
      const dy = by - ay;
      const len2 = dx * dx + dy * dy;
      let t = len2 === 0 ? 0 : ((x - ax) * dx + (y - ay) * dy) / len2;
      t = clamp01(t);
      const dd = Math.hypot(x - (ax + dx * t), y - (ay + dy * t));
      if (dd < best) best = dd;
    }
    return best - hw;
  };
}

// Rotate a distance field about a centre by `ang` radians.
function rotD(
  d: Shape['d'],
  cx: number,
  cy: number,
  ang: number,
): Shape['d'] {
  const c = Math.cos(-ang);
  const s = Math.sin(-ang);
  return (x, y) => {
    const px = x - cx;
    const py = y - cy;
    return d(cx + px * c - py * s, cy + px * s + py * c);
  };
}

// Bounding box helpers.
function bbC(cx: number, cy: number, r: number): Shape['bbox'] {
  return [cx - r - 2, cy - r - 2, cx + r + 2, cy + r + 2];
}

function bbPts(pts: [number, number][], pad: number): Shape['bbox'] {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [x, y] of pts) {
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
  }
  return [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
}

// Deterministic pseudo-random stream for stars.
let seed = 20261223;
function rand(): number {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
}

// Tiny 5x7 block font, only the letters the cup label needs.
const FONT: Record<string, string[]> = {
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
};

function textD(
  word: string,
  cx: number,
  cy: number,
  scale: number,
): Shape['d'] {
  const cells: [number, number][] = [];
  const charW = 6 * scale;
  const totalW = word.length * charW - scale;
  const x0 = cx - totalW / 2;
  const y0 = cy - (7 * scale) / 2;
  for (let i = 0; i < word.length; i++) {
    const glyph = FONT[word[i]];
    if (!glyph) continue;
    for (let row = 0; row < 7; row++) {
      for (let col = 0; col < 5; col++) {
        if (glyph[row][col] === '1') {
          cells.push([
            x0 + i * charW + col * scale + scale / 2,
            y0 + row * scale + scale / 2,
          ]);
        }
      }
    }
  }
  const half = scale * 0.52;
  return (x, y) => {
    let best = Infinity;
    for (const [px, py] of cells) {
      const qx = Math.abs(x - px) - half;
      const qy = Math.abs(y - py) - half;
      const ox = Math.max(qx, 0);
      const oy = Math.max(qy, 0);
      const dd =
        Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0);
      if (dd < best) best = dd;
    }
    return best;
  };
}

// --- scene helpers --------------------------------------------------

// Grow (or shrink) a distance field by a constant: cartoon outlines
// are the same shape drawn bigger and darker underneath.
function grow(d: Shape['d'], amt: number): Shape['d'] {
  return (x, y) => d(x, y) - amt;
}

// Catmull-Rom smoothing through control points.
function smooth(
  pts: [number, number][],
  per: number,
): [number, number][] {
  const out: [number, number][] = [];
  const ext: [number, number][] = [
    pts[0],
    ...pts,
    pts[pts.length - 1],
  ];
  for (let i = 1; i + 2 < ext.length; i++) {
    const [x0, y0] = ext[i - 1];
    const [x1, y1] = ext[i];
    const [x2, y2] = ext[i + 1];
    const [x3, y3] = ext[i + 2];
    for (let j = 0; j < per; j++) {
      const t = j / per;
      const t2 = t * t;
      const t3 = t2 * t;
      out.push([
        0.5 *
          (2 * x1 +
            (-x0 + x2) * t +
            (2 * x0 - 5 * x1 + 4 * x2 - x3) * t2 +
            (-x0 + 3 * x1 - 3 * x2 + x3) * t3),
        0.5 *
          (2 * y1 +
            (-y0 + y2) * t +
            (2 * y0 - 5 * y1 + 4 * y2 - y3) * t2 +
            (-y0 + 3 * y1 - 3 * y2 + y3) * t3),
      ]);
    }
  }
  out.push(pts[pts.length - 1]);
  return out;
}

// Classic parametric heart outline, centred on (cx, cy).
function heartPts(
  cx: number,
  cy: number,
  s: number,
  n: number,
): [number, number][] {
  const pts: [number, number][] = [];
  for (let i = 0; i <= n; i++) {
    const t = (i / n) * Math.PI * 2;
    const hx = 16 * Math.pow(Math.sin(t), 3);
    const hy =
      13 * Math.cos(t) -
      5 * Math.cos(2 * t) -
      2 * Math.cos(3 * t) -
      Math.cos(4 * t);
    pts.push([cx + hx * s, cy - (hy - 2) * s]);
  }
  return pts;
}

// Four-point sparkle polygon.
function sparklePts(
  cx: number,
  cy: number,
  r: number,
): [number, number][] {
  const w = r * 0.22;
  return [
    [cx, cy - r],
    [cx + w, cy - w],
    [cx + r, cy],
    [cx + w, cy + w],
    [cx, cy + r],
    [cx - w, cy + w],
    [cx - r, cy],
    [cx - w, cy - w],
  ];
}

// --- the picture -----------------------------------------------------

const WIN_X = 655;
const WIN_Y = 415;
const GLASS_R = 288;
const glassClip = (x: number, y: number): number =>
  clamp01((GLASS_R - Math.hypot(x - WIN_X, y - WIN_Y)) / 3 + 0.5);

function buildScene(): void {
  // Cabin wall, softly vignetted.
  const wallTop = hex('#3d4e70');
  const wallBot = hex('#222e47');
  add(
    () => -1,
    (x, y) => {
      const base = mix(wallTop, wallBot, clamp01(y / W));
      const vig =
        1 - 0.28 * clamp01((Math.hypot(x - 512, y - 470) - 420) / 520);
      return [base[0] * vig, base[1] * vig, base[2] * vig];
    },
    [0, 0, W, W],
  );

  // Wall panel seams and rivets.
  const seam = hex('#1a2438');
  for (const sx of [86, 938]) {
    add(capsuleD(sx, 0, sx, W, 2), seam, [sx - 4, 0, sx + 4, W], () => 0.55);
    for (let ry = 60; ry < W; ry += 120) {
      add(circleD(sx, ry, 5), hex('#5a6d8c'), bbC(sx, ry, 7));
      add(circleD(sx - 1.5, ry - 1.5, 1.8), hex('#aebfd6'), bbC(sx, ry, 4));
    }
  }
  add(capsuleD(0, 912, W, 912, 2), seam, [0, 908, W, 916], () => 0.55);

  // Air vent, top left.
  add(circleD(118, 118, 48), hex('#2a3852'), bbC(118, 118, 52));
  add(ringD(118, 118, 48, 6), hex('#7288a8'), bbC(118, 118, 56));
  for (const dy of [-22, 0, 22]) {
    add(
      capsuleD(84, 118 + dy, 152, 118 + dy, 5),
      hex('#546a8a'),
      [80, 118 + dy - 7, 156, 118 + dy + 7],
    );
  }

  // Indicator lights, top right.
  add(circleD(912, 118, 26), hex('#57e6a3'), bbC(912, 118, 28), () => 0.16);
  add(circleD(912, 118, 11), hex('#57e6a3'), bbC(912, 118, 13));
  add(circleD(908, 114, 4), hex('#d8ffe9'), bbC(908, 114, 6));
  add(circleD(912, 166, 26), hex('#ff6b6b'), bbC(912, 166, 28), () => 0.14);
  add(circleD(912, 166, 11), hex('#ff6b6b'), bbC(912, 166, 13));
  add(circleD(908, 162, 4), hex('#ffe0e0'), bbC(908, 162, 6));

  // Window glass: deep space.
  add(
    circleD(WIN_X, WIN_Y, GLASS_R),
    rgrad('#1a2c56', '#050a1c', 545, 300, 560),
    bbC(WIN_X, WIN_Y, GLASS_R),
  );

  // Stars inside the glass.
  for (let i = 0; i < 90; i++) {
    const ang = rand() * Math.PI * 2;
    const rr = Math.sqrt(rand()) * (GLASS_R - 14);
    const sx = WIN_X + Math.cos(ang) * rr;
    const sy = WIN_Y + Math.sin(ang) * rr;
    const sr = 1 + rand() * 1.9;
    const tint = rand();
    const col =
      tint < 0.6
        ? hex('#ffffff')
        : tint < 0.85
          ? hex('#bfe3ff')
          : hex('#ffe9a3');
    const a = 0.45 + rand() * 0.55;
    add(circleD(sx, sy, sr), col, bbC(sx, sy, sr + 2), () => a);
  }

  // Earth, clipped to the glass.
  const EX = 745;
  const EY = 575;
  const ER = 310;
  add(
    circleD(EX, EY, ER),
    rgrad('#55aaec', '#17457f', 615, 420, 620),
    bbC(EX, EY, ER),
    glassClip,
  );
  // Continents.
  const land = vgrad('#79cf82', '#3f9e5f', 380, 760);
  const landA = unionD(
    circleD(575, 455, 58),
    circleD(642, 438, 44),
    circleD(612, 512, 50),
    circleD(552, 508, 34),
    circleD(668, 492, 30),
  );
  const landB = unionD(
    circleD(792, 622, 54),
    circleD(852, 668, 42),
    circleD(758, 678, 38),
    circleD(838, 596, 30),
  );
  add(landA, land, [500, 380, 710, 575], glassClip);
  add(landB, land, [705, 555, 905, 725], glassClip);
  // Dry patches on the land.
  add(ellipseD(600, 478, 34, 20), hex('#e3c98a'), [562, 454, 638, 502], (x, y) => 0.85 * glassClip(x, y));
  add(ellipseD(812, 648, 28, 16), hex('#e3c98a'), [780, 628, 844, 668], (x, y) => 0.85 * glassClip(x, y));
  // Cloud swirls.
  const cloud = hex('#ffffff');
  const clouds: [number, number, number, number][] = [
    [558, 418, 74, 15],
    [706, 522, 94, 18],
    [618, 604, 66, 14],
    [834, 468, 58, 13],
    [520, 548, 48, 11],
    [760, 402, 52, 12],
  ];
  for (const [cx, cy, rx, ry] of clouds) {
    add(ellipseD(cx, cy, rx, ry), cloud, [cx - rx - 2, cy - ry - 2, cx + rx + 2, cy + ry + 2], (x, y) => 0.55 * glassClip(x, y));
    add(ellipseD(cx - rx * 0.3, cy - ry * 0.7, rx * 0.55, ry * 0.8), cloud, [cx - rx, cy - ry * 2, cx + rx * 0.4, cy + ry], (x, y) => 0.5 * glassClip(x, y));
  }
  // Night side creeping in from the lower right.
  add(
    circleD(EX, EY, ER),
    hex('#04122e'),
    bbC(EX, EY, ER),
    (x, y) =>
      clamp01(((x - 720) + (y - 580)) / 560) * 0.42 * glassClip(x, y),
  );
  // Atmosphere rim.
  add(ringD(EX, EY, ER - 4, 9), hex('#7fd4ff'), bbC(EX, EY, ER + 6), (x, y) => 0.2 * glassClip(x, y));
  add(ringD(EX, EY, ER - 1, 3.5), hex('#aee6ff'), bbC(EX, EY, ER + 4), (x, y) => 0.65 * glassClip(x, y));

  // Glass reflections.
  const streak1 = rotD(rboxD(520, 300, 150, 17, 17), 520, 300, -0.6);
  add(streak1, hex('#ffffff'), [340, 150, 700, 450], (x, y) => 0.07 * glassClip(x, y));
  const streak2 = rotD(rboxD(585, 245, 95, 10, 10), 585, 245, -0.6);
  add(streak2, hex('#ffffff'), [460, 140, 710, 350], (x, y) => 0.06 * glassClip(x, y));

  // Window frame.
  add(ringD(WIN_X, WIN_Y, 337, 5), hex('#42536b'), bbC(WIN_X, WIN_Y, 345));
  add(
    ringD(WIN_X, WIN_Y, 313, 25),
    vgrad('#bccddd', '#5d7189', 80, 760),
    bbC(WIN_X, WIN_Y, 342),
  );
  add(ringD(WIN_X, WIN_Y, 290, 6), hex('#1c2739'), bbC(WIN_X, WIN_Y, 298), () => 0.85);
  add(
    arcD(WIN_X, WIN_Y, 313, 7, Math.PI * 1.04, Math.PI * 1.52),
    hex('#ffffff'),
    bbC(WIN_X, WIN_Y, 324),
    () => 0.32,
  );
  for (let i = 0; i < 12; i++) {
    const ang = (i / 12) * Math.PI * 2 + 0.13;
    const bx = WIN_X + Math.cos(ang) * 313;
    const by = WIN_Y + Math.sin(ang) * 313;
    add(circleD(bx, by, 9.5), hex('#d7e3f0'), bbC(bx, by, 12));
    add(circleD(bx, by, 4.2), hex('#54687f'), bbC(bx, by, 6));
    add(circleD(bx - 2.5, by - 2.5, 1.7), hex('#ffffff'), bbC(bx, by, 5));
  }

  // --- drifting garnish (behind the hero noodle) --------------------
  // Narutomaki slice.
  add(circleD(714, 650, 31), hex('#d8c9b8'), bbC(714, 650, 34));
  add(circleD(714, 650, 28), hex('#fffaf2'), bbC(714, 650, 31));
  add(ringD(714, 650, 16, 6), hex('#ff8fa3'), bbC(714, 650, 24));
  add(circleD(714, 650, 6), hex('#ff8fa3'), bbC(714, 650, 8));
  // Spring-onion ring.
  add(ringD(730, 290, 17, 7.5), hex('#58c472'), bbC(730, 290, 27));
  add(ringD(730, 290, 17, 2.5), hex('#a8e6b0'), bbC(730, 290, 22));
  // Broth droplets.
  const drop = (cx: number, cy: number, r: number): void => {
    const d = unionD(
      circleD(cx, cy, r),
      polyD([
        [cx - r * 0.72, cy - r * 0.4],
        [cx + r * 0.72, cy - r * 0.4],
        [cx, cy - r * 1.9],
      ]),
    );
    add(grow(d, 2.5), hex('#d98a26'), bbC(cx, cy - r * 0.4, r * 2.1));
    add(d, hex('#f7b955'), bbC(cx, cy - r * 0.4, r * 2.1));
    add(circleD(cx - r * 0.35, cy - r * 0.3, r * 0.28), hex('#ffe2a8'), bbC(cx, cy, r));
  };
  drop(498, 608, 11);
  drop(676, 556, 9);
  drop(452, 700, 8);

  // --- the corgi astronaut ------------------------------------------
  const suitPaint = vgrad('#ffffff', '#c9d6e6', 380, 920);
  const suitLine = hex('#6d84a3');
  const furPaint = vgrad('#f7b45c', '#e8892b', 180, 500);
  const furLine = hex('#9c5518');
  const cream = hex('#fff3e0');

  // Backpack with antenna.
  const pack = rboxD(178, 628, 58, 106, 26);
  add(grow(pack, 3.5), suitLine, [114, 516, 242, 740]);
  add(pack, vgrad('#eef3fa', '#b9c8da', 520, 740), [116, 518, 240, 738]);
  add(rboxD(178, 578, 58, 15, 6), hex('#ff7a3c'), [116, 560, 240, 596]);
  add(circleD(158, 648, 10), hex('#57e6a3'), bbC(158, 648, 12));
  add(circleD(196, 648, 10), hex('#ffd75e'), bbC(196, 648, 12));
  add(capsuleD(146, 532, 94, 334, 5), hex('#8fa5bd'), [84, 326, 154, 538]);
  add(circleD(92, 322, 16), hex('#e33f4e'), bbC(92, 322, 19));
  add(circleD(86, 315, 5), hex('#ffb3ba'), bbC(86, 315, 7));

  // Air hose from pack to chest.
  const hose = pathD(smooth([[232, 566], [296, 538], [344, 574]], 8), 11);
  add(grow(hose, 3), suitLine, bbPts([[232, 566], [344, 574]], 20));
  add(hose, hex('#8fa5bd'), bbPts([[232, 566], [344, 574]], 16));

  // Tail stub.
  add(circleD(206, 692, 39), furPaint, bbC(206, 692, 43));
  add(circleD(206, 714, 34), cream, bbC(206, 714, 38));

  // Legs and boots, kicking happily.
  const legL = capsuleD(264, 742, 214, 836, 42);
  add(grow(legL, 3.5), suitLine, bbPts([[264, 742], [214, 836]], 50));
  add(legL, suitPaint, bbPts([[264, 742], [214, 836]], 46));
  const legR = capsuleD(404, 748, 466, 826, 42);
  add(grow(legR, 3.5), suitLine, bbPts([[404, 748], [466, 826]], 50));
  add(legR, suitPaint, bbPts([[404, 748], [466, 826]], 46));
  const bootL = ellipseD(198, 864, 54, 35);
  add(grow(bootL, 3.5), hex('#a34a14'), [140, 824, 256, 904]);
  add(bootL, vgrad('#ff9a4d', '#e56a1e', 830, 900), [142, 826, 254, 902]);
  add(ellipseD(198, 890, 56, 15), hex('#c9541e'), [140, 872, 256, 908]);
  const bootR = rotD(ellipseD(494, 850, 56, 35), 494, 850, 0.35);
  add(grow(bootR, 3.5), hex('#a34a14'), [432, 808, 556, 892]);
  add(bootR, vgrad('#ff9a4d', '#e56a1e', 815, 885), [434, 810, 554, 890]);
  add(rotD(ellipseD(500, 874, 56, 15), 500, 874, 0.35), hex('#c9541e'), [440, 850, 560, 900]);

  // Body suit.
  const body = rotD(ellipseD(332, 648, 152, 142), 332, 648, -0.06);
  add(grow(body, 3.5), suitLine, [172, 498, 492, 798]);
  add(body, suitPaint, [176, 502, 488, 794]);
  add(ellipseD(346, 690, 96, 88), hex('#eef4fb'), [246, 598, 446, 782]);
  // Orange suit stripes down the sides.
  add(pathD(smooth([[214, 580], [196, 660], [222, 742]], 8), 9), hex('#ff7a3c'), [182, 566, 236, 756]);
  add(pathD(smooth([[456, 584], [472, 662], [448, 740]], 8), 9), hex('#ff7a3c'), [434, 570, 486, 754]);

  // Left arm, waving at Earth.
  const armL1 = capsuleD(224, 594, 152, 494, 40);
  const armL2 = capsuleD(152, 494, 120, 412, 35);
  add(grow(unionD(armL1, armL2), 3.5), suitLine, bbPts([[224, 594], [120, 412]], 48));
  add(unionD(armL1, armL2), suitPaint, bbPts([[224, 594], [120, 412]], 44));
  add(capsuleD(130, 444, 120, 412, 37), hex('#ff7a3c'), bbPts([[130, 444], [120, 412]], 42));
  // Waving paw with toe beans.
  add(grow(circleD(112, 380, 37), 3), suitLine, bbC(112, 380, 43));
  add(circleD(112, 380, 37), cream, bbC(112, 380, 40));
  add(ellipseD(112, 392, 14, 11), hex('#ff8fa3'), [96, 379, 128, 405]);
  for (const [tx, ty] of [[90, 364], [112, 356], [134, 364]] as [number, number][]) {
    add(circleD(tx, ty, 6.5), hex('#ff8fa3'), bbC(tx, ty, 9));
  }

  // Right arm reaching for the chopsticks (paw drawn later, over them).
  const armR1 = capsuleD(450, 604, 538, 580, 40);
  const armR2 = capsuleD(538, 580, 596, 524, 35);
  add(grow(unionD(armR1, armR2), 3.5), suitLine, bbPts([[450, 604], [596, 524]], 48));
  add(unionD(armR1, armR2), suitPaint, bbPts([[450, 604], [596, 524]], 44));
  add(capsuleD(574, 544, 596, 524, 37), hex('#ff7a3c'), bbPts([[574, 544], [596, 524]], 42));

  // Chest control panel.
  add(rboxD(362, 630, 59, 45, 13), hex('#33506e'), [300, 582, 424, 678]);
  add(rboxD(362, 613, 41, 16, 7), hex('#7fe3c0'), [318, 594, 406, 632]);
  add(capsuleD(332, 613, 368, 613, 3.5), hex('#1e7a5c'), [326, 607, 374, 619]);
  add(capsuleD(332, 621, 352, 621, 3), hex('#1e7a5c'), [326, 615, 358, 627]);
  const btns: [number, string][] = [[330, '#ff6b6b'], [362, '#ffd75e'], [394, '#57e6a3']];
  for (const [bx, col] of btns) {
    add(circleD(bx, 654, 10.5), hex(col), bbC(bx, 654, 13));
    add(circleD(bx - 3, 650, 3.2), hex('#ffffff'), bbC(bx, 654, 8), () => 0.85);
  }
  // Paw-print mission patch.
  add(circleD(266, 602, 28), hex('#ff7a3c'), bbC(266, 602, 31));
  add(ringD(266, 602, 28, 2.5), hex('#fff3e0'), bbC(266, 602, 33));
  add(ellipseD(266, 609, 11, 9), cream, [253, 598, 279, 620]);
  for (const [tx, ty] of [[252, 594], [266, 589], [280, 594]] as [number, number][]) {
    add(circleD(tx, ty, 4.6), cream, bbC(tx, ty, 7));
  }

  // --- head ----------------------------------------------------------
  // Ears: left up, right flopped with joy. Both inside the helmet.
  const earL = unionD(
    polyD([[264, 306], [242, 182], [330, 240]]),
    circleD(245, 189, 20),
    circleD(288, 272, 34),
  );
  add(grow(earL, 3), furLine, [216, 160, 342, 318]);
  add(earL, furPaint, [220, 164, 338, 314]);
  add(polyD([[268, 286], [256, 204], [310, 246]]), hex('#ffb3c1'), [250, 198, 316, 292]);
  const earR = unionD(
    polyD([[416, 260], [490, 220], [458, 330]]),
    circleD(484, 226, 19),
    circleD(438, 288, 32),
  );
  add(grow(earR, 3), furLine, [402, 200, 512, 344]);
  add(earR, furPaint, [406, 204, 508, 340]);
  add(polyD([[434, 274], [476, 242], [456, 312]]), hex('#ffb3c1'), [428, 236, 482, 318]);

  // Head and fluffy cheeks.
  const head = ellipseD(345, 358, 130, 114);
  add(grow(head, 3.5), furLine, [208, 236, 482, 480]);
  add(head, furPaint, [212, 240, 478, 476]);
  add(circleD(234, 410, 43), furPaint, bbC(234, 410, 47));
  add(circleD(458, 404, 41), furPaint, bbC(458, 404, 45));
  // White blaze up the forehead.
  add(rotD(ellipseD(374, 322, 27, 62), 374, 322, 0.15), cream, [340, 254, 408, 390]);
  // Muzzle.
  add(ellipseD(392, 420, 83, 60), cream, [306, 356, 478, 484]);
  // Blush.
  add(ellipseD(252, 420, 25, 13), hex('#ff9eb0'), [224, 404, 280, 436], () => 0.55);
  add(ellipseD(480, 410, 20, 11), hex('#ff9eb0'), [457, 396, 503, 424], () => 0.5);
  // Nose.
  add(ellipseD(438, 394, 24, 17), hex('#3a2a28'), [411, 374, 465, 414]);
  add(circleD(430, 387, 6), hex('#ffffff'), bbC(430, 387, 8), () => 0.8);
  // Open slurping mouth.
  add(rotD(ellipseD(450, 444, 30, 23), 450, 444, -0.3), hex('#7a2e2e'), [416, 414, 484, 474]);
  add(rotD(ellipseD(456, 457, 17, 11), 456, 457, -0.3), hex('#ff8fa3'), [436, 443, 476, 471]);
  // Happy closed eyes and raised brows.
  const eyeCol = hex('#3a2a28');
  add(arcD(292, 354, 24, 6.5, Math.PI * 1.06, Math.PI * 1.94), eyeCol, bbC(292, 344, 34));
  add(arcD(402, 348, 24, 6.5, Math.PI * 1.06, Math.PI * 1.94), eyeCol, bbC(402, 338, 34));
  add(capsuleD(266, 314, 300, 305, 5), hex('#b45f14'), bbPts([[266, 314], [300, 305]], 8));
  add(capsuleD(380, 302, 414, 308, 5), hex('#b45f14'), bbPts([[380, 302], [414, 308]], 8));
  // Muzzle freckles.
  for (const [fx, fy] of [[408, 428], [422, 436], [404, 442]] as [number, number][]) {
    add(circleD(fx, fy, 2.6), hex('#d9a066'), bbC(fx, fy, 5));
  }

  // Collar ring sealing helmet to suit.
  add(ellipseD(345, 550, 106, 31), vgrad('#dbe6f2', '#8fa5bd', 518, 584), [236, 516, 454, 584]);
  add(ellipseD(345, 562, 106, 22), hex('#ff7a3c'), [236, 537, 454, 587]);

  // Helmet glass and rim.
  add(circleD(345, 350, 205), hex('#cfe8ff'), bbC(345, 350, 208), () => 0.08);
  add(ringD(345, 350, 205, 12), vgrad('#f2f6fb', '#a9bccd', 145, 560), bbC(345, 350, 220));
  add(ringD(345, 350, 217, 2.5), suitLine, bbC(345, 350, 222));
  add(ringD(345, 350, 193, 2), hex('#dbe6f2'), bbC(345, 350, 198), () => 0.8);
  add(arcD(345, 350, 166, 9, Math.PI * 1.12, Math.PI * 1.47), hex('#ffffff'), bbC(345, 350, 178), () => 0.45);
  add(arcD(345, 350, 148, 5, Math.PI * 1.2, Math.PI * 1.38), hex('#ffffff'), bbC(345, 350, 156), () => 0.32);
  add(circleD(222, 238, 10), hex('#ffffff'), bbC(222, 238, 13), () => 0.5);

  // --- ramen cup ------------------------------------------------------
  // Peeled foil lid.
  const lid = polyD([[472, 704], [400, 672], [434, 614], [516, 692]]);
  add(grow(lid, 3), hex('#8fa5bd'), [392, 606, 524, 712]);
  add(lid, vgrad('#e6edf5', '#b9c8da', 612, 706), [396, 610, 520, 708]);
  add(capsuleD(430, 652, 486, 646, 4), hex('#93a9c2'), bbPts([[430, 652], [486, 646]], 7));
  // Steam curls drifting up.
  const steam = (pts: [number, number][]): void => {
    const p = smooth(pts, 10);
    add(pathD(p, 6), hex('#ffffff'), bbPts(pts, 11), () => 0.55);
  };
  steam([[516, 664], [500, 624], [520, 588], [504, 552]]);
  steam([[604, 660], [620, 620], [600, 584], [616, 550]]);
  // Cup body.
  const cup = polyD([[468, 700], [652, 700], [628, 838], [492, 838]]);
  add(grow(cup, 3.5), hex('#93a9c2'), [460, 692, 660, 846]);
  add(cup, vgrad('#ffffff', '#dfe7f0', 700, 840), [464, 696, 656, 842]);
  // Red label band with the word every astronaut dreams of.
  add(polyD([[477, 748], [643, 748], [635, 802], [485, 802]]), hex('#e33f4e'), [473, 744, 647, 806]);
  add(textD('RAMEN', 560, 775, 4.2), hex('#ffffff'), [496, 756, 624, 794]);
  // Cup base and rim.
  add(ellipseD(560, 838, 68, 13), hex('#c9d6e6'), [489, 822, 631, 854]);
  add(ellipseD(560, 700, 94, 21), hex('#f4f7fb'), [463, 676, 657, 724]);
  add(ellipseD(560, 700, 84, 16.5), hex('#f7b955'), [473, 680, 647, 720]);
  // Noodle mound and garnish in the broth.
  add(arcD(528, 702, 27, 6, Math.PI, Math.PI * 2), hex('#ffd75e'), bbC(528, 690, 36));
  add(arcD(588, 704, 20, 5.5, Math.PI, Math.PI * 2), hex('#ffd75e'), bbC(588, 694, 28));
  add(arcD(560, 696, 36, 6, Math.PI * 1.08, Math.PI * 1.92), hex('#ffca3f'), bbC(560, 682, 45));
  add(circleD(614, 697, 15), hex('#fffaf2'), bbC(614, 697, 18));
  add(ringD(614, 697, 8, 3.5), hex('#ff8fa3'), bbC(614, 697, 13));
  for (const [gx, gy] of [[502, 706], [548, 710], [580, 692]] as [number, number][]) {
    add(ringD(gx, gy, 5, 2.6), hex('#58c472'), bbC(gx, gy, 9));
  }

  // --- the hero: noodles in love --------------------------------------
  const noodle = (
    pts: [number, number][],
    fillHw: number,
  ): void => {
    const bb = bbPts(pts, fillHw + 6);
    add(pathD(pts, fillHw + 3.5), hex('#d99a26'), bb);
    add(pathD(pts, fillHw), hex('#ffd75e'), bb);
    const hi = pts.map(([x, y]): [number, number] => [x - 2, y - 3]);
    add(pathD(hi, 2.1), hex('#fff3b8'), bb, () => 0.9);
  };
  // Strand rising from the cup.
  noodle(smooth([[560, 694], [538, 642], [574, 594], [548, 550], [552, 526]], 10), 7);
  // The heart itself.
  noodle(heartPts(552, 418, 5.6, 110), 7);
  // Strand from the heart's left lobe into the slurping mouth.
  noodle(smooth([[480, 396], [464, 416], [454, 440]], 10), 6.5);
  // One shy strand dangling off the heart, droplet and all.
  noodle(smooth([[602, 498], [620, 544], [608, 584]], 10), 5);
  drop(608, 602, 8.5);

  // Chopsticks pinching the heart's right side.
  const stick = (ax: number, ay: number, bx: number, by: number): void => {
    const d = capsuleD(ax, ay, bx, by, 6);
    add(grow(d, 2), hex('#7d4f24'), bbPts([[ax, ay], [bx, by]], 10));
    add(d, vgrad('#c98d54', '#a06a34', ay, by), bbPts([[ax, ay], [bx, by]], 8));
  };
  stick(600, 530, 630, 394);
  stick(624, 524, 654, 408);
  // Paw gripping the sticks.
  add(grow(circleD(610, 518, 34), 3), suitLine, bbC(610, 518, 40));
  add(circleD(610, 518, 34), cream, bbC(610, 518, 37));
  add(capsuleD(592, 500, 600, 524, 3.5), hex('#d9a066'), bbPts([[592, 500], [600, 524]], 6));
  add(capsuleD(614, 496, 618, 522, 3.5), hex('#d9a066'), bbPts([[614, 496], [618, 522]], 6));
  add(ellipseD(606, 534, 12, 9), hex('#ff8fa3'), [592, 522, 620, 546]);

  // Sparkles and two tiny floating hearts: he is smitten.
  for (const [sx, sy, sr] of [[604, 284, 14], [674, 316, 13], [702, 548, 11]] as [number, number, number][]) {
    add(polyD(sparklePts(sx, sy, sr)), hex('#ffe9a3'), bbC(sx, sy, sr + 2), () => 0.95);
  }
  add(polyD(heartPts(548, 252, 1.15, 40)), hex('#ff8fa3'), bbC(548, 252, 24), () => 0.95);
  add(polyD(heartPts(714, 444, 0.8, 40)), hex('#ff8fa3'), bbC(714, 444, 18), () => 0.9);
}

// --- render -----------------------------------------------------------

function render(): Uint8Array {
  buildScene();
  const buf = new Float32Array(SW * SW * 3);
  for (const shape of shapes) {
    const x0 = Math.max(0, Math.floor(shape.bbox[0] * SS));
    const y0 = Math.max(0, Math.floor(shape.bbox[1] * SS));
    const x1 = Math.min(SW - 1, Math.ceil(shape.bbox[2] * SS));
    const y1 = Math.min(SW - 1, Math.ceil(shape.bbox[3] * SS));
    for (let py = y0; py <= y1; py++) {
      const y = (py + 0.5) / SS;
      for (let px = x0; px <= x1; px++) {
        const x = (px + 0.5) / SS;
        const cov = clamp01(0.5 - shape.d(x, y) * SS);
        if (cov <= 0) continue;
        const a = cov * (shape.alpha ? shape.alpha(x, y) : 1);
        if (a <= 0) continue;
        const col =
          typeof shape.paint === 'function'
            ? shape.paint(x, y)
            : shape.paint;
        const idx = (py * SW + px) * 3;
        buf[idx] = col[0] * a + buf[idx] * (1 - a);
        buf[idx + 1] = col[1] * a + buf[idx + 1] * (1 - a);
        buf[idx + 2] = col[2] * a + buf[idx + 2] * (1 - a);
      }
    }
  }
  // Box-downsample SS x SS to the final size.
  const out = new Uint8Array(W * W * 3);
  const n = SS * SS;
  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = 0; dy < SS; dy++) {
        for (let dx = 0; dx < SS; dx++) {
          const idx = ((y * SS + dy) * SW + (x * SS + dx)) * 3;
          r += buf[idx];
          g += buf[idx + 1];
          b += buf[idx + 2];
        }
      }
      const o = (y * W + x) * 3;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
    }
  }
  return out;
}

// --- PNG encoding -------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePng(rgb: Uint8Array): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(W, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const raw = Buffer.alloc(W * (W * 3 + 1));
  for (let y = 0; y < W; y++) {
    raw[y * (W * 3 + 1)] = 0; // filter: none
    raw.set(rgb.subarray(y * W * 3, (y + 1) * W * 3), y * (W * 3 + 1) + 1);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', new Uint8Array(0)),
  ]);
}

// --- main -----------------------------------------------------------------

const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
mkdirSync(outDir, { recursive: true });
const png = encodePng(render());
const outPath = join(outDir, 'entry.png');
writeFileSync(outPath, png);
console.log(`wrote ${outPath} (${png.length} bytes, ${W}x${W})`);
