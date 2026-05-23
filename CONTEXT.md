# Warehouse Simulator

A Three.js-rendered warehouse where heterogeneous mobile robots, automated forklifts, doors, and lifts behave as VDA5050-conformant devices on a ROS 2 internal bus, with an optional MQTT bridge that exposes simulated AGVs to real fleet-management software on the standard VDA5050 wire format.

## Language

### Fleet & control

**RES** (Resource/Execution Service):
The fleet-level dispatcher that decides which AGV gets which job and issues `assign_order_request` to a VDA5050Master Device Controller. Does not talk to AGVs directly.
_Avoid_: Dispatcher, scheduler, planner, FMS.

**VDA5050Master Device Controller**:
Per-fleet gateway sitting between RES and the AGVs. Validates incoming assignments against fleet roster and AGV state, then forwards as a VDA5050 Order to the relevant VDA5050Client Device. The boundary between job logic (RES) and motion logic (AGV).
_Avoid_: Fleet manager, controller, gateway, Master Device Controller (use the VDA5050-prefixed form).

**VDA5050Client Device**:
Per-AGV ROS 2 actor that owns one simulated robot's VDA5050 state machine: consumes `order` / `instantAction`, publishes `state` / `connection` / `factsheet` / `visualization`.
_Avoid_: Robot client, AGV client, robot node, Client Mobile Robot Device (use the VDA5050-prefixed form).

**Fleet Roster**:
The authoritative full-state list of AGVs the Master should track. Diff-onboarded — present-but-untracked → onboard, absent-but-tracked → offboard. Published by the RMF Device Manager.
_Avoid_: Robot list, registry.

### Robots

**AGV**:
A VDA5050-conformant device — the spec's umbrella term. Used when referring to spec semantics (factsheet, state, order, wire format). Both AMRs and Forklifts are AGVs in this sense.
_Avoid_: Robot (too generic in this context).

**AMR**:
The operational/instance-level term for a free-navigating mobile robot in this project (`MiR-01`). Every AMR is an AGV; not every AGV is an AMR. MVP fleet is a single MiR100.
_Avoid_: Mobile robot, AGV (use only when speaking spec).

**Factsheet**:
VDA5050 self-description of an AGV's capabilities — `speedMax`, kinematic class, supported actions, geometry. Used by the Master to validate orders preflight against AGV physical limits. **Authoritative for kinematics**, distinct from the Visual Model.
_Avoid_: Spec, capability sheet, profile.

**Visual Model**:
A `.glb` (glTF binary) asset used by the Three.js viewer to render one AGV, with articulation expressed as bones named by convention (`wheel_left`, `wheel_right`, `mast`, `fork_tine_*`). **Not authoritative** — a Visual Model whose mesh dimensions disagree with its Factsheet `geometry` is a model-side bug, not a simulator bug. Sourced from Gazebo Fuel or bespoke Blender work; same loader, same rig contract.
_Avoid_: Mesh (too low-level), Model (overloaded — could mean kinematic model), URDF (we don't load URDF at runtime).

### Tasks

**Order**:
A VDA5050 v2.0 order — nodes, edges, actions, with `released: false` legs forming the horizon. The AGV's executable contract once Master accepts it.
_Avoid_: Mission, plan, route, task.

**Assignment**:
RES↔Master correlation handle. Wraps one Order with an `assignment_id` so RES can track preflight/postflight outcomes via `assignment_results`. An Order is the AGV's contract; an Assignment is the dispatcher's receipt.
_Avoid_: Job (the upstream business task), Task (overloaded).

**Instant Action**:
A VDA5050 action dispatched out-of-band from any Order — pause, resume, startCharging, beep, flashLight. Executes immediately, parallel to or interrupting order execution depending on `blocking_type` (NONE/SOFT/HARD).
_Avoid_: Command, interrupt, override.

### World

**Map**:
A named 2D coordinate frame for one floor (e.g. `blue_ocean_floor_1`). All node coordinates and AGV positions are interpreted relative to a Map.
_Avoid_: Level (use only when speaking RMF), floor (use for the physical concept, not the frame).

**Node**:
A pose on a Map referenced by an Order — `(x, y, theta)` with allowed deviation tolerances. May carry actions to execute on arrival. **In the RMF building.yaml storage format this is called a Vertex** (`levels.<L>.vertices`) — the runtime / spec term remains "Node" while the on-disk array form uses "vertices".
_Avoid_: Waypoint, point, station (Station is the higher-level POI; a Node is the navigation primitive).

**Edge**:
A traversal between two Nodes with constraints — `max_speed`, `max_height`, `rotation_allowed`. The AGV's motion contract between Nodes. **In the RMF building.yaml storage format this is called a Lane** (`levels.<L>.lanes`) — the runtime / spec term remains "Edge" while the on-disk array form uses "lanes".
_Avoid_: Segment, link.

**Dock**:
A POI where an AGV performs `dock` + `pick` / `drop` + `undock`. Approached via a Pre-Dock Node at slow speed (typically `max_speed: 0.5`).
_Avoid_: Station, bay, slot.

**Pre-Dock**:
The approach Node positioned ~1.5 m from a Dock, used as the entry pose for the docking edge.
_Avoid_: Approach, pre-station.

**Charging Point**:
A Dock-class POI where AGVs execute `startCharging`. Tagged with a `charge_type` (`contactCharging`, `inductiveCharging`, `manualSwap`) so the Master can match-validate against an AGV's `factsheet.charging.type`.
_Avoid_: Charger, charging dock.

### Loads

**Load**:
The abstract category of physical payload an AGV can carry. Tagged with `loadType` (e.g. `STORAGE_CART`) and a unique `loadId` for traceability.
_Avoid_: Payload, cargo (Cargo is the contents of a Load, not the Load itself).

**Cart**:
A passive wheeled Load — picked up underneath by an AMR, transported, dropped. The canonical cart in this project is the MiR Cart (Gazebo Fuel asset), shipped as `STORAGE_CART` `loadType`.
_Avoid_: Trolley, dolly, container.

**Cargo**:
The contents *inside* a Cart. The simulator does not currently track Cargo identity separately from the Load that holds it.
_Avoid_: Goods, payload, freight.

### Infrastructure

**Dispenser**:
An Open-RMF infrastructure entity at a Node that *produces* a Load — e.g. `storage_cart_dispenser` at `Storage-Pickup-Dock-01` produces a `STORAGE_CART` when an AMR docks. The load-source-side of an AGV handoff.
_Avoid_: Source, producer, loader.

**Ingestor**:
An Open-RMF infrastructure entity at a Node that *consumes* a Load — e.g. `lab_auto_ingestor` at `LabAuto-Dropoff-Dock-01` consumes a `STORAGE_CART` when an AMR drops. The load-sink-side of an AGV handoff.
_Avoid_: Sink, consumer, unloader.

## Resolved ambiguities

**AGV vs AMR**: Resolved above. **AGV** is the VDA5050 spec/role term; **AMR** is the instance-level operational term. Use both deliberately — `AMR1` is an AMR-class AGV; `assignment_id` validates against AGV factsheet.

**`master_connection` vs `connection`**: Resolved.
- `master_connection` — VDA5050Master Device Controller's own state (STARTING/READY/DEGRADED/SHUTTING_DOWN, broker connectivity). One per Master.
- `connection` — Per-AGV liveness (ONLINE/OFFLINE/CONNECTION_BROKEN). One per onboarded AGV.

## Example dialogue

**Dev:** "RES assign an order but the AMR isn't moving."
**Domain:** "Did Master publish `assignment_results` with ACCEPTED? Until then it's an Assignment in flight, not an Order. VDA5050Client Devices subscribe to their own `order`, not `assign_order_request`."

**Dev:** "Can I drive MiR-01 directly with `instant_action`?"
**Domain:** "Only the documented instant actions — `pauseOrder`, `resumeOrder`, `startCharging`, signals like `beep` and `flashLight`. Free-form teleop isn't an instant action; it'd be an Order with one Edge."

**Dev:** "Why is there both a Dock and a Pre-Dock at the storage location?"
**Domain:** "The Pre-Dock is the high-speed approach Node; the Dock is the slow-speed docking pose. The Edge between them carries `max_speed: 0.5` and `rotation_allowed: false`. Without the Pre-Dock you'd have to decelerate the entire E2 traversal."
