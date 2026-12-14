"""Pure rule-suggestion decisions; the caller persists the returned audit row."""
from __future__ import annotations
from copy import deepcopy
from typing import Any


def decide_suggestion(payload: dict[str, Any], suggestion: dict[str, Any], *, accept: bool,
                       run_id: str | None = None, actor_id: str | None = None) -> dict[str, Any]:
    updated = deepcopy(payload)
    if not accept:
        return {"payload": updated, "changed": False, "audit": None}
    kind = suggestion.get("kind")
    rule_id = str(suggestion.get("ruleId", ""))
    if kind != "raise_limit":
        raise ValueError(f"Unsupported suggestion kind: {kind}")
    teacher_id = str(suggestion.get("teacherId", ""))
    matches = [row for row in updated.get("teachers", []) if str(row.get("id")) == teacher_id]
    if len(matches) != 1:
        raise ValueError("The suggestion must identify exactly one teacher rule.")
    teacher = matches[0]
    current = int(teacher.get("firstPeriodLimit", 0))
    if current != int(suggestion.get("from", -1)) or int(suggestion.get("to", 0)) != current + 1:
        raise ValueError("The suggestion is stale or changes more than one first-hour rule.")
    teacher["firstPeriodLimit"] = current + 1
    if teacher.get("firstHourRule"):
        teacher["firstHourRule"]["limit"] = current + 1
    audit = {"runId": run_id, "suggestionId": str(suggestion.get("id") or rule_id), "ruleId": rule_id,
             "action": "accept_suggestion", "actorId": actor_id,
             "oldValue": {"firstPeriodLimit": current}, "newValue": {"firstPeriodLimit": current + 1}}
    return {"payload": updated, "changed": True, "audit": audit}
