# Three.js viewer talks to ROS 2 via rosbridge_suite + roslibjs

The Three.js viewer connects to the ROS 2 sim host through `rosbridge_suite` on the server side and `roslibjs` on the browser side. Topic subscriptions, service calls, and TF frame transforms all flow through this JSON-over-WebSocket bridge. The viewer maintains its own TypeScript types matching the ROS messages it consumes — schema is by convention, not generated.

The choice prioritises ecosystem maturity over wire efficiency. roslibjs is the de-facto browser-side ROS library; rosbridge_suite has been the standard ROS↔web transport for over a decade. At v1's 6-AGV scope the JSON serialization cost is negligible (sub-1 MB/s at 10 Hz visualization rates). If we hit perf trouble at the 100-AGV aspiration, a custom JSON gateway can slot in behind the same roslibjs-style API in the viewer — viewer code doesn't change.

## Consequences

- Viewer-side message types must be hand-maintained as TypeScript interfaces (no generated bindings). Treat any divergence between viewer types and the actual ROS message as a viewer bug.
- JSON inflation is real: a `geometry_msgs/PoseStamped` (~28 bytes binary) becomes ~200 bytes as JSON. Budget bandwidth accordingly when adding new high-frequency topics.
- `rosbridge_server` runs as a separate ROS 2 node alongside the sim host — one more process in the deployment.

## Considered options

- **foxglove_bridge + Foxglove JS SDK.** Rejected for v1: faster wire and better schema story, but the JS SDK is more tightly coupled to Foxglove Studio than to arbitrary Three.js apps; less generic.
- **Custom JSON gateway.** Held in reserve as the fallback if rosbridge's perf becomes the limit at 100 AGVs.
- **rosbridge_suite + roslibjs (chosen).** Most mature browser-side ROS path; ample Three.js + roslibjs prior art; perf is sufficient for v1 and the migration story is clean.
