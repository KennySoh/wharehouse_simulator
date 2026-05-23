# Blue Ocean Project — scenarios

The Blue Ocean Project is a single-floor lab-automation demo exercising end-to-end VDA5050 + Open-RMF material handling.

## MVP scope

One MiR100 (`MiR-01`), one storage cart, single-AMR flow:
**Storage-Pickup-Dock-01 → LabAuto-Dropoff-Dock-01 → ChargingPoint-01.**

The full UC1a scope per the slide image (`docs/brianstorm/vda5050/blue_ocean_project.png`) — 6 AMRs + Forklift + Palletizer + Racks + Loading Area — is deferred. Add scenarios as the system grows.

## Files

- `world.yaml` — Map and nav graph for the MVP smoke route (5 vertices, 5 lanes). Uses the RMF building.yaml shape: `levels.<L>.vertices` as `[x, y, z, name, props]` arrays and `levels.<L>.lanes` as `[from, to, props]` arrays, with RMF type-tagged properties `{ key: [type_id, value] }`. See the upstream reference at `docs/brianstorm/openrmf/airport.building.yaml`.
- `fleet.yaml` — MiR-01 factsheet.
- `uc1a_smoke_single_amr.yaml` — Smoke-test scenario.

## Coordinate convention

All Nodes are `(x, y, theta)` in metres / radians on map `blue_ocean_floor_1`. Origin `(0, 0)` is south-west. Floor extents: 14 × 8 m.

## Visual asset

MiR100 from Gazebo Fuel — `https://app.gazebosim.org/OpenRobotics/fuel/models/MiR100`, converted offline to glTF per ADR-0004.
