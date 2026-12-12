// The backboard cut from stock sheets. The board is the wall's outline grown by a node body (the same shape the
// parts list sizes), lengths in metres on the wall plane: x to the right, z up, seen from the front.
//
// Sheets are laid on a grid over the board. The grid is tried with the sheets upright and turned, and anchored at
// each corner of the board, and the layout needing the fewest sheets wins. Each sheet then carries the part of the
// board that falls on it: its piece.
//
// With dovetail joints on, every seam between two sheets is locked by dovetails. On a seam the left (or lower) sheet
// owns the tails and the right (or upper) sheet has the sockets; the tails reach `depth` past the seam, so the grid
// steps by a sheet less the tail depth, and every piece still fits its own sheet. The tails' flanks and tip lean in
// by the taper from the front face to the back one: the tail and its socket are narrower at the back, so the sheet
// with the tails drops into the other from the front, wedges tight once it is flush and cannot pass on through. The
// straight parts of a seam are plain square butts. Sheets go down face up from the top right: rows top to bottom,
// each row right to left, every new sheet dropping in from the front.

const EPS = 1e-9;
// how far past the board the outer sides of the outer sheets' regions reach: well clear of everything
const FAR = 1;

// positive for a counter-clockwise loop
const areaOf = (loop) => loop.reduce((s, p, i) => {
  const q = loop[(i + 1) % loop.length];
  return s + (p.x * q.z - q.x * p.z) / 2;
}, 0);

// even-odd: is the point inside the region the loops bound
function insideLoops({ x, z }, loops) {
  let odd = false;
  for (const loop of loops) {
    for (let i = 0; i < loop.length; i++) {
      const p = loop[i];
      const q = loop[(i + 1) % loop.length];
      if ((p.z > z) !== (q.z > z) && x < p.x + ((z - p.z) * (q.x - p.x)) / (q.z - p.z)) odd = !odd;
    }
  }
  return odd;
}

// the part of segment p→q strictly inside the rectangle, as [t0, t1] along it, or null (Liang–Barsky)
function segmentIn(p, q, r, strict = true) {
  const dx = q.x - p.x;
  const dz = q.z - p.z;
  let t0 = 0;
  let t1 = 1;
  for (const [pp, qq] of [[-dx, p.x - r.x0], [dx, r.x1 - p.x], [-dz, p.z - r.z0], [dz, r.z1 - p.z]]) {
    if (pp === 0) {
      if (strict ? qq <= 0 : qq < 0) return null;
      continue;
    }
    const t = qq / pp;
    if (pp < 0) t0 = Math.max(t0, t);
    else t1 = Math.min(t1, t);
  }
  return t1 - t0 > 1e-12 ? [t0, t1] : null;
}
const at = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });

// The region the loops bound (outer loops counter-clockwise, holes clockwise) cut to a rectangle, as pieces: each an
// outer loop then the holes in it. Each loop is broken into the runs that lie inside the rectangle; going round the
// rectangle's edge counter-clockwise from where one run leaves, the next run to come in continues the loop.
export function clipRect(loops, r) {
  const W = r.x1 - r.x0;
  const H = r.z1 - r.z0;
  const P = 2 * (W + H);
  // where a point on the rectangle's edge lies along it, counter-clockwise from the lower-left corner
  const around = ({ x, z }) => {
    const d = [Math.abs(z - r.z0), Math.abs(x - r.x1), Math.abs(z - r.z1), Math.abs(x - r.x0)];
    const side = d.indexOf(Math.min(...d));
    return [x - r.x0, W + (z - r.z0), W + H + (r.x1 - x), 2 * W + H + (r.z1 - z)][side];
  };
  const corners = [
    { s: 0, p: { x: r.x0, z: r.z0 } },
    { s: W, p: { x: r.x1, z: r.z0 } },
    { s: W + H, p: { x: r.x1, z: r.z1 } },
    { s: 2 * W + H, p: { x: r.x0, z: r.z1 } },
  ];
  const runs = [];
  const whole = [];
  let crossed = false;
  for (const loop of loops) {
    const n = loop.length;
    const spans = loop.map((p, i) => segmentIn(p, loop[(i + 1) % n], r));
    // a span carries on into the next where it runs to the shared corner and the next starts there
    const goesOn = (i) => {
      const a = spans[i];
      const b = spans[(i + 1) % n];
      return a && b && a[1] > 1 - 1e-12 && b[0] < 1e-12;
    };
    const starts = spans.map((s, i) => s && !goesOn((i + n - 1) % n) ? i : -1).filter((i) => i >= 0);
    if (!starts.length) {
      if (spans.every(Boolean)) whole.push(loop);
      continue;
    }
    crossed = true;
    for (const i0 of starts) {
      const pts = [at(loop[i0], loop[(i0 + 1) % n], spans[i0][0])];
      let i = i0;
      while (goesOn(i)) {
        i = (i + 1) % n;
        pts.push(loop[i]);
      }
      pts.push(at(loop[i], loop[(i + 1) % n], spans[i][1]));
      runs.push({ pts, sIn: around(pts[0]), sOut: around(pts[pts.length - 1]), used: false });
    }
  }
  const rings = [...whole];
  for (const first of runs) {
    if (first.used) continue;
    first.used = true;
    const ring = [...first.pts];
    let cur = first;
    for (let guard = 0; guard <= runs.length; guard++) {
      const s0 = cur.sOut;
      const gap = (s) => {
        const d = s - s0;
        return d < -1e-12 ? d + P : Math.max(d, 0);
      };
      let next = null;
      for (const c of runs) if ((!c.used || c === first) && (!next || gap(c.sIn) < gap(next.sIn))) next = c;
      const g = gap(next.sIn);
      for (const c of corners.map((c) => ({ ...c, d: gap(c.s) })).filter((c) => c.d > 1e-12 && c.d < g - 1e-12).sort((a, b) => a.d - b.d)) ring.push(c.p);
      if (next === first) break;
      next.used = true;
      ring.push(...next.pts);
      cur = next;
    }
    rings.push(ring);
  }
  // nothing crosses the edge: the rectangle is all board or all off it
  if (!crossed && insideLoops({ x: r.x0 + W * 1e-7, z: r.z0 + H * 1e-7 }, loops)) rings.push(corners.map((c) => c.p));
  const tidied = rings.map(tidy).filter((l) => l.length);
  const outers = tidied.filter((l) => areaOf(l) > 0).sort((a, b) => areaOf(a) - areaOf(b));
  const pieces = new Map(outers.map((l) => [l, [l]]));
  for (const hole of tidied.filter((l) => areaOf(l) < 0)) {
    const owner = outers.find((l) => insideLoops(hole[0], [l]));
    if (owner) pieces.get(owner).push(hole);
  }
  return outers.map((l) => pieces.get(l));
}

// drops repeated points and points on a straight run, so a cut is one line per side
function tidy(loop) {
  const tol = 1e-7;
  let pts = loop.filter((p, i) => {
    const q = loop[(i + 1) % loop.length];
    return Math.hypot(p.x - q.x, p.z - q.z) > tol;
  });
  let changed = true;
  while (changed && pts.length > 2) {
    changed = false;
    const keep = pts.filter((p, i) => {
      const a = pts[(i + pts.length - 1) % pts.length];
      const b = pts[(i + 1) % pts.length];
      const cross = (p.x - a.x) * (b.z - a.z) - (p.z - a.z) * (b.x - a.x);
      return Math.abs(cross) > tol * Math.hypot(b.x - a.x, b.z - a.z);
    });
    if (keep.length !== pts.length) {
      pts = keep;
      changed = true;
    }
  }
  return pts.length >= 3 ? pts : [];
}

// --- the grid -----------------------------------------------------------------------------------------------------

// Each sheet's region on the board, between the seams round it; the outer sides reach FAR past the board. The sheet
// with the tails stops `gap` short of the seam, so the straight parts of the seam close up with that much play.
function regionOf(c, g) {
  return {
    x0: c.left ?? c.x0 - FAR,
    x1: c.right != null ? c.right - g : c.x1 + FAR,
    z0: c.bottom ?? c.z0 - FAR,
    z1: c.top != null ? c.top - g : c.z1 + FAR,
  };
}

// one layout of sheets sw × sh over the board, the grid stepping by px, pz and starting at (ox, oz)
function layout(loops, box, sw, sh, px, pz, ox, oz, g) {
  const cols = Math.max(1, Math.ceil((box.x1 - box.x0 - sw) / px - 1e-6) + 1);
  const rows = Math.max(1, Math.ceil((box.z1 - box.z0 - sh) / pz - 1e-6) + 1);
  const cells = [];
  // numbered as read from the front: top row first, left to right
  for (let j = rows - 1; j >= 0; j--) {
    for (let i = 0; i < cols; i++) {
      const c = { x0: ox + i * px, z0: oz + j * pz, x1: ox + i * px + sw, z1: oz + j * pz + sh, i, j, col: i + 1, row: rows - j };
      // the seams: on each side, where the next sheet's stock begins
      if (i > 0) c.left = c.x0;
      if (i < cols - 1) c.right = ox + (i + 1) * px;
      if (j > 0) c.bottom = c.z0;
      if (j < rows - 1) c.top = oz + (j + 1) * pz;
      c.region = regionOf(c, g);
      const shapes = clipRect(loops, c.region);
      const area = shapes.reduce((s, sh) => s + sh.reduce((t, l) => t + areaOf(l), 0), 0);
      c.shapes = shapes;
      c.area = area;
      if (area > sw * sh * 1e-4) cells.push(c);
    }
  }
  cells.forEach((c, n) => (c.n = n + 1));
  return { cells, cols, rows };
}

// The fewest sheets of sheetW × sheetH that cover the board. loops: the board's outline loops (holes run the other
// way). joint: { on, depth, neck, tip, spacing, taper (degrees), gap, t } in metres, or nothing for plain butt
// seams. Returns the sheets used, each with its piece and dovetails, or null when there is no board.
export function planSheets(loops, sheetW, sheetH, joint = null) {
  const pts = loops.flat();
  if (!pts.length || !(sheetW > 0 && sheetH > 0)) return null;
  const j = joint?.on ? joint : null;
  const depth = j ? j.depth : 0;
  const g = j ? j.gap : 0;
  const box = {
    x0: Math.min(...pts.map((p) => p.x)),
    x1: Math.max(...pts.map((p) => p.x)),
    z0: Math.min(...pts.map((p) => p.z)),
    z1: Math.max(...pts.map((p) => p.z)),
  };
  const boardArea = loops.reduce((s, l) => s + areaOf(l), 0);
  let best = null;
  for (const turned of [false, true]) {
    const sw = turned ? sheetH : sheetW;
    const sh = turned ? sheetW : sheetH;
    const px = sw - depth;
    const pz = sh - depth;
    if (!(px > 0 && pz > 0)) continue;
    const cols = Math.max(1, Math.ceil((box.x1 - box.x0 - sw) / px - 1e-6) + 1);
    const rows = Math.max(1, Math.ceil((box.z1 - box.z0 - sh) / pz - 1e-6) + 1);
    const spanX = (cols - 1) * px + sw;
    const spanZ = (rows - 1) * pz + sh;
    // anchored at either side, or centred, in each direction
    const xs = [box.x0, box.x1 - spanX, (box.x0 + box.x1 - spanX) / 2];
    const zs = [box.z0, box.z1 - spanZ, (box.z0 + box.z1 - spanZ) / 2];
    for (const ox of xs) {
      for (const oz of zs) {
        const l = layout(loops, box, sw, sh, px, pz, ox, oz, g);
        if (!best || l.cells.length < best.cells.length) best = { ...l, turned, sw, sh, px, pz, ox, oz };
      }
    }
  }
  if (!best) return null;
  const plan = { ...best, count: best.cells.length, box, boardArea, sheetW, sheetH, joint: j };
  const { tails, glueSpans } = j ? placeTails(plan, loops, j) : { tails: [], glueSpans: 0 };
  plan.tails = tails;
  plan.glueSpans = glueSpans;
  for (const c of plan.cells) {
    c.solids = c.shapes.map((rings) => rings.map((ring) => ring.map((p) => ({ x: p.x, z: p.z, bx: p.x, bz: p.z }))));
  }
  for (const tail of tails) {
    tail.ok = splice(tail.dropper, tail, true) && splice(tail.cradle, tail, false);
  }
  plan.tails = tails.filter((t) => t.ok);
  // a tail that would not go in drops back to a plain butt on both sheets
  if (plan.tails.length !== tails.length) {
    for (const c of plan.cells) c.solids = c.shapes.map((rings) => rings.map((ring) => ring.map((p) => ({ x: p.x, z: p.z, bx: p.x, bz: p.z }))));
    for (const tail of plan.tails) splice(tail.dropper, tail, true) && splice(tail.cradle, tail, false);
  }
  for (const c of plan.cells) {
    c.pieces = c.solids.flatMap((rings) => rings.map((ring) => ring.map((p) => ({ x: p.x, z: p.z }))));
    c.backs = c.solids.flatMap((rings) => rings.map((ring) => ring.map((p) => ({ x: p.bx, z: p.bz }))));
    c.tails = plan.tails.filter((t) => t.dropper === c).length;
    c.sockets = plan.tails.filter((t) => t.cradle === c).length;
  }
  // sheets go down from the top right: rows top to bottom, each right to left
  plan.order = [...plan.cells].sort((a, b) => a.row - b.row || b.col - a.col).map((c) => c.n);
  return plan;
}

// --- dovetails ----------------------------------------------------------------------------------------------------

// A tail in its seam's own terms: u along the seam, v across it into the sheet with the socket. Its flanks and tip
// are moved in by e and its root sits on v = base. Returns the four corners in rising u: root, tip, tip, root.
function tailCorners(j, u, e, base) {
  const k = (j.tip - j.neck) / (2 * j.depth);
  const half = (v) => j.neck / 2 + k * v - e * Math.sqrt(1 + k * k);
  const vTip = j.depth - e;
  return [
    { u: u - half(base), v: base },
    { u: u - half(vTip), v: vTip },
    { u: u + half(vTip), v: vTip },
    { u: u + half(base), v: base },
  ];
}
// how far in the tail's flanks and tip lean from front to back
export const leanOf = (j) => j.t * Math.tan((j.taper * Math.PI) / 180);

// seam terms to the board's: a seam between columns is the line x = line, run along z; between rows, z = line, run
// along x; v always points into the right or upper sheet
const toBoard = (seam, line, { u, v }) => (seam === 'v' ? { x: line + v, z: u } : { x: u, z: line + v });
const fromBoard = (seam, line, p) => (seam === 'v' ? { u: p.z, v: p.x - line } : { u: p.x, v: p.z - line });

// Spaces tails along every seam where the board crosses it: about one per `spacing`, kept a margin clear of the
// board's outline and of the seams that meet this one. A stretch of seam too short for a tail is a glue span.
function placeTails(plan, loops, j) {
  const margin = Math.max(j.t, 0.01);
  const at = new Map(plan.cells.map((c) => [`${c.i}:${c.j}`, c]));
  const edges = loops.flatMap((l) => l.map((p, i) => [p, l[(i + 1) % l.length]]));
  const tails = [];
  let glueSpans = 0;
  for (const a of plan.cells) {
    for (const seam of ['v', 'h']) {
      const b = at.get(seam === 'v' ? `${a.i + 1}:${a.j}` : `${a.i}:${a.j + 1}`);
      if (!b) continue;
      const line = seam === 'v' ? a.right : a.top;
      // the length of seam the two sheets share, kept clear of the tails of the seams that meet its ends
      const lo = seam === 'v' ? a.bottom : a.left;
      const hi = seam === 'v' ? a.top : a.right;
      const u0 = lo != null ? lo + j.depth + margin : -Infinity;
      const u1 = hi != null ? hi - j.depth - margin : Infinity;
      // where the board crosses the seam line
      const cuts = [];
      for (const [p, q] of edges) {
        const P = fromBoard(seam, line, p);
        const Q = fromBoard(seam, line, q);
        if ((P.v > 0) !== (Q.v > 0)) cuts.push(P.u + ((0 - P.v) * (Q.u - P.u)) / (Q.v - P.v));
      }
      cuts.sort((m, n) => m - n);
      for (let k = 0; k + 1 < cuts.length; k += 2) {
        const s0 = Math.max(cuts[k], (lo ?? -Infinity));
        const s1 = Math.min(cuts[k + 1], (hi ?? Infinity));
        if (s1 - s0 < 1e-6) continue;
        // where a tail's middle can go
        const half = j.tip / 2 + margin;
        const c0 = Math.max(s0 + half, u0 + j.tip / 2);
        const c1 = Math.min(s1 - half, u1 - j.tip / 2);
        const placed = [];
        if (c1 >= c0) {
          const n = Math.max(1, Math.ceil((c1 - c0) / j.spacing - 1e-9));
          for (let m = 0; m < n; m++) {
            const u = n === 1 ? (c0 + c1) / 2 : c0 + ((c1 - c0) * m) / (n - 1);
            if (clear(seam, line, u, j, margin, edges, loops)) placed.push(u);
          }
        }
        if (!placed.length) glueSpans++;
        for (const u of placed) tails.push({ seam, line, u, dropper: a, cradle: b, joint: j });
      }
    }
  }
  return { tails, glueSpans };
}

// a tail's footprint, grown by the margin, lies all on board: no outline edge crosses it and its middle is on board
function clear(seam, line, u, j, margin, edges, loops) {
  const lo = toBoard(seam, line, { u: u - j.tip / 2 - margin, v: -j.gap - margin });
  const hi = toBoard(seam, line, { u: u + j.tip / 2 + margin, v: j.depth + margin });
  const r = { x0: Math.min(lo.x, hi.x), x1: Math.max(lo.x, hi.x), z0: Math.min(lo.z, hi.z), z1: Math.max(lo.z, hi.z) };
  if (edges.some(([p, q]) => segmentIn(p, q, r, false))) return false;
  return insideLoops(toBoard(seam, line, { u, v: j.depth / 2 }), loops);
}

// Puts a tail into one of its two sheets: into the edge of the piece that lies along the seam and spans the tail.
// The sheet with the tails gets the tail standing out of it (pulled in by the gap); the other gets the socket.
function splice(cell, tail, isDropper) {
  const { seam, line, u, joint: jt } = tail;
  const base = isDropper ? -jt.gap : 0;
  const eFront = isDropper ? jt.gap : 0;
  const front = tailCorners(jt, u, eFront, base);
  const back = tailCorners(jt, u, eFront + leanOf(jt), base);
  for (const rings of cell.solids) {
    for (const ring of rings) {
      for (let i = 0; i < ring.length; i++) {
        const A = fromBoard(seam, line, ring[i]);
        const B = fromBoard(seam, line, ring[(i + 1) % ring.length]);
        if (Math.abs(A.v - base) > 1e-7 || Math.abs(B.v - base) > 1e-7) continue;
        const lo = Math.min(A.u, B.u);
        const hi = Math.max(A.u, B.u);
        if (!(lo < front[0].u - 1e-7 && hi > front[3].u + 1e-7)) continue;
        const order = B.u > A.u ? [0, 1, 2, 3] : [3, 2, 1, 0];
        const verts = order.map((k) => {
          const f = toBoard(seam, line, front[k]);
          const b = toBoard(seam, line, back[k]);
          return { x: f.x, z: f.z, bx: b.x, bz: b.z };
        });
        ring.splice(i + 1, 0, ...verts);
        return true;
      }
    }
  }
  return false;
}

// --- DXF ---------------------------------------------------------------------------------------------------------

// The pieces as a DXF (R12, millimetres): every sheet drawn as its outline on layer SHEET with its piece's front face
// on layer CUT and its number on layer LABEL, set out in the board's own grid with a gap between sheets, so the file
// is also the map of where each piece goes. With dovetails, the back face is on layer CUT_BACK: the same line but
// where the tails and sockets lean in, for a tapered or 3D toolpath.
export function sheetsDxf(plan, { title = 'Backboard', gapMm = 100 } = {}) {
  const mm = (m) => +(m * 1000).toFixed(3);
  const out = [];
  const add = (...pairs) => {
    for (let i = 0; i < pairs.length; i += 2) out.push(String(pairs[i]), String(pairs[i + 1]));
  };
  const layers = [['SHEET', 8], ['CUT', 1], ['LABEL', 5]];
  if (plan.tails?.length) layers.push(['CUT_BACK', 3]);
  add(0, 'SECTION', 2, 'HEADER', 9, '$ACADVER', 1, 'AC1009', 9, '$INSUNITS', 70, 4, 0, 'ENDSEC');
  add(0, 'SECTION', 2, 'TABLES', 0, 'TABLE', 2, 'LAYER', 70, layers.length);
  for (const [name, color] of layers) add(0, 'LAYER', 2, name, 70, 0, 62, color, 6, 'CONTINUOUS');
  add(0, 'ENDTAB', 0, 'ENDSEC');
  add(0, 'SECTION', 2, 'ENTITIES');
  const poly = (layer, pts) => {
    add(0, 'POLYLINE', 8, layer, 66, 1, 70, 1, 10, 0, 20, 0, 30, 0);
    for (const p of pts) add(0, 'VERTEX', 8, layer, 10, p.x, 20, p.y, 30, 0);
    add(0, 'SEQEND', 8, layer);
  };
  const text = (x, y, h, s) => add(0, 'TEXT', 8, 'LABEL', 10, x, 20, y, 30, 0, 40, h, 1, s);
  const gap = gapMm;
  const W = mm(plan.sw);
  const H = mm(plan.sh);
  const textH = Math.max(20, Math.min(W, H) * 0.04);
  for (const c of plan.cells) {
    // where this sheet sits in the drawing: its column and row in the board's grid, spread apart by the gap
    const bx = c.i * (W + gap);
    const by = c.j * (H + gap);
    const place = (piece) => piece.map((p) => ({ x: +(bx + mm(p.x - c.x0)).toFixed(3), y: +(by + mm(p.z - c.z0)).toFixed(3) }));
    poly('SHEET', [{ x: bx, y: by }, { x: bx + W, y: by }, { x: bx + W, y: by + H }, { x: bx, y: by + H }]);
    for (const piece of c.pieces) poly('CUT', place(piece));
    if (plan.tails?.length && (c.tails || c.sockets)) for (const piece of c.backs) poly('CUT_BACK', place(piece));
    text(bx + textH * 0.6, by + H - textH * 1.6, textH, `${title} sheet ${c.n} of ${plan.count}`);
  }
  add(0, 'ENDSEC', 0, 'EOF');
  return out.join('\n') + '\n';
}
