import { loadGeometry } from './urdf.js';
import { deriveLattice, deriveEdge, fitWall, centerKept, buildNodes, buildEdges, buildOutline, offsetLoop, summarize, partsOf, placeAllNodes, labelHexNodes, plateFacing } from './layout.js';
import { renderWall, dimension, hexDimensions, buildExtent } from './render.js';
import { buildWiring, strandPaths, channelArrows, channelJumps, buildSensors, sensorPaths, switchSettings } from './wiring.js';
import { workbook, STYLES } from './xlsx.js';
import { initTheme, initSections, loadSaves, storeSaves } from './prefs.js';
import { renderPlaybook, showGuidePage, GUIDE_PAGES } from './playbook.js';
import { buildBom, isUrl, vendorName } from './parts.js';
import { planSheets, sheetsDxf, leanOf } from './sheets.js';
import { stepFile } from './step.js';
import { zipSync, strToU8 } from '../vendor/three/addons/libs/fflate.module.js';

const UNITS = { mm: 0.001, m: 1, in: 0.0254 };
const DECIMALS = { mm: 0, m: 3, in: 1 };
const HINTS = {
  '2d': 'Hover to lift · click to select · scroll to zoom · drag to pan · double-click to reset',
  '3d': 'Hover to lift · click to select · drag to orbit · scroll to zoom · right-drag to pan',
  sensors: 'Click nodes to pick them · hover a sensor wire for its route · scroll to zoom · drag to pan · double-click to reset',
  parts: 'Scroll to zoom · drag to pan · double-click to reset',
  sheets: 'Each dashed box is one sheet, numbered as in the DXF · scroll to zoom · drag to pan · double-click to reset',
};
// the configurator's pages; Finish on the last one opens the assembly guide
const PAGES = ['Configure', 'Touch sensors', 'Backboard sheets', 'Parts list'];
const SENSOR_PAGE = 2;
const SHEETS_PAGE = 3;
const PARTS_PAGE = 4;
const PLAYBOOK_PAGE = 5;
// a backboard sheet as sold: 4 × 5 ft unless changed
const FT = 0.3048;
// the parts list, its prices and the build constants come from parts.xlsx, which the server reads as it starts
let partsDef = null;
const rupees = (n) => {
  const f = Number.isInteger(n) ? 0 : 2;
  return `₹${n.toLocaleString('en-IN', { minimumFractionDigits: f, maximumFractionDigits: f })}`;
};
const AUTOSAVE_MS = 5 * 60 * 1000;
const SAVE_KEYS = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘S' : 'Ctrl+S';
const MAX_ZOOM = 40;
const CLICK_SLOP = 4; // px a pointer may move and still count as a click

const $ = (id) => document.getElementById(id);
const widthIn = $('wall-width');
const heightIn = $('wall-height');
const thicknessIn = $('board-thickness');
const raiseIn = $('board-raise');
const sheetWIn = $('sheet-w');
const sheetHIn = $('sheet-h');
// the dovetails that join the sheets: lengths in the design's unit, the taper in degrees
const jointToggle = $('joint-toggle');
const jointIns = { depth: $('joint-depth'), neck: $('joint-neck'), tip: $('joint-tip'), spacing: $('joint-spacing'), taper: $('joint-taper'), gap: $('joint-gap') };
const JOINT_LENGTHS = ['depth', 'neck', 'tip', 'spacing', 'gap'];
// a design saved before the sheets had dovetails gets these, in metres
const JOINT_DEFAULTS = { depth: 0.025, neck: 0.03, tip: 0.045, spacing: 0.3, taper: 5, gap: 0 };
const unitButtons = [...document.querySelectorAll('#units [data-unit]')];
const viewport = $('viewport');
const svg = $('stage-svg');
const tip = $('tooltip');
const hexCard = $('hex-card');
const hint = $('hint');
const btn2d = $('view-2d');
const btn3d = $('view-3d');
const excludeBtn = $('exclude-btn');
const clearBtn = $('clear-btn');
const restoreBtn = $('restore-btn');
const boardToggle = $('board-toggle');
const pickBar = $('pick-bar');
const layerButtons = [...document.querySelectorAll('#layers [data-layer]')];
const groupButtons = [...document.querySelectorAll('#layers [data-group]')];
let geometry = null;
let lattice = null;
let unit = 'm';
let lastLayout = null;
let view = '2d';
let viewer = null;
let boardOn = true;
let jointOn = true;
let dimsOn = true;
let page = 1;

// hexagons are tracked by grid position, so a selection survives small wall edits
const keyOf = (h) => `${h.row}:${h.col}`;
const selected = new Set();
const excluded = new Set();
// on the touch sensors page single nodes are picked, and some can be built without a touch sensor
const nodePicks = new Set();
const noSensor = new Set();
let allNodes = [];

// which kinds of part are drawn; hidden parts still count and hexagons stay clickable
const LAYERS = layerButtons.map((b) => b.dataset.layer);
const show = Object.fromEntries(LAYERS.map((l) => [l, true]));
let gridHexes = [];

// 2D zoom state: the overlay's base viewBox, a zoom factor and the visible center, all in SVG units
let baseBox = null;
let zoom = { scale: 1, cx: 0, cy: 0 };
let zoomKey = '';

const formatLength = (m) => `${(m / UNITS[unit]).toFixed(DECIMALS[unit])} ${unit}`;

function applyViewBox() {
  if (!baseBox) return;
  const w = baseBox.w / zoom.scale;
  const h = baseBox.h / zoom.scale;
  const box = { x: zoom.cx - w / 2, y: zoom.cy - h / 2, w, h };
  svg.setAttribute('viewBox', `${box.x} ${box.y} ${box.w} ${box.h}`);
  viewer?.setViewBox(box);
}

function resetZoom() {
  zoom = { scale: 1, cx: baseBox.x + baseBox.w / 2, cy: baseBox.y + baseBox.h / 2 };
  applyViewBox();
}

// selection and exclusion live in a strip on the drawing, shown only while there is something to act on; on the
// touch sensors page the same strip picks nodes and leaves their touch sensors out
function renderPicks() {
  const parts = page === SENSOR_PAGE;
  const present = new Set(allNodes.map((n) => n.key));
  const sel = parts ? nodePicks.size : gridHexes.filter((h) => selected.has(keyOf(h))).length;
  const exc = parts ? [...noSensor].filter((k) => present.has(k)).length : gridHexes.filter((h) => excluded.has(keyOf(h))).length;
  $('selected-count').textContent = sel;
  $('excluded-count').textContent = exc;
  $('selected-label').textContent = parts ? `node${sel === 1 ? '' : 's'} picked` : 'selected';
  $('excluded-label').textContent = parts ? 'without touch sensor' : 'excluded';
  excludeBtn.textContent = parts ? 'No touch sensor' : 'Exclude';
  restoreBtn.textContent = parts ? 'Add sensors back' : 'Restore all';
  for (const el of [$('pick-selected'), excludeBtn, clearBtn]) el.hidden = sel === 0;
  for (const el of [$('pick-excluded'), restoreBtn]) el.hidden = exc === 0;
  // the parts list only shows, so nothing is picked there
  pickBar.hidden = page === SHEETS_PAGE || page === PARTS_PAGE || page === PLAYBOOK_PAGE || (sel === 0 && exc === 0);
  hint.classList.toggle('pushed', !pickBar.hidden);
}

// --- page 3: the backboard cut from stock sheets ----------------------------------------------------------------
let lastPlan = null;
const inUnit = (m) => String(+(m / UNITS[unit]).toFixed(Math.max(DECIMALS[unit], unit === 'm' ? 4 : 0)));
// a sheet's size in feet when it is a whole number of them, else in the design's unit
function sheetSize({ sheetW, sheetH }) {
  const ft = (m) => m / FT;
  const whole = (m) => Math.abs(ft(m) - Math.round(ft(m))) < 0.01;
  return whole(sheetW) && whole(sheetH) ? `${Math.round(ft(sheetW))} × ${Math.round(ft(sheetH))} ft` : `${formatLength(sheetW)} × ${formatLength(sheetH)}`;
}
function renderSheets(rim, sheetW, sheetH, jointError) {
  const note = $('sheet-note');
  const sum = $('sheet-sum');
  const dxf = $('dxf-btn');
  const step = $('step-btn');
  const plan = lastPlan;
  step.disabled = !plan;
  for (const b of document.querySelectorAll('#sheet-presets [data-ft]')) {
    const [w, h] = b.dataset.ft.split('x').map((v) => +v * FT);
    const on = Math.abs(w - sheetW) < 1e-3 && Math.abs(h - sheetH) < 1e-3;
    b.setAttribute('aria-pressed', String(on));
  }
  dxf.disabled = !plan;
  if (!boardOn) {
    note.textContent = 'The backboard is off (page 1), so there is nothing to cut.';
    sum.replaceChildren();
    return;
  }
  if (!(sheetW > 0 && sheetH > 0)) {
    note.textContent = 'Enter a sheet width and height greater than zero.';
    sum.replaceChildren();
    return;
  }
  if (jointError) {
    note.textContent = jointError;
    sum.replaceChildren();
    return;
  }
  note.textContent = '';
  if (!plan) return sum.replaceChildren();
  const span = (k) => Math.max(...rim.map((p) => p[k])) - Math.min(...rim.map((p) => p[k]));
  const used = plan.boardArea / (plan.count * sheetW * sheetH);
  const row = (label, value, big, warn) => {
    const p = document.createElement('p');
    p.className = `line${big ? ' big' : ''}${warn ? ' warn' : ''}`;
    const a = document.createElement('span');
    a.textContent = label;
    const b = document.createElement('b');
    b.textContent = value;
    p.append(a, b);
    return p;
  };
  sum.replaceChildren(
    row('Sheets needed', plan.count, true),
    row('Sheet', sheetSize(plan)),
    row('Board', `${formatLength(span('x'))} × ${formatLength(span('z'))}`),
    row('Laid out', `${plan.cols} × ${plan.rows}, ${plan.turned ? 'turned' : 'upright'}`),
    row('Material used', `${Math.round(used * 100)}%`),
    ...(plan.joint && plan.count > 1
      ? [
          row('Dovetails', plan.tails.length),
          row('Lay sheets', plan.order.join(' → ')),
          ...(plan.glueSpans ? [row('Too short to dovetail', `${plan.glueSpans} span${plan.glueSpans === 1 ? '' : 's'}: glue`, false, true)] : []),
        ]
      : []),
  );
}

// the dovetail settings in metres, or why they cannot be used
function readJoint(t, sheetW, sheetH) {
  const scale = UNITS[unit];
  const j = { on: true, t };
  for (const [k, input] of Object.entries(jointIns)) j[k] = parseFloat(input.value) * (JOINT_LENGTHS.includes(k) ? scale : 1);
  if (![j.depth, j.neck, j.tip, j.spacing].every((v) => v > 0)) return { error: 'Enter a tail depth, neck, tip and spacing greater than zero.' };
  if (!(j.taper >= 0 && j.taper < 30)) return { error: 'Enter a taper from 0° up to 30°.' };
  if (!(j.gap >= 0)) return { error: 'Enter a fit gap of zero or more.' };
  if (!(j.tip > j.neck)) return { error: 'A dovetail’s tip must be wider than its neck, or it will not lock.' };
  if (!(j.depth < Math.min(sheetW, sheetH) / 3)) return { error: 'The tails are too deep for the sheet: keep them under a third of its size.' };
  // the narrowest the tail gets, at the back of its neck
  const k = (j.tip - j.neck) / (2 * j.depth);
  if (!(j.neck / 2 - k * j.gap - (j.gap + leanOf(j)) * Math.sqrt(1 + k * k) > 0.001)) return { error: 'The taper and gap leave no neck at the back of the board: widen the neck or ease the taper.' };
  return { joint: j };
}
function setJoint(on) {
  jointOn = on;
  jointToggle.setAttribute('aria-checked', String(jointOn));
  for (const input of Object.values(jointIns)) input.disabled = !jointOn;
  $('joint-body').classList.toggle('off', !jointOn);
}
jointToggle.addEventListener('click', () => {
  setJoint(!jointOn);
  update();
});
for (const b of document.querySelectorAll('#sheet-presets [data-ft]')) {
  b.addEventListener('click', () => {
    const [w, h] = b.dataset.ft.split('x').map((v) => +v * FT);
    sheetWIn.value = inUnit(w);
    sheetHIn.value = inUnit(h);
    update();
  });
}
$('dxf-btn').addEventListener('click', () => {
  if (!lastPlan) return;
  const name = active?.name || 'Hexagon wall';
  const blob = new Blob([sheetsDxf(lastPlan, { title: name })], { type: 'application/dxf' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${name.replace(/[\\/:*?"<>|]+/g, '-')} backboard sheets (mm).dxf`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
// every sheet as a 3D solid, tapered dovetails and all, in STEP: one file a sheet, placed on its stock sheet's
// corner, and the whole board assembled with each sheet its own body, together in a ZIP
$('step-btn').addEventListener('click', () => {
  const plan = lastPlan;
  if (!plan) return;
  const name = active?.name || 'Hexagon wall';
  const safe = name.replace(/[\\/:*?"<>|]+/g, '-');
  const t = lastLayout.board.t;
  const pad = (n) => String(n).padStart(String(plan.count).length, '0');
  const bodiesOf = (c, origin) => c.solids.map((rings, k) => ({ name: `Sheet ${c.n}${c.solids.length > 1 ? ` piece ${k + 1}` : ''}`, rings, t, origin }));
  const files = {};
  for (const c of plan.cells) {
    files[`${safe} sheet ${pad(c.n)}.step`] = strToU8(stepFile(bodiesOf(c, { x: c.x0, z: c.z0 }), { name: `${name} sheet ${c.n}` }));
  }
  const all = plan.cells.flatMap((c) => bodiesOf(c, { x: plan.box.x0, z: plan.box.z0 }));
  files[`${safe} backboard assembled.step`] = strToU8(stepFile(all, { name: `${name} backboard` }));
  const blob = new Blob([zipSync(files)], { type: 'application/zip' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${safe} backboard 3D (STEP, mm).zip`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

// what to buy for the wall as it stands, grouped like a shopping list: each section with its own items, prices in
// rupees, and a grand total at the end. Items without a price yet show -- and leave the totals alone.
let lastBom = null;
function renderBom(s, hexes, rim, plan) {
  const present = new Set(allNodes.map((n) => n.key));
  const skipped = [...noSensor].filter((k) => present.has(k)).length;
  const span = (k) => Math.max(...rim.map((p) => p[k])) - Math.min(...rim.map((p) => p[k]));
  // the General Nodes that send a touch sensor group to the centre over I2C (3, 6, 9) carry the IO expander; one
  // whose group has no sensor left in it is built as a plain General Node
  const { trunks } = buildSensors(hexes, lastLayout?.edges ?? [], lattice, allNodes, noSensor);
  const bom = buildBom(partsDef, {
    Hexagons: hexes.length,
    Nodes: s.counts.nodes,
    Central_nodes: s.counts.mcu,
    LED_channels: s.counts.leds,
    Sensors_left_out: skipped,
    IO_expander_nodes: new Set(trunks.map((t) => t.stops[0].key)).size,
    Backboard_sheets: boardOn && plan ? plan.count : 0,
    Backboard_size: rim.length && plan ? `${sheetSize(plan)} sheets, for a ${formatLength(span('x'))} × ${formatLength(span('z'))} board` : '',
  });
  const { sections } = bom;
  $('bom-for').textContent = `for ${hexes.length} hexagon${hexes.length === 1 ? '' : 's'}`;
  lastBom = bom;

  const cost = (i) => (i.qty != null && i.rate != null ? i.qty * i.rate : null);
  const sum = (items) => items.reduce((t, i) => t + (cost(i) ?? 0), 0);
  // written like a note in three columns: what (with the working in small print beneath), how many, and the amount
  const line = (cls, label, note, qty, amount, href, desc) => {
    const p = document.createElement('p');
    p.className = cls;
    const what = document.createElement('span');
    // an item whose vendor is a shop link is named by that link
    if (href) {
      const a = document.createElement('a');
      Object.assign(a, { href: href.trim(), target: '_blank', rel: 'noopener', textContent: label, title: `Buy at ${vendorName(href)}` });
      what.append(a);
    } else what.textContent = label;
    if (desc) {
      const d = document.createElement('small');
      d.className = 'desc';
      d.textContent = desc;
      d.title = desc;
      what.append(d);
    }
    if (note) {
      const small = document.createElement('small');
      small.textContent = note;
      what.append(small);
    }
    const n = document.createElement('span');
    n.className = 'qty';
    n.textContent = qty;
    const b = document.createElement('b');
    b.textContent = amount;
    p.append(what, n, b);
    return p;
  };
  const out = [line('line cols', 'Item', '', 'Qty', 'Price')];
  for (const sec of sections) {
    out.push(line('line section', sec.title, sec.note, '', rupees(sum(sec.items))));
    for (const i of sec.items) {
      const working = [`${i.rate == null ? '--' : rupees(i.rate)} each`, i.note].filter(Boolean).join(' · ');
      const c = cost(i);
      out.push(line('line item', i.label, working, i.qty ?? '--', c == null ? '--' : rupees(c), isUrl(i.link) ? i.link : '', i.desc));
    }
  }
  const all = sections.flatMap((x) => x.items);
  const unpriced = all.filter((i) => cost(i) == null).length;
  out.push(line('line grand', 'Total', unpriced ? `${unpriced} item${unpriced === 1 ? '' : 's'} not priced yet` : '', '', rupees(sum(all))));
  $('bom').replaceChildren(...out);
}

// The parts list as an Excel workbook to keep and edit: the wall's counts sit in yellow cells at the top, every
// quantity is a formula on them, and amounts, section subtotals and the total are formulas too, so changing a count
// or a price, or adding a row inside a section, keeps the sums right. The build guide passes its own edited list,
// with descriptions, links and added rows; a quantity typed over there is written as typed.
// a vendor's link is written as the shop's name, linked to it
const vendorCell = (link) => (isUrl(link) ? { f: `HYPERLINK("${link.trim().replace(/"/g, '""')}","${vendorName(link).replace(/"/g, '""')}")`, v: vendorName(link), s: STYLES.link } : link ?? '');

function downloadBom(bom = lastBom) {
  if (!bom) return;
  const S = STYLES;
  const rows = [];
  const names = [];
  const name = active?.name || 'Hexagon wall';
  rows.push([{ v: `${name} · parts list`, s: S.title }]);
  rows.push([{ v: `Made ${new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })} · prices in rupees · edit the yellow cells and prices, or insert rows inside a section`, s: S.muted }]);
  rows.push(null);
  rows.push([{ v: 'Counts from the wall', s: S.head }, { v: '', s: S.head }]);
  for (const [k, v] of Object.entries(bom.inputs)) {
    names.push([k, `$B$${rows.length + 1}`]);
    rows.push([k.replace(/_/g, ' '), { v, s: S.input }]);
  }
  rows.push(null);
  rows.push(['Item', 'Qty', 'Price each', 'Amount', 'Note', 'Description', 'Vendor'].map((v) => ({ v, s: S.head })));
  const totals = [];
  for (const sec of bom.sections) {
    // an empty section still gets its heading row, so rows can be inserted under it
    const head = rows.length + 1;
    const first = head + 1;
    const last = head + Math.max(1, sec.items.length);
    totals.push(`D${head}`);
    const sub = sec.items.reduce((t, i) => t + (i.qty != null && i.rate != null ? i.qty * i.rate : 0), 0);
    rows.push([{ v: sec.title, s: S.bold }, null, null, { f: `SUM(D${first}:D${last})`, v: sub, s: S.boldMoney }, { v: sec.note ?? '', s: S.muted }]);
    for (const i of sec.items) {
      const r = rows.length + 1;
      const qty = i.f ? { f: i.f, v: i.qty } : i.qty ?? '';
      const amount = i.qty != null && i.rate != null ? i.qty * i.rate : null;
      rows.push([i.label, qty, i.rate == null ? { v: '', s: S.money } : { v: i.rate, s: S.money }, { f: `IF(OR(B${r}="",C${r}=""),"",B${r}*C${r})`, v: amount, s: S.money }, { v: i.note ?? '', s: S.muted }, i.desc ?? '', vendorCell(i.link)]);
    }
    if (!sec.items.length) rows.push(null);
  }
  const all = bom.sections.flatMap((x) => x.items);
  const grand = all.reduce((t, i) => t + (i.qty != null && i.rate != null ? i.qty * i.rate : 0), 0);
  rows.push(null);
  rows.push([{ v: 'Total', s: S.title }, null, null, { f: totals.join('+'), v: grand, s: S.boldMoney }]);
  const blob = workbook({ sheetName: 'Parts list', rows, widths: [34, 10, 13, 14, 30, 40, 40], names });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${name.replace(/[\\/:*?"<>|]+/g, '-')} parts.xlsx`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
$('bom-xlsx').addEventListener('click', () => downloadBom());

function update() {
  refreshTabStates();
  const scale = UNITS[unit];
  const W = parseFloat(widthIn.value) * scale;
  const H = parseFloat(heightIn.value) * scale;
  const note = $('note');
  if (!(W > 0 && H > 0)) {
    note.textContent = 'Enter a width and height greater than zero.';
    return;
  }
  const t = parseFloat(thicknessIn.value) * scale;
  const raise = parseFloat(raiseIn.value) * scale;
  if (boardOn && !(t > 0 && raise >= 0)) {
    note.textContent = 'Enter a board thickness above zero and a raise of zero or more.';
    return;
  }

  // re-centre on what is left, so excluding hexagons doesn't leave the assembly off to one side
  gridHexes = centerKept(fitWall(W, H, lattice), (h) => !excluded.has(keyOf(h)), W, H);
  const hexes = gridHexes.filter((h) => !excluded.has(keyOf(h)));
  const removed = gridHexes.filter((h) => excluded.has(keyOf(h)));
  for (const key of [...selected]) if (!hexes.some((h) => keyOf(h) === key)) selected.delete(key);
  const selectedIds = new Set(hexes.filter((h) => selected.has(keyOf(h))).map((h) => h.id));

  const nodes = buildNodes(hexes, lattice);
  const edges = buildEdges(hexes, nodes, lattice);
  const s = summarize(hexes, nodes, lattice, edges);
  const outline = buildOutline(hexes, lattice);
  lastLayout = { W, H, hexes, nodes, edges, lat: lattice, board: { on: boardOn, t, raise }, outline };
  allNodes = gridHexes.length ? placeAllNodes(hexes, nodes, edges, lattice, gridHexes[0]) : [];
  const present = new Set(allNodes.map((n) => n.key));
  for (const key of [...nodePicks]) if (!present.has(key)) nodePicks.delete(key);
  // the touch sensors page picks nodes over their labels and the sensor wiring, which follows what is left out
  const sensing = page === SENSOR_PAGE;
  const picks = sensing ? { nodes: allNodes, selected: nodePicks, noSensor } : null;
  const labels = sensing ? allNodes : null;
  const sensors = sensing ? sensorPaths(buildSensors(hexes, edges, lattice, allNodes, noSensor), lattice) : null;
  // the board follows the outline, grown so the node bodies sit on it, and is cut from stock sheets
  const rimLoops = outline.map((loop) => offsetLoop(loop, lattice.rho));
  const sheetW = parseFloat(sheetWIn.value) * scale;
  const sheetH = parseFloat(sheetHIn.value) * scale;
  const { joint, error: jointError } = boardOn && jointOn && sheetW > 0 && sheetH > 0 ? readJoint(t, sheetW, sheetH) : {};
  lastPlan = boardOn && !jointError ? planSheets(rimLoops, sheetW, sheetH, joint) : null;
  $('joint-help').textContent = joint ? `The tails lean in ${formatLength(leanOf(joint))} over the ${formatLength(t)} board${joint.gap > 0 && joint.taper > 0 ? `; the gap lets each sheet sit ${formatLength(joint.gap / Math.tan((joint.taper * Math.PI) / 180))} deeper` : ''}.` : '';
  const sheets = page === SHEETS_PAGE && lastPlan ? { plan: lastPlan, loops: rimLoops } : null;
  svg.classList.toggle('labelling', !!labels);
  baseBox = renderWall(svg, { ...lastLayout, excluded: removed, selected: selectedIds, formatLength, picks, labels, sensors, sheets, hexDims: dimsOn && page === 1 });
  if (hoveredId && !hexes.some((h) => h.id === hoveredId)) hoveredId = null;
  if (hoveredId) svg.querySelector(`[data-hex="${hoveredId}"]`)?.classList.add('hovered');
  showHexCard(hoveredId);
  viewer?.update(lastLayout);
  viewer?.setWiring(null, null, sensors);
  focusChain(focusedChain, focusedHex);
  viewer?.setSelected(selectedIds);
  const key = `${W}x${H}`;
  // refit when the wall changes, or when the drawing grew or shrank while the view wasn't zoomed
  if (key !== zoomKey || zoom.scale === 1) {
    zoomKey = key;
    resetZoom();
  } else {
    applyViewBox();
  }
  renderPicks();

  for (const el of document.querySelectorAll('#layers [data-count]')) el.textContent = s.counts[el.dataset.count];
  $('total-nodes').textContent = s.counts.nodes;
  $('total-leds').textContent = s.counts.leds;
  $('tally-nodes').textContent = s.counts.nodes;
  $('tally-leds').textContent = s.counts.leds;
  const skipped = [...noSensor].filter((k) => present.has(k)).length;
  $('tally-sensors').textContent = s.counts.nodes - skipped;
  $('tally-nosensor').textContent = skipped;
  // the board follows the outline, grown so the node bodies sit on it
  const rim = rimLoops.flat();
  const span = (k) => Math.max(...rim.map((p) => p[k])) - Math.min(...rim.map((p) => p[k]));
  $('board-size').textContent = boardOn && rim.length ? `Board ${formatLength(span('x'))} × ${formatLength(span('z'))}` : '';
  renderDims(W, H, hexes);
  renderBom(s, hexes, rim, lastPlan);
  renderSheets(rim, sheetW, sheetH, jointError);
  if (page === PLAYBOOK_PAGE) showPlaybook(s, hexes, edges);

  if (gridHexes.length === 0) {
    note.textContent = `Wall too small. One hexagon needs at least ${formatLength(2 * lattice.hw)} × ${formatLength(2 * lattice.hh)}.`;
  } else if (s.hexagons === 0) {
    note.textContent = 'Every hexagon is excluded. Restore some to build the wall.';
  } else if (s.groups > 1) {
    note.textContent = `The fill splits into ${s.groups} separate groups. Restore or widen to link them.`;
  } else {
    note.textContent = '';
  }
}

function setUnit(next) {
  if (next === unit) return;
  const factor = UNITS[unit] / UNITS[next];
  const fine = new Set(JOINT_LENGTHS.map((k) => jointIns[k]));
  for (const input of [widthIn, heightIn, thicknessIn, raiseIn, sheetWIn, sheetHIn, ...fine]) {
    const v = parseFloat(input.value);
    // the dovetails are small, so they keep three more places: a 0.2 mm gap stays 0.2 mm
    if (v > 0) input.value = +(v * factor).toFixed(DECIMALS[next] + (fine.has(input) ? 3 : 0));
  }
  unit = next;
  for (const b of unitButtons) b.setAttribute('aria-pressed', String(b.dataset.unit === next));
  for (const el of document.querySelectorAll('[data-unit-label]')) el.textContent = next;
  update();
}

for (const b of unitButtons) b.addEventListener('click', () => setUnit(b.dataset.unit));

// one hovered hexagon drives both the mesh ripple and the overlay (its label fades)
let hoveredId = null;
function hover(id) {
  if (id === hoveredId) return;
  hoveredId = id;
  for (const el of svg.querySelectorAll('.hex.hovered')) el.classList.remove('hovered');
  if (id) svg.querySelector(`[data-hex="${id}"]`)?.classList.add('hovered');
  viewer?.setHover(id);
  showHexCard(id);
}

// the nodes and LEDs one hexagon brings: its own, those of its Edges, and the joining nodes it owns
function showHexCard(id) {
  const h = id && lastLayout?.hexes.find((x) => x.id === id);
  if (!h) {
    hexCard.hidden = true;
    return;
  }
  const { nodes, edges, lat } = lastLayout;
  const own = edges.filter((e) => e.hexId === id).length;
  const rows = [
    ['Nodes', lat.perHex.nodes + own * lat.perEdge.nodes + nodes.filter((n) => n.hexId === id).length],
    ['LEDs', lat.perHex.leds + own * lat.perEdge.leds],
  ];
  const title = document.createElement('p');
  title.className = 'hex-card-title';
  title.textContent = h.id;
  const dl = document.createElement('dl');
  for (const [label, value] of rows) {
    const row = document.createElement('div');
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = label;
    dd.textContent = value;
    row.append(dt, dd);
    dl.append(row);
  }
  hexCard.replaceChildren(title, dl);
  hexCard.hidden = false;
}

// placed hexagon whose outline contains a wall point, so channels and the gaps between them all count; a node and
// an Edge count as part of the hexagon they belong to
// the hexagon at a wall point; an Edge counts as its hexagon's only for clicks, so hovering one does nothing
function hexAt(p, { edges = true } = {}) {
  if (!p || !lastLayout) return null;
  const { R } = lattice;
  const node = lastLayout.nodes.find((n) => Math.hypot(p.x - n.x, p.z - n.z) <= lattice.rho);
  if (node) return node.hexId;
  // an Edge lies on its hexagon's outer side, half inside the outline, so it is tested before the hexagons
  for (const e of lastLayout.edges) {
    const vx = e.tipX - e.x;
    const vz = e.tipZ - e.z;
    const t = Math.max(0, Math.min(1, ((p.x - e.x) * vx + (p.z - e.z) * vz) / (vx * vx + vz * vz)));
    if (Math.hypot(p.x - (e.x + t * vx), p.z - (e.z + t * vz)) <= lattice.rho) return edges ? e.hexId : null;
  }
  const half = (R * Math.sqrt(3)) / 2;
  for (const h of lastLayout.hexes) {
    const dx = Math.abs(p.x - h.x);
    const dz = Math.abs(p.z - h.z);
    if (dx <= half && dz <= R - dx / Math.sqrt(3)) return h.id;
  }
  return null;
}

// the node whose body holds a wall point, on the touch sensors page
function nodeAt(p) {
  if (!p) return null;
  let best = null;
  for (const n of allNodes) {
    const d = Math.hypot(p.x - n.x, p.z - n.z);
    if (d <= lattice.rho * 1.6 && (!best || d < best.d)) best = { key: n.key, d };
  }
  return best?.key ?? null;
}

function togglePick(key) {
  if (nodePicks.has(key)) nodePicks.delete(key);
  else nodePicks.add(key);
  update();
}

// SVG overlay coordinates have y running down from the wall's top edge
const wallFromSvg = (e) => {
  const p = svgPoint(e);
  return { x: p.x, z: lastLayout.H - p.y };
};

function toggleSelect(id) {
  const h = gridHexes.find((g) => g.id === id);
  if (!h) return;
  const key = keyOf(h);
  if (selected.has(key)) selected.delete(key);
  else selected.add(key);
  update();
}

excludeBtn.addEventListener('click', () => {
  if (page === SENSOR_PAGE) {
    for (const key of nodePicks) noSensor.add(key);
    nodePicks.clear();
    update();
    return;
  }
  for (const key of selected) excluded.add(key);
  selected.clear();
  hover(null);
  update();
});
clearBtn.addEventListener('click', () => {
  nodePicks.clear();
  selected.clear();
  update();
});
restoreBtn.addEventListener('click', () => {
  if (page === SENSOR_PAGE) noSensor.clear();
  else excluded.clear();
  update();
});

function setView(next) {
  view = next;
  btn2d.setAttribute('aria-pressed', String(next === '2d'));
  btn3d.setAttribute('aria-pressed', String(next === '3d'));
  tip.hidden = true;
  if (!viewer) {
    svg.toggleAttribute('hidden', next !== '2d');
    return;
  }
  // the overlay leaves as the camera starts to fly and comes back once it has landed on the front view
  if (next === '3d') svg.toggleAttribute('hidden', true);
  hint.textContent = hintFor(next);
  hover(null);
  viewer.setMode(next).then(() => {
    if (view === '2d') svg.toggleAttribute('hidden', false);
  });
}

// a group's eye is open when all its kinds are on, half-shut when only some are
const groupLayers = (g) => [...document.querySelectorAll(`[data-group-of="${g}"] [data-layer]`)].map((b) => b.dataset.layer);

function applyLayers() {
  for (const b of layerButtons) b.setAttribute('aria-pressed', String(show[b.dataset.layer]));
  for (const b of groupButtons) {
    const on = groupLayers(b.dataset.group).map((l) => show[l]);
    b.setAttribute('aria-pressed', on.every(Boolean) ? 'true' : on.some(Boolean) ? 'mixed' : 'false');
  }
  for (const l of LAYERS) svg.classList.toggle(`hide-${l}`, !show[l]);
  viewer?.setShow(show);
  refreshTabStates();
}

for (const b of layerButtons) {
  b.addEventListener('click', () => {
    show[b.dataset.layer] = !show[b.dataset.layer];
    applyLayers();
  });
}
for (const b of groupButtons) {
  b.addEventListener('click', () => {
    const layers = groupLayers(b.dataset.group);
    const next = !layers.every((l) => show[l]);
    for (const l of layers) show[l] = next;
    applyLayers();
  });
}
$('show-all-btn').addEventListener('click', () => {
  for (const l of LAYERS) show[l] = true;
  applyLayers();
});
$('hide-all-btn').addEventListener('click', () => {
  for (const l of LAYERS) show[l] = false;
  applyLayers();
});

// --- page 1: the dimensions, listed and drawn, and the wall as PNGs from the front and isometric ------------------------------
// wall first, then the whole build of hexagons, then one hexagon: width across the flats, height corner to corner
function dimRows(W, H, hexes) {
  const rows = [['Wall', null], ['Width', formatLength(W)], ['Height', formatLength(H)]];
  if (lattice && hexes.length) {
    const be = buildExtent(hexes, lattice);
    rows.push(
      [`All hexagons (${hexes.length})`, null],
      ['Width', formatLength(be.maxX - be.minX)],
      ['Height', formatLength(be.maxZ - be.minZ)],
      ['One hexagon', null],
      ['Width', formatLength(lattice.pitch)],
      ['Height', formatLength(2 * lattice.R)],
    );
  }
  return rows;
}
function renderDims(W, H, hexes) {
  const list = $('dims-list');
  list.hidden = !dimsOn;
  list.replaceChildren(
    ...(dimsOn ? dimRows(W, H, hexes) : []).map(([label, value]) => {
      const p = document.createElement('p');
      p.className = `line${value == null ? ' head' : ''}`;
      const a = document.createElement('span');
      a.textContent = label;
      p.append(a);
      if (value != null) p.append(Object.assign(document.createElement('b'), { textContent: value }));
      return p;
    }),
  );
}
$('dims-toggle').addEventListener('change', (e) => {
  dimsOn = e.target.checked;
  update();
  refreshTabStates();
});

const VIEW_W = 1600;
const VIEW_H = 1200;
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const loadImage = (url) =>
  new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });

// one dimension from render.js's dimension(), inked onto a canvas
function paintDim(ctx, d, color) {
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineCap = 'round';
  const seg = ([p, q], w) => {
    ctx.lineWidth = w;
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(q.x, q.y);
    ctx.stroke();
  };
  for (const e of d.ext) seg(e, 1.2);
  seg(d.line, 1.8);
  for (const [a, b, c] of d.arrows) {
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.lineTo(c.x, c.y);
    ctx.closePath();
    ctx.fill();
  }
  const t = d.text;
  ctx.save();
  ctx.translate(t.x, t.y);
  ctx.rotate((t.angle * Math.PI) / 180);
  ctx.font = `${t.fs}px ${cssVar('--hand')}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.strokeStyle = cssVar('--page');
  ctx.lineWidth = 6;
  ctx.lineJoin = 'round';
  ctx.strokeText(t.label, 0, 0);
  ctx.fillText(t.label, 0, 0);
  ctx.restore();
}

// One view on paper: the render and, on the front, the wall's width and height on the placeholder for it and the
// hexagon's overall size, dimensioned as an engineering drawing does; a title strip along the foot.
async function viewCanvas(v, name) {
  const c = document.createElement('canvas');
  c.width = VIEW_W;
  c.height = VIEW_H;
  const ctx = c.getContext('2d');
  ctx.fillStyle = cssVar('--page') || '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(await loadImage(v.url), 0, 0);
  const ink = cssVar('--ink');
  const muted = cssVar('--muted');
  const accent = cssVar('--accent');
  if (v.name === 'Front') {
    const { min, max } = v.box;
    const { W, H, z } = v.wall;
    // the wall's corners on the image, and how far the build reaches past them
    const bl = v.toPx({ x: 0, y: 0, z });
    const tr = v.toPx({ x: W, y: H, z });
    const reach = [v.toPx({ x: min.x, y: min.y, z }), v.toPx({ x: max.x, y: max.y, z })];
    const left = Math.min(bl.x, ...reach.map((p) => p.x));
    const bottom = Math.max(bl.y, ...reach.map((p) => p.y));
    const style = { fs: 32, a: 24, gap: 8, ext: 16 };
    const hd = dimsOn ? hexDimensions(lastLayout.hexes, lattice, (zz) => lastLayout.H - zz, formatLength, Math.max(W, H)) : null;
    const map = (p) => v.toPx({ x: p.x, y: lastLayout.H - p.y, z: max.z });
    // the wall's height stands clear of the hexagon's, which sits just outside its top-left hexagon
    const clear = hd ? Math.max(0, left - map({ x: hd.bounds.minX, y: 0 }).x) : 0;
    // the whole build's width under the wall, inside the wall's own, and its height on the right
    const be = dimsOn ? buildExtent(lastLayout.hexes, lattice) : null;
    if (be) {
      const b0 = map({ x: be.minX, y: lastLayout.H - be.minZ });
      const b1 = map({ x: be.maxX, y: lastLayout.H - be.maxZ });
      const rightmost = Math.max(tr.x, v.toPx({ x: max.x, y: 0, z }).x);
      paintDim(ctx, dimension({ x: b0.x, y: b0.y }, { x: b1.x, y: b0.y }, bottom - b0.y + 60, formatLength(be.maxX - be.minX), style), ink);
      paintDim(ctx, dimension({ x: b1.x, y: b0.y }, { x: b1.x, y: b1.y }, rightmost - b1.x + 60, formatLength(be.maxZ - be.minZ), style), ink);
    }
    paintDim(ctx, dimension({ x: bl.x, y: bl.y }, { x: tr.x, y: bl.y }, bottom - bl.y + (be ? 140 : 60), formatLength(W), style), muted);
    paintDim(ctx, dimension({ x: bl.x, y: bl.y }, { x: bl.x, y: tr.y }, -(bl.x - left + clear + 60), formatLength(H), style), muted);
    // the hexagon dimensions come in wall metres, y down from the wall's top; the front view is the same picture
    // scaled, so its points map through the view and its sizes scale with it
    for (const d of hd?.dims ?? []) {
      paintDim(
        ctx,
        {
          ext: d.ext.map((e) => e.map(map)),
          line: d.line.map(map),
          arrows: d.arrows.map((h) => h.map(map)),
          text: { ...d.text, ...map(d.text), fs: Math.max(22, d.text.fs * v.scale) },
        },
        accent,
      );
    }
  }
  // title strip
  ctx.strokeStyle = ink;
  ctx.lineWidth = 2;
  ctx.strokeRect(14, 14, c.width - 28, c.height - 28);
  ctx.beginPath();
  ctx.moveTo(14, c.height - 74);
  ctx.lineTo(c.width - 14, c.height - 74);
  ctx.stroke();
  ctx.fillStyle = ink;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.font = `36px ${cssVar('--hand')}`;
  ctx.fillText(`${v.name} view`, 34, c.height - 44);
  ctx.textAlign = 'right';
  ctx.fillStyle = muted;
  ctx.font = `28px ${cssVar('--hand')}`;
  ctx.fillText(`${name} · wall ${formatLength(lastLayout.W)} × ${formatLength(lastLayout.H)}`, c.width - 34, c.height - 44);
  return c;
}

function download(canvas, filename) {
  return new Promise((resolve) =>
    canvas.toBlob((blob) => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      resolve();
    }, 'image/png'),
  );
}

// the front with its dimensions and the isometric, one file each, a moment apart so the browser takes both
$('png-btn').addEventListener('click', async () => {
  const views = viewer && lastLayout?.hexes.length ? viewer.views(VIEW_W, VIEW_H, { margin: 0.3 }) : null;
  if (!views) return;
  await document.fonts.ready;
  const name = active?.name || 'Hexagon wall';
  for (const v of views) {
    await download(await viewCanvas(v, name), `${name} - ${v.name.toLowerCase()}.png`);
    await new Promise((r) => setTimeout(r, 350));
  }
});

// AR Quick Look on iPhone and iPad: iOS finds the wall with its LiDAR and pins the build to it at actual size
// (scaling is off), you drag it along the wall and walk round it, and its shutter button saves photos to Photos
const arBtn = $('ar-btn');
const canAr = document.createElement('a').relList?.supports?.('ar') ?? false;
arBtn.hidden = $('ar-help').hidden = $('ar-real-row').hidden = !canAr;
arBtn.addEventListener('click', async () => {
  if (!viewer || !lastLayout?.hexes.length) return;
  const label = arBtn.textContent;
  arBtn.disabled = true;
  arBtn.textContent = 'Preparing…';
  try {
    const blob = await viewer.arModel({ realistic: $('ar-real').checked });
    if (!blob) return;
    const a = document.createElement('a');
    a.rel = 'ar';
    a.href = `${URL.createObjectURL(blob)}#allowsContentScaling=0`;
    // Quick Look only takes a link with an image in it
    a.appendChild(document.createElement('img'));
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href.split('#')[0]), 60000);
  } catch (err) {
    $('note').textContent = `Could not make the AR model (${err.message}).`;
  } finally {
    arBtn.textContent = label;
    arBtn.disabled = false;
  }
});

// the switch sits in the card's title row, so it must not also fold the card
function setBoard(on) {
  boardOn = on;
  boardToggle.setAttribute('aria-checked', String(boardOn));
  for (const input of [thicknessIn, raiseIn]) input.disabled = !boardOn;
  $('board-body').classList.toggle('off', !boardOn);
}
boardToggle.addEventListener('click', (e) => {
  e.preventDefault();
  setBoard(!boardOn);
  update();
});

// hovering a chain in the wiring key picks it out in every hexagon, on the drawing and the model; hovering a wire on
// the drawing picks out just that chain in just that hexagon
let focusedChain = null;
let focusedHex = null;
// a chain, a hexagon, or one chain in one hexagon; the rest of the wiring fades back
function focusChain(id, hexId = null) {
  focusedChain = id;
  focusedHex = hexId;
  const group = svg.querySelector('.wiring');
  group?.classList.toggle('focus', !!(id || hexId));
  for (const el of svg.querySelectorAll('.wiring .lit')) el.classList.remove('lit');
  const sel = `${id ? `[data-chain="${id}"]` : '[data-chain]'}${hexId ? `[data-hex="${hexId}"]` : ''}`;
  if (id || hexId) for (const el of svg.querySelectorAll(`.wiring ${sel}`)) el.classList.add('lit');
  viewer?.focusWiring(hexId ? null : id);
}
// on a wire: that chain in that hexagon; elsewhere inside a hexagon: all of that hexagon's wiring
function focusWire(target, point) {
  const wire = target?.closest?.('.wiring [data-chain]');
  const chain = wire?.dataset.chain ?? null;
  const hexId = wire?.dataset.hex ?? hexAt(point, { edges: false });
  if (chain !== focusedChain || hexId !== focusedHex) focusChain(chain, hexId);
}
// moving from one row to the next swaps the chain straight over; only leaving the key clears it
for (const key of [$('touch-key')]) {
  for (const row of key.querySelectorAll('[data-chain]')) {
    row.addEventListener('pointerenter', () => row.dataset.chain !== focusedChain && focusChain(row.dataset.chain));
  }
  key.addEventListener('pointerleave', () => focusChain(null));
}

// --- pages: configure the wall, choose its touch sensors, the parts list; then the assembly guide -------------

const app = document.querySelector('.app');
const backBtn = $('back-btn');
const nextBtn = $('next-btn');
const editBtn = $('edit-btn');
const hintFor = (v) => (page === SENSOR_PAGE ? HINTS.sensors : page === SHEETS_PAGE ? HINTS.sheets : page === PARTS_PAGE ? HINTS.parts : page === PLAYBOOK_PAGE ? '' : HINTS[v]);

// the guide's own page, by id; Back and Next step through it, and Back from its first page returns to the parts list
let guidePage = GUIDE_PAGES[0].id;
const guideIndex = () => GUIDE_PAGES.findIndex((p) => p.id === guidePage);

function renderFooter() {
  if (page === PLAYBOOK_PAGE) {
    const i = guideIndex();
    $('page-count').textContent = `Assembly guide · ${i + 1} of ${GUIDE_PAGES.length} · ${GUIDE_PAGES[i].title}`;
    // a shared guide has nothing before it
    backBtn.hidden = i === 0 && !!sharedId;
    nextBtn.hidden = i === GUIDE_PAGES.length - 1;
    nextBtn.textContent = 'Next';
    // back to the configurator from any page of the guide; on the last it stands where Next was
    editBtn.hidden = !!sharedId;
    editBtn.classList.toggle('primary', nextBtn.hidden);
    return;
  }
  editBtn.hidden = true;
  $('page-count').textContent = `Page ${page} of ${PAGES.length} · ${PAGES[page - 1]}`;
  backBtn.hidden = page === 1;
  nextBtn.hidden = false;
  nextBtn.textContent = page === PAGES.length ? 'Finish' : 'Next';
}

function setPage(next) {
  page = next;
  app.dataset.page = String(page);
  renderFooter();
  // each page picks its own things
  selected.clear();
  nodePicks.clear();
  hover(null);
  focusChain(null);
  // until the meshes are in, the hint says they are loading
  if (viewer) hint.textContent = hintFor(view);
  // the touch sensors page pales the LED channels
  viewer?.setTheme();
  // the sheets are drawn on the flat drawing
  if (page === SHEETS_PAGE && view === '3d') setView('2d');
  if (lattice) update();
  if (page === PLAYBOOK_PAGE) setGuidePage(guidePage);
}

function setGuidePage(id, dir = 0) {
  guidePage = id;
  showGuidePage(playbookRoot, id, dir);
  for (const b of tocList.querySelectorAll('[data-gpage]')) {
    if (b.dataset.gpage === id) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  renderFooter();
}

backBtn.addEventListener('click', () => {
  if (page !== PLAYBOOK_PAGE) return setPage(page - 1);
  const i = guideIndex();
  if (i > 0) setGuidePage(GUIDE_PAGES[i - 1].id, -1);
  else if (!sharedId) setPage(PARTS_PAGE);
});
nextBtn.addEventListener('click', () => {
  if (page !== PLAYBOOK_PAGE) {
    if (page === PAGES.length) guidePage = GUIDE_PAGES[0].id;
    return setPage(page + 1);
  }
  const i = guideIndex();
  if (i < GUIDE_PAGES.length - 1) setGuidePage(GUIDE_PAGES[i + 1].id, 1);
});

// the guide's table of contents, in the side panel
const tocList = $('toc');
tocList.replaceChildren(
  ...GUIDE_PAGES.map((p, i) => {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.gpage = p.id;
    const n = document.createElement('span');
    n.className = 'toc-num';
    n.textContent = i + 1;
    b.append(n, p.title);
    b.addEventListener('click', () => {
      const d = Math.sign(i - guideIndex());
      setGuidePage(p.id, d);
    });
    li.append(b);
    return li;
  }),
);
$('edit-design').addEventListener('click', () => setPage(1));
editBtn.addEventListener('click', () => setPage(1));

// --- the assembly guide: page 4, or the only page of a shared link ----------------------------------------

// A guide's edits to its parts list (changed values, descriptions, links and added rows) are kept in this browser
// until it is shared; a share stores them with the design on the server, under a new id each time.
const PLAYBOOK_KEY = 'hexwall-playbook:';
const playbookRoot = $('playbook');
let sharedId = null;
let sharedEdits = null;
// the guide's 3D figures, each loaded with three.js the first time its page is drawn
const figures = {};

const playbookKey = () => PLAYBOOK_KEY + (sharedId ? `share:${sharedId}` : `design:${active?.saveId ?? active?.name ?? ''}`);
function loadEdits() {
  let e = null;
  try {
    e = JSON.parse(localStorage.getItem(playbookKey()) ?? 'null');
  } catch {
    e = null;
  }
  e ??= sharedEdits ? structuredClone(sharedEdits) : null;
  return { overrides: e?.overrides ?? {}, custom: Array.isArray(e?.custom) ? e.custom : [] };
}
function storeEdits(edits) {
  try {
    localStorage.setItem(playbookKey(), JSON.stringify(edits));
  } catch {
    // kept for this visit only
  }
}

const FIGURES = {
  node: (m) => m.createNodeView(geometry.nodeVisuals),
  circuits: (m) => m.createCircuitView(['circuits/CentralNode.glb', 'circuits/GeneralNode.glb']),
  channel: (m) => m.createChannelView(geometry.hexVisuals.find((v) => v.part === 'led_channel')),
};
function mount3d(el, kind) {
  const f = (figures[kind] ??= { view: null, loading: null });
  if (f.view) return f.view.mount(el);
  f.loading ??= import('./partview.js').then((m) => FIGURES[kind](m));
  f.loading
    .then((v) => {
      f.view = v;
      // the guide may have been redrawn while it loaded; the newest box gets it
      const box = playbookRoot.querySelector(`.pb-3d[data-3d="${kind}"]`);
      if (box) v.mount(box);
    })
    .catch((err) => (el.textContent = `Could not load the 3D model (${err.message}).`));
}

// A share stores the design and the guide's edits on the server under a new id. Sharing the same thing twice gives
// back the same link, so downloading the book again does not mint another.
let lastShare = null;
async function shareGuide() {
  const edits = loadEdits();
  const body = JSON.stringify({ name: active?.name ?? 'Hexagon wall', snapshot: snapshot(), playbook: edits });
  if (lastShare?.body === body) return lastShare.url;
  const res = await fetch('api/share', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  if (!res.ok) throw new Error(res.status === 404 || res.status === 405 ? 'this server cannot store shares' : `the server said ${res.status}`);
  const { id } = await res.json();
  // the new link starts from what was shared, so its own edits are kept apart from this guide's
  try {
    localStorage.setItem(`${PLAYBOOK_KEY}share:${id}`, JSON.stringify(edits));
  } catch {}
  const url = new URL(`?s=${id}`, new URL('.', location.href)).href;
  lastShare = { body, url };
  return url;
}

// a shared guide's own link is the one it was opened by
const guideLink = () => (sharedId ? Promise.resolve(new URL(`?s=${sharedId}`, new URL('.', location.href)).href) : shareGuide());

const shareOut = $('share-out');
$('share-btn').addEventListener('click', async () => {
  shareOut.hidden = false;
  shareOut.replaceChildren(Object.assign(document.createElement('span'), { textContent: 'Saving…' }));
  try {
    const url = await guideLink();
    const input = Object.assign(document.createElement('input'), { className: 'url', value: url, readOnly: true });
    input.setAttribute('aria-label', 'Share link');
    input.addEventListener('focus', () => input.select());
    const copy = Object.assign(document.createElement('button'), { type: 'button', className: 'btn', textContent: 'Copy' });
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(url);
        copy.textContent = 'Copied';
      } catch {
        input.select();
      }
    });
    const note = Object.assign(document.createElement('span'), { textContent: 'Anyone with this link can open and edit this guide:' });
    shareOut.replaceChildren(note, input, copy);
  } catch (err) {
    shareOut.replaceChildren(Object.assign(document.createElement('span'), { className: 'err', textContent: `Could not share: ${err.message}` }));
  }
});

// The whole book as a PDF, by the browser's print to PDF: every sheet on its own pages, the 3D figures as stills,
// every node's switches spelt out, and the guide's share link at the head of the first page.
$('pdf-btn').addEventListener('click', async () => {
  const btn = $('pdf-btn');
  btn.disabled = true;
  let link = '';
  try {
    link = await guideLink();
  } catch {
    // printed without a link when the server cannot store shares
  }
  btn.disabled = false;
  const head = playbookRoot.querySelector('.print-head');
  if (head) {
    head.replaceChildren();
    const title = Object.assign(document.createElement('b'), { textContent: `${active?.name ?? 'Hexagon wall'} · assembly guide` });
    const when = Object.assign(document.createElement('span'), { textContent: new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) });
    head.append(title, when);
    if (link) {
      const a = Object.assign(document.createElement('a'), { href: link, textContent: link });
      const p = Object.assign(document.createElement('span'), { className: 'link', textContent: 'Open it online, with every drawing to explore: ' });
      p.append(a);
      head.append(p);
    }
  }
  // every sheet laid out, so the figures have a size to be photographed at
  document.body.classList.add('print-book');
  const stills = [];
  for (const box of playbookRoot.querySelectorAll('.pb-3d')) {
    const url = figures[box.dataset['3d']]?.view && box.querySelector('canvas') ? figures[box.dataset['3d']].view.still() : null;
    if (!url) continue;
    const img = Object.assign(document.createElement('img'), { className: 'print-still', src: url, alt: '' });
    box.append(img);
    stills.push(img);
  }
  // a figure whose canvas sits in another box (not drawn yet) is left out of print rather than shown empty
  const open = [...playbookRoot.querySelectorAll('details:not([open])')];
  for (const d of open) d.open = true;
  await Promise.all(stills.map((img) => img.decode().catch(() => {})));
  const title = document.title;
  document.title = `${active?.name ?? 'Hexagon wall'} assembly guide`;
  window.print();
  document.title = title;
  document.body.classList.remove('print-book');
  for (const img of stills) img.remove();
  for (const d of open) d.open = false;
});

function showPlaybook(s, hexes, edges) {
  const topology = buildWiring(hexes, edges, lattice, allNodes);
  const present = new Set(allNodes.map((n) => n.key));
  renderPlaybook(playbookRoot, {
    name: active?.name ?? 'Hexagon wall',
    shared: !!sharedId,
    layout: lastLayout,
    allNodes,
    topology,
    arrows: channelArrows(topology, lattice),
    jumps: channelJumps(topology, lattice),
    wiring: strandPaths(topology, lattice),
    sensors: sensorPaths(buildSensors(hexes, edges, lattice, allNodes, noSensor), lattice),
    switches: switchSettings(topology),
    sensorsLeftOut: [...noSensor].filter((k) => present.has(k)).length,
    // the order the backboard's sheets go together, when there is more than one and they are dovetailed
    sheetOrder: lastPlan?.joint && lastPlan.count > 1 ? lastPlan.order : null,
    counts: s.counts,
    bom: lastBom,
    edits: loadEdits(),
    onEdits: storeEdits,
    exportExcel: (bom) => downloadBom(bom),
    mount3d,
    go: (id) => setGuidePage(id, Math.sign(GUIDE_PAGES.findIndex((p) => p.id === id) - guideIndex())),
    // the drawings are stills of the same meshes the other pages show, once they have loaded
    snapshot: viewer ? (box, width, opts) => viewer.snapshot(box, width, opts) : null,
    rupees,
    formatLength,
    constants: lastBom.constants,
  });
  // the guide is drawn anew; the page being read stays open
  showGuidePage(playbookRoot, guidePage);
}

// --- tabs: each one an open design, like browser tabs; saves keep them in this browser -------

const saveDialog = $('save-dialog');
const saveName = $('save-name');
const saveError = $('save-error');
const tabList = $('tab-list');
const tabPlus = $('tab-plus');
const tabMenu = $('tab-menu');
let statusTimer = 0;

// a toast at the foot of the page, gone after a few seconds
function status(text) {
  const toast = $('toast');
  toast.textContent = text;
  toast.hidden = false;
  // restart the pop-in when a second save lands while the first toast still shows
  toast.classList.remove('show');
  void toast.offsetWidth;
  toast.classList.add('show');
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => (toast.hidden = true), 3000);
}

const snapshot = () => ({
  unit,
  width: widthIn.value,
  height: heightIn.value,
  thickness: thicknessIn.value,
  raise: raiseIn.value,
  sheetW: sheetWIn.value,
  sheetH: sheetHIn.value,
  joint: jointOn,
  joints: Object.fromEntries(Object.entries(jointIns).map(([k, input]) => [k, input.value])),
  board: boardOn,
  dims: dimsOn,
  excluded: [...excluded],
  noSensor: [...noSensor],
  show: { ...show },
});

function restore(c) {
  if (UNITS[c.unit]) {
    unit = c.unit;
    for (const b of unitButtons) b.setAttribute('aria-pressed', String(b.dataset.unit === unit));
    for (const el of document.querySelectorAll('[data-unit-label]')) el.textContent = unit;
  }
  widthIn.value = c.width ?? widthIn.value;
  heightIn.value = c.height ?? heightIn.value;
  thicknessIn.value = c.thickness ?? thicknessIn.value;
  raiseIn.value = c.raise ?? raiseIn.value;
  // a design saved before sheets were planned gets 4 × 5 ft
  sheetWIn.value = c.sheetW ?? inUnit(4 * FT);
  sheetHIn.value = c.sheetH ?? inUnit(5 * FT);
  setBoard(c.board !== false);
  // a design saved before the sheets had dovetails gets them, at the usual sizes
  for (const [k, input] of Object.entries(jointIns)) input.value = c.joints?.[k] ?? (JOINT_LENGTHS.includes(k) ? inUnit(JOINT_DEFAULTS[k]) : String(JOINT_DEFAULTS[k]));
  setJoint(c.joint !== false);
  dimsOn = c.dims !== false;
  $('dims-toggle').checked = dimsOn;
  for (const [set, list] of [[excluded, c.excluded], [noSensor, c.noSensor]]) {
    set.clear();
    for (const k of list ?? []) set.add(k);
  }
  selected.clear();
  nodePicks.clear();
  for (const l of LAYERS) show[l] = c.show?.[l] !== false;
  applyLayers();
  if (lattice) update();
}

// A tab holds its design while another is on screen. saveId links it to a save; savedName and savedConfig are
// that save as stored, so the tab can tell saved (green tick) from changed since (grey clock). A tab never saved
// shows a red dot.
const tabs = [];
let active = null;
let tabSeq = 0;
let fresh = ''; // a new design as the page first loads, to tell an untouched tab from an edited one
const tabEls = new Map();

const configOf = (t) => JSON.stringify(t === active ? snapshot() : t.config);

function tabState(t) {
  if (!t.saveId) return 'unsaved';
  return configOf(t) === t.savedConfig && t.name === t.savedName ? 'saved' : 'pending';
}

// worth a warning before the tab goes: edited since its last save, or since it opened if never saved
const hasChanges = (t) => (t.saveId ? tabState(t) === 'pending' : configOf(t) !== fresh);

// new tabs are Untitled, Untitled 2, Untitled 3… taking the lowest number not open
function untitled() {
  const names = new Set(tabs.map((t) => t.name));
  let n = 1;
  while (names.has(n === 1 ? 'Untitled' : `Untitled ${n}`)) n++;
  return n === 1 ? 'Untitled' : `Untitled ${n}`;
}

const STATES = {
  saved: ['Saved', '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.2 6.4 4.9 9 9.8 3.2"/></svg>'],
  pending: ['Changes not saved yet', '<svg viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4.6"/><path d="M6 3.5V6l1.7 1.2"/></svg>'],
  unsaved: ['Not saved', ''],
};

function refreshTabStates() {
  for (const t of tabs) {
    const el = tabEls.get(t.id)?.querySelector('.tab-state');
    const state = tabState(t);
    if (!el || el.dataset.state === state) continue;
    el.dataset.state = state;
    const label = state === 'saved' ? STATES[state][0] : `${STATES[state][0]} · click or press ${SAVE_KEYS} to save`;
    el.title = label;
    el.setAttribute('aria-label', label);
    el.innerHTML = STATES[state][1];
  }
}

// tabs are kept and updated in place rather than redrawn, so a double-click lands on the same element twice
function renderTabs() {
  for (const [id, el] of tabEls) {
    if (!tabs.some((t) => t.id === id)) {
      el.remove();
      tabEls.delete(id);
    }
  }
  for (const t of tabs) {
    let el = tabEls.get(t.id);
    if (!el) {
      el = tabElement(t);
      tabEls.set(t.id, el);
    }
    const on = t === active;
    el.setAttribute('aria-selected', String(on));
    el.tabIndex = on ? 0 : -1;
    const name = el.querySelector('.tab-name');
    if (name) name.textContent = t.name;
    el.title = t.name;
    el.querySelector('.tab-close').setAttribute('aria-label', `Close ${t.name}`);
    tabList.append(el);
  }
  tabList.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  refreshTabStates();
}

function tabElement(t) {
  const el = document.createElement('div');
  el.className = 'tab';
  el.setAttribute('role', 'tab');
  const name = document.createElement('span');
  name.className = 'tab-name';
  // the mark after the name doubles as the tab's save button
  const state = document.createElement('button');
  state.type = 'button';
  state.className = 'tab-state';
  state.tabIndex = -1;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'tab-close';
  close.tabIndex = -1;
  close.textContent = '×';
  el.append(name, state, close);
  el.addEventListener('click', () => activate(t));
  el.addEventListener('dblclick', (e) => {
    if (!e.target.closest('.tab-close')) rename(t);
  });
  // a middle click closes, as in a browser
  el.addEventListener('auxclick', (e) => e.button === 1 && closeTab(t));
  el.addEventListener('keydown', (e) => {
    if (e.target !== el) return;
    if (e.key === 'F2' || e.key === 'Enter') {
      e.preventDefault();
      rename(t);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const next = tabs[(tabs.indexOf(t) + (e.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length];
      activate(next);
      tabEls.get(next.id)?.focus();
    } else if (e.key === 'Delete') {
      closeTab(t);
    }
  });
  close.addEventListener('click', (e) => {
    e.stopPropagation();
    closeTab(t);
  });
  state.addEventListener('click', (e) => {
    e.stopPropagation();
    activate(t);
    save();
  });
  return el;
}

function activate(t) {
  if (t === active) return;
  if (active) {
    active.config = snapshot();
    active.page = page;
  }
  active = t;
  restore(t.config);
  setPage(t.page);
  renderTabs();
}

function openTab({ name = untitled(), config = JSON.parse(fresh), save = null } = {}) {
  const t = { id: ++tabSeq, name, config, page: 1, saveId: save?.id ?? null, savedName: save?.name ?? null, savedConfig: null };
  tabs.push(t);
  activate(t);
  // read back what the inputs hold, so a just-opened save compares as unchanged
  if (save) t.savedConfig = configOf(t);
  refreshTabStates();
  return t;
}

function closeTab(t) {
  if (hasChanges(t) && !confirm(`Close “${t.name}” without saving? Its changes will be lost.`)) return;
  const i = tabs.indexOf(t);
  tabs.splice(i, 1);
  if (t === active) {
    active = null;
    if (tabs.length) activate(tabs[Math.min(i, tabs.length - 1)]);
    else openTab();
  }
  renderTabs();
}

// the name is edited in place; Enter or clicking away keeps it, Escape or an empty name puts the old one back
function rename(t) {
  activate(t);
  const el = tabEls.get(t.id);
  const name = el?.querySelector('.tab-name');
  if (!name) return;
  const input = document.createElement('input');
  input.className = 'tab-rename';
  input.value = t.name;
  input.maxLength = 60;
  input.setAttribute('aria-label', 'Tab name');
  input.size = Math.max(4, t.name.length);
  name.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (keep) => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    if (keep && v) t.name = v;
    input.replaceWith(name);
    renderTabs();
    el.focus();
  };
  input.addEventListener('input', () => (input.size = Math.max(4, input.value.length)));
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    else if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
  for (const type of ['click', 'dblclick', 'auxclick']) input.addEventListener(type, (e) => e.stopPropagation());
}

// stores the tab on screen under a name; returns why it could not, or '' once saved
function saveAs(name, t = active, how = 'Saved') {
  const saves = loadSaves();
  if (saves.some((x) => x.name === name && x.id !== t.saveId)) return `There's already a save called “${name}”. Pick another name.`;
  const id = t.saveId ?? `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const config = t === active ? snapshot() : t.config;
  if (!storeSaves([{ id, name, savedAt: Date.now(), config }, ...saves.filter((x) => x.id !== id)])) {
    return 'This browser would not store it (private window or storage blocked).';
  }
  Object.assign(t, { name, saveId: id, savedName: name, savedConfig: JSON.stringify(config) });
  renderTabs();
  status(`${how} “${name}”`);
  return '';
}

function askName(error = '') {
  saveName.value = active.name;
  saveError.textContent = error;
  saveDialog.showModal();
  saveName.select();
}

// a tab saved before saves straight away under its tab name; a first save asks for the name to keep
function save() {
  if (saveDialog.open) return;
  if (!active.saveId) return askName();
  const error = saveAs(active.name);
  if (error) askName(error);
}

// every few minutes, tabs saved before have their changes written to the same save; a tab never saved waits for
// its first save to be given a name
setInterval(() => {
  for (const t of tabs) if (t.saveId && tabState(t) === 'pending') saveAs(t.name, t, 'Autosaved');
}, AUTOSAVE_MS);
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    save();
  }
});

$('save-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = saveName.value.trim();
  if (!name) {
    saveError.textContent = 'Give the design a name to save it.';
    saveName.focus();
    return;
  }
  const error = saveAs(name);
  if (error) {
    saveError.textContent = error;
    saveName.focus();
  } else {
    saveDialog.close();
  }
});

for (const b of saveDialog.querySelectorAll('[data-close]')) b.addEventListener('click', () => saveDialog.close());
// a click on the backdrop lands on the dialog itself
saveDialog.addEventListener('click', (e) => e.target === saveDialog && saveDialog.close());

// the + menu: a fresh tab, or any saved design (switching to it if it is already open)
function renderMenu() {
  $('saves-list').replaceChildren(
    ...loadSaves().map((s) => {
      const li = document.createElement('li');
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'menu-item';
      open.setAttribute('role', 'menuitem');
      const name = document.createElement('b');
      name.textContent = s.name;
      const meta = document.createElement('small');
      const c = s.config;
      meta.textContent = `${c.width} × ${c.height} ${c.unit} · ${new Date(s.savedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`;
      open.append(name, meta);
      open.addEventListener('click', () => {
        closeMenu();
        const already = tabs.find((t) => t.saveId === s.id);
        if (already) activate(already);
        else openTab({ name: s.name, config: s.config, save: s });
        status(`Opened “${s.name}”`);
      });
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'menu-del';
      del.textContent = '×';
      del.title = 'Delete this save';
      del.setAttribute('aria-label', `Delete ${s.name}`);
      del.addEventListener('click', () => {
        if (!confirm(`Delete the save “${s.name}”? This can't be undone.`)) return;
        storeSaves(loadSaves().filter((x) => x.id !== s.id));
        // an open tab of it stays, now unsaved
        for (const t of tabs) if (t.saveId === s.id) Object.assign(t, { saveId: null, savedName: null, savedConfig: null });
        refreshTabStates();
        renderMenu();
      });
      li.append(open, del);
      return li;
    }),
  );
}

function closeMenu() {
  tabMenu.hidden = true;
  tabPlus.setAttribute('aria-expanded', 'false');
}

tabPlus.addEventListener('click', () => {
  if (!tabMenu.hidden) return closeMenu();
  renderMenu();
  tabMenu.hidden = false;
  tabPlus.setAttribute('aria-expanded', 'true');
  $('menu-new').focus();
});
$('menu-new').addEventListener('click', () => {
  closeMenu();
  openTab();
});
document.addEventListener('pointerdown', (e) => {
  if (!tabMenu.hidden && !e.target.closest('.tab-add')) closeMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !tabMenu.hidden) {
    closeMenu();
    tabPlus.focus();
  }
});
window.addEventListener('beforeunload', (e) => {
  // a shared guide keeps its edits in this browser by itself
  if (!sharedId && tabs.some(hasChanges)) e.preventDefault();
});

fresh = JSON.stringify(snapshot());
openTab();

btn2d.addEventListener('click', () => setView('2d'));
btn3d.addEventListener('click', () => setView('3d'));

// --- 2D: tooltips, hover, click, zoom and pan --------------------------------

function svgPoint(e) {
  const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse());
  return { x: p.x, y: p.y };
}

svg.addEventListener(
  'wheel',
  (e) => {
    if (!baseBox) return;
    e.preventDefault();
    const p = svgPoint(e);
    const next = Math.min(MAX_ZOOM, Math.max(1, zoom.scale * Math.exp(-e.deltaY * 0.0015)));
    const k = zoom.scale / next;
    zoom = { scale: next, cx: p.x + (zoom.cx - p.x) * k, cy: p.y + (zoom.cy - p.y) * k };
    applyViewBox();
  },
  { passive: false },
);

let drag = null;
svg.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !baseBox) return;
  drag = { x: e.clientX, y: e.clientY, cx: zoom.cx, cy: zoom.cy, unitsPerPx: 1 / svg.getScreenCTM().a, moved: false, target: e.target, point: wallFromSvg(e) };
  try {
    svg.setPointerCapture(e.pointerId);
  } catch {
    // capture is only a convenience for dragging past the edge
  }
});
svg.addEventListener('pointerup', () => {
  const was = drag;
  drag = null;
  svg.classList.remove('panning');
  if (!was || was.moved) return;
  // pointer capture retargets events to the svg, so use the element pressed on
  if (page !== 1) {
    const key = page === SENSOR_PAGE && nodeAt(was.point);
    if (key) togglePick(key);
    return;
  }
  const ghost = was.target.closest('[data-ghost]');
  const id = hexAt(was.point);
  if (id) {
    toggleSelect(id);
  } else if (ghost) {
    const h = gridHexes.find((g) => g.id === ghost.dataset.ghost);
    if (h) excluded.delete(keyOf(h));
    update();
  }
});
svg.addEventListener('dblclick', () => baseBox && resetZoom());

svg.addEventListener('pointermove', (e) => {
  if (drag) {
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) > CLICK_SLOP) {
      drag.moved = true;
      svg.classList.add('panning');
      hover(null);
    }
    if (drag.moved) {
      zoom = { ...zoom, cx: drag.cx - dx * drag.unitsPerPx, cy: drag.cy - dy * drag.unitsPerPx };
      applyViewBox();
      tip.hidden = true;
    }
    return;
  }
  hover(page !== 1 ? null : hexAt(wallFromSvg(e), { edges: false }));
  if (page === SENSOR_PAGE) focusWire(e.target, wallFromSvg(e));
  const target = e.target.closest('[data-tip]');
  if (!target) {
    tip.hidden = true;
    return;
  }
  tip.textContent = target.dataset.tip;
  tip.hidden = false;
  const x = Math.min(e.clientX + 14, window.innerWidth - tip.offsetWidth - 8);
  const y = Math.min(e.clientY + 14, window.innerHeight - tip.offsetHeight - 8);
  tip.style.transform = `translate(${x}px, ${y}px)`;
});
svg.addEventListener('pointerleave', () => {
  tip.hidden = true;
  hover(null);
  if (focusedHex) focusChain(null);
});

// --- 3D: hover and click by raycasting the hexagon meshes ---------------------

function wire3d(canvas) {
  let press = null;
  canvas.addEventListener('pointerdown', (e) => {
    press = { x: e.clientX, y: e.clientY, button: e.button };
  });
  canvas.addEventListener('pointermove', (e) => {
    if (view !== '3d' || e.buttons) return;
    hover(page !== 1 ? null : hexAt(viewer.wallPoint(e.clientX, e.clientY), { edges: false }));
  });
  canvas.addEventListener('pointerup', (e) => {
    const p = press;
    press = null;
    if (view !== '3d' || !p || p.button !== 0) return;
    if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > CLICK_SLOP) return;
    const point = viewer.wallPoint(e.clientX, e.clientY);
    if (page !== 1) {
      const key = page === SENSOR_PAGE && nodeAt(point);
      if (key) togglePick(key);
      return;
    }
    const id = hexAt(point);
    if (id) toggleSelect(id);
  });
  canvas.addEventListener('pointerleave', () => hover(null));
}

// --- startup ---------------------------------------------------------------

async function startViewer() {
  try {
    const { createViewer } = await import('./viewer.js');
    viewer = await createViewer(viewport, geometry);
  } catch (err) {
    // without meshes the overlay draws plain outlines instead
    svg.classList.add('flat');
    hint.textContent = `Could not render the STL meshes (${err.message}). Showing outlines.`;
    return;
  }
  svg.classList.remove('flat');
  btn3d.disabled = false;
  $('png-btn').disabled = false;
  arBtn.disabled = false;
  wire3d(viewer.canvas);
  viewer.setShow(show);
  if (lastLayout) update();
  setView(location.hash === '#3d' ? '3d' : view);
}

initSections();
initTheme(() => {
  viewer?.setTheme();
  for (const f of Object.values(figures)) f.view?.setTheme();
  // the guide's drawings are stills, so they are taken again in the new colours
  if (page === PLAYBOOK_PAGE && lattice) update();
});

// the parts list the server read from parts.xlsx; if the sheet has mistakes, the server names each cell
async function loadParts(root) {
  const res = await fetch(`${root}/api/parts`, { cache: 'no-store' });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`parts.xlsx needs fixing, then ./hexwall.sh restart:\n${body.error ?? `the server said ${res.status}`}`), { parts: true });
  return body;
}

async function start() {
  if (location.protocol === 'file:') {
    $('note').textContent = 'Open this through the server: run ./hexwall.sh start, then visit http://localhost:8080';
    return;
  }
  try {
    const root = new URL('..', location.href).href.replace(/\/$/, '');
    [geometry, partsDef] = await Promise.all([loadGeometry(root), loadParts(root)]);
    lattice = deriveLattice(geometry.hexFrames, geometry.nodeFrames, geometry.nodeBodyRadius);
    lattice.edge = deriveEdge(geometry.edgeFrames, geometry.edgeVisuals, lattice);
    lattice.perHex = partsOf(geometry.hexVisuals);
    lattice.perEdge = partsOf(geometry.edgeVisuals);
    // each plate stack in the hexagon model is a built-in node; the one at the centre is the MCU node
    lattice.hexNodes = geometry.hexVisuals
      .filter((v) => v.part === 'middle_plate')
      .map((v) => {
        const dx = v.xyz[0] - lattice.hexCenter.x;
        const dz = v.xyz[2] - lattice.hexCenter.z;
        return { dx, dz, mcu: Math.hypot(dx, dz) < 0.05 };
      });
    labelHexNodes(lattice.hexNodes);
    // which way each built-in plate stack's node-1 points, for the build guide's arrows
    const nodePlate = geometry.nodeVisuals.find((v) => v.part === 'middle_plate');
    const plates = geometry.hexVisuals.filter((v) => v.part === 'middle_plate');
    if (nodePlate) {
      plates.forEach((v, i) => (lattice.hexNodes[i].facing = plateFacing(v.rpy, nodePlate.rpy, lattice)));
      const edgePlate = geometry.edgeVisuals.find((v) => v.part === 'middle_plate');
      if (edgePlate) lattice.edge.plateFacing = plateFacing(edgePlate.rpy, nodePlate.rpy, lattice);
    }
  } catch (err) {
    $('note').textContent = err.parts ? err.message : `Could not read the URDF files: ${err.message}`;
    return;
  }
  widthIn.addEventListener('input', update);
  heightIn.addEventListener('input', update);
  thicknessIn.addEventListener('input', update);
  sheetWIn.addEventListener('input', update);
  sheetHIn.addEventListener('input', update);
  for (const input of Object.values(jointIns)) input.addEventListener('input', update);
  raiseIn.addEventListener('input', update);
  svg.classList.add('flat');
  const share = new URLSearchParams(location.search).get('s');
  if (share) await openShared(share);
  update();
  startViewer();
}

// a shared link opens straight on its build guide, and only that
async function openShared(id) {
  try {
    const res = await fetch(`api/share/${encodeURIComponent(id)}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(res.status === 404 ? 'no guide has that link' : `the server said ${res.status}`);
    const doc = await res.json();
    sharedId = doc.id;
    sharedEdits = doc.playbook ?? null;
    active.name = doc.name || 'Shared guide';
    app.dataset.shared = '';
    document.title = `${active.name} · build guide`;
    restore(doc.snapshot);
    setPage(PLAYBOOK_PAGE);
    renderTabs();
  } catch (err) {
    status(`Could not open the shared guide: ${err.message}`);
  }
}

start();
