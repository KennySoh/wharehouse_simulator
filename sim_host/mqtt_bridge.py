"""Optional MQTT bridge — per-AGV mirror onto the VDA5050 MQTT topic tree.

Gated by `perturbations.mqtt_bridge.enabled` in the scenario. When enabled,
for every onboarded AGV the bridge:

  - subscribes to internal `state/<serial>` / `connection/<serial>` /
    `factsheet/<serial>` / `visualization/<serial>` and republishes on
    `uagv/v2/<manufacturer>/<serial>/{state,connection,factsheet,visualization}`
  - subscribes to upstream `uagv/v2/<manufacturer>/<serial>/{order,instantActions}`
    and republishes on internal `order/<serial>` and `instantActions/<serial>`

Uses MQTT LWT so that if the bridge process dies, the broker emits
`connection: CONNECTION_BROKEN` on each AGV's connection topic. Per
ADR-0001 the bridge is the only place MQTT lives; the rest of the sim
stays on the internal bus.
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Optional

from .bus import Bus

logger = logging.getLogger(__name__)

INTERNAL_FANOUT_TOPICS = ("state", "connection", "factsheet", "visualization")
INGRESS_TOPICS = ("order", "instantActions")


def _vda_topic(manufacturer: str, serial: str, leaf: str) -> str:
    return f"uagv/v2/{manufacturer}/{serial}/{leaf}"


class MQTTBridge:
    def __init__(
        self,
        bus: Bus,
        fleet: dict,
        broker_url: str = "tcp://localhost:1883",
    ) -> None:
        self.bus = bus
        self.fleet = fleet
        self.broker_url = broker_url
        self.agvs = list(fleet["agvs"])
        self._client = None

    @staticmethod
    def _parse_broker(url: str) -> tuple[str, int]:
        if "://" in url:
            url = url.split("://", 1)[1]
        if ":" in url:
            host, port = url.rsplit(":", 1)
            return host, int(port)
        return url, 1883

    async def run(self) -> None:
        try:
            import aiomqtt
        except ImportError:
            logger.error("aiomqtt not installed; MQTT bridge disabled")
            return

        host, port = self._parse_broker(self.broker_url)
        will_topic = "master_connection/bridge"
        will_payload = json.dumps({"state": "CONNECTION_BROKEN"})

        try:
            async with aiomqtt.Client(
                hostname=host,
                port=port,
                will=aiomqtt.Will(topic=will_topic, payload=will_payload, qos=1, retain=True),
            ) as client:
                self._client = client
                logger.info("MQTT bridge connected to %s:%s", host, port)
                async with asyncio.TaskGroup() as tg:
                    for agv in self.agvs:
                        for leaf in INTERNAL_FANOUT_TOPICS:
                            tg.create_task(self._egress(client, agv, leaf))
                        tg.create_task(self._ingress(client, agv))
        except Exception as exc:  # broker unreachable, auth fail, etc — log loud, stay up
            logger.exception("MQTT bridge stopped: %s", exc)

    async def _egress(self, client, agv: dict, leaf: str) -> None:
        serial = agv["serial_number"]
        manufacturer = agv["manufacturer"]
        sub = self.bus.subscribe(f"{leaf}/{serial}")
        topic = _vda_topic(manufacturer, serial, leaf)
        try:
            async for msg in sub:
                await client.publish(topic, payload=json.dumps(msg), qos=1, retain=(leaf == "factsheet"))
        finally:
            sub.close()

    async def _ingress(self, client, agv: dict) -> None:
        serial = agv["serial_number"]
        manufacturer = agv["manufacturer"]
        order_topic = _vda_topic(manufacturer, serial, "order")
        instant_topic = _vda_topic(manufacturer, serial, "instantActions")

        await client.subscribe(order_topic)
        await client.subscribe(instant_topic)

        async for message in client.messages:
            try:
                payload = json.loads(message.payload)
            except (ValueError, TypeError):
                logger.warning("malformed MQTT payload on %s", message.topic)
                continue
            topic_str = str(message.topic)
            if topic_str == order_topic:
                self.bus.publish(f"order/{serial}", payload, retain=True)
            elif topic_str == instant_topic:
                self.bus.publish(f"instantActions/{serial}", payload)
