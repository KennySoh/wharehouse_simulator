# Three.js for a real-time simulator viewer

A guided tour of the techniques used in `viewer/src/main.ts` — the Three.js
front-end that renders a VDA5050-controlled MiR100 driving the Blue Ocean
warehouse. Each section maps a concept to the file:line in the project so
you can flip between the explanation and the working code.

> **Why this style?** Most Three.js tutorials build a hello-cube. The
> interesting problems start when the cube has to move because something
> *external* told it to, when meshes have to be swapped at runtime, when
> bones have to be discovered, and when the viewer has to stay responsive
> while a websocket fire-hoses 10 Hz state. That's what this project does
> and that's what we cover here.

---

## 0. The project shape

```
viewer/
├── index.html          # CSS overlays for the HMI
├── package.json        # three + vite, that's it
├── tsconfig.json
├── playwright.config.ts
├── src/
│   └── main.ts         # everything: scene, loaders, websocket, render loop
└── tests/              # Playwright drives the demo end-to-end
```

You don't need a framework. Vite + TypeScript + `three` is enough for a
production-ish simulator viewer. The whole renderer is one file (~430 lines)
and stays readable because each section has one job.

```bash
cd viewer
npm install
npm run dev        # http://localhost:5173
```

---

## 1. Scene, camera, renderer — and the things you usually skip

Open `viewer/src/main.ts:75-114`.

```ts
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
```

Things worth understanding:

- **`scene.fog`** matched to `scene.background` is what stops far-away
  geometry from looking pasted-on. It costs almost nothing.
- **`setPixelRatio(Math.min(devicePixelRatio, 2))`** caps DPI on retina /
  4K screens. Without the cap, a 4× pixel ratio can make a viewer chug
  before you've rendered anything interesting.
- **`PCFSoftShadowMap`** is the cheap path to shadows that don't look like
  pixel art. There's `VSMShadowMap` for higher quality, but PCF is the
  default you reach for in a sim viewer.
- **ACES tone mapping** isn't optional in 2026 — without it, anything with
  a metallic material looks washed out. `toneMappingExposure` is your
  brightness dial.

### Resize handling (file:386-391)

Hook the window resize once, do three things:

```ts
addEventListener("resize", () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();           // ← required, easy to forget
  renderer.setSize(innerWidth, innerHeight);
  labelRenderer.setSize(innerWidth, innerHeight);
});
```

If you skip `updateProjectionMatrix()`, the scene will stretch the next
frame instead of relaying out cleanly.

---

## 2. Two renderers stacked: WebGL + CSS2D

`viewer/src/main.ts:88-104`.

The HMI panel is HTML — you'll see why later — but the **node labels** in
the warehouse (`Storage-Pickup-Dock-01`, `ChargingPoint-01`) are 3D-anchored
DOM elements. That's `CSS2DRenderer`:

```ts
const labelRenderer = new CSS2DRenderer();
labelRenderer.setSize(innerWidth, innerHeight);
labelRenderer.domElement.style.position = "absolute";
labelRenderer.domElement.style.top = "0";
labelRenderer.domElement.style.left = "0";
labelRenderer.domElement.style.pointerEvents = "none";
document.body.appendChild(labelRenderer.domElement);
```

Two important details:

1. **`pointerEvents = "none"`** — otherwise the label overlay swallows your
   mouse drags and OrbitControls stops working.
2. **In the render loop you call both:**
   ```ts
   renderer.render(scene, camera);
   labelRenderer.render(scene, camera);
   ```
   Same scene, same camera. CSS2DRenderer walks the scene graph looking
   for `CSS2DObject` instances and projects them to screen coordinates.

A label is created like this (`main.ts:200-205`):

```ts
function makeLabel(text: string): CSS2DObject {
  const div = document.createElement("div");
  div.className = "node-label";              // styled in index.html
  div.textContent = text;
  return new CSS2DObject(div);
}
```

Then you `scene.add(label)` and set `label.position.set(x, 0.85, z)` like
any other object — Three.js handles the 3D-to-screen projection.

---

## 3. Lights you can actually use

`main.ts:117-130`. Two lights, one shadow caster, done:

```ts
scene.add(new THREE.HemisphereLight(0x90b8e4, 0x12181f, 0.55));

const sun = new THREE.DirectionalLight(0xffffff, 1.25);
sun.position.set(14, 20, 10);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.left   = -15;
sun.shadow.camera.right  =  25;
sun.shadow.camera.top    =  15;
sun.shadow.camera.bottom = -15;
sun.shadow.camera.near = 1;
sun.shadow.camera.far  = 60;
sun.shadow.bias = -0.0005;
scene.add(sun);
```

The non-obvious bits:

- **HemisphereLight** with sky and ground colours gives you a fake-GI
  feel for free. You almost always want one.
- **`shadow.camera.{left,right,top,bottom}`** is the *orthographic
  frustum* the directional light uses to render shadows. It must enclose
  the geometry you want shadows on; outside this rectangle, things stop
  casting. If your shadows look "cut off", this is why.
- **`shadow.bias`** at `-0.0005` is the standard fudge to kill shadow acne
  on flat planes. A common gotcha when bumping `shadowMap.type`.

Every mesh you want to throw or receive shadows on needs `castShadow = true`
or `receiveShadow = true`. You'll see this peppered through the geometry
builders.

---

## 4. OrbitControls — and why `target` matters

`main.ts:106-114`:

```ts
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(7, 0, -4);                   // ← look at the centre of the warehouse
controls.enableDamping = true;
controls.dampingFactor = 0.06;
controls.maxPolarAngle = Math.PI / 2 - 0.03;    // can't tilt under the floor
controls.minDistance = 4;
controls.maxDistance = 50;
```

`controls.target` is what the camera orbits around. If you don't set it,
you orbit the world origin, which is usually wrong. After we load the
world we recentre it on the floor (`main.ts:329-330`):

```ts
controls.target.set(cx, 0, cz);
controls.update();
```

`controls.update()` is required after any programmatic change — and you'll
see it in the per-frame tick too.

`maxPolarAngle` capped just shy of π/2 stops the camera from going through
the floor. `enableDamping` + `update()` per frame gives you that smooth
camera glide that distinguishes a viewer from a 2010 OpenGL demo.

---

## 5. Building meshes from primitives — and naming them like bones

There's no `.glb` shipped in this repo (yet). The viewer renders a
recognisable MiR100 by composing primitives. **The trick is to expose
the same names a glTF would** so the rest of the code doesn't care which
backend rendered the AMR.

`main.ts:146-204` (`makeMiR100Primitive`):

```ts
type AmrRig = {
  group: THREE.Group;
  wheelLeft:  THREE.Object3D | null;     // ← bone-equivalent
  wheelRight: THREE.Object3D | null;
  loadSlot:   THREE.Object3D;            // ← where carts attach
  wheelRadius: number;
};

function makeMiR100Primitive(wheelRadius = 0.10): AmrRig {
  const g = new THREE.Group();

  // ... base, deck, lidar (Mesh + MeshStandardMaterial) ...

  const wheelGeom = new THREE.CylinderGeometry(wheelRadius, wheelRadius, 0.04, 18);
  const wheelLeft = new THREE.Mesh(wheelGeom, rubberMat);
  wheelLeft.name = "wheel_left";          // ← matches the glTF convention
  wheelLeft.rotation.x = Math.PI / 2;     // cylinder lays on its side
  wheelLeft.position.set(0, wheelRadius, -0.30);
  g.add(wheelLeft);

  // ... wheelRight, casters ...

  const loadSlot = new THREE.Object3D();
  loadSlot.name = "load_slot";
  loadSlot.position.set(0, 0.33, 0);
  g.add(loadSlot);

  return { group: g, wheelLeft, wheelRight, loadSlot, wheelRadius };
}
```

**Why a rig object, not just a group?** The render loop needs to spin
the wheels, and the cart needs an attachment point. Returning a typed rig
lets the rest of the code address those slots without `getObjectByName`
on the hot path.

### Materials

Two `MeshStandardMaterial`s show different looks:

```ts
const bodyMat = new THREE.MeshStandardMaterial({
  color: 0x2b3742, roughness: 0.55, metalness: 0.18,
});
const accentMat = new THREE.MeshStandardMaterial({
  color: 0xff3232, roughness: 0.6,
  emissive: 0x441111, emissiveIntensity: 0.3,
});
```

`emissive` is how the LIDAR turret glows even when no light hits it
directly — emissive is "fake light from the surface itself" and doesn't
need a light source.

For the charging halo and target-highlight ring you'll see
`MeshBasicMaterial` instead — it ignores lighting entirely and is
exactly what you want for HUD-y visual feedback.

---

## 6. Loading glTF, then *swapping into* a primitive rig

`main.ts:220-262` is the load-or-fallback dance. The expectation: a real
glTF lands in `assets/models/MiR/MiR100.glb` someday; until then, run on
primitives. The code attempts the load and either swaps in the loaded
scene or keeps going.

```ts
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
const gltfLoader = new GLTFLoader();

function tryLoadAmrGltf(path: string, wheelRadius: number): void {
  gltfLoader.load(
    path,
    (gltf) => {
      const root = gltf.scene;
      const wheelLeft  = root.getObjectByName("wheel_left")  as THREE.Object3D | undefined;
      const wheelRight = root.getObjectByName("wheel_right") as THREE.Object3D | undefined;

      // Strip primitive geometry but keep the load_slot — the cart
      // reparenting code keeps working regardless of asset shape.
      const slot = amrRig.loadSlot;
      const haloRef = halo;
      const toRemove = amrRig.group.children.filter(
        (c) => c !== slot && c !== haloRef
      );
      for (const c of toRemove) amrRig.group.remove(c);

      root.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          (obj as THREE.Mesh).castShadow = true;
          (obj as THREE.Mesh).receiveShadow = true;
        }
      });
      amrRig.group.add(root);

      if (wheelLeft)  amrRig.wheelLeft  = wheelLeft;
      else console.warn(`glTF ${path} missing bone "wheel_left"`);
      if (wheelRight) amrRig.wheelRight = wheelRight;
      else console.warn(`glTF ${path} missing bone "wheel_right"`);

      amrRig.wheelRadius = wheelRadius;
    },
    undefined,
    () => console.info(`glTF ${path} not vendored yet; using primitive rig`),
  );
}
```

Five things to learn here:

1. **`gltfLoader.load(url, onLoad, onProgress, onError)`** — the error
   callback is your fallback hook. Don't swallow it.
2. **`root.traverse(...)`** walks the loaded scene tree. Every mesh
   should set `castShadow`/`receiveShadow` because glTF doesn't carry
   those.
3. **`getObjectByName(...)`** is how you find bones / named meshes. Your
   asset pipeline contract is "wheels are named `wheel_left` /
   `wheel_right`". Without that contract you'd need per-model code.
4. **Selective replacement.** We strip primitive geometry but keep the
   `load_slot` and `halo` so the rest of the code still works. This is
   the runtime equivalent of "preserve the rig contract".
5. **Failure logs `console.info`, not `console.warn`.** A missing glTF
   isn't an error — it's the documented fallback. Reserve warnings for
   "the asset loaded but is wrong".

---

## 7. Drawing lines: `LineSegments` and `LineDashedMaterial`

The warehouse has lanes (edges) connecting nodes. Some are fast traversal
edges, some are slow docking approaches. The viewer draws them
differently — `main.ts:282-309`.

```ts
const fastPos: number[] = [];
const slowPos: number[] = [];
for (const e of edges) {
  const buf = e.maxSpeed <= 0.5 ? slowPos : fastPos;
  buf.push(from.pose.x, 0.008, -from.pose.y);
  buf.push(to.pose.x,   0.008, -to.pose.y);
}

if (fastPos.length > 0) {
  const eg = new THREE.BufferGeometry();
  eg.setAttribute("position", new THREE.Float32BufferAttribute(fastPos, 3));
  const lines = new THREE.LineSegments(
    eg,
    new THREE.LineBasicMaterial({ color: 0x6a8aa5, transparent: true, opacity: 0.55 }),
  );
  scene.add(lines);
}

if (slowPos.length > 0) {
  const eg = new THREE.BufferGeometry();
  eg.setAttribute("position", new THREE.Float32BufferAttribute(slowPos, 3));
  const lines = new THREE.LineSegments(
    eg,
    new THREE.LineDashedMaterial({
      color: 0xffa64d, dashSize: 0.18, gapSize: 0.10,
      transparent: true, opacity: 0.95,
    }),
  );
  lines.computeLineDistances();     // ← required for dashes
  scene.add(lines);
}
```

The **`computeLineDistances()` call is the easy-to-miss bit**: dashed
materials compute the dash pattern from a per-vertex `lineDistance`
attribute, and you have to populate it explicitly after writing the
positions. Forget it, and dashes won't appear — you'll get a solid line
and assume the material is broken.

`LineSegments` consumes pairs of vertices (start, end, start, end, …),
unlike `Line` which connects them sequentially. For independent segments,
you want `LineSegments`.

---

## 8. The render loop — `requestAnimationFrame`, delta time, and frame-rate-independent motion

`main.ts:415-441`. The pattern that matters:

```ts
let lastFrameTs = performance.now();

function tick() {
  requestAnimationFrame(tick);
  const now = performance.now();
  const dt = Math.min(0.1, (now - lastFrameTs) / 1000);    // seconds, clamped
  lastFrameTs = now;

  controls.update();

  // ω = v / r ; spin both wheels on local Y (the cylinder's axial axis
  // after rotation.x = π/2).
  if (latestSpeed > 1e-3) {
    const omega = latestSpeed / amrRig.wheelRadius;
    const delta = omega * dt;
    if (amrRig.wheelLeft)  amrRig.wheelLeft.rotation.y  += delta;
    if (amrRig.wheelRight) amrRig.wheelRight.rotation.y += delta;
  }

  if (highlightRing?.visible) highlightRing.rotation.z += 0.01;
  if (halo.visible)           halo.rotation.z         += 0.02;

  renderer.render(scene, camera);
  labelRenderer.render(scene, camera);
}
tick();
```

Three rules of a render loop:

1. **Schedule the next frame at the top.** Calling `requestAnimationFrame`
   before doing work means the browser knows you want another frame
   regardless of whether the body throws.
2. **Use delta time** for anything that has units. Wheel spin is
   `omega * dt`. If you wrote `+= 0.05` you'd get different speeds on
   a 60 Hz vs 144 Hz monitor.
3. **Clamp dt** (`Math.min(0.1, ...)`). When the user tabs away,
   `performance.now()` keeps ticking but `tick` doesn't fire. The first
   frame back can have a `dt` of seconds, which spins the wheels by
   half a turn and looks like a teleport. A 100 ms ceiling is enough.

The physics formula here — *ω = v / r* — works because of the rig:
`wheelLeft`'s cylinder geometry has its axis on local Y after the
`rotation.x = π/2` setup. So spinning means incrementing `rotation.y`.

---

## 9. Re-parenting at runtime — make the cart ride the AMR

This is the visual half of "the AMR carries the cart" — the Python sim
host tells the viewer when carry-state changes; the viewer reparents the
cart's mesh from the world to the AMR's `load_slot`. `main.ts:283-296`:

```ts
let cartParent: "world" | "amr" = "world";

function attachCartTo(target: "world" | "amr"): void {
  if (cartParent === target) return;     // ← guard, no thrashing
  cartParent = target;
  if (target === "amr") {
    amrRig.loadSlot.add(cartMesh);       // reparent
    cartMesh.position.set(0, 0, 0);      // local to the slot
    cartMesh.rotation.set(0, 0, 0);
  } else {
    scene.add(cartMesh);                 // reparent back to world
  }
}
```

Three.js reparenting is just `parent.add(child)` — the engine removes
the child from its previous parent automatically. The trap is **the
child's transform is interpreted in the new parent's local space**, so
you almost always want to zero or re-set position/rotation when you move
it.

The `cartParent` cache stops us from issuing `add()` calls every frame.
Reparenting is cheap, but free is cheaper, and unnecessary scene-graph
mutation hurts diff-based debuggers.

---

## 10. State coming from outside Three.js

A simulator viewer is a *renderer of external state*, not an
authoritative source of truth. The application of incoming state is one
small function — `main.ts:368-405`.

```ts
function applyAMR(amr: AMRSnap): void {
  // Pose: convert sim's (x, y, theta) to Three.js (x, z=-y, rotY=theta).
  amrRig.group.position.x = amr.pose.x;
  amrRig.group.position.z = -amr.pose.y;
  amrRig.group.rotation.y = amr.pose.theta;

  // Cart re-parenting follows the carried_load flag.
  if (amr.carried_load) attachCartTo("amr");
  else                  attachCartTo("world");

  // Visual badges driven by AMR mode.
  halo.visible = amr.mode === "CHARGING";

  // Target ring follows current target node.
  if (amr.current_target && nodePositions.has(amr.current_target)) {
    const p = nodePositions.get(amr.current_target)!;
    highlightRing.position.set(p.x, 0.05, p.z);
    highlightRing.visible = true;
  } else {
    highlightRing.visible = false;
  }

  // DOM HMI panel — written here, not via React/Vue/etc.
  hmiSerial.textContent = amr.serial;
  hmiMode.textContent   = amr.mode;
  hmiMode.className     = `mode ${amr.mode}`;
  // ...
}
```

Two patterns I want you to notice:

### The coordinate-system convention

Three.js is Y-up, right-handed. The sim's planar coordinates are X-east,
Y-north (top-down 2D). Mapping is:

| sim       | three.js   |
|-----------|------------|
| `x`       | `x`        |
| `y`       | `-z`       |
| `theta`   | `rotation.y` |

Pick this convention once, write it down, never deviate. Every place you
mix it up gives you bugs that look like "everything is rotated wrong".

### State → property mutations, no reconciliation

There's no virtual DOM here. Each state update directly writes to
`object.position`, `mesh.visible`, `element.textContent`. At 10 Hz with
~10 objects this is faster, simpler, and easier to debug than any
declarative framework. The cost is discipline: every property you read
in `tick()` must be writable by `applyAMR()`.

---

## 11. WebSocket lifecycle — the connection is part of your scene

`main.ts:407-432`:

```ts
const ws = new WebSocket(WS_URL);

ws.onopen  = () => { masterState.textContent = "waiting…"; };
ws.onclose = () => {
  masterDot.className = "dot";              // clear the colour
  masterState.textContent = "disconnected";
  dispatchBtn.disabled = true;
};
ws.onerror = () => { showToast("rejected", "Sim host unreachable", 5000); };

ws.onmessage = (e) => {
  const msg = JSON.parse(e.data) as Msg;
  if      (msg.type === "world_snapshot")   applyWorld(msg.world);
  else if (msg.type === "state_update")     applyAMR(msg.amr);
  else if (msg.type === "vda5050_state")    applyVDA5050(msg.state);
  else if (msg.type === "assignment_event") applyAssignmentEvent(msg.payload);
  else if (msg.type === "master_connection")applyMasterConnection(msg.payload);
};
```

What's worth copying:

- **Disable the action buttons on `onclose`.** The user can't dispatch if
  the sim host is gone. The viewer's UI should reflect that without
  needing the user to find out the hard way.
- **Show an error on `onerror`.** The browser's WebSocket error events
  are vague — "error" is all you get. Combine it with a UI signal and a
  console hint.
- **Dispatch on `msg.type`.** The wire is JSON tagged unions. A discriminated
  `Msg` type in TypeScript turns this into safe code:

```ts
type Msg = WorldSnap | StateUpd | VDAState | AsgnEvt | MasterEvt;
```

The compiler checks the `if` chain is exhaustive (if you `switch` it,
explicitly).

### Two-way: sending input back

The dispatch button posts a JSON message back:

```ts
dispatchBtn.addEventListener("click", () => {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "dispatch_uc1a" }));
  }
});
```

The `readyState === OPEN` check is the cheap insurance against clicking
before the socket finishes its handshake.

---

## 12. DOM overlays for HMI — and why this is the right call

The HMI panel (mode badge, battery bar, order ID, etc.) is HTML+CSS, not
Three.js geometry. See `viewer/index.html:79-99` and `main.ts:46-66`.

```ts
const hmiSerial      = $("hmiSerial");
const hmiMode        = $("hmiMode");
const hmiBatteryFill = $("hmiBatteryFill") as HTMLDivElement;
const hmiBatteryPct  = $("hmiBatteryPct");
```

Why not draw it in 3D?

- **Pixel-perfect typography is free in HTML.** Three.js text is
  expensive (SDF fonts, TextGeometry, etc.) and never reads as crisp.
- **Accessibility for free.** Screen readers, keyboard nav, find-in-page
  all work on real DOM.
- **Layout engine for free.** Flexbox > rolling your own anchor logic.
- **Animation for free.** `transition: width 0.4s ease` on the battery
  fill is one line of CSS.

Use Three.js for the things that have to be in 3D space — meshes,
particles, post-processing. Use the DOM for the heads-up display.

The exception is **3D-anchored labels** like the node names, which need
to follow positions in the scene. That's what `CSS2DRenderer` is for —
it gives you HTML elements whose `position` you set in 3D space and the
projection happens for you (see §2).

---

## 13. Testing the viewer end-to-end with Playwright

`viewer/tests/uc1a.spec.ts`. Playwright drives a real Chromium against
the running viewer + sim host:

```ts
test("UC1a end-to-end", async ({ page }) => {
  await page.goto("/");

  await expect(page.locator("#masterState")).toHaveText("READY", { timeout: 20_000 });
  await page.locator("#dispatchBtn").click();
  await expect(page.locator("#toast")).toContainText("ACCEPTED", { timeout: 10_000 });

  // … chain assertions for each step of the route …

  await expect(page.locator("#hmiLast")).toHaveText("ChargingPoint-01", { timeout: 60_000 });
  await expect(page.locator("#hmiMode")).toHaveText("CHARGING",         { timeout: 15_000 });
});
```

Two things make this work:

1. **The HMI is HTML.** Playwright can `locator("#hmiMode")` directly.
   If the HMI were canvas-drawn text, you'd be reduced to screenshot
   diffing — slow, flaky, and a nightmare to maintain.
2. **State changes are visible in the DOM.** Because `applyAMR()` writes
   to `textContent`, asserting on it asserts on the simulation's actual
   state, not on some intermediate render artefact.

If you ever wonder "should this widget be HTML or Three.js?" — ask
yourself whether you'd want to assert on it from a test. If the answer
is yes, DOM.

---

## 14. Patterns to take with you

Distilled from the project:

- **Rig contracts > model contracts.** Build an `AmrRig` interface
  (group, wheels, load slot, wheel radius). Implement it from primitives
  *or* from glTF. Downstream code addresses the rig, not the source.
- **`getObjectByName` is fine at load time, not in the hot path.** Cache
  references when the asset comes in.
- **One pass over state per message.** `applyAMR(snap)` rewrites
  everything it cares about; no diffing, no half-state. Easier to debug.
- **Delta-time everything in the render loop.** Even the spinning halo.
- **DOM for UI, Three.js for space, `CSS2DRenderer` for the bridge.**
- **Resize handlers update three things:** camera aspect, renderer size,
  label-renderer size. Forgetting one will haunt you.
- **`requestAnimationFrame` first, render last.** A render-loop crash
  shouldn't stop scheduling the next frame while you're debugging.

---

## 15. What's still on the project's todo list

(Useful as exercises if you want to extend this.)

1. **Vendor real glTF assets** (`assets/models/MiR/MiR100.glb`,
   `MiRCart.glb`). The loader is already wired — drop them in and the
   wheel-spin path picks up the bones automatically.
2. **Animate the loading approach.** The slow-zone dash already changes,
   but the AMR's deceleration could be visualised by lerping the deck
   colour.
3. **Show the Fleet Roster.** A new `fleet_roster` topic was added on
   the sim side; surfacing it as a tiny "online robots" pill in the HMI
   is a 10-line patch.
4. **Wheel-rolling sound.** Three.js has `PositionalAudio`; attach an
   `AudioListener` to the camera, an `Audio` source to the AMR group,
   gate `play()/pause()` on `latestSpeed > threshold`.

---

## Appendix — files referenced

| Topic                  | File                                  | Lines     |
|------------------------|---------------------------------------|-----------|
| Scene / renderer setup | `viewer/src/main.ts`                  | 75–114    |
| CSS2DRenderer          | `viewer/src/main.ts`                  | 88–104    |
| Lighting               | `viewer/src/main.ts`                  | 117–130   |
| Orbit controls         | `viewer/src/main.ts`                  | 106–114   |
| Primitive MiR100 rig   | `viewer/src/main.ts`                  | 146–204   |
| glTF load + fallback   | `viewer/src/main.ts`                  | 220–262   |
| Slow / fast lane lines | `viewer/src/main.ts`                  | 282–309   |
| Walls / extent rail    | `viewer/src/main.ts`                  | 311–353   |
| Render loop            | `viewer/src/main.ts`                  | 415–441   |
| State application      | `viewer/src/main.ts`                  | 368–405   |
| WebSocket wire         | `viewer/src/main.ts`                  | 407–432   |
| HMI styles             | `viewer/index.html`                   | 6–171     |
| Playwright e2e         | `viewer/tests/uc1a.spec.ts`           | whole     |
