## 6. Topics for Communication
### 6.2.1 VDA5050Master DeviceController Topics

| Topic        | Published By      | Subscribed By           | Description                    |
| ------------ | ----------------- | ----------------------- | ------------------------------ |
| `master_connection` | VDA5050DeviceController | RES | ONLINE/ OFFLINE / CONNECTION_BROKEN |
| `assign_order_request` | RES | VDA5050DeviceController | order is only issued per agv ( fleet orders are controlled by RES are high level modules) - assignment_id is returned|
| `assignment_results` | VDA5050DeviceController | RES | QUEUED/ ACCEPTED/ REJECTED_PREFLIGHT/ REJECTED_POSTFLIGHT |
| `instant_action`    | RES | VDA5050DeviceController       | STOP / RESUME |
| `instant_action_results`    | RES | VDA5050DeviceController       | Succesful/Failed   |
| `fleet_roster` | VDA5050DeviceController | RES | show the list of onboarded agvs ... calls `onboard_agv_batch` & `offboard_agv_batch` |


#### 6.2.2 Vda5050ClientMobileRobot Device Topics

| Topic               | Published By            | Subscribed By           | Description                |
| ------------        | ----------------------- | ----------------------- | -------------------------- |
| `connection`        | VDA5050DeviceController       | RES | ONLINE , OFFLINE, CONNECTION_BROKEN |
| `state`             | VDA5050DeviceController       | RES | Current operational state  |
| `factsheet`         | VDA5050DeviceController       | RES | AGV Capabilitiy  |
| `device_status`     | VDA5050DeviceController       | RES | aggregation of connection, state, factsheet  |
| `order_status`             | VDA5050DeviceController | RES       | Request issued to device   |
| `instant_action_status`             | VDA5050DeviceController | RES       | Request issued to device   |
---