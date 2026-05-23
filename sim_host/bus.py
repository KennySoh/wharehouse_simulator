"""In-process asyncio pub/sub.

Per ADR-0005, sim host actors live in one process and talk over a per-topic
namespace. This Bus exists so the Master ↔ AMR boundary is a real wire
(serialised dicts, no shared mutable state) without the operational cost of
a real ROS 2 graph. When that cost becomes worth paying, the call sites
swap to rclpy and the message shapes stay identical.
"""

from __future__ import annotations

import asyncio
from collections import defaultdict
from typing import AsyncIterator


class Subscription:
    def __init__(self, queue: asyncio.Queue, on_close) -> None:
        self._queue = queue
        self._on_close = on_close
        self._closed = False

    def __aiter__(self) -> AsyncIterator[dict]:
        return self

    async def __anext__(self) -> dict:
        if self._closed:
            raise StopAsyncIteration
        return await self._queue.get()

    def close(self) -> None:
        if not self._closed:
            self._closed = True
            self._on_close()


class Bus:
    def __init__(self) -> None:
        self._subs: dict[str, list[asyncio.Queue]] = defaultdict(list)
        self._retained: dict[str, dict] = {}

    def publish(self, topic: str, message: dict, retain: bool = False) -> None:
        if retain:
            self._retained[topic] = message
        for q in self._subs[topic]:
            q.put_nowait(message)

    def subscribe(self, topic: str) -> Subscription:
        queue: asyncio.Queue = asyncio.Queue()
        self._subs[topic].append(queue)
        if topic in self._retained:
            queue.put_nowait(self._retained[topic])
        def _close() -> None:
            if queue in self._subs[topic]:
                self._subs[topic].remove(queue)
        return Subscription(queue, _close)

    def latest(self, topic: str) -> dict | None:
        return self._retained.get(topic)
