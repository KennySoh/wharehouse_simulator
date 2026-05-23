# Three.js is a viewer, not the simulation engine

A dedicated simulator host process (ROS 2 node) owns authoritative world state: kinematics, collision detection, sensor simulation, and action execution. Three.js runs in the browser as a thin viewer, subscribing to robot poses, door/lift states, and load positions via `rosbridge_suite` (or an equivalent websocket gateway) and rendering them. The simulator runs fully headless when no viewer is attached.

This split is driven by **soak-test scale**: 100 AMRs executing thousands of orders overnight cannot depend on a browser tab. It also matches the established ROS 2 mental model (Gazebo as engine, RViz as viewer), gives access to mature kinematic libraries (`nav2_msgs`, `ros2_control` differential/ackermann/omnidirectional models), and cleanly separates ground-truth pose (held by the host) from believed pose (published by each Client Mobile Robot Device as `state.agvPosition`) — which is what allows injection of localization noise later.

## Considered options

- **Three.js as engine.** Rejected: no headless mode for CI / regression / soak; thin JS physics ecosystem for non-game kinematics (mast lift, fork tines, differential drive).
- **Each Client Mobile Robot Device integrates its own pose; Three.js renders.** Rejected: would still need a "world supervisor" node for shared infrastructure (doors, lifts, dock occupancy, collision metrics), so the distribution buys little and complicates debugging.
- **Three.js as viewer, dedicated sim host node (chosen).** One source of ground truth, multiple viewers possible, headless-by-default.
