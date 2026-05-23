"""Pure VDA5050 Order Validator.

(factsheet, order) → ("ACCEPTED" | "REJECTED", reason). No IO, no shared
state. Reusable in any Master implementation; unit-testable without asyncio
or the bus.
"""

from __future__ import annotations


def validate(factsheet: dict, order: dict) -> tuple[str, str]:
    # VDA5050 v2 Order carries manufacturer/serialNumber at top level. Accept
    # either that or the assign_order_request `header.{manufacturer,serial_number}`
    # shape so this function is reusable on both the inbound request and the
    # expanded Order.
    header = order.get("header", {})
    manufacturer = order.get("manufacturer") or header.get("manufacturer")
    serial = order.get("serialNumber") or header.get("serial_number")
    if manufacturer != factsheet["manufacturer"]:
        return "REJECTED", f"manufacturer {manufacturer!r} != factsheet {factsheet['manufacturer']!r}"
    if serial != factsheet["serial_number"]:
        return "REJECTED", f"serialNumber {serial!r} != factsheet {factsheet['serial_number']!r}"

    supported = set(factsheet.get("supported_actions", []))
    for node in order.get("nodes", []):
        for action in node.get("actions", []):
            atype = action.get("type")
            if atype not in supported:
                return "REJECTED", f"action.type {atype!r} not in factsheet.supported_actions"

    charging_type = factsheet.get("charging", {}).get("type")
    for node in order.get("nodes", []):
        for action in node.get("actions", []):
            if action.get("type") == "startCharging":
                want = action.get("charge_type", charging_type)
                if want != charging_type:
                    return "REJECTED", f"startCharging.charge_type {want!r} != factsheet.charging.type {charging_type!r}"

    return "ACCEPTED", "ok"
