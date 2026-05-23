---
title: Three.js warehouse simulator — VDA5050-controlled AMR running the Blue Ocean UC1a demo
status: ready-for-agent
references:
  - CONTEXT.md
  - docs/adr/0001-ros2-internal-vda5050-mqtt-edge.md
  - docs/adr/0002-threejs-as-viewer.md
  - docs/adr/0003-gazebo-fuel-models-visual-only.md
  - docs/adr/0004-vendored-gltf-asset-pipeline.md
  - docs/adr/0005-sim-host-in-process-actors.md
  - docs/adr/0006-python-sim-host.md
  - docs/adr/0007-rosbridge-roslibjs-viewer-transport.md
  - docs/brianstorm/vda5050/blue_ocean_project_demo.md
  - scenarios/blue_ocean/uc1a_smoke_single_amr.yaml
---

# Three.js warehouse simulator — VDA5050-controlled AMR running the Blue Ocean UC1a demo

## Problem Statement

I want to see a mobile robot drive around a warehouse in a browser and execute
the Blue Ocean UC1a material-handling cycle (Storage → LabAuto → Charger).
Today the project already renders a scene and runs an AMR through that route,
but the route is hard-coded into the scenario YAML and read directly by the
AMR actor. There is no real **VDA5050Master Device Controller** between the
dispatcher and the AMR, so the AMR isn't actually VDA5050-controlled — only
VDA5050-reporting. A real Master/AMR boundary on the wire is what makes the
sim useful: it's what real fleet-management software and real Reeman/MiR
firmware would connect to. Until that boundary exists the demo is a puppet
show, not a simulation. On top of that, the AMR is currently a stand-in box
shape rather than a recognisable MiR100, which makes the demo unconvincing
when shown to anyone outside the team.

## Solution

Build a Three.js-rendered Blue Ocean warehouse where a **MiR100 visual model
(Gazebo Fuel asset, glTF-vendored per ADR-0003 / ADR-0004) visibly drives
around** under genuine VDA5050 control:

1. A scenario stimulus publishes an **`assign_order_request`** onto the
   internal bus (taking RES's role for the demo — see Out of Scope).
2. A real **VDA5050Master Device Controller** actor validates the request
   against the Fleet Roster and the AMR's **Factsheet**, then publishes a
   v2.0 **Order** on the per-AGV `order` topic and emits
   `assignment_results`.
3. The **VDA5050Client Device** (refactored from the current `agv.py`)
   consumes that `order` topic — *not* the scenario YAML — runs the Node-by-
   Node action ladder (move → dock → pick → undock → move → dock → drop →
   undock → startCharging), and publishes `state` / `connection` /
   `factsheet` / `visualization`.
4. An optional **MQTT bridge** mirrors the per-AGV ROS topics onto the
   standard `uagv/v2/<manufacturer>/<serial>/...` topic tree, so a real
   external Master or FMS can drop in.
5. The **Three.js viewer** loads the MiR100 glTF, spins its wheel bones from
   the published velocity, renders the Blue Ocean L1 floor with Nodes /
   Pre-Docks / Docks / Charging Point visibly marked, reparents the
   `STORAGE_CART` glTF to the AMR during the pick/drop window, and overlays
   live HMI: pose, current Order, current Node, battery, errors.

The result: open the browser, click "dispatch", and watch a recognisable
MiR100 drive the Blue Ocean cycle end-to-end while every message it executes
is a standards-conformant VDA5050 Order on the wire.

## User Stories

**Watching the demo**

1. As a demo viewer, I want to open `http://localhost:5173` and see a 3D
   warehouse with a visible MiR100 robot, so I immediately recognise what the
   simulator is showing.
2. As a demo viewer, I want the floor of the warehouse rendered with visible
   walls / extents matching the Blue Ocean L1 map, so I can orient myself.
3. As a demo viewer, I want the **Charging Point**, the two **Pre-Dock**
   Nodes, and the two **Dock** Nodes to be visibly marked (colour-coded
   discs / posts / labels), so I can tell pickup from dropoff at a glance.
4. As a demo viewer, I want a **STORAGE_CART** rendered at the Storage Pickup
   Dock before the run starts, so the world looks pre-staged.
5. As a demo viewer, I want a "dispatch UC1a" button (or equivalent
   single-action trigger) in the viewer HMI, so I can start the demo without
   touching a terminal.
6. As a demo viewer, I want the MiR100 to visibly drive from the Charging
   Point to the Storage Pre-Dock, then slow down on the Edge into the
   Storage Dock, so the Pre-Dock semantics from the glossary are obvious on
   screen.
7. As a demo viewer, I want the wheels of the MiR100 to visibly spin while
   it's moving and stop when it's stationary, so the motion looks live, not
   teleported.
8. As a demo viewer, I want the AMR to face the direction of travel (yaw
   tracks heading), so motion looks physical rather than ice-skater drift.
9. As a demo viewer, I want the AMR to **pause at the Dock**, then **carry
   the cart away with it**, so the `pick` action is unambiguous visually.
10. As a demo viewer, I want the cart to **stay still at the LabAuto Dock
    after the drop**, so the `drop` action is also unambiguous.
11. As a demo viewer, I want the AMR to return to the **Charging Point** and
    visibly stay there (with a "charging" indicator), so the final
    `startCharging` action lands clearly.
12. As a demo viewer, I want an HMI overlay showing the AMR's current Mode
    (`IDLE`/`MOVING`/`DOCKING`/`CHARGING`/`PAUSED`), battery percentage,
    current Order ID, and last Node ID, so I can describe what the robot is
    doing without watching the topic log.
13. As a demo viewer, I want camera controls (orbit / zoom / pan), so I can
    look at the docking action up close or pull back to see the whole route.

**Real VDA5050 control**

14. As a fleet integrator, I want the AMR's route to come from an `order`
    message on a topic — not from the scenario YAML — so the simulator
    actually exercises the VDA5050 control path I would use in production.
15. As a fleet integrator, I want a real **VDA5050Master Device Controller**
    actor that subscribes to `assign_order_request` and publishes `order` per
    AGV, so the RES↔Master↔AGV chain is wire-honest and not a shortcut.
16. As a fleet integrator, I want the Master to **validate** every Order
    against the AGV's Factsheet (kinematic class, supported actions,
    geometry, charging.type) and reject mismatched orders with a typed
    reason, so misconfigured fleets fail loudly at assignment time, not
    silently mid-route.
17. As a fleet integrator, I want the Master to publish
    `assignment_results` with `decision ∈ {ACCEPTED, REJECTED}` plus a
    reason string referencing the offending field, so I can debug rejections
    from the scenario log alone.
18. As a fleet integrator, I want the Master to maintain a **Fleet Roster**
    (diff-onboarded — present-but-untracked → onboard, absent-but-tracked
    → offboard), so adding a second AMR later requires zero Master code
    change.
19. As a fleet integrator, I want the AMR's Client Device to consume
    **`instantActions`** (at minimum `pauseOrder`, `resumeOrder`,
    `startCharging`, `cancelOrder`) and react with the correct
    `blocking_type` semantics, so I can build a "panic stop" / "resume" UI on
    top of it.
20. As a fleet integrator, I want every per-AGV ROS topic
    (`order`, `instantActions`, `state`, `connection`, `factsheet`,
    `visualization`) optionally mirrored onto **MQTT** under
    `uagv/v2/<manufacturer>/<serial>/...`, so real AGV firmware or external
    FMS can connect on the standard wire.
21. As a fleet integrator, I want a **`master_connection`** topic (one per
    Master) and a per-AGV **`connection`** topic that uses MQTT LWT
    semantics for `CONNECTION_BROKEN`, so liveness signalling matches what
    real AGVs and Masters do.
22. As a fleet integrator, I want the simulator to remain **headless when no
    viewer is attached**, so I can run scenarios in CI without a browser
    (per ADR-0002).
23. As a fleet integrator, I want a single sim host process to scale to
    multiple in-process AGV actors with one topic namespace per AGV (per
    ADR-0005), so adding AMRs to a scenario is data, not deploy.

**Visual asset pipeline**

24. As a viewer developer, I want the MiR100 visual asset loaded from a
    vendored `.glb` (per ADR-0004) using Three.js `GLTFLoader`, so the same
    pipeline works for any future Fuel or bespoke asset.
25. As a viewer developer, I want the AGV's wheel articulation driven from
    the published `velocity` (forward speed → wheel angular velocity by
    wheel radius), with bones bound by convention (`wheel_left`,
    `wheel_right`), so wheel spin works without per-model special-casing.
26. As a viewer developer, I want a **fallback "block AGV"** primitive
    rendered if the glTF fails to load or the expected bones are missing,
    with a console warning naming the missing bone, so a bad asset is
    visible without crashing the viewer.
27. As a viewer developer, I want the cart rendered from its own glTF
    (`STORAGE_CART` → MiRCart asset) and reparented to the AMR's load slot
    during the pick → drop window, so carry behaviour is one transform
    update rather than a mesh rewrite.
28. As a viewer developer, I want the world (floor extents, Nodes, Edges
    with `max_speed` hints) rendered from the same `world.yaml` the sim
    host loads, so the viewer and the planner never disagree about geometry.

**Scenario authoring & UC1a-specific**

29. As a scenario author, I want UC1a defined entirely in
    `scenarios/blue_ocean/uc1a_smoke_single_amr.yaml` (already exists) with
    the stimulus publishing an `assign_order_request` onto the wire, so the
    simulator runs end-to-end from one file.
30. As a scenario author, I want an `expected_outcome` block (already exists)
    that the sim host can evaluate at end-of-run and emit a pass/fail
    summary, so the scenario is self-checking.
31. As a scenario author, I want the **Pre-Dock → Dock Edge** to carry
    `max_speed: 0.5` and `rotation_allowed: false`, so the AMR visibly
    slows down on approach (matching the glossary).
32. As a scenario author, I want the AMR's start pose to be the
    `ChargingPoint-01` with `mode: CHARGING` and `battery_percent: 92.0`
    (matching the existing scenario), so initial state is recoverable from
    YAML.
33. As a scenario author, I want the `startCharging` instant action to
    visibly increase the battery percentage at the documented rate (~12
    %/min), so the charging step has observable effect, not just a label.

## Implementation Decisions

### Module shape

Three deep modules to add/modify (the user explicitly excluded a standalone
RES from this PRD — see Out of Scope):

- **VDA5050Master Device Controller** *(new Python actor)*
  - Inputs: `assign_order_request` (one topic, fleet-scoped); Fleet Roster
    snapshots; per-AGV `state` and `connection` topics.
  - Outputs: per-AGV `order` and `instantActions`; `assignment_results`
    (one topic, fleet-scoped); `master_connection`.
  - Owns: Assignment table (open assignments keyed by `assignment_id`),
    Order validation against Factsheet, onboarding diff against Fleet
    Roster, and the boundary between job logic (above) and motion logic
    (below).
  - Pure-logic core: an Order Validator function — `(Factsheet, Order) →
    (ACCEPTED | REJECTED, reason)` — extractable from IO and reusable in
    other Master implementations.

- **VDA5050Client Device refactor** *(modify `sim_host/agv.py`)*
  - Stop reading `scenario["stimuli"][0]["order"]` directly. Instead
    subscribe to its own `order` topic and process whatever Master sends.
  - Move the per-Node action ladder (move → dock → pick → undock →
    startCharging) into a state machine that operates on the incoming
    Order's `nodes` / `edges`, not a flat `route` list.
  - Honour `instantActions`: `pauseOrder` (HARD blocking → halt at next
    Node), `resumeOrder`, `startCharging`, `cancelOrder`.
  - Publish a `factsheet` on startup (from `fleet.yaml`) so the Master can
    validate against real capabilities.
  - Continue publishing `state` at the existing rate (10 Hz), now driven by
    real Order progress rather than scenario indices.

- **MQTT bridge** *(new, optional, gated by `perturbations.mqtt_bridge`
  scenario flag — already stubbed in `uc1a_smoke_single_amr.yaml`)*
  - For every onboarded AGV: subscribe to `state`/`connection`/`factsheet`/
    `visualization` on the internal bus, republish on
    `uagv/v2/<manufacturer>/<serial>/...`; subscribe to upstream `order`/
    `instantActions` and republish on the internal bus.
  - Use MQTT LWT to publish `connection: CONNECTION_BROKEN` if the bridge
    process drops.
  - Bridge is the only place MQTT exists; the rest of the sim stays on
    rclpy / DDS.

### Viewer enhancements

- **glTF asset loading** via Three.js `GLTFLoader`. Asset path comes from
  the AGV's `visual_model` field (already in `fleet.yaml`:
  `assets/models/MiR/MiR100.glb`). git-lfs is enabled for `assets/models/`
  per ADR-0004.
- **Joint binding by bone-name convention** per ADR-0004: a small module
  scans the loaded glTF for `wheel_left`, `wheel_right` bones; if found,
  applies a rotation each frame derived from
  `velocity.vx / wheel_radius`. Wheel radius reads from `factsheet.geometry`
  (add a `wheel_radius` field; default 0.1 m for MiR100). If bones are
  missing, log once and continue with no articulation — model-side bug, not
  viewer bug.
- **Cart asset and load reparenting**: load MiRCart glTF at scenario start;
  position it at the Node named in `initial_state.loads[].at_node`; when
  the AMR's published `state.loads[]` becomes non-empty, reparent the cart
  mesh under the AMR; when it becomes empty again, reparent back to the
  world at the AMR's current pose.
- **World rendering**: a `WorldRenderer` reads the same `world.yaml` the
  sim host broadcasts in `world_snapshot` and draws:
  - Floor plane sized to `floor.extents`.
  - Node markers — discs colour-coded by role (`charging` = green,
    `predock` = orange, `dock` = red, default = grey) with a CSS2D label
    of the Node name.
  - Edge lines between connected Nodes; Edges with `max_speed ≤ 0.5`
    rendered dashed/thicker to signal the docking approach.
- **HMI panel** (CSS2D overlay, top-left corner): AMR serial, current
  Mode, battery %, current Order ID, last Node ID, current target Node;
  red banner if `state.errors[]` non-empty.
- **Dispatch button** (top-right): sends `{"type": "dispatch_uc1a"}` over
  the WebSocket; sim host treats this as equivalent to firing the
  scenario's `at_t: 0.0` stimulus on demand. This is a viewer-side
  convenience; the underlying wire message is still the same
  `assign_order_request` defined in the scenario.

### Transport

Stays on plain WebSocket for this PRD (per README's MVP note — rosbridge
is the documented target via ADR-0007 but explicitly deferred to
iteration 2). Two new message types on the existing socket:

- Browser → host: `{"type": "dispatch_uc1a"}` (and later
  `{"type": "instant_action", "action": "pauseOrder" | ...}`).
- Host → browser: existing `world_snapshot` / `state_update` /
  `vda5050_state` are sufficient; add `{"type": "assignment_event", ...}`
  for ACCEPTED / REJECTED / FINISHED transitions so the HMI can flash
  state changes.

The on-the-wire VDA5050 messages themselves remain ROS-2-side; the
WebSocket is the *viewer transport*, not the VDA5050 wire.

### World model

`world.yaml` already follows the RMF building.yaml shape (`vertices` /
`lanes` with type-tagged properties). No schema change. Two minor additions
used by the new modules:

- Edge property `max_speed` already supported; render-time honoured by both
  the AMR motion model (cap forward speed on slow Edges) and the viewer
  (dashed Edge line).
- Node property `theta` already supported; used as the dock-approach
  heading.

### State machine (Client Device)

The Client Device's per-Order loop, distilled to the decision-relevant bits
(prototype-derived from the existing `agv.py` `.run()` and the VDA 5050 ↔
Open-RMF topic map in the Blue Ocean demo doc):

```
on order received:
  for node in order.nodes:
    move_to(node.position) with edge.max_speed cap
    publish state(lastNodeId=node.id)
    for action in node.actions:
      match action.type:
        "dock":          mode=DOCKING; pause; publish actionState(FINISHED)
        "pick":          carry_load = action.loadId; emit loads[]; FINISHED
        "drop":          carry_load = None; loadPose = currentPose; FINISHED
        "undock":        mode=MOVING; pause; FINISHED
        "startCharging": mode=CHARGING; loop battery_tick until cancel
on instantAction:
  pauseOrder:  set paused=True at next safe Node
  resumeOrder: clear paused
  cancelOrder: abort current order, mode=IDLE, publish order canceled
```

The battery model and arrival tolerances stay as currently tuned in
`agv.py`; only the *trigger* for action execution moves from "scenario
index" to "Order action list".

## Testing Decisions

The user did **not** mandate tests as part of this PRD. The work ships with
the existing scenario-level smoke (`uc1a_smoke_single_amr.yaml`'s
`expected_outcome` block) as the only automated check; running that
scenario headless and confirming pass is the acceptance signal.

Module-level unit / integration tests are **deferred** — not because the
modules aren't testable (the Order Validator and the Client state machine
are both pure, IO-free, and would be cleanly unit-testable), but because
the user prefers to defer them at this stage. The PRD calls out the test
seams in the Implementation Decisions section so they're not designed away;
adding tests later is a follow-on PRD, not a redesign.

Good-test note for the eventual follow-on: tests should hit each module's
external interface only — Order Validator inputs a Factsheet + Order and
returns a verdict; the state machine inputs a (state, message, tick) tuple
and returns the next state + outgoing messages. No reaching into private
fields, no asserting on tick counts, no mocking `asyncio`. Prior art: the
existing `expected_outcome` block in the scenario YAML is the model — assert
end-state, not call sequence.

## Out of Scope

- **RES (Resource/Execution Service)** as a standalone actor. For this PRD
  the scenario stimulus publishes `assign_order_request` directly; a real
  RES that converts high-level jobs (`replenish_lab_auto`) into
  assignments is a follow-on. The wire shape Master consumes stays the
  same either way, so this is additive.
- **Forklifts, doors, lifts, multiple AMRs.** MVP fleet is one MiR100 per
  README. Multi-AMR is implicit in the in-process-actor design (ADR-0005)
  but no scenario in this PRD exercises it.
- **rosbridge_suite / roslibjs transport.** ADR-0007 is the documented
  target; this PRD keeps the existing plain WebSocket. Swapping in
  rosbridge is its own piece of work.
- **Custom kinematics / collision sim / sensor sim / localization noise.**
  The current diff-drive + tolerance-based arrival check is adequate for
  the demo. Localization noise is scaffolded in the scenario YAML
  (`perturbations.localization_noise`) but not wired up here.
- **Gazebo runtime.** Per ADR-0003, Gazebo Fuel is an asset library; we
  do not run Gazebo Sim.
- **MiR100 articulation beyond wheels.** No mast, no lift arm — MiR100 is
  diff-drive only. Forklift mast articulation is a future PRD.
- **Persistent state across runs.** Each scenario run starts from the
  YAML-declared initial state.
- **Authentication / multi-tenant MQTT.** The MQTT bridge is anonymous
  loopback; production auth is out of scope.

## Further Notes

- The **node naming divergence** between the brainstorm doc
  (`Reeman-ChargingPoint-01`, manufacturer `Reeman`) and the current
  scenario (`ChargingPoint-01`, manufacturer `MiR`) is real and
  intentional — see the comment block at the top of
  `scenarios/blue_ocean/uc1a_smoke_single_amr.yaml`. ADR-0003's
  supersession note covers the MiR100-only scope decision. The brainstorm
  doc remains the source for the *flow*; the scenario YAML is the source
  for the *names actually on the wire*. This PRD adopts the scenario
  YAML's names.
- The Open-RMF airport `building.yaml` referenced by the brainstorm doc
  (with the Blue Ocean waypoints appended at indices 1297–1301 on
  `graph_idx: 10`) is **not** the world this simulator loads — that file
  is reference / cross-pollination from the RMF ecosystem. The simulator
  loads its own `scenarios/blue_ocean/world.yaml`, which follows the
  same shape but is purpose-built for the Blue Ocean demo. Treat the
  airport yaml as glossary cross-reference, not deploy artifact.
- All glossary terms used in this PRD (**AGV**, **AMR**, **Order**,
  **Assignment**, **Node**, **Edge**, **Dock**, **Pre-Dock**, **Charging
  Point**, **Cart**, **STORAGE_CART**, **Factsheet**, **Visual Model**,
  **Fleet Roster**, **VDA5050Master Device Controller**, **VDA5050Client
  Device**, **Instant Action**, **Dispenser**, **Ingestor**) match
  `CONTEXT.md`. If anything in the implementation forces a new term, add
  it there in the same PR and link the PRD to it.
- "ready-for-agent" triage label requested by the to-prd skill is not
  applicable — no issue tracker is wired up. This file's frontmatter
  carries `status: ready-for-agent` as a stand-in.
