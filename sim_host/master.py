"""VDA5050Master Device Controller.

Inputs:
  - assign_order_request : fleet-scoped topic
  - state/<serial>       : per-AGV state
  - connection/<serial>  : per-AGV liveness
Outputs:
  - order/<serial>           : per-AGV Order (full nodes/edges/actions form)
  - instantActions/<serial>  : per-AGV instant actions
  - assignment_results       : ACCEPTED / REJECTED with reason
  - master_connection        : master liveness

Owns the boundary between job logic (RES) and motion logic (AGV). The
node_sequence in assign_order_request is RES's high-level intent; the
Master expands it into a full VDA5050 v2.0 Order based on per-Node roles
(dock/pick at pickup, dock/drop at dropoff, startCharging at charger).
"""

from __future__ import annotations

import asyncio
import uuid
from datetime import datetime, timezone
from typing import Optional

from .bus import Bus
from .order_validator import validate


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _node_lookup(world: dict) -> dict:
    nodes: dict = {}
    for level in world["levels"].values():
        for v in level.get("vertices", []):
            if len(v) < 4 or not v[3]:
                continue
            name = v[3]
            props = v[4] if len(v) > 4 else {}
            nodes[name] = {
                "x": float(v[0]),
                "y": float(v[1]),
                "theta": float((props.get("theta") or [3, 0.0])[1]),
                "props": props,
            }
    return nodes


def _edge_actions(props: dict) -> list:
    """Accept either a raw list-of-dicts or an RMF-style [type, value] pair."""
    raw = props.get("actions")
    if raw is None:
        return []
    if isinstance(raw, list) and raw and isinstance(raw[0], dict):
        return list(raw)
    if isinstance(raw, list) and len(raw) == 2 and isinstance(raw[1], list):
        return list(raw[1])
    return []


def _edge_lookup(world: dict) -> dict:
    edges: dict = {}
    for level in world["levels"].values():
        for l in level.get("lanes", []):
            a, b = l[0], l[1]
            props = l[2] if len(l) > 2 else {}
            payload = {
                "max_speed": (props.get("max_speed") or [3, 1.0])[1],
                "bidirectional": (props.get("bidirectional") or [4, False])[1],
                "rotation_allowed": (props.get("rotation_allowed") or [4, True])[1],
                "actions": _edge_actions(props),
            }
            edges[(a, b)] = payload
            if payload["bidirectional"]:
                edges[(b, a)] = payload
    return edges


def _node_role(props: dict) -> str:
    if (props.get("is_charger") or [4, False])[1]:
        return "charging"
    if "dock_name" in props:
        return "dock"
    if (props.get("is_holding_point") or [4, False])[1]:
        return "predock"
    return ""


def _station_type(props: dict) -> str:
    return (props.get("station_type") or [1, ""])[1]


def expand_order(
    request_order: dict,
    world: dict,
    loads: list[dict],
    charging_type: str = "contactCharging",
) -> dict:
    """Convert a high-level assign_order_request.order into a full VDA5050 Order.

    request_order has at minimum: header, order_id, order_update_id, node_sequence.
    Optional `base_count` splits the sequence into base (released:true) and
    horizon (released:false) — a real Master would later "release" more of
    the horizon via order updates with incremented orderUpdateId. Default is
    all released.

    Output has nodes[] (with position + actions + released flag) and edges[].
    """
    nodes_by_name = _node_lookup(world)
    edges_by_pair = _edge_lookup(world)
    sequence = request_order["node_sequence"]
    base_count = int(request_order.get("base_count", len(sequence)))
    base_count = max(0, min(base_count, len(sequence)))

    out_nodes = []
    out_edges = []

    pickup_load: Optional[dict] = None
    for ld in loads:
        if ld.get("at_node") in sequence:
            pickup_load = ld
            break

    for seq, name in enumerate(sequence):
        n = nodes_by_name[name]
        props = n["props"]
        role = _node_role(props)
        station = _station_type(props)

        actions = []
        if role == "dock" and station == "storagePickup":
            actions.append({"type": "dock", "actionId": f"dock-{name}", "blockingType": "HARD"})
            if pickup_load is not None:
                actions.append({
                    "type": "pick",
                    "actionId": f"pick-{pickup_load['load_id']}",
                    "blockingType": "HARD",
                    "actionParameters": [
                        {"key": "loadId", "value": pickup_load["load_id"]},
                        {"key": "loadType", "value": pickup_load["load_type"]},
                    ],
                })
            actions.append({"type": "undock", "actionId": f"undock-{name}", "blockingType": "HARD"})
        elif role == "dock" and station == "labAutoDropoff":
            actions.append({"type": "dock", "actionId": f"dock-{name}", "blockingType": "HARD"})
            if pickup_load is not None:
                actions.append({
                    "type": "drop",
                    "actionId": f"drop-{pickup_load['load_id']}",
                    "blockingType": "HARD",
                    "actionParameters": [
                        {"key": "loadId", "value": pickup_load["load_id"]},
                    ],
                })
            actions.append({"type": "undock", "actionId": f"undock-{name}", "blockingType": "HARD"})
        elif role == "charging":
            actions.append({
                "type": "startCharging",
                "actionId": f"startCharging-{name}",
                "blockingType": "HARD",
                "charge_type": charging_type,
            })

        released = seq < base_count
        out_nodes.append({
            "nodeId": name,
            "sequenceId": seq,
            "released": released,
            "nodePosition": {"x": n["x"], "y": n["y"], "theta": n["theta"], "mapId": world.get("map_id", "")},
            "actions": actions,
        })

        if seq > 0:
            prev = sequence[seq - 1]
            edge_props = edges_by_pair.get((prev, name), {"max_speed": 1.0, "rotation_allowed": True})
            # An edge is released only when *both* endpoints are released.
            edge_released = (seq - 1 < base_count) and released
            out_edges.append({
                "edgeId": f"{prev}->{name}",
                "sequenceId": seq * 2 - 1,
                "released": edge_released,
                "startNodeId": prev,
                "endNodeId": name,
                "maxSpeed": edge_props["max_speed"],
                "rotationAllowed": edge_props.get("rotation_allowed", True),
                "actions": list(edge_props.get("actions", [])),
            })

    return {
        "headerId": 0,
        "timestamp": _utc_now_iso(),
        "version": "2.0.0",
        "manufacturer": request_order["header"]["manufacturer"],
        "serialNumber": request_order["header"]["serial_number"],
        "orderId": request_order["order_id"],
        "orderUpdateId": request_order.get("order_update_id", 0),
        "nodes": out_nodes,
        "edges": out_edges,
    }


class VDA5050Master:
    def __init__(self, bus: Bus, fleet: dict, world: dict, loads: list[dict]) -> None:
        self.bus = bus
        self.fleet = fleet
        self.world = world
        self.loads = loads
        # `roster` is the intended fleet (what RMF Device Manager would supply
        # as a snapshot — for MVP that's fleet.yaml). `roster_state` is the
        # diff: ONBOARD if we've seen a recent ONLINE connection, OFFBOARD
        # otherwise. PRD user story 18.
        self.roster = {a["serial_number"]: a for a in fleet["agvs"]}
        self.roster_state = {serial: "OFFBOARD" for serial in self.roster}
        self.master_id = "master-blue-ocean"
        self.assignments: dict[str, dict] = {}
        # Dedup table: serial → (orderId, orderUpdateId) of the last
        # accepted assignment. A second assign_order_request for the same
        # (orderId, updateId) is treated as a no-op so the auto-fired
        # scenario stimulus and a user dispatch click don't double up.
        self.last_accepted: dict[str, tuple[str, int]] = {}

    async def run(self) -> None:
        self.bus.publish(
            "master_connection",
            {"master_id": self.master_id, "state": "READY", "timestamp": _utc_now_iso()},
            retain=True,
        )
        # Seed roster_state synchronously from retained connection topics so
        # an assign_order_request that fires immediately doesn't race the
        # watcher tasks.
        for serial in self.roster:
            latest = self.bus.latest(f"connection/{serial}")
            if latest and latest.get("connectionState") == "ONLINE":
                self.roster_state[serial] = "ONBOARD"
        self._publish_roster()
        assign_sub = self.bus.subscribe("assign_order_request")
        connection_tasks = [
            asyncio.create_task(self._watch_connection(serial))
            for serial in self.roster
        ]
        try:
            async for request in assign_sub:
                await self._handle_request(request)
        finally:
            assign_sub.close()
            for t in connection_tasks:
                t.cancel()

    async def _watch_connection(self, serial: str) -> None:
        sub = self.bus.subscribe(f"connection/{serial}")
        try:
            async for msg in sub:
                state = msg.get("connectionState", "")
                new_status = "ONBOARD" if state == "ONLINE" else "OFFBOARD"
                if self.roster_state.get(serial) != new_status:
                    self.roster_state[serial] = new_status
                    self._publish_roster()
        finally:
            sub.close()

    def _publish_roster(self) -> None:
        self.bus.publish(
            "fleet_roster",
            {
                "master_id": self.master_id,
                "timestamp": _utc_now_iso(),
                "agvs": [
                    {"serialNumber": s, "manufacturer": self.roster[s]["manufacturer"], "state": st}
                    for s, st in self.roster_state.items()
                ],
            },
            retain=True,
        )

    async def _handle_request(self, request: dict) -> None:
        assignment_id = request.get("assignment_id") or f"asg-{uuid.uuid4().hex[:8]}"
        req_order = request["order"]
        serial = req_order["header"]["serial_number"]

        if serial not in self.roster:
            self._emit_result(assignment_id, "REJECTED", f"serial {serial!r} not in fleet roster", req_order)
            return
        if self.roster_state.get(serial) != "ONBOARD":
            self._emit_result(
                assignment_id, "REJECTED",
                f"agv {serial!r} not ONBOARD (state={self.roster_state.get(serial)})",
                req_order,
            )
            return

        order_id = req_order.get("order_id", "")
        order_update_id = int(req_order.get("order_update_id", 0))
        is_duplicate = self.last_accepted.get(serial) == (order_id, order_update_id)

        factsheet = self.roster[serial]
        charging_type = factsheet.get("charging", {}).get("type", "contactCharging")
        full_order = expand_order(req_order, self.world, self.loads, charging_type=charging_type)

        decision, reason = validate(factsheet, full_order)
        if decision == "ACCEPTED" and is_duplicate:
            reason = "duplicate (already accepted; not republishing)"
        self._emit_result(assignment_id, decision, reason, full_order)
        if decision == "ACCEPTED" and not is_duplicate:
            self.assignments[assignment_id] = {"order": full_order, "serial": serial}
            self.last_accepted[serial] = (order_id, order_update_id)
            self.bus.publish(f"order/{serial}", full_order, retain=True)

    def _emit_result(self, assignment_id: str, decision: str, reason: str, order: dict) -> None:
        self.bus.publish("assignment_results", {
            "assignment_id": assignment_id,
            "decision": decision,
            "reason": reason,
            "order_id": order.get("orderId") or order.get("order_id"),
            "serial_number": order.get("serialNumber") or order.get("header", {}).get("serial_number"),
            "timestamp": _utc_now_iso(),
        })
