import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CSS2DRenderer, CSS2DObject } from "three/addons/renderers/CSS2DRenderer.js";
// GLTFLoader available for per-rig swap-ins when .glb assets are vendored.
// import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

// ---------------------------------------------------------------------------
// Wire URL — query param ?ws= wins so Playwright can target a fresh port.
// ---------------------------------------------------------------------------
const qsWs = new URLSearchParams(location.search).get("ws");
const WS_URL =
  qsWs ??
  ((import.meta as any).env?.VITE_WS_URL as string | undefined) ??
  "ws://localhost:8765";

// ---------------------------------------------------------------------------
// Wire-shape types
// ---------------------------------------------------------------------------
type Pose = { x: number; y: number; theta: number };
type AMRSnap = {
  serial: string;
  pose: Pose;
  mode: string;
  carried_load: string | null;
  current_target: string | null;
  battery_percent: number;
  order_id: string;
  last_node_id: string;
  flashing?: boolean;
  load: { load_id: string; load_type: string; pose: Pose };
};
type VDA5050State = {
  headerId: number;
  serialNumber: string;
  orderId: string;
  lastNodeId: string;
  driving: boolean;
  operatingMode: string;
  batteryState: { batteryCharge: number; charging: boolean; reach: number };
  agvPosition: { x: number; y: number; theta: number; mapId: string };
  velocity: { vx: number; vy: number; omega: number };
  errors?: { type: string; description?: string }[];
};
type OrderNode = {
  nodeId: string; sequenceId: number; released: boolean;
  nodePosition: { x: number; y: number; theta: number; mapId: string };
  actions: any[];
};
type OrderEdge = {
  edgeId: string; sequenceId: number; released: boolean;
  startNodeId: string; endNodeId: string;
  maxSpeed: number; rotationAllowed: boolean;
};
type Order = {
  orderId: string; orderUpdateId: number;
  manufacturer: string; serialNumber: string;
  nodes: OrderNode[]; edges: OrderEdge[];
};
type AssignmentEvent = { decision: "ACCEPTED" | "REJECTED"; reason: string; order_id: string; serial_number: string };
type MasterConn = { master_id: string; state: string };
type FleetRoster = { agvs: { serialNumber: string; manufacturer: string; state: "ONBOARD" | "OFFBOARD" }[] };

type Msg =
  | { type: "world_snapshot"; world: any; fleet: any; initial_state: any }
  | { type: "state_batch"; amrs: AMRSnap[]; vda5050: VDA5050State[] }
  | { type: "order"; serial: string; payload: Order }
  | { type: "assignment_event"; payload: AssignmentEvent }
  | { type: "master_connection"; payload: MasterConn }
  | { type: "fleet_roster"; payload: FleetRoster };

// ---------------------------------------------------------------------------
// DOM handles
// ---------------------------------------------------------------------------
const $ = (id: string) => document.getElementById(id)!;
const hmiSerial      = $("hmiSerial");
const hmiMode        = $("hmiMode");
const hmiOrder       = $("hmiOrder");
const hmiLast        = $("hmiLast");
const hmiTarget      = $("hmiTarget");
const hmiLoad        = $("hmiLoad");
const hmiBattery     = $("hmiBattery");
const hmiBatteryFill = $("hmiBatteryFill") as HTMLDivElement;
const hmiBatteryPct  = $("hmiBatteryPct");
const hmiErrors      = $("hmiErrors");
const masterDot      = $("masterDot");
const masterState    = $("masterState");
const dispatchBtn    = $("dispatchBtn") as HTMLButtonElement;
const pauseBtn       = $("pauseBtn")    as HTMLButtonElement;
const resumeBtn      = $("resumeBtn")   as HTMLButtonElement;
const vdaEl          = $("vda5050");
const toast          = $("toast");
const focusSelect    = $("focusSelect") as HTMLSelectElement;
const fleetCount     = $("fleetCount");
const fleetOnboard   = $("fleetOnboard");

let toastTimer: number | null = null;
function showToast(kind: "accepted" | "rejected" | "info", text: string, ms = 3500): void {
  toast.className = "";
  toast.classList.add(kind, "show");
  toast.textContent = text;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.remove("show"), ms);
}

// ---------------------------------------------------------------------------
// Scene
// ---------------------------------------------------------------------------
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0b1014);
scene.fog = new THREE.Fog(0x0b1014, 40, 90);

const camera = new THREE.PerspectiveCamera(45, innerWidth / innerHeight, 0.1, 300);
camera.position.set(15, 14, 18);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(innerWidth, innerHeight);
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
document.body.appendChild(renderer.domElement);

const labelRenderer = new CSS2DRenderer();
labelRenderer.setSize(innerWidth, innerHeight);
labelRenderer.domElement.style.position = "absolute";
labelRenderer.domElement.style.top = "0";
labelRenderer.domElement.style.left = "0";
labelRenderer.domElement.style.pointerEvents = "none";
document.body.appendChild(labelRenderer.domElement);

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(7, 0, -4);
controls.enableDamping = true;
controls.dampingFactor = 0.06;
controls.maxPolarAngle = Math.PI / 2 - 0.03;
controls.minDistance = 4;
controls.maxDistance = 80;

scene.add(new THREE.HemisphereLight(0x90b8e4, 0x12181f, 0.55));
const sun = new THREE.DirectionalLight(0xffffff, 1.25);
sun.position.set(14, 20, 10);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.left = -20;
sun.shadow.camera.right = 30;
sun.shadow.camera.top = 18;
sun.shadow.camera.bottom = -20;
sun.shadow.camera.near = 1;
sun.shadow.camera.far = 80;
sun.shadow.bias = -0.0005;
scene.add(sun);

// ---------------------------------------------------------------------------
// AMR rig
// ---------------------------------------------------------------------------
type AmrRig = {
  group: THREE.Group;
  wheelLeft: THREE.Object3D | null;
  wheelRight: THREE.Object3D | null;
  loadSlot: THREE.Object3D;
  halo: THREE.Object3D;
  ring: THREE.Mesh;          // selection ring under the AMR
  deck: THREE.Mesh;          // for flashLight edge action visualization
  wheelRadius: number;
  lastSpeed: number;
  flashing: boolean;
  flashPhase: number;
};

function makeMiR100Primitive(color: number, wheelRadius = 0.10): AmrRig {
  const g = new THREE.Group();
  const bodyMat = new THREE.MeshStandardMaterial({ color: 0x2b3742, roughness: 0.55, metalness: 0.18 });
  const deckMat = new THREE.MeshStandardMaterial({ color, roughness: 0.45, metalness: 0.05 });
  const accentMat = new THREE.MeshStandardMaterial({ color: 0xff3232, roughness: 0.6, emissive: 0x441111, emissiveIntensity: 0.3 });
  const rubberMat = new THREE.MeshStandardMaterial({ color: 0x141414, roughness: 0.8 });

  const base = new THREE.Mesh(new THREE.BoxGeometry(0.89, 0.22, 0.58), bodyMat);
  base.position.y = 0.14; base.castShadow = true; base.receiveShadow = true; g.add(base);

  const deck = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.08, 0.50), deckMat);
  deck.position.y = 0.29; deck.castShadow = true; g.add(deck);
  // Give the deck an emissive channel so flashLight edge actions can pulse it.
  (deck.material as THREE.MeshStandardMaterial).emissive = new THREE.Color(color);
  (deck.material as THREE.MeshStandardMaterial).emissiveIntensity = 0.0;

  const lidar = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.06, 14), accentMat);
  lidar.position.set(0.36, 0.36, 0); lidar.castShadow = true; g.add(lidar);

  const wheelGeom = new THREE.CylinderGeometry(wheelRadius, wheelRadius, 0.04, 16);
  const wheelLeft = new THREE.Mesh(wheelGeom, rubberMat);
  wheelLeft.name = "wheel_left";
  wheelLeft.rotation.x = Math.PI / 2;
  wheelLeft.position.set(0, wheelRadius, -0.30);
  g.add(wheelLeft);

  const wheelRight = new THREE.Mesh(wheelGeom, rubberMat);
  wheelRight.name = "wheel_right";
  wheelRight.rotation.x = Math.PI / 2;
  wheelRight.position.set(0, wheelRadius, 0.30);
  g.add(wheelRight);

  const halo = new THREE.Mesh(
    new THREE.RingGeometry(0.48, 0.56, 32),
    new THREE.MeshBasicMaterial({ color: 0x4dff7a, side: THREE.DoubleSide, transparent: true, opacity: 0.8 }),
  );
  halo.name = "halo"; halo.rotation.x = -Math.PI / 2; halo.position.y = 0.005; halo.visible = false;
  g.add(halo);

  const ring = new THREE.Mesh(
    new THREE.RingGeometry(0.62, 0.72, 32),
    new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, transparent: true, opacity: 0.0 }),
  );
  ring.name = "select_ring"; ring.rotation.x = -Math.PI / 2; ring.position.y = 0.003;
  g.add(ring);

  const loadSlot = new THREE.Object3D();
  loadSlot.name = "load_slot";
  loadSlot.position.set(0, 0.33, 0);
  g.add(loadSlot);

  return { group: g, wheelLeft, wheelRight, loadSlot, halo, ring, deck, wheelRadius, lastSpeed: 0, flashing: false, flashPhase: 0 };
}

function makeCart(): THREE.Group {
  const g = new THREE.Group();
  const postMat  = new THREE.MeshStandardMaterial({ color: 0xe78940, roughness: 0.55, metalness: 0.1 });
  const topMat   = new THREE.MeshStandardMaterial({ color: 0xffb979, roughness: 0.55 });
  const wheelMat = new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.8 });
  const postH = 0.66;
  const positions: [number, number][] = [[-0.30,-0.20],[0.30,-0.20],[-0.30,0.20],[0.30,0.20]];
  for (const [x, z] of positions) {
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, postH, 10), postMat);
    post.position.set(x, postH / 2 + 0.06, z); post.castShadow = true; g.add(post);
    const wheel = new THREE.Mesh(new THREE.SphereGeometry(0.04, 10, 8), wheelMat);
    wheel.position.set(x, 0.04, z); wheel.castShadow = true; g.add(wheel);
  }
  const top = new THREE.Mesh(new THREE.BoxGeometry(0.70, 0.04, 0.50), topMat);
  top.position.y = postH + 0.08; top.castShadow = true; g.add(top);
  for (const z of [-0.20, 0.20]) {
    const bar = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.02, 0.02), postMat);
    bar.position.set(0, 0.12, z); bar.castShadow = true; g.add(bar);
  }
  return g;
}

// Per-AMR registry
const amrRigs = new Map<string, AmrRig>();
const cartParents = new Map<string, "world" | "amr">();
const cartMeshes  = new Map<string, THREE.Group>();
const orderPaths  = new Map<string, THREE.Group>();    // path overlay per AMR

// Deterministic per-AMR colour, so the swarm doesn't look uniform.
function colourFor(serial: string): number {
  // Hash → HSL ring
  let h = 0;
  for (let i = 0; i < serial.length; i++) h = (h * 31 + serial.charCodeAt(i)) | 0;
  const hue = ((h % 360) + 360) % 360;
  return new THREE.Color(`hsl(${hue}, 70%, 60%)`).getHex();
}

function ensureAmr(serial: string): AmrRig {
  let rig = amrRigs.get(serial);
  if (rig) return rig;
  rig = makeMiR100Primitive(colourFor(serial), 0.10);
  amrRigs.set(serial, rig);
  scene.add(rig.group);

  // Floating serial label above the AMR.
  const label = makeLabel(serial, "amr-label");
  label.position.set(0, 0.78, 0);
  rig.group.add(label);

  return rig;
}

function ensureCart(loadId: string): THREE.Group {
  let m = cartMeshes.get(loadId);
  if (m) return m;
  m = makeCart();
  cartMeshes.set(loadId, m);
  cartParents.set(loadId, "world");
  scene.add(m);
  return m;
}

// ---------------------------------------------------------------------------
// World rendering
// ---------------------------------------------------------------------------
const worldChildren: THREE.Object3D[] = [];
const nodePositions = new Map<string, { x: number; z: number; theta: number }>();
const allNodeIds: string[] = [];      // for the Order Builder dropdown

const roleColor: Record<string, number> = {
  dock: 0xff4d4d, predock: 0xffa64d, charging: 0x4dff7a,
};

function clearWorld(): void {
  worldChildren.forEach((c) => scene.remove(c));
  worldChildren.length = 0;
  nodePositions.clear();
  allNodeIds.length = 0;
}

function makeLabel(text: string, cls = "node-label"): CSS2DObject {
  const div = document.createElement("div");
  div.className = cls;
  div.textContent = text;
  return new CSS2DObject(div);
}

function rmfProp<T = any>(props: any, key: string, fallback: T): T {
  const v = props?.[key];
  return Array.isArray(v) ? v[1] as T : fallback;
}

function roleFromProps(props: any): string {
  if (rmfProp<boolean>(props, "is_charger", false)) return "charging";
  if ("dock_name" in (props ?? {})) return "dock";
  if (rmfProp<boolean>(props, "is_holding_point", false)) return "predock";
  return "";
}

type NodeT = { id: string; pose: Pose; role: string };
type EdgeT = { from: string; to: string; maxSpeed: number };

function parseLevel(level: any): { nodes: NodeT[]; edges: EdgeT[] } {
  const nodes: NodeT[] = [];
  for (const v of level.vertices ?? []) {
    const name = v[3];
    if (!name) continue;
    const props = v[4] ?? {};
    nodes.push({
      id: name,
      pose: { x: v[0], y: v[1], theta: rmfProp<number>(props, "theta", 0) },
      role: roleFromProps(props),
    });
  }
  const edges: EdgeT[] = (level.lanes ?? []).map((l: any) => ({
    from: l[0], to: l[1],
    maxSpeed: rmfProp<number>(l[2], "max_speed", 1.0),
  }));
  return { nodes, edges };
}

function applyWorld(world: any): void {
  clearWorld();
  const levelId = Object.keys(world.levels)[0];
  const level = world.levels[levelId];
  const { nodes, edges } = parseLevel(level);

  const ext = level.floor.extents;
  const w = ext.max.x - ext.min.x;
  const h = ext.max.y - ext.min.y;
  const cx = ext.min.x + w / 2;
  const cz = -(ext.min.y + h / 2);

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(w, h),
    new THREE.MeshStandardMaterial({ color: 0x232a32, roughness: 0.95, metalness: 0.02 }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(cx, 0, cz);
  floor.receiveShadow = true;
  scene.add(floor); worldChildren.push(floor);

  const grid = new THREE.GridHelper(Math.max(w, h) * 1.3, Math.round(Math.max(w, h) * 1.3), 0x4c5e72, 0x2c3540);
  grid.position.set(cx, 0.003, cz);
  (grid.material as THREE.Material).transparent = true;
  (grid.material as THREE.Material).opacity = 0.45;
  scene.add(grid); worldChildren.push(grid);

  // Walls + extent rail
  const wallH = 1.2;
  const wallMat = new THREE.MeshStandardMaterial({ color: 0x3b4756, roughness: 0.7 });
  for (const wall of (level.walls ?? []) as Array<{ from: [number, number]; to: [number, number]; height?: number }>) {
    const ax = wall.from[0], ay = wall.from[1];
    const bx = wall.to[0],   by = wall.to[1];
    const len = Math.hypot(bx - ax, by - ay);
    const yaw = Math.atan2(-(by - ay), bx - ax);
    const wh = wall.height ?? wallH;
    const seg = new THREE.Mesh(new THREE.BoxGeometry(len, wh, 0.08), wallMat);
    seg.position.set((ax + bx) / 2, wh / 2, -((ay + by) / 2));
    seg.rotation.y = yaw;
    seg.castShadow = true; seg.receiveShadow = true;
    scene.add(seg); worldChildren.push(seg);
  }

  // Extent rail
  const railMat = new THREE.LineBasicMaterial({ color: 0x4fb6ff, transparent: true, opacity: 0.55 });
  const corners: [number, number][] = [
    [ext.min.x, ext.min.y], [ext.max.x, ext.min.y],
    [ext.max.x, ext.max.y], [ext.min.x, ext.max.y],
    [ext.min.x, ext.min.y],
  ];
  const railPos: number[] = [];
  for (const [x, y] of corners) railPos.push(x, 0.02, -y);
  const railGeom = new THREE.BufferGeometry();
  railGeom.setAttribute("position", new THREE.Float32BufferAttribute(railPos, 3));
  scene.add(new THREE.Line(railGeom, railMat));
  worldChildren.push(scene.children[scene.children.length - 1]);

  // Lanes — fast / slow
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const fastPos: number[] = [], slowPos: number[] = [];
  for (const e of edges) {
    const from = nodeById.get(e.from);
    const to = nodeById.get(e.to);
    if (!from || !to) continue;
    const buf = e.maxSpeed <= 0.5 ? slowPos : fastPos;
    buf.push(from.pose.x, 0.008, -from.pose.y);
    buf.push(to.pose.x, 0.008, -to.pose.y);
  }
  if (fastPos.length > 0) {
    const eg = new THREE.BufferGeometry();
    eg.setAttribute("position", new THREE.Float32BufferAttribute(fastPos, 3));
    const lines = new THREE.LineSegments(eg, new THREE.LineBasicMaterial({ color: 0x6a8aa5, transparent: true, opacity: 0.5 }));
    scene.add(lines); worldChildren.push(lines);
  }
  if (slowPos.length > 0) {
    const eg = new THREE.BufferGeometry();
    eg.setAttribute("position", new THREE.Float32BufferAttribute(slowPos, 3));
    const lines = new THREE.LineSegments(eg, new THREE.LineDashedMaterial({ color: 0xffa64d, dashSize: 0.18, gapSize: 0.10, transparent: true, opacity: 0.9 }));
    lines.computeLineDistances();
    scene.add(lines); worldChildren.push(lines);
  }

  // Markers + labels — only label "interesting" nodes when there are
  // many (spawn points clutter otherwise).
  const interesting = (n: NodeT) => n.role !== "" || nodes.length <= 25;
  for (const n of nodes) {
    const color = roleColor[n.role] ?? 0x556070;
    const x = n.pose.x, z = -n.pose.y;
    nodePositions.set(n.id, { x, z, theta: n.pose.theta });
    allNodeIds.push(n.id);

    const marker = new THREE.Mesh(
      new THREE.CylinderGeometry(0.16, 0.16, 0.03, 18),
      new THREE.MeshStandardMaterial({
        color, emissive: color,
        emissiveIntensity: n.role === "" ? 0.10 : 0.35,
        roughness: 0.55, transparent: n.role === "",
        opacity: n.role === "" ? 0.55 : 1.0,
      }),
    );
    marker.position.set(x, 0.018, z);
    marker.receiveShadow = true;
    scene.add(marker); worldChildren.push(marker);

    if (interesting(n)) {
      const label = makeLabel(n.id);
      label.position.set(x, 0.85, z);
      scene.add(label); worldChildren.push(label);
    }
  }

  controls.target.set(cx, 0, cz);
  controls.update();
  // Lift the camera away on bigger worlds.
  if (Math.max(w, h) > 18) {
    camera.position.set(cx + Math.max(w, h) * 0.85, Math.max(w, h) * 0.85, cz + Math.max(w, h) * 0.85);
  }
}

// ---------------------------------------------------------------------------
// Order path rendering — base / horizon visualizer
// ---------------------------------------------------------------------------
function applyOrder(serial: string, order: Order): void {
  // Remove previous overlay.
  const prev = orderPaths.get(serial);
  if (prev) {
    scene.remove(prev);
    prev.traverse((obj) => {
      if ((obj as THREE.Mesh).geometry) (obj as THREE.Mesh).geometry.dispose();
      const m = (obj as THREE.Mesh).material;
      if (Array.isArray(m)) m.forEach(mm => mm.dispose()); else m?.dispose();
    });
  }

  const group = new THREE.Group();
  group.name = `order:${serial}`;

  const colour = colourFor(serial);

  // Render each edge in three categories: visited (grey), base (solid bold),
  // horizon (dashed faded). The Order itself doesn't carry "visited" info
  // beyond lastNodeSequenceId in vda5050_state — we use the orderId match
  // on the latest state we know about.
  const lastSeq = lastSeqForOrder.get(serial) ?? -1;

  const segments = {
    visited: [] as number[],
    base:    [] as number[],
    horizon: [] as number[],
  };
  for (const e of order.edges) {
    const start = order.nodes.find(n => n.nodeId === e.startNodeId);
    const end   = order.nodes.find(n => n.nodeId === e.endNodeId);
    if (!start || !end) continue;
    const sx = start.nodePosition.x, sz = -start.nodePosition.y;
    const ex = end.nodePosition.x,   ez = -end.nodePosition.y;
    let bucket: keyof typeof segments;
    if (end.sequenceId <= lastSeq) bucket = "visited";
    else if (e.released)            bucket = "base";
    else                            bucket = "horizon";
    segments[bucket].push(sx, 0.018, sz, ex, 0.018, ez);
  }

  function buildLine(positions: number[], dashed: boolean, color: number, opacity: number, dashSize = 0.22): void {
    if (positions.length === 0) return;
    const geom = new THREE.BufferGeometry();
    geom.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    const mat = dashed
      ? new THREE.LineDashedMaterial({ color, dashSize, gapSize: 0.18, transparent: true, opacity, linewidth: 2 })
      : new THREE.LineBasicMaterial({ color, transparent: true, opacity, linewidth: 3 });
    const lines = new THREE.LineSegments(geom, mat);
    if (dashed) lines.computeLineDistances();
    group.add(lines);
  }
  buildLine(segments.visited, false, 0x556070, 0.45);
  buildLine(segments.base,    false, colour,   0.95);
  buildLine(segments.horizon, true,  colour,   0.55, 0.14);

  // Sphere markers at each node — small, colour-coded by release state.
  for (const n of order.nodes) {
    const isVisited = n.sequenceId <= lastSeq;
    const c = isVisited ? 0x556070 : (n.released ? colour : 0x6a7480);
    const s = new THREE.Mesh(
      new THREE.SphereGeometry(0.12, 12, 10),
      new THREE.MeshBasicMaterial({ color: c, transparent: true, opacity: n.released || isVisited ? 0.95 : 0.4 }),
    );
    s.position.set(n.nodePosition.x, 0.16, -n.nodePosition.y);
    group.add(s);
  }

  scene.add(group);
  orderPaths.set(serial, group);
}

// Map of serial → last seqId so we can re-shade the path on state updates.
const lastSeqForOrder = new Map<string, number>();

// ---------------------------------------------------------------------------
// AMR state application
// ---------------------------------------------------------------------------
let selectedSerial: string = "";
let lastFleet: any | null = null;

function applyBatch(amrs: AMRSnap[], vda: VDA5050State[]): void {
  for (let i = 0; i < amrs.length; i++) {
    applyAMR(amrs[i], vda[i]);
  }
  // Drive the HMI from the selected AMR.
  const selIdx = amrs.findIndex(a => a.serial === selectedSerial);
  const sel = selIdx >= 0 ? amrs[selIdx] : amrs[0];
  if (sel) applyHmi(sel, vda[Math.max(0, selIdx)]);
}

function applyAMR(amr: AMRSnap, vda: VDA5050State): void {
  const rig = ensureAmr(amr.serial);
  rig.group.position.x = amr.pose.x;
  rig.group.position.z = -amr.pose.y;
  rig.group.rotation.y = amr.pose.theta;

  rig.lastSpeed = Math.hypot(vda?.velocity.vx ?? 0, vda?.velocity.vy ?? 0);
  rig.halo.visible = amr.mode === "CHARGING";
  rig.flashing = !!amr.flashing;

  if (amr.load?.load_id) {
    const cart = ensureCart(amr.load.load_id);
    const want: "world" | "amr" = amr.carried_load ? "amr" : "world";
    const have = cartParents.get(amr.load.load_id);
    if (have !== want) {
      if (want === "amr") {
        rig.loadSlot.add(cart);
        cart.position.set(0, 0, 0); cart.rotation.set(0, 0, 0);
      } else {
        scene.add(cart);
      }
      cartParents.set(amr.load.load_id, want);
    }
    if (want === "world") {
      cart.position.set(amr.load.pose.x, 0, -amr.load.pose.y);
      cart.rotation.y = amr.load.pose.theta;
    }
  }

  // Selection ring
  (rig.ring.material as THREE.MeshBasicMaterial).opacity = (amr.serial === selectedSerial) ? 0.85 : 0.0;

  // Path overlay re-shade when lastNodeSequenceId progresses.
  const vdaAny = vda as any;
  const lastSeq = vdaAny?.lastNodeSequenceId ?? -1;
  const prevSeq = lastSeqForOrder.get(amr.serial) ?? -1;
  if (lastSeq !== prevSeq) {
    lastSeqForOrder.set(amr.serial, lastSeq);
    const op = currentOrders.get(amr.serial);
    if (op) applyOrder(amr.serial, op);
  }
}

function applyHmi(amr: AMRSnap, vda: VDA5050State): void {
  hmiSerial.textContent = amr.serial;
  hmiMode.textContent = amr.mode;
  hmiMode.className = `mode ${amr.mode}`;
  hmiOrder.textContent = amr.order_id || "—";
  hmiLast.textContent = amr.last_node_id || "—";
  hmiTarget.textContent = amr.current_target || "—";
  hmiLoad.textContent = amr.carried_load || "—";

  const pct = Math.max(0, Math.min(100, amr.battery_percent));
  hmiBatteryFill.style.width = `${pct}%`;
  hmiBatteryPct.textContent = `${pct.toFixed(1)}%`;
  hmiBattery.classList.toggle("low", pct < 20);

  if (vda) {
    const speed = Math.hypot(vda.velocity.vx, vda.velocity.vy);
    vdaEl.textContent =
      `vda5050 v2.0 · header #${vda.headerId}\n` +
      `${vda.serialNumber} · ${vda.operatingMode} · ${vda.driving ? "driving" : "idle"}\n` +
      `order: ${vda.orderId || "—"}\n` +
      `lastNode: ${vda.lastNodeId || "—"}\n` +
      `pos: ${vda.agvPosition.x.toFixed(2)}, ${vda.agvPosition.y.toFixed(2)}, θ${vda.agvPosition.theta.toFixed(2)}\n` +
      `vel: ${speed.toFixed(2)} m/s\n` +
      `batt: ${vda.batteryState.batteryCharge.toFixed(1)}% ${vda.batteryState.charging ? "⚡" : ""}`;

    if (vda.errors && vda.errors.length > 0) {
      hmiErrors.classList.add("show");
      hmiErrors.textContent = vda.errors.map(e => e.type + (e.description ? `: ${e.description}` : "")).join("\n");
    } else {
      hmiErrors.classList.remove("show");
      hmiErrors.textContent = "";
    }
  }
}

// ---------------------------------------------------------------------------
// Wire — multi-AMR batches, orders, master state, roster, assignment events
// ---------------------------------------------------------------------------
const currentOrders = new Map<string, Order>();

function applyAssignmentEvent(ev: AssignmentEvent): void {
  if (ev.decision === "ACCEPTED") showToast("accepted", `Order ${ev.order_id} ACCEPTED for ${ev.serial_number}`);
  else                            showToast("rejected", `REJECTED ${ev.serial_number}: ${ev.reason}`, 6000);
}

function applyMasterConnection(m: MasterConn): void {
  masterDot.className = `dot ${m.state}`;
  masterState.textContent = m.state;
  dispatchBtn.disabled = (m.state !== "READY");
}

function applyFleetRoster(r: FleetRoster): void {
  const total = r.agvs.length;
  const onboard = r.agvs.filter(a => a.state === "ONBOARD").length;
  fleetCount.textContent = String(total);
  fleetOnboard.textContent = String(onboard);
  // Rebuild the AGV selector if needed.
  const existing = new Set(Array.from(focusSelect.options).map(o => o.value));
  for (const a of r.agvs) {
    if (!existing.has(a.serialNumber)) {
      const opt = document.createElement("option");
      opt.value = a.serialNumber; opt.textContent = a.serialNumber;
      focusSelect.appendChild(opt);
    }
  }
  if (!selectedSerial && r.agvs.length > 0) {
    selectedSerial = r.agvs[0].serialNumber;
    focusSelect.value = selectedSerial;
  }
}

const ws = new WebSocket(WS_URL);
ws.onopen  = () => { masterState.textContent = "waiting…"; };
ws.onclose = () => {
  masterDot.className = "dot";
  masterState.textContent = "disconnected";
  dispatchBtn.disabled = true;
};
ws.onerror = () => { showToast("rejected", "Sim host unreachable", 5000); };
ws.onmessage = (e) => {
  const msg = JSON.parse(e.data) as Msg;
  if (msg.type === "world_snapshot") {
    lastFleet = msg.fleet;
    applyWorld(msg.world);
    populateOrderBuilder(msg.fleet, msg.initial_state);
    // glTF auto-swap is per-rig; we wait for an actual state_batch to
    // know which serials are live.
  }
  else if (msg.type === "state_batch")    applyBatch(msg.amrs, msg.vda5050);
  else if (msg.type === "order") {
    currentOrders.set(msg.serial, msg.payload);
    applyOrder(msg.serial, msg.payload);
  }
  else if (msg.type === "assignment_event") applyAssignmentEvent(msg.payload);
  else if (msg.type === "master_connection") applyMasterConnection(msg.payload);
  else if (msg.type === "fleet_roster")     applyFleetRoster(msg.payload);
};

function sendIfOpen(payload: object): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

// ---------------------------------------------------------------------------
// AMR-picking — click an AMR to focus the HMI on it.
// ---------------------------------------------------------------------------
const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();
renderer.domElement.addEventListener("click", (ev) => {
  const rect = renderer.domElement.getBoundingClientRect();
  ndc.x =  ((ev.clientX - rect.left) / rect.width) * 2 - 1;
  ndc.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(ndc, camera);
  for (const [serial, rig] of amrRigs) {
    const hits = raycaster.intersectObject(rig.group, true);
    if (hits.length > 0) {
      selectedSerial = serial;
      focusSelect.value = serial;
      return;
    }
  }
});
focusSelect.addEventListener("change", () => { selectedSerial = focusSelect.value; });

// ---------------------------------------------------------------------------
// Dispatch + instant action buttons
// ---------------------------------------------------------------------------
dispatchBtn.addEventListener("click", () => {
  sendIfOpen({ type: "dispatch_uc1a", serial: selectedSerial || undefined });
  showToast("info", `Dispatching UC1a → ${selectedSerial || "MiR-01"}…`, 1500);
});

let instantSeq = 0;
function sendInstantAction(actionType: string): void {
  instantSeq += 1;
  sendIfOpen({
    type: "instant_action",
    action: { serial: selectedSerial, actionId: `viewer-${actionType}-${instantSeq}`, actionType, blockingType: "HARD" },
  });
}
pauseBtn.addEventListener("click",  () => { sendInstantAction("pauseOrder");  showToast("info", `Pause → ${selectedSerial}`, 1500); });
resumeBtn.addEventListener("click", () => { sendInstantAction("resumeOrder"); showToast("info", `Resume → ${selectedSerial}`, 1500); });

// ---------------------------------------------------------------------------
// Order Builder
// ---------------------------------------------------------------------------
const ob = {
  nodeList:   $("obNodeList"),
  sequence:   $("obSequence")    as HTMLOListElement,
  baseSlider: $("obBase")        as HTMLInputElement,
  baseLabel:  $("obBaseLabel"),
  sendBtn:    $("obSendBtn")     as HTMLButtonElement,
  presetUc1a: $("obPresetUc1a")  as HTMLButtonElement,
  clearBtn:   $("obClear")       as HTMLButtonElement,
  releaseBtn: $("obReleaseNext") as HTMLButtonElement,
  toggleBtn:  $("obToggle")      as HTMLButtonElement,
  panel:      $("orderBuilder"),
};

let obOrderUpdateCounter = 0;
let lastSentOrderId = "";
let lastSentNodeSequence: string[] = [];
let lastSentBaseCount = 0;

function rebuildNodeList(): void {
  ob.nodeList.innerHTML = "";
  for (const id of allNodeIds) {
    const btn = document.createElement("button");
    btn.textContent = id;
    btn.className = "ob-node-pill";
    btn.addEventListener("click", () => addSequenceStep(id));
    ob.nodeList.appendChild(btn);
  }
}

function addSequenceStep(id: string): void {
  const li = document.createElement("li");
  li.textContent = id;
  li.addEventListener("click", () => { ob.sequence.removeChild(li); refreshBaseSlider(); });
  ob.sequence.appendChild(li);
  refreshBaseSlider();
}

function currentSequence(): string[] {
  return Array.from(ob.sequence.children).map(li => (li as HTMLElement).textContent ?? "");
}

function refreshBaseSlider(): void {
  const seq = currentSequence();
  ob.baseSlider.max = String(seq.length);
  if (parseInt(ob.baseSlider.value) > seq.length) ob.baseSlider.value = String(seq.length);
  ob.baseLabel.textContent = `${ob.baseSlider.value} / ${seq.length}`;
}
ob.baseSlider.addEventListener("input", () => {
  ob.baseLabel.textContent = `${ob.baseSlider.value} / ${currentSequence().length}`;
});

function populateOrderBuilder(_fleet: any, _initial: any): void {
  rebuildNodeList();
  refreshBaseSlider();
}

ob.presetUc1a.addEventListener("click", () => {
  ob.sequence.innerHTML = "";
  ["Storage-Pickup-PreDock-01", "Storage-Pickup-Dock-01",
   "LabAuto-Dropoff-PreDock-01", "LabAuto-Dropoff-Dock-01",
   "ChargingPoint-01"].forEach(addSequenceStep);
  ob.baseSlider.value = String(currentSequence().length);
  refreshBaseSlider();
});

ob.clearBtn.addEventListener("click", () => {
  ob.sequence.innerHTML = "";
  refreshBaseSlider();
});

ob.sendBtn.addEventListener("click", () => {
  const sequence = currentSequence();
  if (sequence.length === 0) { showToast("rejected", "Add at least one node to the sequence", 2500); return; }
  if (!selectedSerial)        { showToast("rejected", "No AGV selected",                         2500); return; }
  const mfr = lastFleet?.agvs?.find((a: any) => a.serial_number === selectedSerial)?.manufacturer
              ?? lastFleet?.agvs?.[0]?.manufacturer ?? "MiR";
  const orderId = `viewer-${Date.now().toString(36)}`;
  lastSentOrderId        = orderId;
  lastSentNodeSequence   = sequence;
  lastSentBaseCount      = parseInt(ob.baseSlider.value);
  obOrderUpdateCounter   = 0;
  sendIfOpen({
    type: "send_order",
    order: {
      header: { manufacturer: mfr, serial_number: selectedSerial, version: "2.0.0" },
      order_id: orderId,
      order_update_id: 0,
      node_sequence: sequence,
      base_count: lastSentBaseCount,
    },
  });
  showToast("info", `Order → ${selectedSerial} (${lastSentBaseCount}/${sequence.length} released)`, 2500);
});

ob.releaseBtn.addEventListener("click", () => {
  if (!lastSentOrderId) { showToast("rejected", "No order has been sent yet", 2500); return; }
  if (lastSentBaseCount >= lastSentNodeSequence.length) { showToast("info", "All nodes already released", 2000); return; }
  obOrderUpdateCounter += 1;
  lastSentBaseCount += 1;
  const mfr = lastFleet?.agvs?.find((a: any) => a.serial_number === selectedSerial)?.manufacturer
              ?? lastFleet?.agvs?.[0]?.manufacturer ?? "MiR";
  sendIfOpen({
    type: "send_order",
    order: {
      header: { manufacturer: mfr, serial_number: selectedSerial, version: "2.0.0" },
      order_id: lastSentOrderId,
      order_update_id: obOrderUpdateCounter,
      node_sequence: lastSentNodeSequence,
      base_count: lastSentBaseCount,
    },
  });
  showToast("info", `Released ${lastSentBaseCount}/${lastSentNodeSequence.length}`, 1800);
});

ob.toggleBtn.addEventListener("click", () => {
  ob.panel.classList.toggle("collapsed");
});

// ---------------------------------------------------------------------------
// Render loop
// ---------------------------------------------------------------------------
let lastFrameTs = performance.now();
addEventListener("resize", () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  labelRenderer.setSize(innerWidth, innerHeight);
});

function tick() {
  requestAnimationFrame(tick);
  const now = performance.now();
  const dt = Math.min(0.1, (now - lastFrameTs) / 1000);
  lastFrameTs = now;

  controls.update();

  for (const rig of amrRigs.values()) {
    if (rig.lastSpeed > 1e-3) {
      const delta = (rig.lastSpeed / rig.wheelRadius) * dt;
      if (rig.wheelLeft)  rig.wheelLeft.rotation.y  += delta;
      if (rig.wheelRight) rig.wheelRight.rotation.y += delta;
    }
    if (rig.halo.visible) rig.halo.rotation.z += 0.025;
    if ((rig.ring.material as THREE.MeshBasicMaterial).opacity > 0.01) rig.ring.rotation.z += 0.015;

    // flashLight edge action — pulse the deck's emissive channel while active.
    const deckMat = rig.deck.material as THREE.MeshStandardMaterial;
    if (rig.flashing) {
      rig.flashPhase += dt * 6.0;     // ~1 Hz strobe
      deckMat.emissiveIntensity = 0.55 + 0.45 * Math.sin(rig.flashPhase);
    } else if (deckMat.emissiveIntensity > 0.01) {
      deckMat.emissiveIntensity = Math.max(0, deckMat.emissiveIntensity - dt * 4);
    }
  }

  renderer.render(scene, camera);
  labelRenderer.render(scene, camera);
}
tick();
