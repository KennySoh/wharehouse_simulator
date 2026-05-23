# Wharehouse Simulator

Three.js-rendered warehouse where VDA5050-conformant mobile robots execute Open-RMF–style orders. See `CONTEXT.md` for the project glossary and `docs/adr/` for architectural decisions.

## MVP scope

One MiR100 (`MiR-01`) walking the Blue Ocean smoke route: charger → Storage pickup → LabAuto dropoff → charger. Plain WebSocket transport between Python sim host and Three.js viewer. ROS 2 + rosbridge_suite are the documented architectural targets (ADRs 0001 / 0007) but are deferred until iteration 2.

## Run

### With Docker Compose (one command)

```bash
docker compose up --build
```

Sim host on `ws://localhost:8765`, viewer on `http://localhost:5173`. Ctrl-C to stop.

Source is mounted into both containers — the viewer hot-reloads on `viewer/src/**` changes, and the sim host picks up Python changes after `docker compose restart sim_host` (no rebuild needed). `docker compose up --build` is only needed when dependencies in `pyproject.toml` or `viewer/package.json` change.

### Local development (no Docker)

Two processes side by side, using [uv](https://docs.astral.sh/uv/) for Python.

#### Sim host

```bash
uv sync
uv run python -m sim_host scenarios/blue_ocean/uc1a_smoke_single_amr.yaml
```

#### Viewer

```bash
cd viewer
npm install
npm run dev
```

Open `http://localhost:5173`. The viewer connects to the sim host automatically; refresh the page after restarting the sim host.

## What you should see

MiR-01 leaves the green charger, drives north to the orange Pre-Dock, slows into the red Storage Dock, pauses (docking + pick), then traverses east while carrying the cart. It drops the cart at the LabAuto dock and returns to the charger.

## Usage

### Sending an Order (today)

There is **no runtime dispatch path yet** — the Order is baked into the scenario YAML and the AMR actor reads it directly at startup. The viewer is read-only (host → browser only).

To run a different Order:

1. Edit `scenarios/blue_ocean/uc1a_smoke_single_amr.yaml` under `stimuli[0].order` — change `node_sequence` to any sequence of Node names that exist in `scenarios/blue_ocean/world.yaml`.
2. Restart the sim host:
   ```bash
   docker compose restart sim_host
   # or, if running locally, Ctrl-C and re-run python -m sim_host ...
   ```
3. Refresh the browser tab — the viewer reconnects and replays from `t=0`.

The valid Node names in the Blue Ocean world are:
`ChargingPoint-01`, `Storage-Pickup-PreDock-01`, `Storage-Pickup-Dock-01`,
`LabAuto-Dropoff-PreDock-01`, `LabAuto-Dropoff-Dock-01`.

### Watching what's happening

- The viewer overlay shows pose, mode, battery, and current target Node.
- The sim host also publishes a `vda5050_state` message every tick on the same WebSocket — that's the spec-conformant view a Master Device Controller would consume. Use the browser devtools Network → WS tab to inspect it.

### Inspecting / tweaking

| Thing               | Where                                                      |
|---------------------|------------------------------------------------------------|
| Map (Nodes, Edges)  | `scenarios/blue_ocean/world.yaml`                          |
| AMR Factsheet       | `scenarios/blue_ocean/fleet.yaml` (kinematics, geometry, supported actions) |
| Initial state       | `scenarios/blue_ocean/uc1a_smoke_single_amr.yaml` (`initial_state`) |
| Order               | same file, under `stimuli[0].order`                        |
| Battery rates       | `sim_host/agv.py` (`BATTERY_*` constants)                  |
| Broadcast rate      | `sim_host/__main__.py` (`BROADCAST_HZ`)                    |
| WebSocket port      | `sim_host/__main__.py` (`PORT = 8765`)                     |

### Runtime Order dispatch (coming, not built yet)

PRD-0001 (`docs/prd/0001-threejs-vda5050-warehouse-sim.md`) covers the real control path: a VDA5050Master Device Controller actor, a "dispatch" button in the viewer HMI, and an optional MQTT bridge so you can `mosquitto_pub` an Order onto `uagv/v2/<manufacturer>/<serial>/order` from any external Master. Until then, the YAML-edit + restart loop above is the only way to change what the AMR does.
