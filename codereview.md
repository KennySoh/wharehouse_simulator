# Code review — `wharehouse_simulator`

A walkthrough of every load-bearing piece in this repo, written so you can
internalise the design *before* rebuilding it. Each section explains
**what's there**, **why it's shaped that way**, and **where the rough
edges are**. The goal is for you to come away with the mental model, not
just a copy.

---

## 0. The one-paragraph elevator pitch

> A Python sim host runs a few in-process async actors that talk on an
> internal pub/sub bus. A real VDA5050 Master sits between scenario
> stimuli and the AMR; the Master validates orders against the AGV's
> factsheet and expands a node sequence into a wire-honest VDA5050 v2
> Order. A WebSocket transport ships state to a Three.js viewer for
> humans; an optional MQTT bridge mirrors the same messages onto
> standard `uagv/v2/{mfr}/{serial}/*` topics for real AGV firmware /
> FMS to interoperate. Scenarios are YAML. Tests are end-to-end —
> Playwright drives a real browser; a headless runner evaluates the
> scenario's `expected_outcome` block.

If you keep that paragraph in mind every other choice in the repo reads
as inevitable.

---

## 1. The architecture at a glance

```
            ┌────────────────────────────────────────────┐
            │              sim_host (one process)        │
            │                                            │
 scenario   │  stimulus_loop ──► assign_order_request    │
   yaml ──► │       │                                    │
            │       ▼                                    │
            │   ┌───────────────┐                        │
            │   │ VDA5050Master │── order/{serial} ────► │── AMR (VDA5050Client)
            │   │   - validate  │── instantActions/. ──► │     - executes nodes
            │   │   - expand    │── assignment_results   │     - publishes state
            │   │   - roster    │── fleet_roster         │     - connection/factsheet
            │   └───────────────┘                        │           │
            │                                            │           ▼
            │   ◄── state/{serial}, connection/...  ─────│      ┌─────────┐
            │   ◄── factsheet/{serial}              ─────│      │   Bus   │  ◄── all of the above
            │                                            │      │ in-proc │
            │   broadcast_loop ──► WebSocket ─► viewer   │      └─────────┘
            │   MQTTBridge (opt) ──► uagv/v2/...         │
            └────────────────────────────────────────────┘
```

**Two transports, one wire format.** Internal traffic is dicts over an
asyncio queue (the Bus); the *shapes* are VDA5050 v2 JSON. When the MQTT
bridge is on, the same dicts are serialised as-is onto the standard
topic tree. This is the load-bearing decision in the repo — read ADR
0001 for the rationale.

---

## 2. The Bus (`sim_host/bus.py` — 60 lines)

```python
class Bus:
    def __init__(self) -> None:
        self._subs: dict[str, list[asyncio.Queue]] = defaultdict(list)
        self._retained: dict[str, dict] = {}

    def publish(self, topic: str, message: dict, retain: bool = False) -> None:
        if retain:
            self._retained[topic] = message
        for q in self._subs[topic]:
            q.put_nowait(message)

    def subscribe(self, topic: str) -> Subscription:
        queue: asyncio.Queue = asyncio.Queue()
        self._subs[topic].append(queue)
        if topic in self._retained:
            queue.put_nowait(self._retained[topic])      # ← replay on subscribe
        ...
```

### What's there

- One `asyncio.Queue` per subscriber per topic. Publishers fan out
  synchronously.
- Optional **retained messages** — semantically copied from MQTT: a
  new subscriber gets the last value immediately, so late joiners
  (viewer, MQTT bridge, scenario_runner) see current state without
  waiting for the next publish.
- A `Subscription` async-iterable so you can `async for msg in sub`.

### Why this shape

- `asyncio.Queue` is the right primitive when producers and consumers
  are coroutines in one process. Threads aren't needed; locks aren't
  needed.
- The retained-message concept maps 1:1 to MQTT, which means the MQTT
  bridge doesn't need translation logic on top.
- The whole thing is 60 lines because most of what ROS/MQTT does
  (discovery, QoS, type registries) is unnecessary in a single
  process.

### Rough edges

- **Subscription ordering race.** The retained value is enqueued on
  `subscribe()`, but the subscriber's queue read is asynchronous. If
  another task publishes to `assign_order_request` *before* the
  Master's connection-watchers process their retained values, the
  request can be REJECTED with "not ONBOARD". The Master works around
  this by also seeding `roster_state` synchronously from
  `bus.latest()` (`master.py:227-231`) — but the workaround is a tell
  that the Bus has timing not visible in its API.
- **No backpressure.** If a subscriber stops reading, the queue grows
  unbounded. At 10 Hz state, that's fine for hours; it's not fine
  forever.
- **No unsubscribe-on-iter-exit.** You have to call `sub.close()` in a
  `finally`. Every consumer in the codebase does this; it's a footgun.
- **No type checking on payloads.** Topics are strings, payloads are
  `dict`. The whole system relies on convention.

### If you rebuild

- Keep the asyncio.Queue model.
- Consider returning `AsyncContextManager` subscriptions so cleanup is
  automatic (`async with bus.subscribe("foo") as sub: ...`).
- Consider `bounded_queue=True` with a sane high-water mark and
  log-drop semantics — better than the silent unbounded growth.

---

## 3. The Order Validator (`sim_host/order_validator.py` — 35 lines)

```python
def validate(factsheet: dict, order: dict) -> tuple[str, str]:
    header = order.get("header", {})
    manufacturer = order.get("manufacturer") or header.get("manufacturer")
    serial       = order.get("serialNumber") or header.get("serial_number")
    if manufacturer != factsheet["manufacturer"]:
        return "REJECTED", f"manufacturer {manufacturer!r} != ..."
    ...
    return "ACCEPTED", "ok"
```

### What's there

A pure function: `(factsheet, order) → (decision, reason)`. Checks
manufacturer/serial match, every action.type is in the factsheet's
`supported_actions`, every `startCharging.charge_type` matches the
factsheet's `charging.type`.

### Why this shape

The PRD specifically calls this out as a test seam: "The Order
Validator and the Client state machine are both pure, IO-free, and
would be cleanly unit-testable." Keeping it pure means you can
unit-test it without spinning up asyncio, the Bus, or the AMR. The
project hasn't added those unit tests (PRD defers them), but the seam
is preserved.

The function accepts **both** the `assign_order_request` shape
(`header.{manufacturer, serial_number}`) and the expanded VDA5050 v2
Order shape (top-level `manufacturer`/`serialNumber`). One function
covers two call sites at the cost of a tiny `or` ladder.

### Rough edges

- **Coverage is thin.** Only validates a handful of fields. Real VDA5050
  factsheet validation should also check geometry constraints (load
  dimensions, kinematic class), but those aren't expressed in the
  current factsheet shape consistently.
- **No structured reason codes.** Reasons are free-form strings. That's
  fine for the demo; a real Master would emit enum codes
  (`MFR_MISMATCH`, `UNSUPPORTED_ACTION`, ...) so FMS code can branch.

### If you rebuild

- Start with the pure-function shape. Resist the urge to make it a
  class.
- Return a dataclass/typed result instead of a tuple — easier to extend
  with structured codes later without breaking call sites.

---

## 4. The Master (`sim_host/master.py` — ~210 lines)

The boundary between "what RES wants" and "what the AGV executes".
Three responsibilities:

1. **Expand** a high-level `assign_order_request` (a node sequence)
   into a full VDA5050 v2 Order (nodes + edges + actions per node).
2. **Validate** the expanded order against the AGV's factsheet (see §3).
3. **Track the Fleet Roster** — diff-onboard each AGV based on
   observed `connection/{serial}` messages.

### Order expansion (`expand_order`)

The interesting bit. Each node in the input sequence is rewritten into
a node-with-actions based on its **role** (`charging` / `dock` /
`predock` / default) and **station_type** (`storagePickup` /
`labAutoDropoff`):

```python
if role == "dock" and station == "storagePickup":
    actions += [dock, pick(loadId), undock]
elif role == "dock" and station == "labAutoDropoff":
    actions += [dock, drop(loadId), undock]
elif role == "charging":
    actions += [startCharging]
```

And every consecutive pair of nodes gets an edge with `maxSpeed` and
`rotationAllowed` lifted from the world.yaml lane properties:

```python
edge_props = edges_by_pair.get((prev, name), {"max_speed": 1.0, ...})
out_edges.append({
    "edgeId": f"{prev}->{name}",
    "startNodeId": prev,
    "endNodeId": name,
    "maxSpeed": edge_props["max_speed"],
    "rotationAllowed": edge_props.get("rotation_allowed", True),
    "actions": [],
})
```

### Why this shape

- **The Master is where job-level intent becomes motion-level
  contract.** RES says "pick from storage, drop at lab, charge". The
  Master enriches that into "at node Storage-Pickup-Dock-01, do dock
  → pick → undock". Pushing this into RES would couple it to the
  warehouse topology; pushing it into the AMR would make every AMR
  reinvent the same dispatch logic.
- **Edges are computed once per order.** Cheap, deterministic, easy to
  log. Doing it lazily per-edge in the AMR would make the wire less
  observable.

### Fleet Roster diff-onboarding

```python
async def _watch_connection(self, serial: str) -> None:
    sub = self.bus.subscribe(f"connection/{serial}")
    async for msg in sub:
        state = msg.get("connectionState", "")
        new_status = "ONBOARD" if state == "ONLINE" else "OFFBOARD"
        if self.roster_state.get(serial) != new_status:
            self.roster_state[serial] = new_status
            self._publish_roster()
```

`fleet.yaml` is the *intended* roster (what RMF Device Manager would
publish in production). Each AGV's observed `connection/{serial}`
state moves it ONBOARD ↔ OFFBOARD. `_handle_request` rejects orders
for OFFBOARD AGVs with a typed reason.

### Rough edges

- **`expand_order` knows about specific station types** (`storagePickup`,
  `labAutoDropoff`). That's a leak from a fleet integrator's vocabulary
  into the Master. It works for the demo; it doesn't scale. The right
  shape is probably a `node_action_planner` you can plug in.
- **Synchronous roster seed + async watcher** is a workaround for the
  Bus race described in §2. Cleaner Bus → simpler Master.
- **The `master_id` is hardcoded** (`"master-blue-ocean"`). One Master
  per fleet is the MVP scope, but you should be able to feed this
  through config.
- **No update-IDs on the order topic.** A second dispatch on the same
  order_id will overwrite without complaint. VDA5050 has the
  `orderUpdateId` concept for exactly this; the Master doesn't enforce
  monotonicity.

### If you rebuild

- Keep the three-responsibilities split. Don't fold expansion into the
  AMR.
- Pass `expand_order`'s station→actions mapping in as data, not code.
- Build the Bus with one-step ordering guarantees (or an explicit
  "ready" signal) and the roster code shrinks by half.

---

## 5. The AMR (`sim_host/agv.py` — ~360 lines)

The biggest module, and the one with the most responsibility per
line. It's a state machine + actor that:

- Subscribes to `order/{serial}` and `instantActions/{serial}`.
- Publishes `connection`, `factsheet`, and computes
  `vda5050_state` / `viewer_snapshot` per tick.
- Executes the node→action ladder: move to node, run each action,
  advance.
- Honours pause / resume / cancel / startCharging / stopCharging
  instant actions.
- Ticks battery in idle, moving, and charging modes.

### The execution loop, distilled

```python
async def _execute_order(self, order):
    for node in order["nodes"]:
        edge = self._edge_to(node)
        await self._move_to(node["nodePosition"], dt,
                            edge["maxSpeed"], edge["rotationAllowed"])
        self.last_node_id = node["nodeId"]
        for action in node.get("actions", []):
            await self._execute_action(action, node, dt)
```

And each action is a tiny `match`-style dispatch:

```python
if   atype == "dock":          self.mode = "DOCKING"; await self._pause(...)
elif atype == "pick":          self.carried_load = params["loadId"]; ...
elif atype == "drop":          self.carried_load = None; self.load_pose = ...
elif atype == "undock":        self.mode = "MOVING"; await self._pause(...)
elif atype == "startCharging": self.mode = "CHARGING"; self._charging_loop()
```

### Why this shape

- **The order drives behaviour, not the scenario.** Before the
  refactor `agv.py` indexed into `scenario["stimuli"][0]["order"]`
  directly — the wire was a fiction. Now everything the AMR does is
  derived from an Order it received on its topic.
- **Per-tick state generators (`vda5050_state()`).** The broadcast
  loop *pulls* state at 10 Hz rather than the AMR pushing on every
  micro-update. Simpler back-pressure, fixed publish rate.
- **One async ladder, no inner state machines.** The order-of-actions
  is the order-of-awaits. Reads top-to-bottom.

### `_move_to`, the only non-trivial geometry

Tank-drive kinematics:

```python
heading = math.atan2(dy, dx)
dtheta  = _wrap(heading - self.pose["theta"])

if rotation_allowed and abs(dtheta) > 0.1:
    # rotate in place until facing the target
    ...
else:
    # drive forward; cap step by max_speed * dt
    step = min(distance, speed_max * dt)
    self.pose["x"] += step * math.cos(self.pose["theta"])
    self.pose["y"] += step * math.sin(self.pose["theta"])
```

`rotation_allowed=False` on dock-approach edges is the load-bearing
detail. The AMR enters the slow zone aligned with the dock and just
drives in — no in-place spin that would look glitchy on screen.

### Rough edges

- **`self.mode` is mutated in many places.** The execution loop sets
  MOVING, action handlers set DOCKING/CHARGING, the end-of-order
  cleanup resets to IDLE unless it's CHARGING. There's no single
  state machine; there's a handful of writers.
  - Symptom: a bug I fixed earlier where end-of-order unconditionally
    set `mode = IDLE` and clobbered a freshly-set CHARGING.
  - Real fix: an explicit `Mode` enum with a transition function.
- **Battery tick is scattered.** It's called in `_move_to`, `_pause`,
  `_charging_loop`, `_wait_unpaused`, and now `_idle_tick_loop`. A
  single background ticker would be simpler — every mode just maps to
  a per-second delta.
- **No protocol guard against re-using the same `orderId`.** The AMR
  will happily start over with the same id; VDA5050 would expect
  `orderUpdateId` discipline.
- **`load_pose` follows the AMR by direct mutation** (`load_pose[x] =
  pose[x]`). It works because there's one cart and one AMR; for
  multi-load you'd want a real attachment model.
- **The `_charging_loop` is fire-and-forget.** It uses an event to
  stop; if the AMR is destroyed (rare in this code, but conceivable),
  the task leaks.

### If you rebuild

- Lift `Mode` to an enum. Write a `transition(from, to, reason)` and
  forbid arbitrary assignment. The bug I described above stops being
  possible.
- One ticker, dt-aware, switches on Mode. Three lines.
- Carry the "pure state machine" PRD note seriously — extract
  `(state, message, tick) -> (new_state, outgoing_messages)` so it can
  be unit-tested without `asyncio.sleep`.

---

## 6. The MQTT bridge (`sim_host/mqtt_bridge.py` — 100 lines)

```python
INTERNAL_FANOUT_TOPICS = ("state", "connection", "factsheet", "visualization")
INGRESS_TOPICS         = ("order", "instantActions")

async def _egress(self, client, agv, leaf):
    sub = self.bus.subscribe(f"{leaf}/{serial}")
    async for msg in sub:
        await client.publish(
            _vda_topic(manufacturer, serial, leaf),
            payload=json.dumps(msg), qos=1,
            retain=(leaf == "factsheet"),
        )

async def _ingress(self, client, agv):
    await client.subscribe(_vda_topic(manufacturer, serial, "order"))
    await client.subscribe(_vda_topic(manufacturer, serial, "instantActions"))
    async for message in client.messages:
        payload = json.loads(message.payload)
        if str(message.topic) == order_topic:
            self.bus.publish(f"order/{serial}", payload, retain=True)
        elif str(message.topic) == instant_topic:
            self.bus.publish(f"instantActions/{serial}", payload)
```

### What's there

For every onboarded AGV: pump internal topics outward to
`uagv/v2/{mfr}/{serial}/*`, pump upstream order/instantActions inward.
MQTT LWT sends `master_connection: CONNECTION_BROKEN` if the bridge
crashes.

### Why this shape

- **Gated by `perturbations.mqtt_bridge.enabled`.** Default scenario
  doesn't run a broker; the bridge stays asleep. You pay only when you
  want VDA5050-on-the-wire compliance.
- **Internal Bus is the source of truth.** The bridge is a translator,
  not a state owner. If a message can't be republished, it's logged
  and dropped — the simulation continues.
- **`aiomqtt` is imported inside `run()`**, not at module top. That
  way `mqtt_bridge` imports successfully even when the dep isn't
  installed; you only crash if you enable it without installing.

### Rough edges

- **No live test.** Module loads, but the bridge has never been
  end-to-end verified against a real broker in this repo. A
  docker-compose service for mosquitto + an integration test in
  Playwright with `E2E_BROKER=1` would close this.
- **Per-AGV ingress shares one `async for client.messages`.** If you
  add multiple AGVs, each task iterates the same shared message
  iterator and filters by topic — slightly inefficient and order-
  sensitive. Better: subscribe with a per-AGV pattern and dispatch
  centrally.
- **No QoS or auth knobs surfaced.** Anonymous loopback only.

### If you rebuild

- Same shape — bridge is the right boundary.
- Single ingress task, fan out to per-AGV handlers by topic prefix.
- Take `broker_url`, `username`, `password`, `client_id` from config.

---

## 7. The sim host entrypoint (`sim_host/__main__.py`)

Reads the scenario, instantiates everything, runs the WebSocket server
and the per-actor coroutines under one `asyncio.gather`.

Key bits to notice:

### Port + bind via env

```python
PORT = int(os.environ.get("SIM_HOST_PORT", "8765"))
host = os.environ.get("SIM_HOST_BIND", "0.0.0.0")
```

`0.0.0.0` is required when the sim host runs inside docker (the proxy
forwards to the container's external interface, not loopback). I
learned this the hard way when the user reported "sim host
unreachable" — see the live Playwright spec.

### The broadcast loop is also a Bus subscriber

```python
async def broadcast_loop(bus, amr, clients):
    assignment_sub  = bus.subscribe("assignment_results")
    master_conn_sub = bus.subscribe("master_connection")
    asyncio.create_task(_forward_topic("assignment_event", assignment_sub, clients))
    asyncio.create_task(_forward_topic("master_connection", master_conn_sub, clients))

    while True:
        vda_state = amr.vda5050_state()
        bus.publish(f"state/{serial}", vda_state)         # publish to bus
        # ... send to WebSocket clients ...
```

Two patterns:

1. **The viewer is just another Bus consumer** wearing a WebSocket
   suit. Adding a new viewer-side message type is "subscribe to a
   topic, wrap it with type, push".
2. **State is generated and broadcast in the same coroutine.** The AMR
   doesn't push; the broadcast pulls. One source of truth per tick.

### Viewer → host messages

```python
async def _handle_viewer_message(bus, scenario, msg):
    if msg["type"] == "dispatch_uc1a":
        bus.publish("assign_order_request", { "order": stim["order"], ... })
    elif msg["type"] == "instant_action":
        bus.publish(f"instantActions/{serial}", msg["action"])
```

The dispatch button is sugar — it just fires the same
`assign_order_request` the scenario's stimulus would have. There's no
parallel "demo mode" code path.

### Rough edges

- **Single AMR, hardcoded.** `amr = AMR(bus, scenario)` reads
  `scenario["initial_state"]["amrs"][0]`. The architecture supports N,
  but the entrypoint doesn't iterate. Five minutes of work to fix.
- **`stimulus_loop` strips the topic prefix** (`/blue_ocean/assign_...`
  → `assign_...`). Convenient, but it means the bus topic and the
  scenario topic don't have a 1:1 mapping. Easy footgun later.
- **No graceful shutdown.** Ctrl-C kills the world; no
  `connection: CONNECTION_BROKEN` is published before exit. A
  finally-block would close this.

### If you rebuild

- Iterate over `scenario["initial_state"]["amrs"]`; the AMR class is
  already serial-aware enough that the change is small.
- Add a `signal_handler` that publishes OFFLINE on SIGTERM/SIGINT.
- Treat topic names as a constant module — `topics.assign_order_request`
  etc. — instead of string literals scattered around.

---

## 8. The headless scenario runner (`sim_host/scenario_runner.py`)

```bash
uv run python -m sim_host.scenario_runner scenarios/blue_ocean/uc1a_smoke_single_amr.yaml
```

Runs the whole scenario with no WebSocket / viewer attached. Records:

- `assignment_results` (decision + reason)
- `state/{serial}` (last state + the ordered list of nodes visited)
- AMR pose/mode/carried_load at end of run

Then evaluates the YAML's `expected_outcome` block — final node, final
mode, no remaining load, etc. — and prints a structured pass/fail.

### Why this shape

- **CI-friendly.** No browser, no UI; pure stdout JSON. The
  scenario's `expected_outcome` is the contract; the runner is the
  judge.
- **Bus-only.** It instantiates Bus, Master, AMR, stimulus_loop
  exactly like the real entrypoint does, just skipping the WebSocket
  server. This means **the same code path is tested**, not a
  scenario-test fake.
- **Early break.** When the AMR hits the expected end node in the
  expected mode, the runner sleeps half a second to let state settle
  and exits. Saves time when you're iterating.

### Rough edges

- **Tolerance for "load is at expected node" is hardcoded to 0.5 m.**
  Fine for one cart at well-spaced docks; brittle for tighter layouts.
- **The runner imports `stimulus_loop` from `__main__`.** That's a
  module-internal coupling that should be lifted into `scenario.py`.
- **The "expected charging" check is a heuristic** on the node name
  containing "Charging". Should look at the actions, not the name.

### If you rebuild

- Pull `stimulus_loop`, `load_scenario`, and the orchestration into a
  `scenario.py` that both entrypoints depend on.
- Make `expected_outcome` evaluation pluggable so new scenarios can
  add their own assertions.

---

## 9. The viewer (`viewer/src/main.ts` — ~430 lines)

This is covered in detail in `three-js/tutorial.md`; this section is
the code-review-style critique.

### Strengths

- **One file, no framework.** For a renderer of external state, a
  framework is overhead. The viewer is direct DOM/Three.js
  manipulation driven by one WebSocket. Easy to read, easy to debug.
- **Rig contract** (`AmrRig` interface) lets glTF and primitive
  geometry share the same downstream code (§6 of the tutorial).
- **DOM HMI** = Playwright-testable, accessible, easy to style. The
  3D scene only contains things that have to be in 3D.
- **State application is a single function** (`applyAMR`) — no
  reconciliation, no virtual DOM, no diffing. At 10 Hz with ~10
  objects, this beats everything.

### Rough edges

- **430 lines is the upper edge of what one file can carry** without
  losing skim-ability. Splitting into `scene.ts`, `rig.ts`,
  `world.ts`, `wire.ts`, `hmi.ts`, `loop.ts` would help. The tutorial
  document is already organised that way; the code isn't.
- **`activeOrderId` state lives in module scope.** Works, but if you
  ever add a second AMR you'll be hunting these globals.
- **Type-narrowing of `Msg`** uses an `if-else` chain rather than a
  discriminated `switch`. Add a third dev and somebody will add a
  fourth branch without remembering to update `Msg`.
- **Coordinate-system conversion** (`(x, y, theta) → (x, -z, rotY)`)
  is repeated in three places. One `function toThree(pose)` and you'd
  never write it wrong.
- **No retry on WebSocket failure.** `onclose` disables the dispatch
  button but doesn't reconnect. For a demo that's fine; for a kiosk
  it's not.

### If you rebuild

- Split the file. The boundaries write themselves.
- Centralise the coord conversion.
- Put the wire schema in a shared `types.ts` (or even a generated
  module from VDA5050 JSON Schema).
- Add a 1 s reconnect with exponential backoff.

---

## 10. Tests — Playwright + the headless runner are *complementary*

The repo has two harnesses by design, not by accident.

| Harness                    | Layer                           | What it proves                                                  |
|----------------------------|---------------------------------|-----------------------------------------------------------------|
| `scenario_runner.py`       | sim host only, no browser       | The wire is honest; the AMR executes the order; the scenario passes its expected_outcome block. |
| `tests/uc1a.spec.ts`       | sim host + viewer + browser     | The viewer correctly renders state changes; HMI bindings are wired; user actions (dispatch / pause / resume) hit the sim. |
| `tests/uc1a_live.spec.ts`  | the user's running docker setup | The docker shipping/networking config doesn't lie. Only runs when `E2E_LIVE=1`.|

Each catches a class of bugs the others can't. The Playwright config's
`global-setup.ts` spawns its own sim host on a non-conflicting port so
the test suite is hermetic when you want it to be and live when you
ask for it.

### Rough edges

- **No unit tests for the pure functions** (`validate`, `expand_order`).
  PRD defers them, but they're cheap and would catch the
  `manufacturer-vs-header.manufacturer` shape mismatch I had to debug
  by running the full scenario.
- **Playwright run takes ~1.7 min** because it runs the real
  scenario. Fine for CI; slow for inner-loop. A "fast e2e" with a
  shorter route YAML would help.
- **Coverage isn't measured.** Add `c8` or `coverage` only when you
  need to know what's exercised.

### If you rebuild

- Keep both harnesses.
- Add unit tests for `validate` and `expand_order` (Python's `pytest`
  + `freezegun` for the timestamps).
- Add an "instant action" Playwright test that exercises pauseOrder /
  resumeOrder mid-route.

---

## 11. The PRD-driven workflow

I want to call this out separately because it's the thing that made
this implementation feel coherent.

Every iteration looked like this:

1. **Re-read the PRD's user stories.** Don't trust memory; the PRD is
   the contract.
2. **Identify the smallest slice that closes a story end-to-end.**
   Half-implemented modules are worse than not-yet-started ones.
3. **Implement, run the headless scenario, run Playwright, commit to
   memory the lesson.** Stop only when the slice is demonstrably
   working.

This produced a code base where:

- Every line traces to a user story (and PRD line numbers are noted
  in the major commits / docstrings).
- The acceptance criteria *aren't* something you bolt on after; the
  test harness was written to mirror the criteria from day one.
- "We're done" is a decidable question, not a feeling.

If you rebuild this, **write the user stories first, write the
expected_outcome block second, and only then start coding.** The list
of stories that don't yet pass IS your todo list.

---

## 12. A suggested rebuild order

If you start from scratch with what you've learned:

1. **YAML scenario + world** (~1 hr). Steal the shape from this repo's
   `scenarios/blue_ocean/`. Author one happy-path UC1a-style scenario
   with `expected_outcome`.

2. **Bus** (~1 hr). 60 lines, asyncio.Queue + retained dict.

3. **Order validator** (~30 min). Pure function. Write the unit test
   *before* the function.

4. **AMR primitive** (~3 hr). Hardcoded route, no Master yet. Goal: a
   thing that moves between nodes and changes mode. Publishes
   `state/{serial}` on the Bus.

5. **Headless scenario runner** (~1 hr). Make the
   `expected_outcome` check work *before* adding the viewer. This is
   your ground truth.

6. **VDA5050Master** (~3 hr). `expand_order` + validate + dispatch.
   Move the route-knowledge out of the AMR. Rerun the runner; it
   should still pass.

7. **Three.js viewer skeleton** (~3 hr). Scene, lights, world from
   `world.yaml`, AMR primitive. No HMI yet. WebSocket to sim host.

8. **HMI panel + dispatch button** (~1 hr). DOM, not Three.js.

9. **Playwright test** (~1 hr). Test the demo loop. Find the bugs
   you'd otherwise ship.

10. **Fleet Roster + instantActions** (~2 hr). Now that the happy
    path is solid, layer in the realism.

11. **glTF loader + bone discovery** (~1 hr). Asset pipeline.

12. **MQTT bridge** (~2 hr). Optional, gated, last.

Stop at step 9 if you want a minimum viable demo. Steps 10–12 are the
"production-feel" iteration.

---

## 13. What I'd do differently next time

Honest list:

- **One `Mode` enum, one transition function**, from day one. The
  scattered `self.mode = "..."` writes are the source of three bugs
  in the history of this code.
- **A `topics.py` module** with named topic strings. String literals
  in `master.py` and `agv.py` and `mqtt_bridge.py` that have to agree
  — one rename ruins everything.
- **Unit tests for the pure functions immediately.** They're cheap;
  they document the contracts; they catch the dumb stuff (the
  validator's `header.manufacturer` vs top-level `manufacturer` bug
  was 15 minutes I didn't need to spend).
- **Type-safe wire shapes.** Either `pydantic`/`msgspec` on Python and
  generated `.ts` types on the viewer, or hand-mirrored `Protocol`/
  `interface` definitions with a CI check that they're in sync.
- **Split the viewer file by responsibility.** The tutorial gives you
  the natural boundaries.
- **Graceful shutdown.** A SIGTERM handler that emits `OFFLINE` /
  `master_connection: SHUTTING_DOWN` would mean the viewer doesn't
  just see a dropped socket and guess.

---

## Appendix — the dependency graph

```
bus.py                       (no internal deps)
order_validator.py           (no internal deps)
master.py          ← bus, order_validator
agv.py             ← bus
mqtt_bridge.py     ← bus
scenario_runner.py ← bus, master, agv, __main__ (for stimulus_loop)
__main__.py        ← bus, master, agv, mqtt_bridge
```

The two pure modules (`bus`, `order_validator`) have zero internal
deps and are where the unit tests should land first.
