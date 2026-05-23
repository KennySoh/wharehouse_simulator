# Gazebo Fuel models for visualisation only, no Gazebo runtime

We borrow robot models (meshes, materials, textures, articulation rigs) from Gazebo Fuel — starting with MiR100 — to give the Three.js viewer realistic-looking robots. We do **not** run Gazebo Sim. Kinematics, collision, action execution, and sensor sim remain in the bespoke ROS 2 sim host per ADR-0002.

The motivation is purely visual fidelity. Gazebo Sim at 100 AMRs runs sub-real-time even with sensors disabled, which collides with ADR-0002's headless-soak goal; running it just to obtain renderable meshes is wildly disproportionate. Treating Fuel as an asset library keeps the engine choice clean and the soak target intact.

## Consequences

- The canonical visual sources are Gazebo Fuel:
  - AMR: MiR100 — `https://app.gazebosim.org/OpenRobotics/fuel/models/MiR100`
  - Forklift: `https://app.gazebosim.org/OpenRobotics/fuel/models/Forklift`
  - Cart (STORAGE_CART): MiRCart — `https://app.gazebosim.org/OpenRobotics/fuel/models/MiRCart`
- The Fuel Forklift ships as a mostly-static asset; mast / fork-carriage articulation likely needs hand-rigging in Blender before export, since there is no Gazebo runtime to drive joints. AMR wheel spin is also derived runtime-side from velocity, not from Gazebo.
- The bespoke (Blender-only) path remains as a fallback for any future asset not covered by Fuel — but is not required for v1.
- The Factsheet remains the source of truth for kinematic / physical capability. Visual models are not authoritative — a mismatch between mesh dimensions and Factsheet `geometry` is a model-side bug, not a simulator bug.

## Supersession notes

- The original draft referenced Reeman and Galbots as AMR vendors needing bespoke models. After scope narrowing, MiR100 is the only AMR.
- The first revision then justified the bespoke pipeline via forklifts; that justification was withdrawn after the Fuel Forklift was identified. The bespoke pipeline now exists for future-proofing only.

## Considered options

- **Run Gazebo Sim as the engine.** Rejected: incompatible with 100-AMR headless soak target.
- **Tiered fidelity (bespoke + Gazebo).** Rejected for now: user wants the looks, not the physics; revisit if forklift/mast/contact dynamics start mattering.
- **Visual models only (chosen).** Cheapest path to "looks like real robots" without compromising perf or adding a second runtime.
