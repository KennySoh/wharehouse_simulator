![Blue_Ocean_Project Demo](blue_ocean_project.png)

# Blue Ocean Project — VDA 5050 / Open-RMF Demo

This demo runs a single AMR (`AMR1-Reeman`) through a material-handling cycle:
**Storage → LabAuto → Charger**. The robot communicates with the master
controller via **VDA 5050** topics, while Open-RMF is responsible for task
dispatch, traffic management, and waypoint resolution.

The accompanying Open-RMF building map is `openrmf/airport.building.yaml`;
the Blue Ocean demo waypoints are appended at the end of `L1.vertices` and
the connecting lanes at the end of `L1.lanes` (graph index `10`).

---

## Fleet

| Field            | Value                  |
|------------------|------------------------|
| Fleet name       | `AMR1-Reeman`          |
| Robot type       | `Open-RMF/AMR1-Reeman` |
| Robot instance   | `AMR1-Reeman_0`        |
| Spawn point      | `Reeman-ChargingPoint-01` |
| Nav graph index  | `10`                   |
| Comms protocol   | VDA 5050 v2.0          |

## Waypoints

| Name                          | Type           | Notes                                   |
|-------------------------------|----------------|-----------------------------------------|
| `Reeman-ChargingPoint-01`     | charger + park | Home / idle position for `AMR1-Reeman_0`|
| `Storage-Pickup-PreDock-01`   | approach       | Approach pose for storage cart pickup   |
| `Storage-Pickup-Dock-01`      | dock           | Final dock pose under storage cart      |
| `LabAuto-Dropoff-PreDock-01`  | approach       | Approach pose for lab automation drop   |
| `LabAuto-Dropoff-Dock-01`     | dock           | Final dock pose at lab automation bench |

---

## UseCase 1a — Material Handling & Inventory Replenishment

**Trigger:** operator (or scheduler) dispatches a `replenish_lab_auto` task to
the `AMR1-Reeman` fleet via Open-RMF.

**Preconditions**
- `AMR1-Reeman_0` is online and idle at `Reeman-ChargingPoint-01`.
- Storage cart is present at `Storage-Pickup-Dock-01`.
- `LabAuto-Dropoff-Dock-01` is free.
- Battery state-of-charge ≥ 30%.

**High-level Flow**
1. `AMR1-Reeman_0` moves to `Storage-Pickup-PreDock-01`.
2. `AMR1-Reeman_0` docks into `Storage-Pickup-Dock-01`.
3. `AMR1-Reeman_0` picks up the storage cart (latch / lift).
4. `AMR1-Reeman_0` undocks back to `Storage-Pickup-PreDock-01`.
5. `AMR1-Reeman_0` moves to `LabAuto-Dropoff-PreDock-01`.
6. `AMR1-Reeman_0` docks into `LabAuto-Dropoff-Dock-01`.
7. `AMR1-Reeman_0` drops off the storage cart (release / lower).
8. `AMR1-Reeman_0` undocks back to `LabAuto-Dropoff-PreDock-01`.
9. `AMR1-Reeman_0` returns to `Reeman-ChargingPoint-01` and resumes charging.

**Postconditions**
- Cart relocated from storage to lab automation.
- `AMR1-Reeman_0` idle and charging at `Reeman-ChargingPoint-01`.
- Task report (success + timestamps per leg) published to Open-RMF.

---

## VDA 5050 ↔ Open-RMF Topic Map

| Direction      | VDA 5050 topic                        | Open-RMF binding                                |
|----------------|---------------------------------------|--------------------------------------------------|
| Master → AMR   | `uagv/v2/blueocean/AMR1-Reeman_0/order`        | Generated from RMF task → ordered nodes/edges   |
| Master → AMR   | `uagv/v2/blueocean/AMR1-Reeman_0/instantActions` | Cancel, pause, resume, initPosition           |
| AMR → Master   | `uagv/v2/blueocean/AMR1-Reeman_0/state`        | Position, lastNodeId, actionStates, batteryState|
| AMR → Master   | `uagv/v2/blueocean/AMR1-Reeman_0/visualization`| Pose stream for live HMI                        |
| AMR → Master   | `uagv/v2/blueocean/AMR1-Reeman_0/connection`   | ONLINE / OFFLINE / CONNECTIONBROKEN             |
| AMR → Master   | `uagv/v2/blueocean/AMR1-Reeman_0/factsheet`    | Type, capabilities (load handler, dock)         |

Node names in the VDA 5050 order match the Open-RMF vertex names listed above,
so the order body can be generated mechanically from a sequence of waypoints.

---

## Error / Edge Cases (to validate)

- **Dock failure**: AMR cannot complete docking → publishes `errors[]` with
  `errorLevel: WARNING`, RMF retries once, then aborts and parks at PreDock.
- **Cart missing at pickup**: lift action fails → task fails fast; AMR returns
  to charger.
- **Low battery mid-task**: SoC < 15% → RMF interrupts after current dock,
  routes AMR to `Reeman-ChargingPoint-01`, resumes once SoC ≥ 80%.
- **Traffic conflict**: another agent occupies a lane → RMF re-plans via the
  Reeman nav graph (`graph_idx: 10`).
- **Comms loss**: `/connection` LWT triggers CONNECTIONBROKEN → RMF marks
  fleet offline; AMR halts at next node per VDA 5050 safety rules.

---

## How to Run

1. Launch the simulator with the Open-RMF building:
   `ros2 launch rmf_demos airport_terminal.launch.xml`
2. Start the VDA 5050 master and AMR adapters (see
   `vda5050MasterDeviceController/` and `vda5050ClientMobileRobotDevice/`).
3. Dispatch the task from the RMF panel or CLI:
   `ros2 run rmf_demos_tasks dispatch_delivery --pickup Storage-Pickup-Dock-01 --dropoff LabAuto-Dropoff-Dock-01 --fleet AMR1-Reeman`
