"""Run the sim host: `python -m sim_host <scenario.yaml>`.

Owns ground-truth world state per ADR-0002. Hosts in-process actors per
ADR-0005:

  Stimulus → assign_order_request → VDA5050Master → order/<serial> → AMR

The Master and AMR talk over the internal Bus; the WebSocket exists only as
the *viewer transport*. The same internal topics are what an MQTT bridge
will republish onto the `uagv/v2/...` tree.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import uuid
from pathlib import Path

import websockets
import yaml

from .agv import AMR
from .bus import Bus
from .master import VDA5050Master
from .mqtt_bridge import MQTTBridge

PORT = int(os.environ.get("SIM_HOST_PORT", "8765"))
BROADCAST_HZ = 10.0


def load_scenario(scenario_path: Path) -> dict:
    base = scenario_path.parent
    scenario = yaml.safe_load(scenario_path.read_text())
    scenario["world_data"] = yaml.safe_load((base / scenario["world"]).read_text())
    scenario["fleet_data"] = yaml.safe_load((base / scenario["fleet"]).read_text())
    return scenario


async def stimulus_loop(bus: Bus, scenario: dict) -> None:
    """Fire scheduled stimuli onto the internal bus.

    Stimuli with `auto_fire: false` are templates only — they're available
    to the viewer's Dispatch UC1a button as a canned order shape, but they
    don't auto-fire on sim host start.
    """
    for stim in scenario.get("stimuli", []):
        if not stim.get("auto_fire", True):
            continue
        at_t = float(stim.get("at_t", 0.0))
        if at_t > 0:
            await asyncio.sleep(at_t)
        topic = stim["topic"].rsplit("/", 1)[-1]
        message = {"order": stim["order"], "publisher": stim.get("publisher", "scenario")}
        bus.publish(topic, message)


async def broadcast_loop(bus: Bus, amrs: list[AMR], clients: set) -> None:
    """Per-tick: publish each AMR's state on the bus AND ship batched
    snapshots to viewer WS clients. Batching keeps the per-tick WebSocket
    write count constant even at 20 AGVs."""
    dt = 1.0 / BROADCAST_HZ

    assignment_sub = bus.subscribe("assignment_results")
    asyncio.create_task(_forward_topic("assignment_event", assignment_sub, clients))

    master_conn_sub = bus.subscribe("master_connection")
    asyncio.create_task(_forward_topic("master_connection", master_conn_sub, clients))

    roster_sub = bus.subscribe("fleet_roster")
    asyncio.create_task(_forward_topic("fleet_roster", roster_sub, clients))

    # Forward each AMR's order publications so the viewer can render the
    # node-by-node base / horizon path.
    for amr in amrs:
        order_sub = bus.subscribe(f"order/{amr.serial}")
        asyncio.create_task(_forward_order(amr.serial, order_sub, clients))

    while True:
        viewer_snapshots = []
        vda_states = []
        for amr in amrs:
            vda_state = amr.vda5050_state()
            bus.publish(f"state/{amr.serial}", vda_state)
            viewer_snapshots.append(amr.viewer_snapshot())
            vda_states.append(vda_state)

        batch = json.dumps({
            "type": "state_batch",
            "amrs": viewer_snapshots,
            "vda5050": vda_states,
        })
        for ws in list(clients):
            try:
                await ws.send(batch)
            except websockets.ConnectionClosed:
                clients.discard(ws)
        await asyncio.sleep(dt)


async def _forward_topic(viewer_type: str, sub, clients: set) -> None:
    async for msg in sub:
        payload = json.dumps({"type": viewer_type, "payload": msg})
        for ws in list(clients):
            try:
                await ws.send(payload)
            except websockets.ConnectionClosed:
                clients.discard(ws)


async def _forward_order(serial: str, sub, clients: set) -> None:
    async for msg in sub:
        payload = json.dumps({"type": "order", "serial": serial, "payload": msg})
        for ws in list(clients):
            try:
                await ws.send(payload)
            except websockets.ConnectionClosed:
                clients.discard(ws)


def make_handler(bus: Bus, scenario: dict, clients: set):
    async def handler(ws):
        clients.add(ws)
        try:
            await ws.send(json.dumps({
                "type": "world_snapshot",
                "world": scenario["world_data"],
                "fleet": scenario["fleet_data"],
                "initial_state": scenario["initial_state"],
            }))
            for topic, viewer_type in [
                ("master_connection", "master_connection"),
                ("fleet_roster",      "fleet_roster"),
            ]:
                latest = bus.latest(topic)
                if latest:
                    await ws.send(json.dumps({"type": viewer_type, "payload": latest}))
            # Replay each AMR's last known order so a late-joining viewer
            # sees the in-flight base/horizon path immediately.
            for serial in [a["serial_number"] for a in scenario["initial_state"]["amrs"]]:
                latest = bus.latest(f"order/{serial}")
                if latest:
                    await ws.send(json.dumps({"type": "order", "serial": serial, "payload": latest}))

            async for raw in ws:
                try:
                    msg = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                await _handle_viewer_message(bus, scenario, msg)
        finally:
            clients.discard(ws)
    return handler


def _dispatch_template(scenario: dict) -> dict | None:
    """Find a stimulus order to use as the Dispatch UC1a template.

    Prefers one explicitly tagged `id: uc1a` or `template: true`; falls
    back to the first stimulus with an order. Returns None if no template
    exists.
    """
    stims = scenario.get("stimuli") or []
    for stim in stims:
        if stim.get("id") == "uc1a" or stim.get("template"):
            return stim.get("order")
    for stim in stims:
        if "order" in stim:
            return stim["order"]
    return None


async def _handle_viewer_message(bus: Bus, scenario: dict, msg: dict) -> None:
    mtype = msg.get("type")
    if mtype == "dispatch_uc1a":
        # Re-issue the scenario's canonical order with a fresh orderId so the
        # Master doesn't dedupe against the auto-fired stimulus from sim host
        # startup. Same node_sequence, optionally retargeted to the AMR the
        # user clicked / selected.
        target_serial = msg.get("serial")
        template = _dispatch_template(scenario)
        if template is None:
            return
        order = {**template}
        order["header"] = {**order.get("header", {})}
        if target_serial:
            order["header"]["serial_number"] = target_serial
        order["order_id"] = f"dispatch-{uuid.uuid4().hex[:8]}"
        order["order_update_id"] = 0
        bus.publish("assign_order_request", {
            "order": order,
            "publisher": "viewer_dispatch",
        })
        return
    elif mtype == "send_order":
        # User-authored order from the Order Builder. The viewer hands us a
        # ready-to-validate assign_order_request shape.
        order = msg.get("order")
        if order:
            bus.publish("assign_order_request", {
                "order": order,
                "publisher": "viewer_builder",
            })
    elif mtype == "instant_action":
        action = msg.get("action", {})
        serial = action.get("serial") or scenario["initial_state"]["amrs"][0]["serial_number"]
        bus.publish(f"instantActions/{serial}", action)


async def run(scenario: dict) -> None:
    bus = Bus()
    fleet = scenario["fleet_data"]
    world = scenario["world_data"]
    loads = scenario["initial_state"].get("loads", [])

    master = VDA5050Master(bus, fleet, world, loads)
    amrs = [
        AMR(bus, scenario, serial=a["serial_number"])
        for a in scenario["initial_state"]["amrs"]
    ]

    bridge_cfg = scenario.get("perturbations", {}).get("mqtt_bridge", {})
    coros: list = [
        master.run(),
        *[amr.run() for amr in amrs],
        stimulus_loop(bus, scenario),
    ]
    if bridge_cfg.get("enabled"):
        bridge = MQTTBridge(bus, fleet, broker_url=bridge_cfg.get("broker_url", "tcp://localhost:1883"))
        coros.append(bridge.run())
        print(f"sim_host: MQTT bridge enabled → {bridge.broker_url}", flush=True)

    host = os.environ.get("SIM_HOST_BIND", "0.0.0.0")
    clients: set = set()
    async with websockets.serve(make_handler(bus, scenario, clients), host, PORT):
        print(f"sim_host listening on ws://{host}:{PORT} ({len(amrs)} AMR{'s' if len(amrs) != 1 else ''})", flush=True)
        coros.append(broadcast_loop(bus, amrs, clients))
        await asyncio.gather(*coros)


def main() -> None:
    if len(sys.argv) != 2:
        print("usage: python -m sim_host <scenario.yaml>", file=sys.stderr)
        sys.exit(2)
    scenario = load_scenario(Path(sys.argv[1]).resolve())
    asyncio.run(run(scenario))


if __name__ == "__main__":
    main()
