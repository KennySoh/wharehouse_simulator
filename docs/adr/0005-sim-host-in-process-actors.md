# Sim host owns N in-process AGV actors; one process, per-AGV topics on the wire

A single simulator host process runs all simulated AGVs as in-process actors. Each actor owns its own VDA5050 state machine (per ADR-0001 / ADR-0002) and publishes/subscribes on its own per-AGV topics. From the wire's perspective — Master, RES, the MQTT bridge, the viewer — the result is indistinguishable from running one OS process per AGV. Internally, it is one process scheduling N actors on a shared executor (with sharded host processes available later if perf demands it).

The motivation is operational. ADR-0002 already places authoritative ground truth in the sim host; running 100 separate AGV processes on top would multiply DDS discovery cost, MQTT connection cost, and debugging surface area for no fidelity gain. Real-world fault isolation (one robot crashes, others survive) is not a property the simulator needs to reproduce — AGV "crashes" in sim are simulated by publishing `connection: CONNECTION_BROKEN`, which an in-process actor handles natively.

## Consequences

- `ros2 node list` shows the sim host node, not one node per AGV. Per-AGV diagnostics work via topic namespace filtering (`ros2 topic echo /blue_ocean/MiR/MiR-01/state`), not via node introspection.
- A crash in the sim host takes down all AGVs at once. Acceptable in sim; we restart and re-run the scenario.
- GIL or single-executor contention may bite at higher robot counts. Mitigation: sharded host processes (e.g. 4 hosts × 25 AGVs) with the same wire shape — same topic namespaces, same actors, just two-level grouping. Same scenario yaml drives either deployment.

## Considered options

- **Full VDA5050 client per AGV (one process or one node per AGV).** Rejected: 100 OS processes / DDS participants for no fidelity gain over an in-process actor publishing the same topics.
- **Sim host shortcuts the wire (writes Master's internal state directly, skips publish/subscribe).** Rejected: skipping the wire silently regresses VDA5050 conformance — exactly the property ADR-0001 was created to preserve.
- **One sim host, N in-process actors (chosen).** Wire-indistinguishable from per-AGV processes; trivially scales to the v1 6-AGV target and the aspirational 100-AGV target.
