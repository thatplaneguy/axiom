/*
 * Pure-ish geometry helpers shared by the renderer (and testable in Node):
 *   - scribble gesture detection
 *   - hand-drawn shape recognition (line, arrow, rectangle, circle,
 *     triangle, diamond, star)
 *   - rectangle hit testing for strokes
 *   - printable notebook paper generation (PDF bytes via pdf-lib)
 */
(function (root) {
  'use strict';

  const TAU = Math.PI * 2;
  const CIRCLE_SEGMENTS = 64;
  const A4 = { width: 595.28, height: 841.89 };

  // ---------------------------------------------------------------------
  // Basic helpers
  // ---------------------------------------------------------------------

  function clamp(v, a, b) {
    return Math.min(b, Math.max(a, v));
  }

  function dist(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  function distSq(ax, ay, bx, by) {
    const dx = ax - bx;
    const dy = ay - by;
    return dx * dx + dy * dy;
  }

  function distToSegmentSq(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    let t = lenSq ? ((px - ax) * dx + (py - ay) * dy) / lenSq : 0;
    t = clamp(t, 0, 1);
    return distSq(px, py, ax + t * dx, ay + t * dy);
  }

  function bboxOf(points) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of points) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    if (!isFinite(minX)) return { minX: 0, minY: 0, maxX: 0, maxY: 0, w: 0, h: 0, cx: 0, cy: 0 };
    return {
      minX,
      minY,
      maxX,
      maxY,
      w: maxX - minX,
      h: maxY - minY,
      cx: (minX + maxX) / 2,
      cy: (minY + maxY) / 2,
    };
  }

  function centroidOf(points) {
    let x = 0;
    let y = 0;
    for (const p of points) {
      x += p.x;
      y += p.y;
    }
    const n = points.length || 1;
    return { x: x / n, y: y / n };
  }

  function pathLength(points) {
    let len = 0;
    for (let i = 1; i < points.length; i++) len += dist(points[i - 1], points[i]);
    return len;
  }

  function dedupePoints(points) {
    const out = [];
    for (const p of points) {
      const last = out[out.length - 1];
      if (!last || dist(last, p) > 0.02) out.push({ x: p.x, y: p.y });
    }
    return out;
  }

  // Ramer–Douglas–Peucker polyline simplification.
  function simplify(points, tolerance) {
    if (points.length <= 2) return points.slice();
    const sqTol = tolerance * tolerance;
    const keep = new Uint8Array(points.length);
    keep[0] = 1;
    keep[points.length - 1] = 1;
    const stack = [[0, points.length - 1]];
    while (stack.length) {
      const [first, last] = stack.pop();
      let maxSq = 0;
      let index = -1;
      const a = points[first];
      const b = points[last];
      for (let i = first + 1; i < last; i++) {
        const d = distToSegmentSq(points[i].x, points[i].y, a.x, a.y, b.x, b.y);
        if (d > maxSq) {
          maxSq = d;
          index = i;
        }
      }
      if (maxSq > sqTol && index !== -1) {
        keep[index] = 1;
        stack.push([first, index], [index, last]);
      }
    }
    const out = [];
    for (let i = 0; i < points.length; i++) if (keep[i]) out.push(points[i]);
    return out;
  }

  // ---------------------------------------------------------------------
  // Stroke smoothing
  // ---------------------------------------------------------------------

  // Centripetal Catmull-Rom interpolation between p1 and p2 at u in [0, 1].
  // p0 and p3 are the neighbouring control points. Centripetal knot spacing
  // avoids overshoot/cusps on sharp direction changes.
  function catmullRomSample(p0, p1, p2, p3, u) {
    const EPS = 1e-3;
    const d01 = Math.sqrt(Math.max(Math.hypot(p1.x - p0.x, p1.y - p0.y), EPS));
    const d12 = Math.sqrt(Math.max(Math.hypot(p2.x - p1.x, p2.y - p1.y), EPS));
    const d23 = Math.sqrt(Math.max(Math.hypot(p3.x - p2.x, p3.y - p2.y), EPS));
    const t0 = 0;
    const t1 = t0 + d01;
    const t2 = t1 + d12;
    const t3 = t2 + d23;
    const t = t1 + (t2 - t1) * u;
    const mix = (a, b, ta, tb) => {
      const w = (t - ta) / (tb - ta);
      return { x: a.x + (b.x - a.x) * w, y: a.y + (b.y - a.y) * w };
    };
    const A1 = mix(p0, p1, t0, t1);
    const A2 = mix(p1, p2, t1, t2);
    const A3 = mix(p2, p3, t2, t3);
    const B1 = mix(A1, A2, t0, t2);
    const B2 = mix(A2, A3, t1, t3);
    return mix(B1, B2, t1, t2);
  }

  function roundTo(v, digits) {
    const f = Math.pow(10, digits);
    return Math.round(v * f) / f;
  }

  /**
   * Resample a stroke through a centripetal Catmull-Rom spline. This turns
   * sparse, fast pointer samples into a dense, smooth curve (and interpolates
   * pen pressure along the way) so render + PDF export stay smooth.
   * Endpoints are preserved exactly.
   */
  function smoothStrokePoints(points, options) {
    const opts = options || {};
    const spacing = Math.max(0.3, Number(opts.spacing) || 1.2);
    const minSub = Math.max(1, Math.round(Number(opts.minSub) || 2));
    const maxSub = Math.max(minSub, Math.round(Number(opts.maxSub) || 28));
    const closed = !!opts.closed;
    const src = [];
    for (const p of points || []) {
      if (!p || !isFinite(p.x) || !isFinite(p.y)) continue;
      const last = src[src.length - 1];
      if (last && Math.hypot(p.x - last.x, p.y - last.y) < 1e-4) {
        if (typeof p.p === 'number' && isFinite(p.p)) last.p = p.p;
        continue;
      }
      const q = { x: p.x, y: p.y };
      if (typeof p.p === 'number' && isFinite(p.p)) q.p = p.p;
      src.push(q);
    }
    if (src.length < 3) {
      return src.map((p) => {
        const q = { x: roundTo(p.x, 2), y: roundTo(p.y, 2) };
        if (typeof p.p === 'number') q.p = roundTo(p.p, 3);
        return q;
      });
    }
    const n = src.length;
    const totalLen = pathLength(src);
    const maxPoints = Math.max(64, Number(opts.maxPoints) || 1800);
    let step = spacing;
    if (totalLen / step > maxPoints) step = totalLen / maxPoints;
    const out = [];
    const pushPt = (x, y, p) => {
      const q = { x: roundTo(x, 2), y: roundTo(y, 2) };
      if (typeof p === 'number') q.p = roundTo(clamp(p, 0.04, 1), 3);
      out.push(q);
    };
    const firstP = typeof src[0].p === 'number' ? src[0].p : undefined;
    pushPt(src[0].x, src[0].y, firstP);
    const segCount = closed ? n : n - 1;
    for (let i = 0; i < segCount; i++) {
      const P1 = src[i];
      const P2 = src[(i + 1) % n];
      let P0;
      let P3;
      if (closed) {
        P0 = src[(i - 1 + n) % n];
        P3 = src[(i + 2) % n];
      } else {
        P0 = i > 0 ? src[i - 1] : { x: 2 * P1.x - P2.x, y: 2 * P1.y - P2.y };
        P3 = i + 2 < n ? src[i + 2] : { x: 2 * P2.x - P1.x, y: 2 * P2.y - P1.y };
      }
      const segLen = Math.hypot(P2.x - P1.x, P2.y - P1.y);
      const sub = clamp(Math.ceil(segLen / step), minSub, maxSub);
      const hasP = typeof P1.p === 'number' || typeof P2.p === 'number';
      const p1 = typeof P1.p === 'number' ? P1.p : 0.5;
      const p2 = typeof P2.p === 'number' ? P2.p : 0.5;
      for (let k = 1; k <= sub; k++) {
        const u = k / sub;
        const isLast = k === sub;
        if (closed && i === segCount - 1 && isLast) break;
        const pos = isLast ? P2 : catmullRomSample(P0, P1, P2, P3, u);
        pushPt(pos.x, pos.y, hasP ? p1 + (p2 - p1) * u : undefined);
      }
    }
    return out;
  }

  // Liang–Barsky segment clip against an axis-aligned rectangle.
  function clipSegment(x1, y1, x2, y2, minX, minY, maxX, maxY) {
    let t0 = 0;
    let t1 = 1;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const p = [-dx, dx, -dy, dy];
    const q = [x1 - minX, maxX - x1, y1 - minY, maxY - y1];
    for (let i = 0; i < 4; i++) {
      if (p[i] === 0) {
        if (q[i] < 0) return null;
      } else {
        const r = q[i] / p[i];
        if (p[i] < 0) {
          if (r > t1) return null;
          if (r > t0) t0 = r;
        } else {
          if (r < t0) return null;
          if (r < t1) t1 = r;
        }
      }
    }
    return { x1: x1 + t0 * dx, y1: y1 + t0 * dy, x2: x1 + t1 * dx, y2: y1 + t1 * dy };
  }

  function pointInPolygon(pt, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i].x;
      const yi = poly[i].y;
      const xj = poly[j].x;
      const yj = poly[j].y;
      const hit = yi > pt.y !== yj > pt.y && pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi || 1e-9) + xi;
      if (hit) inside = !inside;
    }
    return inside;
  }

  // ---------------------------------------------------------------------
  // Scribble gesture detection
  // ---------------------------------------------------------------------

  // A scribble-to-erase gesture is an intentional, dense back-and-forth
  // motion over roughly the same patch of the page: a fast zigzag (in any
  // direction, not just horizontally), an overlapping coil, a figure-eight
  // or repeated loops. Raw pointer samples are first resampled at even
  // arc-length so the test behaves the same for a slow, dense stroke and a
  // very fast scribble that only reports a handful of points.
  //
  // The path is projected onto 36 axes every 5 degrees. On each axis, turning
  // points are found with hysteresis; the stretch between two turning points
  // is a leg. A "sweep" is a leg that crosses most of that axis's span.
  // Measuring every axis against its own span makes tilted and diagonal
  // zigzags work like horizontal ones, and the hysteresis keeps hand jitter
  // from registering as extra passes.
  //
  // A scribble has to prove itself:
  //   - Zigzags need at least three full, straight, well-covered passes. A
  //     single letter (M, W, N, Z, a crossed t), normal cursive words, smooth
  //     waves, underlines and signatures fail the coverage, alignment,
  //     curvature or progress checks below. Corner sharpness separates a real
  //     reversal from a rounded wave even when an oblique projection makes a
  //     wave look like three passes. Three-pass gestures must be clearly
  //     aligned with their sweep axis (N/Z have a diagonal middle leg); short
  //     four-pass gestures must show reliable average coverage (M/W have
  //     shortened middle legs).
  //   - Looped scribbles need repeated full turns: multiple sweeps on both
  //     page axes, enough path length relative to the box, and a minimum
  //     on-screen size. One circled annotation (~1.15 turns) is ink. Coils
  //     (loops that keep advancing) are checked separately for curved,
  //     overlapping passes so cursive "e" runs stay ink.
  const SCRIBBLE_DIRECTIONS = [];
  for (let angle = 0; angle < 180; angle += 5) {
    const rad = (angle * Math.PI) / 180;
    SCRIBBLE_DIRECTIONS.push({ name: String(angle), x: Math.cos(rad), y: Math.sin(rad) });
  }

  function scribbleAxisStats(samples, diag, vec) {
    const n = samples.length;
    const proj = new Array(n);
    const cross = new Array(n);
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < n; i++) {
      const p = samples[i];
      const v = p.x * vec.x + p.y * vec.y;
      proj[i] = v;
      cross[i] = -p.x * vec.y + p.y * vec.x;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const span = max - min;
    let cminAll = Infinity;
    let cmaxAll = -Infinity;
    for (let i = 0; i < n; i++) {
      if (cross[i] < cminAll) cminAll = cross[i];
      if (cross[i] > cmaxAll) cmaxAll = cross[i];
    }
    const res = {
      span,
      crossSpan: cmaxAll - cminAll,
      spanRatio: diag > 0 ? span / diag : 0,
      crossRatio: diag > 0 ? (cmaxAll - cminAll) / diag : 0,
      legs: [],
      sweeps: 0,
      goodRatio: 0,
      avgCoverage: 0,
      avgStraight: 0,
      avgSwing: 0,
      avgTurnAdvance: 0,
      avgAlign: 0,
      minAlign: 1,
      backForwards: 0,
      avgCuspCos: 1,
      avgTurnFrac: 0.5,
    };
    if (span < 1) return res;

    // Turning points: hysteresis catches intended reversals, ignores pen jitter.
    const hyst = Math.max(1.5, span * 0.12);
    const turns = [0];
    let dir = 0;
    let ext = proj[0];
    let extI = 0;
    for (let i = 1; i < n; i++) {
      const v = proj[i];
      if (dir === 0) {
        if (v > ext) {
          ext = v;
          extI = i;
          if (ext - proj[0] >= hyst) dir = 1;
        } else if (v < ext) {
          ext = v;
          extI = i;
          if (proj[0] - ext >= hyst) dir = -1;
        }
      } else if (dir === 1) {
        if (v > ext) {
          ext = v;
          extI = i;
        } else if (ext - v >= hyst) {
          turns.push(extI);
          dir = -1;
          ext = v;
          extI = i;
        }
      } else if (v < ext) {
        ext = v;
        extI = i;
      } else if (v - ext >= hyst) {
        turns.push(extI);
        dir = 1;
        ext = v;
        extI = i;
      }
    }
    turns.push(n - 1);
    const tp = [];
    for (const i of turns) {
      if (!tp.length || i > tp[tp.length - 1]) tp.push(i);
    }
    if (tp.length < 2) return res;

    const prefix = new Array(n);
    prefix[0] = 0;
    for (let i = 1; i < n; i++) prefix[i] = prefix[i - 1] + dist(samples[i - 1], samples[i]);
    const minLeg = Math.max(1.5, diag * 0.03);
    const sweepList = [];
    for (let k = 1; k < tp.length; k++) {
      const i0 = tp[k - 1];
      const i1 = tp[k];
      const a = samples[i0];
      const b = samples[i1];
      const chord = dist(a, b);
      if (chord < minLeg) continue;
      const travel = Math.abs(proj[i1] - proj[i0]);
      const arc = prefix[i1] - prefix[i0];
      let cmin = Infinity;
      let cmax = -Infinity;
      for (let j = i0; j <= i1; j++) {
        const c = cross[j];
        if (c < cmin) cmin = c;
        if (c > cmax) cmax = c;
      }
      const leg = {
        chord,
        arc,
        travel,
        swing: cmax - cmin,
        advance: Math.abs(cross[i1] - cross[i0]),
        i0,
        i1,
        coverage: travel / span,
        straight: arc > 0 ? chord / arc : 0,
        align: chord > 0 ? travel / chord : 0,
      };
      res.legs.push(leg);
      res.backForwards += leg.coverage;
      // A sweep covers most of the oscillation range (endpoints can wobble a bit).
      if (leg.coverage >= 0.55 && chord >= diag * 0.04) {
        res.sweeps++;
        sweepList.push(leg);
      }
    }
    res.goodRatio = res.legs.length ? res.sweeps / res.legs.length : 0;
    if (sweepList.length) {
      let cov = 0;
      let chordSum = 0;
      let arcSum = 0;
      let swingSum = 0;
      let advSum = 0;
      let alignSum = 0;
      let alignMin = 1;
      for (const l of sweepList) {
        cov += l.coverage;
        chordSum += l.chord;
        arcSum += l.arc;
        swingSum += l.swing;
        advSum += l.advance;
        alignSum += l.align;
        if (l.align < alignMin) alignMin = l.align;
      }
      res.avgCoverage = cov / sweepList.length;
      res.avgStraight = arcSum > 0 ? chordSum / arcSum : 0;
      res.avgSwing = swingSum / sweepList.length / span;
      res.avgTurnAdvance = advSum / sweepList.length;
      res.avgAlign = alignSum / sweepList.length;
      res.minAlign = alignMin;
    }

    // Sharpness of the corners shared by consecutive sweeps. A real zigzag
    // reverses direction in a tiny arc around the turning point; a rounded
    // hump / smooth wave spreads the same direction change over a large part
    // of each leg. Both metrics are measured on the resampled path.
    let cuspSum = 0;
    let cuspPairs = 0;
    let fracSum = 0;
    let fracPairs = 0;
    const avgStep = prefix[n - 1] / Math.max(1, n - 1);
    const search = Math.max(2, Math.ceil(hyst / Math.max(0.5, avgStep)));
    const cuspWin = Math.max(2, Math.round(Math.max(2.5, n * 0.025)));
    for (let k = 1; k < sweepList.length; k++) {
      const a = sweepList[k - 1];
      const b = sweepList[k];
      if (a.i1 !== b.i0) continue;
      const ti = a.i1;
      const lo = Math.max(a.i0 + cuspWin, ti - search);
      const hi = Math.min(b.i1 - cuspWin, ti + search);
      if (hi >= lo) {
        let minCos = 1;
        for (let c = lo; c <= hi; c++) {
          const before = samples[c - cuspWin];
          const at = samples[c];
          const after = samples[c + cuspWin];
          const ax = at.x - before.x;
          const ay = at.y - before.y;
          const bx = after.x - at.x;
          const by = after.y - at.y;
          const al = Math.hypot(ax, ay);
          const bl = Math.hypot(bx, by);
          if (al < 1e-6 || bl < 1e-6) continue;
          const cos = (ax * bx + ay * by) / (al * bl);
          if (cos < minCos) minCos = cos;
        }
        cuspSum += minCos;
        cuspPairs++;
      }
      const minLen = Math.min(ti - a.i0, b.i1 - ti);
      if (minLen >= 4) {
        const ax = samples[ti].x - samples[a.i0].x;
        const ay = samples[ti].y - samples[a.i0].y;
        const bx = samples[b.i1].x - samples[ti].x;
        const by = samples[b.i1].y - samples[ti].y;
        const al = Math.hypot(ax, ay);
        const bl = Math.hypot(bx, by);
        if (al > 1e-6 && bl > 1e-6) {
          const total = Math.acos(clamp((ax * bx + ay * by) / (al * bl), -1, 1));
          if (total >= 0.3) {
            const cosHalf = Math.cos(total * 0.5);
            const maxW = Math.max(1, Math.floor(minLen * 0.5));
            let half = maxW;
            for (let w = 1; w <= maxW; w++) {
              const ux = samples[ti].x - samples[ti - w].x;
              const uy = samples[ti].y - samples[ti - w].y;
              const vx = samples[ti + w].x - samples[ti].x;
              const vy = samples[ti + w].y - samples[ti].y;
              const ul = Math.hypot(ux, uy);
              const vl = Math.hypot(vx, vy);
              if (ul < 1e-6 || vl < 1e-6) continue;
              if ((ux * vx + uy * vy) / (ul * vl) <= cosHalf) {
                half = w;
                break;
              }
            }
            fracSum += half / minLen;
            fracPairs++;
          }
        }
      }
    }
    res.avgCuspCos = cuspPairs ? cuspSum / cuspPairs : 1;
    res.avgTurnFrac = fracPairs ? fracSum / fracPairs : 0.5;
    return res;
  }

  function detectScribble(points, scale) {
    const out = {
      scribble: false,
      reversals: 0,
      longSweeps: 0,
      pathLength: 0,
      diag: 0,
      bbox: null,
      ratio: 0,
      avgSweepRatio: 0,
      density: 0,
      straightness: 0,
      spanRatio: 0,
      backForwards: 0,
      goodRatio: 0,
      avgCuspCos: 1,
      avgTurnFrac: 0.5,
      avgAlign: 0,
      minAlign: 0,
      crossRatio: 0,
      rawCount: 0,
      kind: 'none',
      axis: '0',
    };
    if (!points || points.length < 4) return out;
    const bb = bboxOf(points);
    const diag = Math.hypot(bb.w, bb.h);
    const len = pathLength(points);
    out.pathLength = len;
    out.diag = diag;
    out.bbox = bb;
    out.ratio = diag > 0 ? len / diag : 0;
    out.density = out.ratio;
    out.rawCount = points.length;
    // Minimum visual size (screen pixels at the current zoom, default 1:1)
    // keeps tiny marks or single dots from being read as scribbles.
    const viewScale = isFinite(scale) && scale > 0 ? scale : 1;
    if (diag <= 0 || len * viewScale < 64 || diag * viewScale < 20) return out;

    // Uniform arc-length resampling: makes fast, sparse input behave like
    // slow, dense input. ~1.5 page units per sample resolves every turn.
    const steps = Math.max(24, Math.min(420, Math.round(len / 1.5)));
    const step = len / steps;
    const samples = [{ x: points[0].x, y: points[0].y }];
    let idx = 1;
    let prev = points[0];
    let walked = 0;
    for (let k = 1; k < steps; k++) {
      const want = k * step;
      while (idx < points.length) {
        const d = dist(prev, points[idx]);
        if (walked + d >= want) {
          const f = d > 0 ? (want - walked) / d : 0;
          samples.push({
            x: prev.x + (points[idx].x - prev.x) * f,
            y: prev.y + (points[idx].y - prev.y) * f,
          });
          break;
        }
        walked += d;
        prev = points[idx];
        idx++;
      }
    }
    const lastPoint = points[points.length - 1];
    samples.push({ x: lastPoint.x, y: lastPoint.y });

    const stats = SCRIBBLE_DIRECTIONS.map((d) => Object.assign({ name: d.name }, scribbleAxisStats(samples, diag, d)));
    const xStats = stats[0];
    const yStats = stats[SCRIBBLE_DIRECTIONS.findIndex((d) => d.name === '90')];
    const density = len / diag;

    const zigRule = (s) => {
      if (s.sweeps < 3) return false;
      if (s.spanRatio < 0.22) return false;
      if (s.span * viewScale < 18) return false;
      if (s.backForwards < 2.4) return false;
      if (s.avgCoverage < 0.68) return false;
      if (s.goodRatio < 0.78) return false;
      if (density < 1.4) return false;
      // A stroke that oscillates across a narrow axis while advancing far
      // along the other axis is a wave (cursive u/m/e runs), not a crossing-
      // out scribble. Sharp, high-coverage V passes still qualify.
      if (s.crossSpan > s.span * 1.4 && s.avgCoverage < 0.88) return false;
      // Long runs of short same-shaped humps (cursive u/m with 7+ cycles)
      // are writing, not crossing-out.
      if (s.sweeps >= 7 && s.crossSpan > s.span * 2) return false;
      // Smooth waves bend gradually over a large part of the leg.
      if (s.avgTurnFrac > 0.2) return false;
      if (s.avgTurnFrac > 0.12 && s.avgStraight < 0.96) return false;
      if (s.avgCuspCos > 0.72) return false;
      if (s.avgCuspCos > 0.35 && s.avgStraight < 0.94) return false;
      if (s.sweeps === 3) {
        // Three passes can be a single letter (N, Z, a crossed t). Every pass
        // must run along the same oscillation axis, and the shape must be
        // convincingly straight / complete.
        if (s.minAlign < 0.95 && s.span < s.crossSpan * 1.5) return false;
        if (s.avgStraight >= 0.86) return true;
        return s.backForwards >= 2.8 && s.avgStraight >= 0.8 && s.goodRatio >= 0.9 && density >= 3.0;
      }
      // M / W and similarly compact four-pass letter strokes cross a squarish
      // box with visibly shorter average coverage than a real zigzag.
      if (s.sweeps <= 4 && s.avgCoverage < 0.9 && s.span < s.crossSpan * 1.3) return false;
      if (s.sweeps <= 4 && s.avgAlign < 0.93) return false;
      const strong = s.avgStraight >= 0.86;
      const forgiving = s.goodRatio >= 0.9 && s.avgStraight >= 0.78;
      return strong || forgiving;
    };
    const loopRule = () => {
      if (Math.max(bb.w, bb.h) * viewScale < 52) return false;
      if (density < 3.0) return false;
      // Loops are curved passes. A closed polygon (box, star) has straight
      // full-span legs and is a drawn shape, not a looped scribble.
      if (xStats.avgStraight > 0.94 || yStats.avgStraight > 0.94) return false;
      if (xStats.spanRatio < 0.3 && yStats.spanRatio < 0.3) return false;
      if (xStats.sweeps < 2 || yStats.sweeps < 2) return false;
      const ok = (q) =>
        q.sweeps >= 2 &&
        q.avgCoverage >= 0.72 &&
        q.backForwards >= 2.6 &&
        q.spanRatio >= 0.45 &&
        q.goodRatio >= 0.25;
      return ok(xStats) && ok(yStats);
    };
    const coilRule = (s) => {
      if (Math.max(bb.w, bb.h) * viewScale < 52) return false;
      if (s.sweeps < 3) return false;
      if (s.spanRatio < 0.3) return false;
      if (s.avgCoverage < 0.85 || s.avgStraight < 0.3 || s.avgStraight > 0.75) return false;
      if (s.backForwards < 3.2 || s.goodRatio < 0.64) return false;
      if (density < 2.3) return false;
      // Coils orbit smoothly; a star / polygon bounces off sharp straight
      // corners and must not be mistaken for one.
      if (s.avgCuspCos < 0.15) return false;
      if (s.avgSwing < 0.5) return false;
      const swing = s.avgSwing * s.span;
      const overlap = swing / Math.max(s.avgTurnAdvance, s.span * 0.02);
      return overlap >= 1.35;
    };

    const zigHits = stats.filter(zigRule);
    const loop = !zigHits.length && loopRule();
    const coilHits = zigHits.length ? [] : stats.filter(coilRule);
    const netDisp = diag > 0 ? dist(points[0], points[points.length - 1]) / diag : 0;
    // Progressing coils (loops that keep walking across the page) are labelled
    // separately from loops drawn around one fixed spot.
    const useCoil = !zigHits.length && coilHits.length > 0 && (!loop || netDisp >= 0.3);
    out.scribble = zigHits.length > 0 || loop || useCoil;

    const score = (s) => s.sweeps * s.avgCoverage + s.backForwards * 0.01;
    let best = stats[0];
    if (zigHits.length) best = zigHits.slice().sort((a, b) => score(b) - score(a))[0];
    else if (useCoil) best = coilHits.slice().sort((a, b) => score(b) - score(a))[0];
    else if (score(yStats) > score(xStats)) best = yStats;
    else best = xStats;

    out.reversals = Math.max(0, best.legs.length - 1);
    out.longSweeps = best.sweeps;
    out.avgSweepRatio = best.avgCoverage;
    out.spanRatio = best.spanRatio;
    out.backForwards = best.backForwards;
    out.straightness = best.avgStraight;
    out.goodRatio = best.goodRatio;
    out.density = density;
    out.axis = best.name;
    out.avgCuspCos = best.avgCuspCos;
    out.avgTurnFrac = best.avgTurnFrac;
    out.avgAlign = best.avgAlign;
    out.minAlign = best.minAlign;
    out.crossRatio = best.crossRatio;
    out.legs = [xStats.legs.length, yStats.legs.length];
    out.kind = zigHits.length ? 'zigzag' : useCoil ? 'coil' : loop ? 'loops' : 'none';
    return out;
  }

  // Does a stroke (any tool) intersect an axis-aligned rect (expanded by pad)?
  function strokeIntersectsRect(stroke, rect, pad) {
    if (!stroke) return false;
    const p = pad || 0;
    const minX = rect.minX - p;
    const minY = rect.minY - p;
    const maxX = rect.maxX + p;
    const maxY = rect.maxY + p;

    const testPath = (pts, closed) => {
      if (!pts || !pts.length) return false;
      if (pts.length === 1) {
        return pts[0].x >= minX && pts[0].x <= maxX && pts[0].y >= minY && pts[0].y <= maxY;
      }
      const n = closed ? pts.length : pts.length - 1;
      for (let i = 0; i < n; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        if (clipSegment(a.x, a.y, b.x, b.y, minX, minY, maxX, maxY)) return true;
      }
      return false;
    };

    if (stroke.tool === 'shape') {
      for (const path of stroke.linePaths || []) {
        if (testPath(path.points, path.closed)) return true;
      }
      if (stroke.fill) {
        const center = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
        for (const poly of stroke.fillPaths || []) {
          if (poly.length >= 3 && pointInPolygon(center, poly)) return true;
        }
      }
      return false;
    }

    const pts = stroke.points || [];
    if (!pts.length) return false;
    if (pts.length === 1) {
      return pts[0].x >= minX && pts[0].x <= maxX && pts[0].y >= minY && pts[0].y <= maxY;
    }
    for (let i = 1; i < pts.length; i++) {
      if (clipSegment(pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y, minX, minY, maxX, maxY)) return true;
    }
    return false;
  }

  // Does a stroke (any tool) come within `radius` of the polyline `path`?
  // Used by scribble-to-erase so only ink the gesture actually passed over
  // (or tightly touched) is removed, rather than everything in its bounding
  // box. Straight segments between sparse pointer samples are tested as
  // segments, so a fast diagonal scribble still crosses ink accurately.
  function strokeIntersectsPath(stroke, path, radius) {
    if (!stroke || !path || !path.length) return false;
    const r = Math.max(0, radius || 0);
    const r2 = r * r;

    function orient(ax, ay, bx, by, cx, cy) {
      return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    }
    function segSegWithin(ax, ay, bx, by, cx, cy, dx, dy) {
      // Cheap bounding-box gap reject first.
      const gapX = Math.max(0, Math.max(Math.min(ax, bx), Math.min(cx, dx)) - Math.min(Math.max(ax, bx), Math.max(cx, dx)));
      const gapY = Math.max(0, Math.max(Math.min(ay, by), Math.min(cy, dy)) - Math.min(Math.max(ay, by), Math.max(cy, dy)));
      if (gapX * gapX + gapY * gapY > r2) return false;
      const o1 = orient(ax, ay, bx, by, cx, cy);
      const o2 = orient(ax, ay, bx, by, dx, dy);
      const o3 = orient(cx, cy, dx, dy, ax, ay);
      const o4 = orient(cx, cy, dx, dy, bx, by);
      if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) return true;
      if (distToSegmentSq(ax, ay, cx, cy, dx, dy) <= r2) return true;
      if (distToSegmentSq(bx, by, cx, cy, dx, dy) <= r2) return true;
      if (distToSegmentSq(cx, cy, ax, ay, bx, by) <= r2) return true;
      return distToSegmentSq(dx, dy, ax, ay, bx, by) <= r2;
    }
    function pointDistSq(px, py) {
      let best = Infinity;
      if (path.length === 1) return distSq(px, py, path[0].x, path[0].y);
      for (let i = 1; i < path.length; i++) {
        const d = distToSegmentSq(px, py, path[i - 1].x, path[i - 1].y, path[i].x, path[i].y);
        if (d < best) best = d;
        if (best <= r2) return best;
      }
      return best;
    }
    function segmentDistSq(ax, ay, bx, by) {
      if (path.length === 1) return distToSegmentSq(path[0].x, path[0].y, ax, ay, bx, by);
      for (let i = 1; i < path.length; i++) {
        if (segSegWithin(ax, ay, bx, by, path[i - 1].x, path[i - 1].y, path[i].x, path[i].y)) return 0;
      }
      return Infinity;
    }
    function pathWithinPath(pts, closed) {
      if (!pts || !pts.length) return false;
      if (pts.length === 1) return pointDistSq(pts[0].x, pts[0].y) <= r2;
      const n = closed ? pts.length : pts.length - 1;
      for (let i = 0; i < n; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        if (segmentDistSq(a.x, a.y, b.x, b.y) === 0) return true;
      }
      return false;
    }
    function pathHitsPolygon(poly) {
      if (!poly || poly.length < 3) return false;
      // A scribble point inside a filled shape erases the shape.
      for (const p of path) {
        if (pointInPolygon(p, poly)) return true;
      }
      return pathWithinPath(poly, true);
    }

    if (stroke.tool === 'shape') {
      for (const lp of stroke.linePaths || []) {
        if (pathWithinPath(lp.points, lp.closed)) return true;
      }
      if (stroke.fill) {
        for (const poly of stroke.fillPaths || []) {
          if (pathHitsPolygon(poly)) return true;
        }
      }
      return false;
    }

    const pts = stroke.points || [];
    return pathWithinPath(pts, false);
  }

  // Builds a single closed outline polygon around a variable-width stroke
  // (round caps, miter-limited joins). Coordinates are arbitrary: the renderer
  // passes canvas pixels and the PDF exporter passes PDF user-space points.
  // `points` are {x, y}; `halfWidths` is a matching array of half thicknesses
  // in the same units as the points. Returns null when there is nothing to
  // outline (fewer than two points or mismatched widths).
  function buildRibbonOutline(points, halfWidths) {
    const n = points ? points.length : 0;
    if (n < 2 || !halfWidths || halfWidths.length !== n) return null;
    const dirs = new Array(n);
    for (let i = 0; i < n; i++) {
      const a = points[Math.max(0, i - 1)];
      const b = points[Math.min(n - 1, i + 1)];
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      let len = Math.hypot(dx, dy);
      if (len < 1e-6) {
        const c = i > 0 ? points[i - 1] : points[Math.min(n - 1, i + 1)];
        dx = points[i].x - c.x;
        dy = points[i].y - c.y;
        len = Math.hypot(dx, dy) || 1;
      }
      dirs[i] = { x: dx / len, y: dy / len };
    }
    const left = new Array(n);
    const right = new Array(n);
    for (let i = 0; i < n; i++) {
      const t = dirs[i];
      const nx = -t.y;
      const ny = t.x;
      let m = 1;
      if (i > 0 && i < n - 1) {
        const prev = dirs[i - 1];
        const dot = clamp(prev.x * t.x + prev.y * t.y, -1, 1);
        const cosHalf = Math.sqrt(Math.max(0.25, (1 + dot) / 2));
        m = Math.min(1.6, 1 / cosHalf);
      }
      const hw = Math.max(0.05, halfWidths[i]) * m;
      left[i] = { x: points[i].x + nx * hw, y: points[i].y + ny * hw };
      right[i] = { x: points[i].x - nx * hw, y: points[i].y - ny * hw };
    }
    const poly = [];
    const arcSteps = 8;
    const h0 = Math.max(0.05, halfWidths[0]);
    const hn = Math.max(0.05, halfWidths[n - 1]);
    const t0 = Math.atan2(dirs[0].y, dirs[0].x);
    for (let k = 0; k <= arcSteps; k++) {
      const ang = t0 + Math.PI / 2 + (Math.PI * k) / arcSteps;
      poly.push({ x: points[0].x + Math.cos(ang) * h0, y: points[0].y + Math.sin(ang) * h0 });
    }
    for (let i = 1; i < n; i++) poly.push(right[i]);
    const tn = Math.atan2(dirs[n - 1].y, dirs[n - 1].x);
    for (let k = 1; k <= arcSteps; k++) {
      const ang = tn - Math.PI / 2 + (Math.PI * k) / arcSteps;
      poly.push({ x: points[n - 1].x + Math.cos(ang) * hn, y: points[n - 1].y + Math.sin(ang) * hn });
    }
    for (let i = n - 2; i >= 1; i--) poly.push(left[i]);
    return poly;
  }

  // ---------------------------------------------------------------------
  // Shape recognition
  // ---------------------------------------------------------------------

  function circleLoop(cx, cy, radius) {
    const pts = [];
    for (let i = 0; i < CIRCLE_SEGMENTS; i++) {
      const a = (i / CIRCLE_SEGMENTS) * TAU;
      pts.push({ x: cx + Math.cos(a) * radius, y: cy + Math.sin(a) * radius });
    }
    return pts;
  }

  // A circle always fits inside its drag bounding box, so a diagonal drag of
  // any proportion snaps to a true circle rather than a stretched ellipse.
  function buildCircle(bb) {
    return circleLoop(bb.cx, bb.cy, Math.max(1, Math.min(bb.w, bb.h) / 2));
  }

  function buildRect(bb) {
    return [
      { x: bb.minX, y: bb.minY },
      { x: bb.maxX, y: bb.minY },
      { x: bb.maxX, y: bb.maxY },
      { x: bb.minX, y: bb.maxY },
    ];
  }

  function buildDiamond(bb) {
    return [
      { x: bb.cx, y: bb.minY },
      { x: bb.maxX, y: bb.cy },
      { x: bb.cx, y: bb.maxY },
      { x: bb.minX, y: bb.cy },
    ];
  }

  function buildTriangle(bb, inverted) {
    if (inverted) {
      return [
        { x: bb.cx, y: bb.maxY },
        { x: bb.minX, y: bb.minY },
        { x: bb.maxX, y: bb.minY },
      ];
    }
    return [
      { x: bb.cx, y: bb.minY },
      { x: bb.maxX, y: bb.maxY },
      { x: bb.minX, y: bb.maxY },
    ];
  }

  function buildStar(bb) {
    const pts = [];
    const rx = bb.w / 2;
    const ry = bb.h / 2;
    for (let i = 0; i < 10; i++) {
      const outer = i % 2 === 0;
      const a = -Math.PI / 2 + (i * Math.PI) / 5;
      const k = outer ? 1 : 0.42;
      pts.push({ x: bb.cx + Math.cos(a) * rx * k, y: bb.cy + Math.sin(a) * ry * k });
    }
    return pts;
  }

  function closedShape(kind, poly, fill) {
    return {
      shape: kind,
      fill: !!fill,
      fillPaths: fill ? [poly] : [],
      linePaths: [{ points: poly, closed: true }],
    };
  }

  function buildArrow(p0, p1) {
    const len = dist(p0, p1);
    const ux = (p1.x - p0.x) / (len || 1);
    const uy = (p1.y - p0.y) / (len || 1);
    const headLen = clamp(len * 0.24, 8, 26);
    const headHalf = headLen * 0.45;
    const bx = p1.x - ux * headLen;
    const by = p1.y - uy * headLen;
    const nx = -uy;
    const ny = ux;
    const left = { x: bx + nx * headHalf, y: by + ny * headHalf };
    const right = { x: bx - nx * headHalf, y: by - ny * headHalf };
    return {
      shape: 'arrow',
      fill: false,
      fillPaths: [],
      linePaths: [
        { points: [p0, p1], closed: false },
        { points: [p1, left], closed: false },
        { points: [p1, right], closed: false },
      ],
    };
  }

  function resampleClosedLoop(points, count) {
    const ring = points.slice();
    if (dist(ring[0], ring[ring.length - 1]) > 1e-6) {
      ring.push({ x: ring[0].x, y: ring[0].y });
    }
    const cum = [0];
    for (let i = 1; i < ring.length; i++) cum.push(cum[i - 1] + dist(ring[i - 1], ring[i]));
    const total = cum[cum.length - 1];
    if (!(total > 1e-6)) return ring.slice(0, count);
    const out = [];
    let j = 0;
    for (let k = 0; k < count; k++) {
      const target = (k / count) * total;
      while (j < cum.length - 2 && cum[j + 1] < target) j++;
      const span = cum[j + 1] - cum[j];
      const f = span > 1e-9 ? (target - cum[j]) / span : 0;
      out.push({
        x: ring[j].x + (ring[j + 1].x - ring[j].x) * f,
        y: ring[j].y + (ring[j + 1].y - ring[j].y) * f,
      });
    }
    return out;
  }

  function smoothClosedLoop(points, passes) {
    let pts = points;
    const n = points.length;
    for (let k = 0; k < passes; k++) {
      const next = new Array(n);
      for (let i = 0; i < n; i++) {
        const a = pts[(i - 1 + n) % n];
        const b = pts[i];
        const c = pts[(i + 1) % n];
        next[i] = { x: (a.x + 2 * b.x + c.x) / 4, y: (a.y + 2 * b.y + c.y) / 4 };
      }
      pts = next;
    }
    return pts;
  }

  function distToSegment(px, py, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    let t = lenSq ? ((px - a.x) * dx + (py - a.y) * dy) / lenSq : 0;
    t = clamp(t, 0, 1);
    return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
  }

  // How far the raw loop strays from the straight edges joining the detected
  // corners, as a fraction of the loop's diagonal. A true polygon stays close
  // to its edges; a circle that produced a few noise corners bulges far away.
  function loopEdgeError(points, corners, diag) {
    const k = corners.length;
    if (k < 3 || diag < 1e-6) return { mean: 1, max: 1 };
    let sum = 0;
    let max = 0;
    for (const p of points) {
      let d = Infinity;
      for (let i = 0; i < k; i++) {
        d = Math.min(d, distToSegment(p.x, p.y, corners[i], corners[(i + 1) % k]));
      }
      sum += d;
      if (d > max) max = d;
    }
    return { mean: sum / points.length / diag, max: max / diag };
  }

  // Find sharp direction changes around a closed loop. Resampling to equal
  // arc-length steps and smoothing twice removes pen jitter while keeping real
  // corners crisp. Each corner must turn the tangent by more than 45 degrees
  // within roughly 10% of the loop, which smooth loop arcs never do.
  function detectLoopCorners(points, diag) {
    const N = 96;
    const halfWin = 5;
    const threshold = (45 * Math.PI) / 180;
    const pts = smoothClosedLoop(resampleClosedLoop(points, N), 2);
    const turns = new Array(N);
    for (let i = 0; i < N; i++) {
      const a = pts[(i - halfWin + N) % N];
      const b = pts[i];
      const c = pts[(i + halfWin) % N];
      const ux = b.x - a.x;
      const uy = b.y - a.y;
      const vx = c.x - b.x;
      const vy = c.y - b.y;
      const lu = Math.hypot(ux, uy) || 1;
      const lv = Math.hypot(vx, vy) || 1;
      const cross = (ux * vy - uy * vx) / (lu * lv);
      const dot = (ux * vx + uy * vy) / (lu * lv);
      turns[i] = Math.atan2(cross, dot);
    }
    const peaks = [];
    for (let i = 0; i < N; i++) {
      const mag = Math.abs(turns[i]);
      if (mag < threshold) continue;
      let isMax = true;
      for (let k = 1; k <= halfWin; k++) {
        if (
          Math.abs(turns[(i + k) % N]) > mag ||
          Math.abs(turns[(i - k + N) % N]) >= mag
        ) {
          isMax = false;
          break;
        }
      }
      if (!isMax) continue;
      const last = peaks[peaks.length - 1];
      if (last != null && i - last <= halfWin) {
        if (mag > Math.abs(turns[last])) peaks[peaks.length - 1] = i;
      } else peaks.push(i);
    }
    if (peaks.length > 1) {
      const first = peaks[0];
      const last = peaks[peaks.length - 1];
      if (N - last + first <= halfWin && Math.abs(turns[first]) > Math.abs(turns[last])) {
        peaks.pop();
      }
    }
    // Two maxima on the same rounded corner belong to one corner.
    const merged = [];
    for (const i of peaks) {
      const last = merged[merged.length - 1];
      if (last == null) merged.push(i);
      else if (i - last <= halfWin * 2) {
        if (Math.abs(turns[i]) > Math.abs(turns[last])) merged[merged.length - 1] = i;
      } else merged.push(i);
    }
    if (merged.length > 1) {
      const first = merged[0];
      const last = merged[merged.length - 1];
      if (N - last + first <= halfWin * 2 && Math.abs(turns[first]) > Math.abs(turns[last])) {
        merged.pop();
      }
    }
    const corners = merged.map((i) => ({ x: pts[i].x, y: pts[i].y }));
    const edge = loopEdgeError(points, corners, diag);
    return { corners, edge };
  }

  function circleFit(points, bb) {
    const rMean = (bb.w + bb.h) / 4;
    let sum = 0;
    let count = 0;
    const angles = [];
    for (const p of points) {
      const dx = p.x - bb.cx;
      const dy = p.y - bb.cy;
      const r = Math.hypot(dx, dy);
      if (r < 0.001) continue;
      sum += r;
      count++;
      angles.push(Math.atan2(dy, dx));
    }
    const radius = count ? sum / count : rMean;
    let sumSq = 0;
    const covered = [0, 0, 0, 0];
    for (const p of points) {
      const dx = p.x - bb.cx;
      const dy = p.y - bb.cy;
      const r = Math.hypot(dx, dy);
      if (r < 0.001) continue;
      const d = r / Math.max(0.001, radius) - 1;
      sumSq += d * d;
      covered[(dx >= 0 ? 0 : 1) + (dy >= 0 ? 0 : 2)] = 1;
    }
    angles.sort((a, b) => a - b);
    let gap = TAU;
    if (angles.length > 1) {
      gap = 0;
      for (let i = 1; i < angles.length; i++) gap = Math.max(gap, angles[i] - angles[i - 1]);
      gap = Math.max(gap, angles[0] + TAU - angles[angles.length - 1]);
    }
    const aspect = Math.max(bb.w, bb.h) / Math.max(0.001, Math.min(bb.w, bb.h));
    return {
      cx: bb.cx,
      cy: bb.cy,
      radius,
      rms: Math.sqrt(sumSq / Math.max(1, points.length)),
      gap,
      aspect,
      covered: covered.every(Boolean),
    };
  }

  function radialProfile(points, center) {
    const rs = points.map((p) => Math.hypot(p.x - center.x, p.y - center.y));
    const n = rs.length;
    const win = Math.max(1, Math.round(n * 0.025));
    const sm = new Array(n);
    for (let i = 0; i < n; i++) {
      let sum = 0;
      let cnt = 0;
      for (let k = -win; k <= win; k++) {
        sum += rs[(i + k + n) % n];
        cnt++;
      }
      sm[i] = sum / cnt;
    }
    return sm;
  }

  function countRadialPeaks(points, center) {
    const sm = radialProfile(points, center);
    const n = sm.length;
    const w = Math.max(2, Math.floor(n * 0.045));
    let maxR = -Infinity;
    let minR = Infinity;
    for (const v of sm) {
      if (v > maxR) maxR = v;
      if (v < minR) minR = v;
    }
    if (!(minR > 0.01)) return { peaks: 0, ratio: 1 };
    const ratio = maxR / minR;
    if (ratio < 1.25) return { peaks: 0, ratio };
    const raw = [];
    for (let i = 0; i < n; i++) {
      const v = sm[i];
      let isMax = true;
      for (let k = 1; k <= w; k++) {
        if (sm[(i + k) % n] > v || sm[(i - k + n) % n] >= v) {
          isMax = false;
          break;
        }
      }
      if (!isMax) continue;
      let lo = v;
      for (let k = 1; k <= w * 2; k++) {
        const u = sm[(i - k + n) % n];
        if (u < lo) lo = u;
      }
      if ((v - lo) / v > 0.15) raw.push(i);
    }
    // Merge peaks that are angularly close (same star tip, noisy maximum).
    const merged = [];
    const minGap = Math.max(2, Math.round(n * 0.08));
    for (const idx of raw) {
      const last = merged[merged.length - 1];
      if (last == null) merged.push(idx);
      else if (idx - last < minGap) {
        if (sm[idx] > sm[last]) merged[merged.length - 1] = idx;
      } else merged.push(idx);
    }
    if (merged.length > 1) {
      const first = merged[0];
      const last = merged[merged.length - 1];
      if (n - last + first < minGap && sm[first] > sm[last]) merged.pop();
    }
    return { peaks: merged.length, ratio };
  }

  function edgeAngleInfo(corners) {
    let axis = 0;
    let diag = 0;
    const n = corners.length;
    for (let i = 0; i < n; i++) {
      const a = corners[i];
      const b = corners[(i + 1) % n];
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      const s2 = Math.abs(Math.sin(2 * ang));
      axis += 1 - s2;
      diag += s2;
    }
    return { axis: axis / n, diag: diag / n };
  }

  /**
   * Recognise a hand-drawn shape.
   * @param {Array<{x:number,y:number}>} rawPoints page-space points
   * @param {string} hint 'auto' | 'line' | 'arrow' | 'rect' | 'circle' | 'triangle' | 'diamond' | 'star'
   * @param {boolean} fill shade closed shapes
   * @returns {null | {shape:string, fill:boolean, fillPaths:Array, linePaths:Array}}
   *          null means "not a shape — keep the freehand stroke".
   */
  function recognizeShape(rawPoints, hint, fill) {
    if (!rawPoints || rawPoints.length < 2) return null;
    const raw = dedupePoints(rawPoints);
    if (raw.length < 2) return null;
    const kind = hint && hint !== 'auto' ? hint : 'auto';
    const first = raw[0];
    const last = raw[raw.length - 1];
    const chord = dist(first, last);
    const len = pathLength(raw);
    const bb = bboxOf(raw);
    const diag = Math.hypot(bb.w, bb.h);

    // Explicit kinds -----------------------------------------------------
    if (kind === 'line') {
      if (chord < 4) return null;
      return {
        shape: 'line',
        fill: false,
        fillPaths: [],
        linePaths: [{ points: [first, last], closed: false }],
      };
    }
    if (kind === 'arrow') {
      if (chord < 8) return null;
      return buildArrow(first, last);
    }
    if (kind !== 'auto') {
      if (diag < 10) return null;
      if (kind === 'rect') return closedShape('rect', buildRect(bb), fill);
      if (kind === 'circle') return closedShape('circle', buildCircle(bb), fill);
      if (kind === 'triangle') return closedShape('triangle', buildTriangle(bb, false), fill);
      if (kind === 'diamond') return closedShape('diamond', buildDiamond(bb), fill);
      if (kind === 'star') return closedShape('star', buildStar(bb), fill);
      return null;
    }

    // Auto ---------------------------------------------------------------
    // 1. Straight line: the path barely deviates from the straight chord.
    if (chord >= 10 && len <= chord * 1.16 + 5) {
      return {
        shape: 'line',
        fill: false,
        fillPaths: [],
        linePaths: [{ points: [first, last], closed: false }],
      };
    }
    // 2. Must form a closed loop.
    if (diag < 24) return null;
    if (chord > Math.max(0.3 * diag, 22)) return null;

    // 3. Corners. A real polygon hugs the straight edges between its corners;
    // a round loop that happens to pick up a few noise corners bulges away
    // from them, so it is left for the circle check below.
    const loop = detectLoopCorners(raw, diag);
    const corners = loop.corners;
    const sharp =
      (corners.length === 3 || corners.length === 4) && loop.edge.mean <= 0.06;

    // Triangle
    if (sharp && corners.length === 3) {
      // Work out whether the lone apex points up or down.
      const [a, b, c] = corners;
      const dab = dist(a, b);
      const dbc = dist(b, c);
      const dca = dist(c, a);
      let apex = a;
      let baseMidY = (b.y + c.y) / 2;
      if (dbc >= dab && dbc >= dca) {
        apex = a;
        baseMidY = (b.y + c.y) / 2;
      } else if (dca >= dab && dca >= dbc) {
        apex = b;
        baseMidY = (a.y + c.y) / 2;
      } else {
        apex = c;
        baseMidY = (a.y + b.y) / 2;
      }
      return closedShape('triangle', buildTriangle(bb, apex.y > baseMidY), fill);
    }

    // Four corners: rectangle or diamond.
    if (sharp && corners.length === 4) {
      const info = edgeAngleInfo(corners);
      if (info.axis >= info.diag) return closedShape('rect', buildRect(bb), fill);
      return closedShape('diamond', buildDiamond(bb), fill);
    }

    // 4. Circle: a round closed loop. Snap to a true circle fitted to the
    // drawn path (not an ellipse); reject strongly oval loops instead of
    // forcing them into a circle.
    const fit = circleFit(raw, bb);
    if (
      fit.covered &&
      fit.aspect <= 1.45 &&
      fit.rms <= 0.17 &&
      fit.gap <= (55 * Math.PI) / 180 &&
      fit.radius >= 3
    ) {
      return closedShape('circle', circleLoop(fit.cx, fit.cy, fit.radius), fill);
    }

    // 5. Star: evenly spread radial peaks with deep valleys.
    if (corners.length >= 4) {
      const center = centroidOf(raw);
      const peaks = countRadialPeaks(raw, center);
      if (peaks.peaks >= 4 && peaks.peaks <= 6 && peaks.ratio >= 1.5) {
        return closedShape('star', buildStar(bb), fill);
      }
    }
    return null;
  }

  // ---------------------------------------------------------------------
  // Notebook paper (PDF bytes)
  // ---------------------------------------------------------------------

  // Paper types and their spacing options. `wide`/`narrow` ids are shared
  // across ruled/grid papers; isometric paper is a fixed dot lattice.
  const PAPER_SPECS = {
    lined: {
      label: 'Lined',
      defaultOption: 'wide',
      options: [
        { id: 'wide', label: 'Wide ruled' },
        { id: 'narrow', label: 'Narrow ruled' },
      ],
    },
    squared: {
      label: 'Squared',
      defaultOption: 'wide',
      options: [
        { id: 'wide', label: 'Wide (10 mm)' },
        { id: 'narrow', label: 'Narrow (5 mm)' },
      ],
    },
    graph: {
      label: 'Graph',
      defaultOption: 'narrow',
      options: [
        { id: 'narrow', label: 'Fine (5 mm)' },
        { id: 'wide', label: 'Wide (10 mm)' },
      ],
    },
    dotted: {
      label: 'Dotted',
      defaultOption: 'narrow',
      options: [
        { id: 'narrow', label: 'Fine (5 mm)' },
        { id: 'wide', label: 'Wide (10 mm)' },
      ],
    },
    isometric: {
      label: 'Isometric',
      defaultOption: 'dots',
      options: [{ id: 'dots', label: 'Dots only' }],
    },
  };

  const PAPER_ORDER = ['lined', 'squared', 'graph', 'dotted', 'isometric'];

  function normalizePaper(paper, option) {
    const id = PAPER_SPECS[paper] ? paper : 'lined';
    const spec = PAPER_SPECS[id];
    const opt = spec.options.some((o) => o.id === option) ? option : spec.defaultOption;
    return { paper: id, option: opt };
  }

  function paperOptionLabel(paper, option) {
    const norm = normalizePaper(paper, option);
    const spec = PAPER_SPECS[norm.paper];
    const found = spec.options.find((o) => o.id === norm.option);
    return found ? found.label : '';
  }

  // Spacing in PDF points (1 pt = 25.4 / 72 mm).
  const MM = 72 / 25.4;
  const PAPER_SPACING = {
    lined: { wide: 28, narrow: 18 },
    squared: { wide: 10 * MM, narrow: 5 * MM },
    graph: { wide: 10 * MM, narrow: 5 * MM },
    dotted: { wide: 10 * MM, narrow: 5 * MM },
  };

  async function buildNotebookPdf(PDFLib, options) {
    const opts = options || {};
    const norm = normalizePaper(opts.paper, opts.paperOption);
    const paper = norm.paper;
    const option = norm.option;
    const pageCount = clamp(Math.round(Number(opts.pages) || 4), 1, 200);
    const { PDFDocument, rgb } = PDFLib;
    const doc = await PDFDocument.create();
    const W = A4.width;
    const H = A4.height;

    const linedColor = rgb(0.78, 0.81, 0.92);
    const marginColor = rgb(0.9, 0.62, 0.71);
    const gridColor = rgb(0.81, 0.79, 0.93);
    const gridStrong = rgb(0.73, 0.7, 0.89);
    const graphMinor = rgb(0.86, 0.84, 0.95);
    const dotColor = rgb(0.56, 0.53, 0.72);
    const isoColor = rgb(0.74, 0.71, 0.9);

    const drawFullLine = (page, x1, y1, x2, y2, thickness, color) => {
      if (Math.hypot(x2 - x1, y2 - y1) < 0.05) return;
      page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness, color });
    };

    for (let p = 0; p < pageCount; p++) {
      const page = doc.addPage([W, H]);
      if (paper === 'lined') {
        // Rules run edge to edge across the whole A4 sheet, from the top
        // edge to the bottom edge (no blank header/footer bands).
        const spacing = PAPER_SPACING.lined[option];
        const rows = Math.floor(H / spacing);
        const offset = (H - rows * spacing) / 2;
        for (let i = 0; i <= rows; i++) {
          const y = offset + i * spacing;
          if (y < 0.2 || y > H - 0.2) continue;
          drawFullLine(page, 0, y, W, y, 0.55, linedColor);
        }
        // Margin rule spans the full page height too.
        drawFullLine(page, 58, 0, 58, H, 0.7, marginColor);
      } else if (paper === 'squared') {
        const step = PAPER_SPACING.squared[option];
        const cols = Math.floor(W / step);
        const rows = Math.floor(H / step);
        const startX = (W - cols * step) / 2;
        const startY = (H - rows * step) / 2;
        for (let i = 0; i <= cols; i++) {
          drawFullLine(page, startX + i * step, 0, startX + i * step, H, 0.5, gridColor);
        }
        for (let j = 0; j <= rows; j++) {
          drawFullLine(page, 0, startY + j * step, W, startY + j * step, 0.5, gridColor);
        }
      } else if (paper === 'graph') {
        // Fine grid with a stronger major line every 5 cells.
        const step = PAPER_SPACING.graph[option];
        const cols = Math.floor(W / step);
        const rows = Math.floor(H / step);
        const startX = (W - cols * step) / 2;
        const startY = (H - rows * step) / 2;
        for (let i = 0; i <= cols; i++) {
          const x = startX + i * step;
          const major = i % 5 === 0;
          drawFullLine(page, x, 0, x, H, major ? 0.75 : 0.38, major ? gridStrong : graphMinor);
        }
        for (let j = 0; j <= rows; j++) {
          const y = startY + j * step;
          const major = j % 5 === 0;
          drawFullLine(page, 0, y, W, y, major ? 0.75 : 0.38, major ? gridStrong : graphMinor);
        }
      } else if (paper === 'dotted') {
        // Dotted grid paper (GoodNotes style): small dots at every grid
        // intersection, centred on the page like the squared paper.
        const step = PAPER_SPACING.dotted[option];
        const inset = 22;
        const cols = Math.floor((W - inset * 2) / step) + 1;
        const rows = Math.floor((H - inset * 2) / step) + 1;
        const startX = (W - (cols - 1) * step) / 2;
        const startY = (H - (rows - 1) * step) / 2;
        const dotRadius = option === 'wide' ? 1.05 : 0.9;
        for (let i = 0; i < cols; i++) {
          const x = startX + i * step;
          for (let j = 0; j < rows; j++) {
            page.drawCircle({ x, y: startY + j * step, size: dotRadius, color: dotColor });
          }
        }
      } else {
        // Isometric paper: dots only, on a triangular (equilateral) lattice
        // with side s. Alternating rows are shifted by half a cell.
        const s = 26;
        const h = (s * Math.sqrt(3)) / 2;
        const rows = Math.floor(H / h);
        const yOff = (H - rows * h) / 2;
        const dotRadius = 0.62;
        for (let r = 0; r <= rows; r++) {
          const y = yOff + r * h;
          const shift = r % 2 === 0 ? 0 : s / 2;
          for (let x = shift; x <= W - 0.5; x += s) {
            page.drawCircle({ x, y, size: dotRadius, color: isoColor });
          }
        }
      }
    }
    return doc.save();
  }

  const API = {
    A4,
    clamp,
    dist,
    bboxOf,
    centroidOf,
    pathLength,
    simplify,
    smoothStrokePoints,
    clipSegment,
    pointInPolygon,
    detectScribble,
    strokeIntersectsRect,
    strokeIntersectsPath,
    buildRibbonOutline,
    recognizeShape,
    PAPER_SPECS,
    PAPER_ORDER,
    PAPER_SPACING,
    normalizePaper,
    paperOptionLabel,
    buildNotebookPdf,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  if (root) root.AnnotatorGeometry = API;
})(typeof window !== 'undefined' ? window : null);
