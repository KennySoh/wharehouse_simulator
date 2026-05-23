import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CSS2DRenderer, CSS2DObject } from "three/addons/renderers/CSS2DRenderer.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

// WS URL resolution priority: ?ws= query param → VITE_WS_URL build-time env
// → default localhost:8765. Query param wins so Playwright tests can target
// a fresh sim-host port without rebuilding.
const qsWs = new URLSearchParams(location.search).get("ws");
const WS_URL =
  qsWs ??
  (import.meta.env.VITE_WS_URL as string | undefined) ??
  "ws://localhost:8765";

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
  load: { load_id: string; load_type: string; pose: Pose };
};
type VDA5050State = {
  headerId: number;
  timestamp: string;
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
type AssignmentEvent = { decision: "ACCEPTED" | "REJECTED"; reason: string; order_id: string };
type MasterConn = { master_id: string; state: string };

type WorldSnap = { type: "world_snapshot"; world: any; fleet: any; initial_state: any };
type StateUpd = { type: "state_update"; amr: AMRSnap };
type VDAState = { type: "vda5050_state"; state: VDA5050State };
type AsgnEvt  = { type: "assignment_event"; payload: AssignmentEvent };
type MasterEvt = { type: "master_connection"; payload: MasterConn };
type Msg = WorldSnap | StateUpd | VDAState | AsgnEvt | MasterEvt;

// ---------------------------------------------------------------------------
// DOM handles
// ---------------------------------------------------------------------------

const $ = (id: string) => document.getElementById(id)!;
const hmiSerial  = $("hmiSerial");
const hmiMode    = $("hmiMode");
const hmiOrder   = $("hmiOrder");
const hmiLast    = $("hmiLast");
const hmiTarget  = $("hmiTarget");
const hmiLoad    = $("hmiLoad");
const hmiBattery = $("hmiBattery");
const hmiBatteryFill = $("hmiBatteryFill") as HTMLDivElement;
const hmiBatteryPct  = $("hmiBatteryPct");
const hmiErrors  = $("hmiErrors");
const masterDot  = $("masterDot");
const masterState = $("masterState");
const dispatchBtn = $("dispatchBtn") as HTMLButtonElement;
const pauseBtn    = $("pauseBtn")    as HTMLButtonElement;
const resumeBtn   = $("resumeBtn")   as HTMLButtonElement;
const vdaEl       = $("vda5050");
const toast       = $("toast");

let toastTimer: number | null = null;
function showToast(kind: "accepted" | "rejected" | "info", text: string, ms = 3500): void {
  toast.className = "";
  toast.classList.add(kind, "show");
  toast.textContent = text;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.remove("show"), ms);
}

// ---------------------------------------------------------------------------
// Scene, renderer, lights
// ---------------------------------------------------------------------------

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0b1014);
scene.fog = new THREE.Fog(0x0b1014, 30, 70);

const camera = new THREE.PerspectiveCamera(45, innerWidth / innerHeight, 0.1, 200);
camera.position.set(15, 11, 16);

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
controls.maxDistance = 50;

scene.add(new THREE.HemisphereLight(0x90b8e4, 0x12181f, 0.55));

const sun = new THREE.DirectionalLight(0xffffff, 1.25);
sun.position.set(14, 20, 10);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.left = -15;
sun.shadow.camera.right = 25;
sun.shadow.camera.top = 15;
sun.shadow.camera.bottom = -15;
sun.shadow.camera.near = 1;
sun.shadow.camera.far = 60;
sun.shadow.bias = -0.0005;
scene.add(sun);

// ---------------------------------------------------------------------------
// AMR mesh — primitive fallback per PRD user story 26. When a glTF is
// vendored later we swap this to GLTFLoader; bones are picked up by the
// `wheel_left` / `wheel_right` naming convention. For now the primitive
// rig exposes wheelLeft/wheelRight so the spin pipeline already works.
// ---------------------------------------------------------------------------

type AmrRig = {
  group: THREE.Group;
  wheelLeft: THREE.Object3D | null;
  wheelRight: THREE.Object3D | null;
  loadSlot: THREE.Object3D;
  wheelRadius: number;
};

function makeMiR100Primitive(wheelRadius = 0.10): AmrRig {
  const g = new THREE.Group();
  const bodyMat = new THREE.MeshStandardMaterial({ color: 0x2b3742, roughness: 0.55, metalness: 0.18 });
  const deckMat = new THREE.MeshStandardMaterial({ color: 0x4fb6ff, roughness: 0.45, metalness: 0.05 });
  const accentMat = new THREE.MeshStandardMaterial({ color: 0xff3232, roughness: 0.6, emissive: 0x441111, emissiveIntensity: 0.3 });
  const rubberMat = new THREE.MeshStandardMaterial({ color: 0x141414, roughness: 0.8 });

  const base = new THREE.Mesh(new THREE.BoxGeometry(0.89, 0.22, 0.58), bodyMat);
  base.position.y = 0.14;
  base.castShadow = true;
  base.receiveShadow = true;
  g.add(base);

  const deck = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.08, 0.50), deckMat);
  deck.position.y = 0.29;
  deck.castShadow = true;
  g.add(deck);

  const lidar = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.06, 18), accentMat);
  lidar.position.set(0.36, 0.36, 0);
  lidar.castShadow = true;
  g.add(lidar);

  const wheelGeom = new THREE.CylinderGeometry(wheelRadius, wheelRadius, 0.04, 18);
  const wheelLeft = new THREE.Mesh(wheelGeom, rubberMat);
  wheelLeft.name = "wheel_left";
  wheelLeft.rotation.x = Math.PI / 2;
  wheelLeft.position.set(0, wheelRadius, -0.30);
  wheelLeft.castShadow = true;
  g.add(wheelLeft);

  const wheelRight = new THREE.Mesh(wheelGeom, rubberMat);
  wheelRight.name = "wheel_right";
  wheelRight.rotation.x = Math.PI / 2;
  wheelRight.position.set(0, wheelRadius, 0.30);
  wheelRight.castShadow = true;
  g.add(wheelRight);

  for (const x of [-0.36, 0.36]) {
    for (const z of [-0.22, 0.22]) {
      const c = new THREE.Mesh(new THREE.SphereGeometry(0.035, 10, 8), rubberMat);
      c.position.set(x, 0.035, z);
      c.castShadow = true;
      g.add(c);
    }
  }

  // Charging halo — visible only when CHARGING.
  const halo = new THREE.Mesh(
    new THREE.RingGeometry(0.48, 0.56, 32),
    new THREE.MeshBasicMaterial({ color: 0x4dff7a, side: THREE.DoubleSide, transparent: true, opacity: 0.8 }),
  );
  halo.name = "halo";
  halo.rotation.x = -Math.PI / 2;
  halo.position.y = 0.005;
  halo.visible = false;
  g.add(halo);

  const loadSlot = new THREE.Object3D();
  loadSlot.name = "load_slot";
  loadSlot.position.set(0, 0.33, 0);
  g.add(loadSlot);

  return { group: g, wheelLeft, wheelRight, loadSlot, wheelRadius };
}

function makeCart(): THREE.Group {
  const g = new THREE.Group();
  const postMat = new THREE.MeshStandardMaterial({ color: 0xe78940, roughness: 0.55, metalness: 0.1 });
  const topMat = new THREE.MeshStandardMaterial({ color: 0xffb979, roughness: 0.55 });
  const wheelMat = new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.8 });

  const postH = 0.66;
  const positions: [number, number][] = [
    [-0.30, -0.20], [0.30, -0.20], [-0.30, 0.20], [0.30, 0.20],
  ];
  for (const [x, z] of positions) {
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, postH, 10), postMat);
    post.position.set(x, postH / 2 + 0.06, z);
    post.castShadow = true;
    g.add(post);

    const wheel = new THREE.Mesh(new THREE.SphereGeometry(0.04, 10, 8), wheelMat);
    wheel.position.set(x, 0.04, z);
    wheel.castShadow = true;
    g.add(wheel);
  }

  const top = new THREE.Mesh(new THREE.BoxGeometry(0.70, 0.04, 0.50), topMat);
  top.position.y = postH + 0.08;
  top.castShadow = true;
  g.add(top);

  for (const z of [-0.20, 0.20]) {
    const bar = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.02, 0.02), postMat);
    bar.position.set(0, 0.12, z);
    bar.castShadow = true;
    g.add(bar);
  }

  return g;
}

const amrRig = makeMiR100Primitive(0.10);
scene.add(amrRig.group);
const halo = amrRig.group.getObjectByName("halo")!;

const cartMesh = makeCart();
cartMesh.visible = false;
scene.add(cartMesh);

// glTF swap-in. Attempts to load fleet.visual_model; if it loads and exposes
// the expected wheel bones, swaps the primitive rig out. Failure is silent at
// network level and noisy at bone level — per PRD user story 26.
const gltfLoader = new GLTFLoader();

function tryLoadAmrGltf(path: string, wheelRadius: number): void {
  gltfLoader.load(
    path,
    (gltf) => {
      const root = gltf.scene;
      const wheelLeft  = root.getObjectByName("wheel_left")  as THREE.Object3D | undefined;
      const wheelRight = root.getObjectByName("wheel_right") as THREE.Object3D | undefined;

      // Strip the primitive geometry; keep the load_slot we built so the cart
      // reparenting code keeps working regardless of asset shape.
      const slot = amrRig.loadSlot;
      const haloRef = halo;
      const toRemove = amrRig.group.children.filter((c) => c !== slot && c !== haloRef);
      for (const c of toRemove) amrRig.group.remove(c);

      root.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          (obj as THREE.Mesh).castShadow = true;
          (obj as THREE.Mesh).receiveShadow = true;
        }
      });
      amrRig.group.add(root);

      if (wheelLeft)  amrRig.wheelLeft  = wheelLeft;
      else console.warn(`glTF ${path} missing bone "wheel_left" — no left wheel spin`);
      if (wheelRight) amrRig.wheelRight = wheelRight;
      else console.warn(`glTF ${path} missing bone "wheel_right" — no right wheel spin`);

      amrRig.wheelRadius = wheelRadius;
    },
    undefined,
    () => {
      // 404 / decode failure — keep primitive. Console-level info only.
      console.info(`glTF ${path} not vendored yet; using primitive rig`);
    },
  );
}

function tryLoadCartGltf(path: string): void {
  gltfLoader.load(
    path,
    (gltf) => {
      const root = gltf.scene;
      root.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          (obj as THREE.Mesh).castShadow = true;
          (obj as THREE.Mesh).receiveShadow = true;
        }
      });
      // Replace primitive cart children with the loaded scene; keep parent.
      while (cartMesh.children.length) cartMesh.remove(cartMesh.children[0]);
      cartMesh.add(root);
    },
    undefined,
    () => { console.info(`glTF ${path} not vendored yet; using primitive cart`); },
  );
}

// Track which parent the cart is attached to, so we don't reparent every tick.
let cartParent: "world" | "amr" = "world";
function attachCartTo(target: "world" | "amr"): void {
  if (cartParent === target) return;
  cartParent = target;
  if (target === "amr") {
    amrRig.loadSlot.add(cartMesh);
    cartMesh.position.set(0, 0, 0);
    cartMesh.rotation.set(0, 0, 0);
  } else {
    scene.add(cartMesh);
  }
}

// ---------------------------------------------------------------------------
// World rendering
// ---------------------------------------------------------------------------

const worldChildren: THREE.Object3D[] = [];
const nodePositions = new Map<string, { x: number; z: number }>();
let highlightRing: THREE.Mesh | null = null;

const roleColor: Record<string, number> = {
  dock: 0xff4d4d,
  predock: 0xffa64d,
  charging: 0x4dff7a,
};

function clearWorld(): void {
  worldChildren.forEach((c) => scene.remove(c));
  worldChildren.length = 0;
  nodePositions.clear();
}

function makeLabel(text: string): CSS2DObject {
  const div = document.createElement("div");
  div.className = "node-label";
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

type Node = { id: string; pose: Pose; role: string };
type EdgeRender = { from: string; to: string; maxSpeed: number };

function parseLevel(level: any): { nodes: Node[]; edges: EdgeRender[] } {
  const nodes: Node[] = [];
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
  const edges: EdgeRender[] = (level.lanes ?? []).map((l: any) => ({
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
  scene.add(floor);
  worldChildren.push(floor);

  // Walls / extents — user story 2. Rendered from level.walls[] when present,
  // plus a low perimeter rail around floor.extents so the warehouse boundary
  // is always visible. Walls schema: { from: [x,y], to: [x,y], height? }.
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
    seg.castShadow = true;
    seg.receiveShadow = true;
    scene.add(seg);
    worldChildren.push(seg);
  }

  // Always-on extent rail — three.js EdgesGeometry around the floor box, with
  // four short corner posts. Tells the viewer where the building ends.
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
  const rail = new THREE.Line(railGeom, railMat);
  scene.add(rail);
  worldChildren.push(rail);

  const postMat = new THREE.MeshStandardMaterial({ color: 0x4fb6ff, emissive: 0x224466, emissiveIntensity: 0.6 });
  for (let i = 0; i < 4; i++) {
    const [x, y] = corners[i];
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.6, 8), postMat);
    post.position.set(x, 0.30, -y);
    scene.add(post);
    worldChildren.push(post);
  }

  const grid = new THREE.GridHelper(Math.max(w, h) * 1.3, Math.round(Math.max(w, h) * 1.3), 0x4c5e72, 0x2c3540);
  grid.position.set(cx, 0.003, cz);
  (grid.material as THREE.Material).transparent = true;
  (grid.material as THREE.Material).opacity = 0.45;
  scene.add(grid);
  worldChildren.push(grid);

  // Edges: render slow lanes (max_speed ≤ 0.5) as a separate thicker, dashed
  // group so docking approaches are visible per PRD user story 6.
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const fastPos: number[] = [];
  const slowPos: number[] = [];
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
    const lines = new THREE.LineSegments(
      eg,
      new THREE.LineBasicMaterial({ color: 0x6a8aa5, transparent: true, opacity: 0.55 }),
    );
    scene.add(lines);
    worldChildren.push(lines);
  }
  if (slowPos.length > 0) {
    const eg = new THREE.BufferGeometry();
    eg.setAttribute("position", new THREE.Float32BufferAttribute(slowPos, 3));
    const lines = new THREE.LineSegments(
      eg,
      new THREE.LineDashedMaterial({ color: 0xffa64d, dashSize: 0.18, gapSize: 0.10, transparent: true, opacity: 0.95 }),
    );
    lines.computeLineDistances();
    scene.add(lines);
    worldChildren.push(lines);
  }

  for (const n of nodes) {
    const color = roleColor[n.role] ?? 0x888888;
    const x = n.pose.x;
    const z = -n.pose.y;
    nodePositions.set(n.id, { x, z });

    const marker = new THREE.Mesh(
      new THREE.CylinderGeometry(0.18, 0.18, 0.04, 24),
      new THREE.MeshStandardMaterial({
        color,
        emissive: color,
        emissiveIntensity: 0.35,
        roughness: 0.55,
      }),
    );
    marker.position.set(x, 0.022, z);
    marker.receiveShadow = true;
    scene.add(marker);
    worldChildren.push(marker);

    const label = makeLabel(n.id);
    label.position.set(x, 0.85, z);
    scene.add(label);
    worldChildren.push(label);
  }

  if (highlightRing) scene.remove(highlightRing);
  highlightRing = new THREE.Mesh(
    new THREE.RingGeometry(0.34, 0.46, 36),
    new THREE.MeshBasicMaterial({ color: 0x4fb6ff, side: THREE.DoubleSide, transparent: true, opacity: 0.9 }),
  );
  highlightRing.rotation.x = -Math.PI / 2;
  highlightRing.visible = false;
  scene.add(highlightRing);

  controls.target.set(cx, 0, cz);
  controls.update();
}

// ---------------------------------------------------------------------------
// State application
// ---------------------------------------------------------------------------

let latestSpeed = 0;
let activeOrderId = "";

function applyAMR(amr: AMRSnap): void {
  amrRig.group.position.x = amr.pose.x;
  amrRig.group.position.z = -amr.pose.y;
  amrRig.group.rotation.y = amr.pose.theta;

  cartMesh.visible = true;
  if (amr.carried_load) {
    attachCartTo("amr");
  } else {
    attachCartTo("world");
    cartMesh.position.x = amr.load.pose.x;
    cartMesh.position.z = -amr.load.pose.y;
    cartMesh.rotation.y = amr.load.pose.theta;
  }

  halo.visible = amr.mode === "CHARGING";

  if (highlightRing) {
    if (amr.current_target && nodePositions.has(amr.current_target)) {
      const p = nodePositions.get(amr.current_target)!;
      highlightRing.position.set(p.x, 0.05, p.z);
      highlightRing.visible = true;
    } else {
      highlightRing.visible = false;
    }
  }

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

  if (amr.order_id && amr.order_id !== activeOrderId) {
    activeOrderId = amr.order_id;
    dispatchBtn.disabled = true;
    dispatchBtn.textContent = "Order in flight…";
  }
  if (amr.mode === "CHARGING" && amr.carried_load === null && amr.order_id === activeOrderId && activeOrderId !== "") {
    // Order completed
    dispatchBtn.disabled = false;
    dispatchBtn.textContent = "Dispatch UC1a";
  }
}

function applyVDA5050(s: VDA5050State): void {
  const speed = Math.hypot(s.velocity.vx, s.velocity.vy);
  latestSpeed = speed;
  vdaEl.textContent =
    `vda5050 v2.0 · header #${s.headerId}\n` +
    `${s.serialNumber} · ${s.operatingMode} · ${s.driving ? "driving" : "idle"}\n` +
    `order: ${s.orderId || "—"}\n` +
    `lastNode: ${s.lastNodeId || "—"}\n` +
    `pos: ${s.agvPosition.x.toFixed(2)}, ${s.agvPosition.y.toFixed(2)}, θ${s.agvPosition.theta.toFixed(2)}\n` +
    `vel: ${speed.toFixed(2)} m/s\n` +
    `batt: ${s.batteryState.batteryCharge.toFixed(1)}% ${s.batteryState.charging ? "⚡" : ""} · reach ${s.batteryState.reach.toFixed(0)}m`;

  if (s.errors && s.errors.length > 0) {
    hmiErrors.classList.add("show");
    hmiErrors.textContent = s.errors.map(e => e.type + (e.description ? `: ${e.description}` : "")).join("\n");
  } else {
    hmiErrors.classList.remove("show");
    hmiErrors.textContent = "";
  }
}

function applyAssignmentEvent(ev: AssignmentEvent): void {
  if (ev.decision === "ACCEPTED") {
    showToast("accepted", `Order ${ev.order_id} ACCEPTED`);
  } else {
    showToast("rejected", `Order REJECTED — ${ev.reason}`, 6000);
    dispatchBtn.disabled = false;
    dispatchBtn.textContent = "Dispatch UC1a";
  }
}

function applyMasterConnection(m: MasterConn): void {
  masterDot.className = `dot ${m.state}`;
  masterState.textContent = m.state;
  dispatchBtn.disabled = (m.state !== "READY") || dispatchBtn.disabled;
}

// ---------------------------------------------------------------------------
// Wire
// ---------------------------------------------------------------------------

const ws = new WebSocket(WS_URL);
ws.onopen = () => { masterState.textContent = "waiting…"; };
ws.onclose = () => {
  masterDot.className = "dot";
  masterState.textContent = "disconnected";
  dispatchBtn.disabled = true;
};
ws.onerror = () => { showToast("rejected", "Sim host unreachable", 5000); };
ws.onmessage = (e) => {
  const msg = JSON.parse(e.data) as Msg;
  if (msg.type === "world_snapshot") {
    applyWorld(msg.world);
    // Best-effort glTF swap-in once we know fleet + load asset paths.
    const agv = msg.fleet?.agvs?.[0];
    if (agv?.visual_model) {
      const r = agv.geometry?.wheel_radius ?? 0.10;
      tryLoadAmrGltf("/" + agv.visual_model, r);
    }
    const load = msg.initial_state?.loads?.[0];
    if (load?.visual_model) tryLoadCartGltf("/" + load.visual_model);
  }
  else if (msg.type === "state_update") applyAMR(msg.amr);
  else if (msg.type === "vda5050_state") applyVDA5050(msg.state);
  else if (msg.type === "assignment_event") applyAssignmentEvent(msg.payload);
  else if (msg.type === "master_connection") applyMasterConnection(msg.payload);
};

function sendIfOpen(payload: object): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

dispatchBtn.addEventListener("click", () => {
  sendIfOpen({ type: "dispatch_uc1a" });
  showToast("info", "Dispatching UC1a…", 1800);
});

let instantSeq = 0;
function sendInstantAction(actionType: string): void {
  instantSeq += 1;
  sendIfOpen({
    type: "instant_action",
    action: {
      actionId: `viewer-${actionType}-${instantSeq}`,
      actionType,
      blockingType: "HARD",
    },
  });
}
pauseBtn.addEventListener("click",  () => { sendInstantAction("pauseOrder");  showToast("info", "Pause sent",  1500); });
resumeBtn.addEventListener("click", () => { sendInstantAction("resumeOrder"); showToast("info", "Resume sent", 1500); });

// ---------------------------------------------------------------------------
// Render loop — wheel spin from latest velocity.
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

  // ω = v / r ; spin both wheels on local Y (the cylinder's axial axis after rotation.x = π/2).
  if (latestSpeed > 1e-3) {
    const omega = latestSpeed / amrRig.wheelRadius;
    const delta = omega * dt;
    if (amrRig.wheelLeft)  amrRig.wheelLeft.rotation.y  += delta;
    if (amrRig.wheelRight) amrRig.wheelRight.rotation.y += delta;
  }

  if (highlightRing && highlightRing.visible) {
    highlightRing.rotation.z += 0.01;
  }
  if (halo.visible) {
    halo.rotation.z += 0.02;
  }

  renderer.render(scene, camera);
  labelRenderer.render(scene, camera);
}
tick();
