# ROS 2 internal bus, VDA5050 MQTT bridge at the AGV edge

The simulator's internal communication — RES, Master Device Controller, Client Mobile Robot Devices, doors, lifts — runs over ROS 2 (DDS). Simulated AGVs additionally expose themselves on real VDA5050 v2.0 MQTT topics (`uagv/v2/<manufacturer>/<serial>/...`) via an optional bridge, so real fleet-management software and real AGV firmware can interoperate with the simulator on the standard wire format.

This matches the Open-RMF-style design already present in `openrmf/` and `vda5050/`, while keeping VDA5050 conformance honest at the boundary where external systems actually connect. Treating ROS 2 topics *as* VDA5050 would be a leaky abstraction — VDA5050 is fundamentally an MQTT JSON spec, and real Reeman/MiR/Galbots firmware speaks it on MQTT.

## Considered options

- **Pure ROS 2.** Rejected: no real AGV or FMS could connect; VDA5050 conformance becomes a fiction.
- **Pure MQTT.** Rejected: would scrap the existing Open-RMF / next-gen-RMF design and reinvent typed messages, discovery, and QoS poorly.
- **ROS 2 internal + MQTT bridge at AGV edge (chosen).** Mirrors how real AGV firmware is architected: internal bus + external standards-compliant exposure.
