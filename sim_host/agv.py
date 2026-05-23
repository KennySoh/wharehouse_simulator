"""VDA5050Client Device — per-AGV actor.

Consumes its own `order/<serial>` topic (not the scenario YAML), runs the
Node action ladder, and publishes state/connection/factsheet/visualization
on the internal bus.

Per ADR-0005 this is the module to rewrite in Rust if the 100-AGV target
ever becomes the bottleneck — the wire format stays the same.
"""

from __future__ import annotations

import asyncio
import math
import time
from datetime import datetime, timezone
from typing import Optional

from .bus import Bus

UPDATE_HZ = 30.0
ACTION_DURATION_S = 2.0
ARRIVAL_TOL_M = 0.05
ARRIVAL_TOL_RAD = 0.05

BATTERY_DRAIN_PCT_PER_SEC_MOVING = 0.05
BATTERY_DRAIN_PCT_PER_SEC_IDLE = 0.005
BATTERY_GAIN_PCT_PER_SEC_CHARGING = 0.20


def _wrap(angle: float) -> float:
    return ((angle + math.pi) % (2 * math.pi)) - math.pi


def _prop(props: dict, key: str, default=None):
    if key not in props:
        return default
    return props[key][1]


def _role_from_props(props: dict) -> str:
    if _prop(props, "is_charger", False):
        return "charging"
    if "dock_name" in props:
        return "dock"
    if _prop(props, "is_holding_point", False):
        return "predock"
    return ""


def _build_nodes(world: dict) -> dict:
    nodes: dict = {}
    for level in world["levels"].values():
        for v in level.get("vertices", []):
            if len(v) < 4 or not v[3]:
                continue
            x, y, _z, name = v[0], v[1], v[2], v[3]
            props = v[4] if len(v) > 4 else {}
            nodes[name] = {
                "name": name,
                "pose": {"x": float(x), "y": float(y), "theta": float(_prop(props, "theta", 0.0))},
                "role": _role_from_props(props),
                "props": props,
            }
    return nodes


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


class AMR:
    def __init__(self, bus: Bus, scenario: dict, serial: Optional[str] = None) -> None:
        self.bus = bus
        self.scenario = scenario
        self.world = scenario["world_data"]
        self.fleet = scenario["fleet_data"]
        self.nodes = _build_nodes(self.world)
        self.map_id = self.world.get("map_id", "")

        initials = scenario["initial_state"]["amrs"]
        if serial is None:
            serial = initials[0]["serial_number"]
        initial = next(a for a in initials if a["serial_number"] == serial)
        self.factsheet = next(a for a in self.fleet["agvs"] if a["serial_number"] == serial)

        self.serial = serial
        self.manufacturer = self.factsheet["manufacturer"]
        # Initial pose may be expressed as either a pose_node reference
        # (single-AMR demo) or raw x/y/theta (swarm scenarios where 20
        # AMRs need unique starts not tied to named nodes).
        if "pose_node" in initial:
            self.pose = dict(self.nodes[initial["pose_node"]]["pose"])
        else:
            self.pose = {
                "x": float(initial["x"]),
                "y": float(initial["y"]),
                "theta": float(initial.get("theta", 0.0)),
            }
        self.mode = initial["mode"]
        self.carried_load: Optional[str] = None
        self.battery_pct: float = float(initial.get("battery_percent", 90.0))

        # Optional load slot — only present in scenarios that pre-stage a cart
        # for this AMR. Multi-AMR scenarios may have no loads or fewer loads
        # than AMRs; the AMR handles either case.
        loads = scenario["initial_state"].get("loads", [])
        carried = initial.get("carried_load")
        if carried:
            self.load = next(l for l in loads if l["load_id"] == carried)
            self.load_pose = dict(self.pose)
            self.carried_load = carried
        elif loads:
            self.load = loads[0]
            self.load_pose = dict(self.nodes[self.load["at_node"]]["pose"])
        else:
            self.load = {"load_id": "", "load_type": ""}
            self.load_pose = {"x": 0.0, "y": 0.0, "theta": 0.0}

        self.order: Optional[dict] = None
        self.order_id: str = ""
        self.order_update_id: int = 0
        self.last_node_id: str = ""
        self.last_node_sequence_id: int = 0
        self.action_states: list[dict] = []

        self._header_id = 0
        self._last_battery_tick = time.monotonic()
        self._velocity_speed = 0.0
        self._paused = False
        self._cancel_requested = False
        self._flashing = False         # set true while a flashLight action is RUNNING
        self._cancel_event: Optional[asyncio.Event] = None
        self._charging_event: Optional[asyncio.Event] = None

    # ------------------------------------------------------------------
    # Public message generators
    # ------------------------------------------------------------------

    def viewer_snapshot(self) -> dict:
        return {
            "serial": self.serial,
            "pose": self.pose,
            "mode": self.mode,
            "carried_load": self.carried_load,
            "current_target": self._current_target_node_id(),
            "battery_percent": round(self.battery_pct, 1),
            "order_id": self.order_id,
            "last_node_id": self.last_node_id,
            "flashing": self._flashing,
            "load": {
                "load_id": self.load["load_id"],
                "load_type": self.load["load_type"],
                "pose": self.load_pose,
            },
        }

    def vda5050_state(self) -> dict:
        self._header_id += 1
        return {
            "headerId": self._header_id,
            "timestamp": _utc_now_iso(),
            "version": "2.0.0",
            "manufacturer": self.manufacturer,
            "serialNumber": self.serial,
            "orderId": self.order_id,
            "orderUpdateId": self.order_update_id,
            "lastNodeId": self.last_node_id,
            "lastNodeSequenceId": self.last_node_sequence_id,
            "nodeStates": self._node_states(),
            "edgeStates": [],
            "agvPosition": {
                "x": self.pose["x"],
                "y": self.pose["y"],
                "theta": self.pose["theta"],
                "mapId": self.map_id,
                "positionInitialized": True,
                "deviationRange": 0.0,
                "localizationScore": 1.0,
            },
            "velocity": {"vx": self._velocity_speed, "vy": 0.0, "omega": 0.0},
            "loads": self._loads_state(),
            "driving": self.mode == "MOVING",
            "paused": self._paused,
            "newBaseRequest": False,
            "distanceSinceLastNode": 0.0,
            "actionStates": list(self.action_states),
            "batteryState": {
                "batteryCharge": round(self.battery_pct, 2),
                "batteryVoltage": 24.0,
                "batteryHealth": 100,
                "charging": self.mode == "CHARGING",
                "reach": max(0.0, self.battery_pct * 50.0),
            },
            "operatingMode": "AUTOMATIC",
            "errors": [],
            "information": [],
            "safetyState": {"eStop": "NONE", "fieldViolation": False},
        }

    def factsheet_message(self) -> dict:
        return {
            "headerId": 0,
            "timestamp": _utc_now_iso(),
            "version": "2.0.0",
            "manufacturer": self.factsheet["manufacturer"],
            "serialNumber": self.factsheet["serial_number"],
            "typeSpecification": {
                "seriesName": self.factsheet["model"],
                "agvKinematic": self.factsheet["kinematic_class"],
            },
            "physicalParameters": {
                "speedMax": self.factsheet["kinematics"]["speed_max"],
                "accelerationMax": self.factsheet["kinematics"]["acceleration_max"],
                "decelerationMax": self.factsheet["kinematics"]["deceleration_max"],
                "angularSpeedMax": self.factsheet["kinematics"]["angular_speed_max"],
                "length": self.factsheet["geometry"]["length"],
                "width": self.factsheet["geometry"]["width"],
                "height": self.factsheet["geometry"]["height"],
                "wheelRadius": self.factsheet["geometry"].get("wheel_radius", 0.1),
            },
            "loadSpecification": {
                "loadTypes": self.factsheet["load_handling"]["supported_load_types"],
                "maxLoadMass": self.factsheet["load_handling"]["max_load_mass"],
            },
            "agvActions": [{"actionType": a} for a in self.factsheet["supported_actions"]],
            "charging": {
                "type": self.factsheet["charging"]["type"],
                "compatibleChargingPoints": self.factsheet["charging"]["compatible_charging_points"],
            },
        }

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    def _current_target_node_id(self) -> Optional[str]:
        if not self.order:
            return None
        nodes = self.order.get("nodes", [])
        if self.last_node_sequence_id + 1 < len(nodes):
            return nodes[self.last_node_sequence_id + 1]["nodeId"]
        return None

    def _node_states(self) -> list:
        if not self.order:
            return []
        out = []
        nodes = self.order.get("nodes", [])
        start = self.last_node_sequence_id + 1
        for n in nodes[start:]:
            out.append({
                "nodeId": n["nodeId"],
                "sequenceId": n["sequenceId"],
                "released": n.get("released", True),
                "nodePosition": n["nodePosition"],
            })
        return out

    def _loads_state(self) -> list:
        if not self.carried_load:
            return []
        return [{
            "loadId": self.carried_load,
            "loadType": self.load["load_type"],
            "loadPosition": "center",
            "loadDimensions": {"length": 0.7, "width": 0.5, "height": 0.7},
            "weight": 0,
        }]

    def _record_action(self, action_id: str, status: str) -> None:
        for entry in self.action_states:
            if entry["actionId"] == action_id:
                entry["actionStatus"] = status
                return
        self.action_states.append({"actionId": action_id, "actionStatus": status})

    def _tick_battery(self) -> None:
        now = time.monotonic()
        dt = now - self._last_battery_tick
        self._last_battery_tick = now
        if self.mode == "CHARGING":
            self.battery_pct = min(100.0, self.battery_pct + BATTERY_GAIN_PCT_PER_SEC_CHARGING * dt)
        elif self.mode == "MOVING":
            self.battery_pct = max(0.0, self.battery_pct - BATTERY_DRAIN_PCT_PER_SEC_MOVING * dt)
        else:
            self.battery_pct = max(0.0, self.battery_pct - BATTERY_DRAIN_PCT_PER_SEC_IDLE * dt)

    # ------------------------------------------------------------------
    # Actor loop
    # ------------------------------------------------------------------

    async def run(self) -> None:
        # Liveness + factsheet on startup. Both retained so a late
        # Master/MQTT bridge subscriber gets the latest snapshot.
        self.bus.publish(
            f"connection/{self.serial}",
            {"serialNumber": self.serial, "connectionState": "ONLINE", "timestamp": _utc_now_iso()},
            retain=True,
        )
        self.bus.publish(f"factsheet/{self.serial}", self.factsheet_message(), retain=True)

        order_sub = self.bus.subscribe(f"order/{self.serial}")
        instant_sub = self.bus.subscribe(f"instantActions/{self.serial}")
        instant_task = asyncio.create_task(self._instant_action_loop(instant_sub))
        # Idle ticker — keeps battery state advancing when no order is
        # running (e.g. the AMR starts in CHARGING mode per PRD US-32 and
        # should visibly accumulate charge before dispatch).
        idle_task = asyncio.create_task(self._idle_tick_loop())

        try:
            async for order in order_sub:
                is_update = (
                    order.get("orderId") == self.order_id
                    and order.get("orderUpdateId", 0) > self.order_update_id
                )
                self.order = order
                self.order_id = order["orderId"]
                self.order_update_id = order.get("orderUpdateId", 0)
                if not is_update:
                    # Fresh order — reset progress. Updates preserve
                    # last_node_sequence_id so the AMR resumes from where
                    # it stopped at the previous horizon.
                    self.last_node_sequence_id = -1
                    self.action_states = []
                    self._cancel_requested = False
                    self._cancel_event = asyncio.Event()
                await self._execute_order(order)
        finally:
            order_sub.close()
            instant_sub.close()
            instant_task.cancel()
            idle_task.cancel()

    async def _idle_tick_loop(self) -> None:
        try:
            while True:
                self._tick_battery()
                await asyncio.sleep(0.5)
        except asyncio.CancelledError:
            pass

    async def _instant_action_loop(self, sub) -> None:
        try:
            async for action in sub:
                await self._handle_instant_action(action)
        except asyncio.CancelledError:
            pass

    async def _handle_instant_action(self, action: dict) -> None:
        atype = action.get("actionType") or action.get("type")
        if atype == "pauseOrder":
            self._paused = True
            self._record_action(action.get("actionId", "pauseOrder"), "FINISHED")
        elif atype == "resumeOrder":
            self._paused = False
            self._record_action(action.get("actionId", "resumeOrder"), "FINISHED")
        elif atype == "cancelOrder":
            self._cancel_requested = True
            if self._cancel_event:
                self._cancel_event.set()
            self._record_action(action.get("actionId", "cancelOrder"), "FINISHED")
        elif atype == "startCharging":
            self.mode = "CHARGING"
            self._record_action(action.get("actionId", "startCharging"), "FINISHED")
        elif atype == "stopCharging":
            if self._charging_event:
                self._charging_event.set()
            self._record_action(action.get("actionId", "stopCharging"), "FINISHED")

    async def _execute_order(self, order: dict) -> None:
        dt = 1.0 / UPDATE_HZ
        for node in order["nodes"]:
            if self._cancel_requested:
                break
            # Skip nodes already executed (relevant on order updates that
            # extend the base — we resume from after the previous horizon).
            if node["sequenceId"] <= self.last_node_sequence_id:
                continue
            # Per VDA5050: AGV MUST NOT execute unreleased (horizon) nodes.
            # A later orderUpdate would re-publish with released=true.
            if not node.get("released", True):
                break

            await self._wait_unpaused(dt)
            target_pose = node["nodePosition"]
            edge = self._edge_to(node)
            edge_speed = edge.get("maxSpeed") if edge else None
            rotation_allowed = edge.get("rotationAllowed", True) if edge else True
            edge_actions = (edge or {}).get("actions", [])

            # HARD-blocking edge actions stop the AGV at the start node.
            for action in edge_actions:
                if action.get("blockingType") == "HARD":
                    await self._execute_action(action, node, dt)

            # NONE / SOFT edge actions run in parallel with traversal.
            soft_tasks: list[asyncio.Task] = []
            for action in edge_actions:
                bt = action.get("blockingType", "NONE")
                if bt == "SOFT":
                    soft_tasks.append(asyncio.create_task(self._execute_action(action, node, dt)))
                elif bt == "NONE":
                    asyncio.create_task(self._execute_action(action, node, dt))

            self.mode = "MOVING"
            await self._move_to(target_pose, dt, edge_speed, rotation_allowed)

            # SOFT-blocking edge actions must finish before transitioning to
            # the next state.
            for t in soft_tasks:
                if not t.done():
                    await t

            self.last_node_id = node["nodeId"]
            self.last_node_sequence_id = node["sequenceId"]

            for action in node.get("actions", []):
                if self._cancel_requested:
                    break
                await self._wait_unpaused(dt)
                await self._execute_action(action, node, dt)

        # Hold mode set by the final action (e.g. CHARGING). Otherwise idle.
        if self.mode == "MOVING" or self.mode == "DOCKING":
            self.mode = "IDLE"

    def _edge_to(self, target_node: dict) -> dict | None:
        if not self.order:
            return None
        for e in self.order.get("edges", []):
            if e["endNodeId"] == target_node["nodeId"]:
                return e
        return None

    async def _execute_action(self, action: dict, node: dict, dt: float) -> None:
        atype = action["type"]
        action_id = action.get("actionId", atype)
        self._record_action(action_id, "RUNNING")

        if atype == "dock":
            self.mode = "DOCKING"
            await self._pause(ACTION_DURATION_S, dt)
        elif atype == "pick":
            params = {p["key"]: p["value"] for p in action.get("actionParameters", [])}
            self.carried_load = params.get("loadId", self.load["load_id"])
            await self._pause(ACTION_DURATION_S, dt)
        elif atype == "drop":
            self.carried_load = None
            self.load_pose = dict(node["nodePosition"])
            await self._pause(ACTION_DURATION_S, dt)
        elif atype == "undock":
            self.mode = "MOVING"
            await self._pause(ACTION_DURATION_S / 2, dt)
        elif atype == "startCharging":
            self.mode = "CHARGING"
            self._charging_event = asyncio.Event()
            # Charge until cancel or stopCharging; non-blocking on order completion.
            asyncio.create_task(self._charging_loop())
        elif atype == "flashLight":
            # VDA5050 well-known action. Duration parameter is in seconds.
            params = {p["key"]: p["value"] for p in action.get("actionParameters", [])}
            duration = float(params.get("duration", 1.5))
            self._flashing = True
            try:
                await self._pause(duration, dt)
            finally:
                self._flashing = False
        elif atype == "beep":
            params = {p["key"]: p["value"] for p in action.get("actionParameters", [])}
            await self._pause(float(params.get("duration", 0.5)), dt)
        else:
            await self._pause(0.5, dt)

        self._record_action(action_id, "FINISHED")

    async def _charging_loop(self) -> None:
        assert self._charging_event is not None
        while not self._charging_event.is_set() and not self._cancel_requested:
            self._tick_battery()
            try:
                await asyncio.wait_for(self._charging_event.wait(), timeout=0.25)
            except asyncio.TimeoutError:
                continue

    async def _wait_unpaused(self, dt: float) -> None:
        while self._paused and not self._cancel_requested:
            self._tick_battery()
            await asyncio.sleep(dt)

    async def _move_to(self, target_pose: dict, dt: float, max_speed: Optional[float], rotation_allowed: bool = True) -> None:
        speed_max = self.factsheet["kinematics"]["speed_max"]
        if max_speed is not None:
            speed_max = min(speed_max, max_speed)
        ang_max = self.factsheet["kinematics"]["angular_speed_max"]

        while not self._cancel_requested:
            await self._wait_unpaused(dt)
            dx = target_pose["x"] - self.pose["x"]
            dy = target_pose["y"] - self.pose["y"]
            distance = math.hypot(dx, dy)
            if distance < ARRIVAL_TOL_M:
                break

            heading = math.atan2(dy, dx)
            dtheta = _wrap(heading - self.pose["theta"])

            if rotation_allowed and abs(dtheta) > 0.1:
                step = min(abs(dtheta), ang_max * dt) * (1 if dtheta > 0 else -1)
                self.pose["theta"] = _wrap(self.pose["theta"] + step)
                self._velocity_speed = 0.0
            else:
                step = min(distance, speed_max * dt)
                self.pose["x"] += step * math.cos(self.pose["theta"])
                self.pose["y"] += step * math.sin(self.pose["theta"])
                self._velocity_speed = step / dt
                if self.carried_load:
                    self.load_pose["x"] = self.pose["x"]
                    self.load_pose["y"] = self.pose["y"]

            self._tick_battery()
            await asyncio.sleep(dt)

        self._velocity_speed = 0.0
        self.pose["x"] = target_pose["x"]
        self.pose["y"] = target_pose["y"]

        # In-place yaw correction at arrival — skipped on no-rotation edges
        # (e.g. dock approach), where the AMR should inherit the heading it
        # entered with rather than spin on the spot.
        if rotation_allowed:
            while not self._cancel_requested:
                dtheta = _wrap(target_pose["theta"] - self.pose["theta"])
                if abs(dtheta) < ARRIVAL_TOL_RAD:
                    break
                step = min(abs(dtheta), ang_max * dt) * (1 if dtheta > 0 else -1)
                self.pose["theta"] = _wrap(self.pose["theta"] + step)
                self._tick_battery()
                await asyncio.sleep(dt)
            self.pose["theta"] = target_pose["theta"]

    async def _pause(self, duration: float, dt: float) -> None:
        elapsed = 0.0
        while elapsed < duration and not self._cancel_requested:
            await self._wait_unpaused(dt)
            self._tick_battery()
            await asyncio.sleep(dt)
            elapsed += dt
