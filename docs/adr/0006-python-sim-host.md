# Sim host primary language: Python (rclpy)

The simulator host process and its in-process AGV actors (per ADR-0005) are written in Python, targeting `rclpy` on ROS 2. The same applies to the VDA5050Master Device Controller, RES, and the MQTT bridge — all primary-path Python.

The choice is driven by iteration tempo, not raw performance. Open-RMF's most useful packages (`rmf_*` building map parsing, dispenser/ingestor messaging, traffic editor outputs) have first-class Python bindings; rclpy is the path of least resistance for VDA5050 sample code and the broader Open-RMF ecosystem. Six AMRs (the v1 target) is well within Python's headroom; the 100-AMR aspiration may require offloading the actor loop to Rust later, behind the same ROS 2 topic interface.

## Consequences

- The actor loop should be written as a well-defined module so it can be rewritten in Rust later without touching Master / RES / bridge code.
- `MultiThreadedExecutor` is the default; expect GIL-related callback stalls if any single AGV does CPU-heavy work in a callback. Push CPU-heavy work (e.g. perception sim, collision broadphase) off the executor.
- Pyhon startup cost is real (~hundreds of ms per process); the in-process N-actor model from ADR-0005 keeps process spawns to 1 per host, not 1 per AGV — startup stays bounded.

## Considered options

- **Rust (`ros2-rust`).** Rejected for v1: smaller message-package coverage, no first-class Open-RMF bindings; gains are real but not yet load-bearing.
- **C++ (rclcpp).** Rejected for v1: iteration cost too high at the design-iteration tempo we're at. Reconsider for the rewrite-in-faster-language pass if Python's actor loop becomes the bottleneck.
- **Python (chosen).** Best iteration speed, best ecosystem fit. Plan a Rust escape hatch for the actor loop if/when 100-AMR perf demands it.