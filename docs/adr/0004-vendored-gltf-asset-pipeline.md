# Robot assets as vendored glTF with naming-convention articulation

Robot visual models live in `assets/models/<manufacturer>/<model>.glb` as glTF binary files, vendored via `git-lfs`. The Three.js viewer loads them with the built-in `GLTFLoader`. Articulation (wheel spin, forklift mast extension, fork-tine motion) is driven by a small joint-binding layer that maps named bones — `wheel_left`, `wheel_right`, `mast`, `fork_tine_left`, `fork_tine_right`, etc. — to runtime transforms derived from each AGV's velocity / `joint_states`.

Both v1 assets — MiR100 and Forklift — come from Gazebo Fuel. The pipeline is uniform: Fuel SDF → URDF → Blender (rig bones, fix materials) → glTF export. Bespoke Blender-only models are supported via the same Blender → glTF tail of the pipeline and remain available as a fallback for any future asset not covered by Fuel.

## Consequences

- Offline conversion per robot: Fuel → SDF → URDF → Blender import → bone naming → glTF export. Realistic effort: ~1 hour first time, ~10 minutes subsequent.
- The Fuel Forklift ships without an articulated mast / fork-carriage rig; bones must be added in Blender during conversion.
- `assets/models/` must be on `git-lfs` from day 1 — textured robot meshes are typically 5–15 MB each.
- Robots with no articulation expressed as named bones will appear rigid (no wheel spin, no mast movement). That's a model-side bug, not a viewer bug.

## Considered options

- **URDF at runtime via `urdf-loader`.** Rejected: ties the viewer to URDF semantics, awkward for bespoke (non-Fuel) models, duplicates kinematic data that already lives in the Factsheet.
- **Pure mesh files (DAE/OBJ).** Rejected: no articulation; flat visuals once the user watches for 30 seconds.
- **glTF + naming convention (chosen).** Native Three.js format, uniform pipeline for Fuel and bespoke, clean separation from Factsheet.
