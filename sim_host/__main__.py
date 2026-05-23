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

    For the MVP we only support the one stimulus shape we ship —
    assign_order_request. The same topic also accepts ad-hoc messages from
    the viewer's dispatch button via inject_assign_order_request().
    """
    for stim in scenario.get("stimuli", []):
        at_t = float(stim.get("at_t", 0.0))
        if at_t > 0:
            await asyncio.sleep(at_t)
        topic = stim["topic"].rsplit("/", 1)[-1]  # strip ROS-y prefix; bus uses bare names
        message = {"order": stim["order"], "publisher": stim.get("publisher", "scenario")}
        bus.publish(topic, message)


async def broadcast_loop(bus: Bus, amr: AMR, clients: set) -> None:
    """Per-tick: publish AMR state on the bus AND ship it to viewer WS clients."""
    dt = 1.0 / BROADCAST_HZ
    serial = amr.serial

    assignment_sub = bus.subscribe("assignment_results")
    asyncio.create_task(_forward_topic("assignment_event", assignment_sub, clients))

    master_conn_sub = bus.subscribe("master_connection")
    asyncio.create_task(_forward_topic("master_connection", master_conn_sub, clients))

    while True:
        vda_state = amr.vda5050_state()
        bus.publish(f"state/{serial}", vda_state)

        snapshot_msg = json.dumps({"type": "state_update", "amr": amr.viewer_snapshot()})
        vda_msg = json.dumps({"type": "vda5050_state", "state": vda_state})
        for ws in list(clients):
            try:
                await ws.send(snapshot_msg)
                await ws.send(vda_msg)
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
            # Replay retained master/connection state for late joiners.
            for topic, viewer_type in [
                ("master_connection", "master_connection"),
            ]:
                latest = bus.latest(topic)
                if latest:
                    await ws.send(json.dumps({"type": viewer_type, "payload": latest}))

            async for raw in ws:
                try:
                    msg = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                await _handle_viewer_message(bus, scenario, msg)
        finally:
            clients.discard(ws)
    return handler


async def _handle_viewer_message(bus: Bus, scenario: dict, msg: dict) -> None:
    mtype = msg.get("type")
    if mtype == "dispatch_uc1a":
        # Equivalent to firing the scenario's at_t: 0 stimulus on demand.
        for stim in scenario.get("stimuli", []):
            if "order" in stim:
                bus.publish("assign_order_request", {
                    "order": stim["order"],
                    "publisher": "viewer_dispatch",
                })
                return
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
    amr = AMR(bus, scenario)

    bridge_cfg = scenario.get("perturbations", {}).get("mqtt_bridge", {})
    coros = [
        master.run(),
        amr.run(),
        stimulus_loop(bus, scenario),
    ]
    if bridge_cfg.get("enabled"):
        bridge = MQTTBridge(bus, fleet, broker_url=bridge_cfg.get("broker_url", "tcp://localhost:1883"))
        coros.append(bridge.run())
        print(f"sim_host: MQTT bridge enabled → {bridge.broker_url}", flush=True)

    # Bind to all interfaces — required when the sim host runs inside docker
    # and the browser connects via docker's port-forward (the proxy hits the
    # container's external interface, not loopback). Localhost-only binds
    # appear to work in local dev but RST under docker.
    host = os.environ.get("SIM_HOST_BIND", "0.0.0.0")
    clients: set = set()
    async with websockets.serve(make_handler(bus, scenario, clients), host, PORT):
        print(f"sim_host listening on ws://{host}:{PORT}", flush=True)
        coros.append(broadcast_loop(bus, amr, clients))
        await asyncio.gather(*coros)


def main() -> None:
    if len(sys.argv) != 2:
        print("usage: python -m sim_host <scenario.yaml>", file=sys.stderr)
        sys.exit(2)
    scenario = load_scenario(Path(sys.argv[1]).resolve())
    asyncio.run(run(scenario))


if __name__ == "__main__":
    main()
