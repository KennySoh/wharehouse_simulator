"""Headless scenario runner — drives a scenario end-to-end without a WebSocket
viewer attached, then evaluates `expected_outcome` and emits a pass/fail
summary. Per ADR-0002 the sim host must stay headless when no viewer is
attached; this entrypoint is what CI runs.

usage: python -m sim_host.scenario_runner <scenario.yaml>
"""

from __future__ import annotations

import asyncio
import json
import sys
import time
from pathlib import Path

import yaml

from .agv import AMR
from .bus import Bus
from .master import VDA5050Master
from .__main__ import load_scenario, stimulus_loop


class Recorder:
    def __init__(self) -> None:
        self.assignment_results: list[dict] = []
        self.last_state: dict | None = None
        self.visited_nodes: list[str] = []
        self.last_node_seen: str | None = None

    async def watch_assignment(self, sub) -> None:
        async for msg in sub:
            self.assignment_results.append(msg)

    async def watch_state(self, sub) -> None:
        async for msg in sub:
            self.last_state = msg
            ln = msg.get("lastNodeId") or ""
            if ln and ln != self.last_node_seen:
                self.visited_nodes.append(ln)
                self.last_node_seen = ln

    async def sample_state(self, amr: AMR, hz: float = 10.0) -> None:
        dt = 1.0 / hz
        while True:
            state = amr.vda5050_state()
            self.last_state = state
            ln = state.get("lastNodeId") or ""
            if ln and ln != self.last_node_seen:
                self.visited_nodes.append(ln)
                self.last_node_seen = ln
            await asyncio.sleep(dt)


def evaluate(scenario: dict, recorder: Recorder, amr: AMR) -> tuple[bool, list[str]]:
    expected = scenario.get("expected_outcome", {})
    failures: list[str] = []

    accepted = any(r["decision"] == "ACCEPTED" for r in recorder.assignment_results)
    if not accepted:
        failures.append("no assignment_results.decision == ACCEPTED")

    if any(r["decision"] == "REJECTED" for r in recorder.assignment_results):
        rejected = [r for r in recorder.assignment_results if r["decision"] == "REJECTED"]
        failures.append(f"got REJECTED: {rejected[0]['reason']}")

    for expected_amr in expected.get("amrs", []):
        end_node = expected_amr.get("end_pose_node")
        end_mode = expected_amr.get("end_mode")
        if end_node and amr.last_node_id != end_node:
            failures.append(f"expected end_pose_node={end_node!r}, got {amr.last_node_id!r}")
        if end_mode and amr.mode != end_mode:
            failures.append(f"expected end_mode={end_mode!r}, got {amr.mode!r}")
        if expected_amr.get("carried_load") is None and amr.carried_load is not None:
            failures.append(f"expected carried_load=None, got {amr.carried_load!r}")

    for expected_load in expected.get("loads", []):
        if amr.load["load_id"] != expected_load["load_id"]:
            continue
        end_node = expected_load.get("end_node")
        if end_node:
            target = next(
                (n for n in amr.nodes.values() if n["name"] == end_node),
                None,
            )
            if not target:
                failures.append(f"unknown expected load end_node {end_node!r}")
            else:
                dx = amr.load_pose["x"] - target["pose"]["x"]
                dy = amr.load_pose["y"] - target["pose"]["y"]
                if (dx * dx + dy * dy) ** 0.5 > 0.5:
                    failures.append(
                        f"load {expected_load['load_id']!r} not at {end_node!r}: "
                        f"pose=({amr.load_pose['x']:.2f},{amr.load_pose['y']:.2f})"
                    )

    return (not failures), failures


def _has_charging_action(scenario: dict) -> bool:
    for stim in scenario.get("stimuli", []):
        sequence = stim.get("order", {}).get("node_sequence", [])
        # Heuristic: charger is the last node — same as expand_order
        return any("Charging" in n for n in sequence)
    return False


async def _run(scenario: dict) -> int:
    bus = Bus()
    fleet = scenario["fleet_data"]
    world = scenario["world_data"]
    loads = scenario["initial_state"].get("loads", [])

    master = VDA5050Master(bus, fleet, world, loads)
    amr = AMR(bus, scenario)
    recorder = Recorder()

    asgn_sub = bus.subscribe("assignment_results")
    state_sub = bus.subscribe(f"state/{amr.serial}")

    budget = float(scenario.get("expected_outcome", {}).get("time_budget_seconds", 120.0))
    expects_charging = _has_charging_action(scenario)

    tasks = [
        asyncio.create_task(master.run()),
        asyncio.create_task(amr.run()),
        asyncio.create_task(stimulus_loop(bus, scenario)),
        asyncio.create_task(recorder.watch_assignment(asgn_sub)),
        asyncio.create_task(recorder.watch_state(state_sub)),
        asyncio.create_task(recorder.sample_state(amr)),
    ]

    start = time.monotonic()
    expected_end_node = (
        scenario.get("expected_outcome", {}).get("amrs", [{}])[0].get("end_pose_node")
    )
    try:
        while time.monotonic() - start < budget:
            await asyncio.sleep(0.25)
            # Charging task runs forever, so the success condition is reaching
            # the end node in the expected mode. Break early when satisfied.
            if expected_end_node and amr.last_node_id == expected_end_node:
                if not expects_charging or amr.mode == "CHARGING":
                    await asyncio.sleep(0.5)
                    break
    finally:
        for t in tasks:
            t.cancel()
        asgn_sub.close()
        state_sub.close()

    elapsed = time.monotonic() - start
    passed, failures = evaluate(scenario, recorder, amr)

    summary = {
        "scenario_id": scenario.get("scenario_id"),
        "passed": passed,
        "elapsed_seconds": round(elapsed, 2),
        "time_budget_seconds": budget,
        "assignment_results": [
            {"decision": r["decision"], "reason": r["reason"]}
            for r in recorder.assignment_results
        ],
        "visited_nodes": recorder.visited_nodes,
        "final": {
            "pose": amr.pose,
            "mode": amr.mode,
            "last_node_id": amr.last_node_id,
            "carried_load": amr.carried_load,
            "battery_percent": round(amr.battery_pct, 2),
        },
        "failures": failures,
    }
    print(json.dumps(summary, indent=2))
    return 0 if passed else 1


def main() -> None:
    if len(sys.argv) != 2:
        print("usage: python -m sim_host.scenario_runner <scenario.yaml>", file=sys.stderr)
        sys.exit(2)
    scenario = load_scenario(Path(sys.argv[1]).resolve())
    rc = asyncio.run(_run(scenario))
    sys.exit(rc)


if __name__ == "__main__":
    main()
