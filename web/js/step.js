// A STEP file (ISO 10303-21, AP214) of flat solids with planar faces, written out by hand: every face is a plane,
// every edge a straight line, and each body one closed B-rep shell.
//
// A body is a board piece: rings of points (the outer ring counter-clockwise seen from the front, holes clockwise),
// each point with its place on the front face (x, z) and on the back face (bx, bz), in metres on the wall plane. The
// solid is t thick: X is x and Y is z (up), the front face at Z = t and the back face at Z = 0, all in millimetres.
// Back and front differ only where a side leans, as a dovetail's flanks do, so every side face is a flat quad.

const num = (v) => {
  // a STEP real always has its point: 3 is 3., 0.5 is 0.5
  return (Math.abs(v) < 5e-10 ? 0 : v).toFixed(6).replace(/0+$/, '');
};
// STEP text is plain ASCII with quotes doubled
const str = (s) => `'${String(s).normalize('NFKD').replace(/[^\x20-\x7e]/g, '').replace(/'/g, "''").replace(/\\/g, '')}'`;

export function stepFile(bodies, { name = 'Backboard', author = '', when = new Date() } = {}) {
  const lines = [];
  let next = 1;
  const ent = (body) => {
    const id = `#${next++}`;
    lines.push(`${id}=${body};`);
    return id;
  };
  const pt = (p) => ent(`CARTESIAN_POINT('',(${num(p[0])},${num(p[1])},${num(p[2])}))`);
  const dir = (d) => ent(`DIRECTION('',(${num(d[0])},${num(d[1])},${num(d[2])}))`);
  const axis = (o, n, r) => ent(`AXIS2_PLACEMENT_3D('',${pt(o)},${dir(n)},${dir(r)})`);

  const app = ent("APPLICATION_CONTEXT('core data for automotive mechanical design processes')");
  ent(`APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,${app})`);
  const pctx = ent(`PRODUCT_CONTEXT('',${app},'mechanical')`);
  const product = ent(`PRODUCT(${str(name)},${str(name)},'',(${pctx}))`);
  ent(`PRODUCT_RELATED_PRODUCT_CATEGORY('part',$,(${product}))`);
  const form = ent(`PRODUCT_DEFINITION_FORMATION('','',${product})`);
  const dctx = ent(`PRODUCT_DEFINITION_CONTEXT('part definition',${app},'design')`);
  const pdef = ent(`PRODUCT_DEFINITION('design','',${form},${dctx})`);
  const pshape = ent(`PRODUCT_DEFINITION_SHAPE('','',${pdef})`);
  const mm = ent('(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.))');
  const rad = ent('(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.))');
  const sr = ent('(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT())');
  const unc = ent(`UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-06),${mm},'distance_accuracy_value','confusion accuracy')`);
  const gctx = ent(`(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((${unc}))GLOBAL_UNIT_ASSIGNED_CONTEXT((${mm},${rad},${sr}))REPRESENTATION_CONTEXT('Context3D','3D Context with 1E-06 uncertainty'))`);
  const origin = axis([0, 0, 0], [0, 0, 1], [1, 0, 0]);

  const solids = bodies.map((b) => solid(b));
  const rep = ent(`ADVANCED_BREP_SHAPE_REPRESENTATION(${str(name)},(${[origin, ...solids].join(',')}),${gctx})`);
  ent(`SHAPE_DEFINITION_REPRESENTATION(${pshape},${rep})`);

  function solid({ name: bodyName, rings, t, origin: o = { x: 0, z: 0 } }) {
    const T = t * 1000;
    const at = (x, z, Z) => [(x - o.x) * 1000, (z - o.z) * 1000, Z];
    // every corner of the solid once: the front and back of each ring point
    const tops = rings.map((ring) => ring.map((p) => ({ p: at(p.x, p.z, T) })));
    const bots = rings.map((ring) => ring.map((p) => ({ p: at(p.bx, p.bz, 0) })));
    for (const v of [...tops, ...bots].flat()) v.id = ent(`VERTEX_POINT('',${pt(v.p)})`);
    // every edge once, shared by its two faces, which run it opposite ways
    const edges = new Map();
    const oriented = (a, b) => {
      let e = edges.get(`${b.id}>${a.id}`);
      let same = false;
      if (!e) {
        e = edges.get(`${a.id}>${b.id}`);
        same = true;
      }
      if (!e) {
        const d = [b.p[0] - a.p[0], b.p[1] - a.p[1], b.p[2] - a.p[2]];
        const len = Math.hypot(...d);
        const line = ent(`LINE('',${pt(a.p)},${ent(`VECTOR('',${dir(d.map((c) => c / len))},${num(len)})`)})`);
        e = ent(`EDGE_CURVE('',${a.id},${b.id},${line},.T.)`);
        edges.set(`${a.id}>${b.id}`, e);
        same = true;
      }
      return ent(`ORIENTED_EDGE('',*,*,${e},${same ? '.T.' : '.F.'})`);
    };
    const loop = (vs) => ent(`EDGE_LOOP('',(${vs.map((v, i) => oriented(v, vs[(i + 1) % vs.length])).join(',')}))`);
    const face = (loops, plane) => {
      const bounds = loops.map((vs, i) => ent(`${i ? 'FACE_BOUND' : 'FACE_OUTER_BOUND'}('',${loop(vs)},.T.)`));
      return ent(`ADVANCED_FACE('',(${bounds.join(',')}),${plane},.T.)`);
    };
    const faces = [];
    // the front, facing +Z, and the back, facing -Z with its rings run the other way
    faces.push(face(tops, ent(`PLANE('',${axis([0, 0, T], [0, 0, 1], [1, 0, 0])})`)));
    faces.push(face(bots.map((r) => [...r].reverse()), ent(`PLANE('',${axis([0, 0, 0], [0, 0, -1], [1, 0, 0])})`)));
    // a side for every edge of every ring: front edge back along it, down, back edge, up
    rings.forEach((ring, r) => {
      const n = ring.length;
      for (let k = 0; k < n; k++) {
        const k1 = (k + 1) % n;
        const vs = [tops[r][k1], tops[r][k], bots[r][k], bots[r][k1]];
        // Newell's normal, which points out of the solid for this winding
        const nrm = [0, 0, 0];
        vs.forEach((v, i) => {
          const w = vs[(i + 1) % vs.length].p;
          const a = v.p;
          nrm[0] += (a[1] - w[1]) * (a[2] + w[2]);
          nrm[1] += (a[2] - w[2]) * (a[0] + w[0]);
          nrm[2] += (a[0] - w[0]) * (a[1] + w[1]);
        });
        const nl = Math.hypot(...nrm);
        const N = nrm.map((c) => c / nl);
        const e = [vs[1].p[0] - vs[0].p[0], vs[1].p[1] - vs[0].p[1], vs[1].p[2] - vs[0].p[2]];
        // the reference direction: the front edge, made square to the normal
        const dot = e[0] * N[0] + e[1] * N[1] + e[2] * N[2];
        const R = e.map((c, i) => c - dot * N[i]);
        const rl = Math.hypot(...R);
        faces.push(face([vs], ent(`PLANE('',${axis(vs[0].p, N, R.map((c) => c / rl))})`)));
      }
    });
    const shell = ent(`CLOSED_SHELL('',(${faces.join(',')}))`);
    return ent(`MANIFOLD_SOLID_BREP(${str(bodyName)},${shell})`);
  }

  const stamp = when.toISOString().slice(0, 19);
  return [
    'ISO-10303-21;',
    'HEADER;',
    `FILE_DESCRIPTION((${str(`${name}, from the Hexagon Wall Planner`)}),'2;1');`,
    `FILE_NAME(${str(`${name}.step`)},'${stamp}',(${str(author)}),(''),'Hexagon Wall Planner','Hexagon Wall Planner','');`,
    "FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));",
    'ENDSEC;',
    'DATA;',
    ...lines,
    'ENDSEC;',
    'END-ISO-10303-21;',
    '',
  ].join('\n');
}
