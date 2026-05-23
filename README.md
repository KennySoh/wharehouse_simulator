# Wharehouse Simulator

Three.js-rendered warehouse where VDA5050-conformant mobile robots execute
Open-RMF–style orders. See `CONTEXT.md` for the project glossary, `docs/adr/`
for architectural decisions, and `docs/prd/0001-...md` for the PRD.

## What's working

- **Real `VDA5050Master Device Controller`** between scenario stimuli and the
  AMR. Validates each order against the AGV's Factsheet, expands a node
  sequence into a full VDA5050 v2 Order with per-node actions and per-edge
  `maxSpeed` / `rotationAllowed`, emits `assignment_results` (ACCEPTED /
  REJECTED with typed reason), maintains a Fleet Roster (ONBOARD ↔ OFFBOARD
  diff against observed `connection/{serial}` state).
- **VDA5050Client Device** (`sim_host/agv.py`) consumes its `order/{serial}`
  topic — not the scenario YAML — runs the node-action ladder
  (`move → dock → pick → undock → drop → startCharging`), handles instant
  actions (`pauseOrder`, `resumeOrder`, `cancelOrder`, `startCharging`,
  `stopCharging`), and publishes `state` / `connection` / `factsheet` on the
  internal bus.
- **Three.js viewer** with HMI panel, dispatch / pause / resume buttons,
  base/horizon order-path overlay on the floor, wheel spin from velocity,
  cart reparenting during carry, charging halo, slow-zone dashed edges,
  assignment-result toasts, master / roster indicators.
- **Order Builder** in the viewer — click nodes to build a sequence, slide
  the **base/horizon** split, **Send Order**, then **Release next →** to
  ratchet the horizon forward (each release is an order update with an
  incremented `orderUpdateId`).
- **Multi-AMR**: scale from 1 → 20 by switching scenario file. Click an AMR
  in the 3D scene to focus the HMI on it.
- **Optional MQTT bridge** mirrors every per-AGV topic onto
  `uagv/v2/{manufacturer}/{serial}/*` so real fleet-management software can
  drop in. Gated by `perturbations.mqtt_bridge.enabled` in the scenario.
- **Headless scenario runner** evaluates a scenario's `expected_outcome`
  block — pass/fail JSON for CI.
- **Playwright** drives the viewer end-to-end in a real browser.

See `codereview.md` for an annotated tour of every load-bearing piece, and
`three-js/tutorial.md` for the viewer-side Three.js patterns.

## Run

### Docker Compose (one command)

```bash
docker compose up --build
```

Sim host on `ws://localhost:8765`, viewer on `http://localhost:5173`. Ctrl-C
to stop. Source is mounted into both containers — viewer hot-reloads on
`viewer/src/**` changes; the sim host picks up Python changes after
`docker compose restart sim_host`. Rebuild (`--build`) is only needed when
deps in `pyproject.toml` / `viewer/package.json` change.

#### Switching scenarios

The scenario is a `SCENARIO` env var; default is the single-AMR smoke route.

```bash
# 20 MiR100s lined up along the back wall
SCENARIO=scenarios/blue_ocean/uc1a_swarm_20_amrs.yaml docker compose up -d
```

### Local development (no Docker)

Two processes side by side. Python via [uv](https://docs.astral.sh/uv/).

```bash
# sim host
uv sync
uv run python -m sim_host scenarios/blue_ocean/uc1a_smoke_single_amr.yaml
#                                                  ^ or uc1a_swarm_20_amrs.yaml

# viewer (separate terminal)
cd viewer
npm install
npm run dev
```

Open `http://localhost:5173`. Refresh after restarting the sim host.

### Headless verification

Runs the full pipeline without a browser and prints a pass/fail JSON
summary based on the scenario's `expected_outcome` block. CI-friendly.

```bash
uv run python -m sim_host.scenario_runner scenarios/blue_ocean/uc1a_smoke_single_amr.yaml
```

## What you should see

The viewer comes up with the warehouse floor, the Blue Ocean node graph,
and one or twenty MiR100 robots depending on the scenario.

### Single-AMR (default)

MiR-01 starts at the green charger in `CHARGING` mode. Click **Dispatch
UC1a** in the top-right; the master accepts the order and the AMR drives
north to the orange Pre-Dock, slows along the dashed approach into the red
Storage Dock, picks up the cart, traverses east, drops at the LabAuto Dock,
and returns to the charger. Watch the order path on the floor — solid bold
in MiR-01's colour for **base** (released) segments, dashed faded for
**horizon** (unreleased) segments, dimmed grey for already-visited.

### 20-AMR swarm

Twenty MiR100s stand in a 10×2 grid along the back wall, all `IDLE`. Pick
any one (click it in the scene or use the dropdown). Then either:

- Click **Dispatch UC1a** to fire the standard UC1a route on the focused
  AMR, or
- Use the **VDA5050 Order Builder** to author a custom order — click nodes
  from the pill list to build a sequence, set the **base/horizon** slider
  to control how much of the route is "released" up-front, click **Send
  Order**, then **Release next →** to ratchet the horizon forward.

## Sending VDA5050 orders

### From the viewer

The **Order Builder** panel is the runtime authoring path. It posts a
ready-to-validate `assign_order_request` over the WebSocket; the sim host
hands it to the same Master that processes scenario stimuli.

Wire shape posted by the viewer:

```json
{
  "type": "send_order",
  "order": {
    "header": { "manufacturer": "MiR", "serial_number": "MiR-01", "version": "2.0.0" },
    "order_id": "viewer-abc123",
    "order_update_id": 0,
    "node_sequence": ["Storage-Pickup-PreDock-01", "Storage-Pickup-Dock-01", "ChargingPoint-01"],
    "base_count": 2
  }
}
```

`base_count` controls the base/horizon split: the first `base_count` nodes
are emitted with `released: true`, the rest with `released: false`. The
AMR will stop at the last released node. A subsequent **Release next →**
sends the same order with `order_update_id += 1` and `base_count += 1`,
and the AMR resumes from the previous horizon.

### From a scenario YAML

Auto-fire an order at `at_t` seconds after sim host start. Example:

```yaml
stimuli:
  - at_t: 0.0
    publisher: "RES"
    topic: "/blue_ocean/assign_order_request"
    order:
      header:
        manufacturer: "MiR"
        serial_number: "MiR-01"
        version: "2.0.0"
      order_id: "order-uc1a-2026-001"
      order_update_id: 0
      node_sequence:
        - "Storage-Pickup-PreDock-01"
        - "Storage-Pickup-Dock-01"
        - "LabAuto-Dropoff-PreDock-01"
        - "LabAuto-Dropoff-Dock-01"
        - "ChargingPoint-01"
```

The Master deduplicates by `(order_id, order_update_id)`, so a viewer
dispatch click after the scenario stimulus is a no-op rather than a
double-execute.

### From MQTT (external Master / FMS)

Enable the bridge in the scenario:

```yaml
perturbations:
  mqtt_bridge:
    enabled: true
    broker_url: "tcp://localhost:1883"
```

Then publish onto `uagv/v2/{manufacturer}/{serial}/order` from any MQTT
client. The bridge mirrors `state` / `connection` / `factsheet` /
`visualization` outward on the same topic tree.

## Viewer controls

| Action                  | How                                        |
|-------------------------|--------------------------------------------|
| Orbit / pan / zoom      | LMB / RMB / scroll                         |
| Focus an AMR            | Click it, or pick from the HMI dropdown    |
| Dispatch UC1a           | Top-right **Dispatch UC1a** button         |
| Pause / Resume order    | Top-right secondary buttons (instant action) |
| Author a custom order   | Top-centre **Order Builder** panel         |
| Roll the horizon        | **Release next →** in Order Builder        |

## Testing

### Playwright (end-to-end, real browser)

Fresh mode — spawns its own sim host on `:8766` and vite on `:5174`:

```bash
cd viewer
npm run test:e2e
```

Live mode — drives the user's running docker setup at `:8765` / `:5173`:

```bash
cd viewer
E2E_LIVE=1 npx playwright test uc1a_live
```

### Headless scenario runner

```bash
uv run python -m sim_host.scenario_runner scenarios/blue_ocean/uc1a_smoke_single_amr.yaml
```

Prints a JSON summary with `passed`, elapsed time, visited nodes,
`assignment_results`, and a `failures` list. Exit code is 0/1.

## Where to change things

| Thing                          | File                                                       |
|--------------------------------|------------------------------------------------------------|
| Map (Nodes, Edges, walls)      | `scenarios/blue_ocean/world.yaml`                          |
| Fleet (Factsheets per AGV)     | `scenarios/blue_ocean/fleet.yaml` or `fleet_swarm.yaml`    |
| Initial state, stimuli         | `scenarios/blue_ocean/uc1a_*.yaml`                         |
| Battery rates                  | `sim_host/agv.py` (`BATTERY_*` constants)                  |
| Broadcast rate                 | `sim_host/__main__.py` (`BROADCAST_HZ`)                    |
| WebSocket port / bind          | env `SIM_HOST_PORT` / `SIM_HOST_BIND`                      |
| Scenario in docker             | env `SCENARIO`                                             |
| Viewer WS URL                  | env `VITE_WS_URL` or `?ws=...` query                        |
| MQTT bridge on/off + broker    | `scenarios/.../*.yaml` → `perturbations.mqtt_bridge`        |

## Files of interest

| File                                | What                                              |
|-------------------------------------|---------------------------------------------------|
| `sim_host/bus.py`                   | In-process pub/sub with retained messages         |
| `sim_host/order_validator.py`       | Pure-function order validation against Factsheet  |
| `sim_host/master.py`                | VDA5050Master — order expansion + roster diff     |
| `sim_host/agv.py`                   | VDA5050Client Device — state machine + kinematics |
| `sim_host/mqtt_bridge.py`           | Optional MQTT bridge (`uagv/v2/...`)              |
| `sim_host/scenario_runner.py`       | Headless harness + `expected_outcome` evaluator   |
| `sim_host/__main__.py`              | WebSocket transport, broadcast loop, viewer wire  |
| `viewer/src/main.ts`                | Three.js scene, rigs, HMI, Order Builder, wire    |
| `viewer/tests/uc1a*.spec.ts`        | Playwright end-to-end specs                       |
| `scenarios/blue_ocean/world.yaml`   | Blue Ocean map (RMF-style vertices + lanes)       |
| `scenarios/blue_ocean/fleet.yaml`   | Single MiR100 factsheet                           |
| `scenarios/blue_ocean/fleet_swarm.yaml` | 20-MiR100 fleet                              |
| `codereview.md`                     | Annotated tour for rebuilding from scratch        |
| `three-js/tutorial.md`              | Viewer-side Three.js patterns explained           |
