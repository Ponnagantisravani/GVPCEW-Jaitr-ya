"""Print real local timings for the Step 5 pre-check and diagnosis fixture."""
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from precheck import precheck
from test_diagnosis import impossible_first_hour_fixture
from main import solve


def timed(label, fn):
    started = time.perf_counter()
    result = fn()
    elapsed = (time.perf_counter() - started) * 1000
    print(f"{label}: {elapsed:.2f} ms")
    return result


if __name__ == "__main__":
    payload = impossible_first_hour_fixture()
    timed("Pre-check", lambda: precheck(payload.model_dump()))
    diagnosis = timed("INFEASIBLE diagnosis plus verified suggestion", lambda: solve(payload))
    print(f"Status: {diagnosis['status']}; suggestions: {len(diagnosis.get('suggestions', []))}")
    best = timed("Best effort", lambda: solve(impossible_first_hour_fixture(best_effort=True)))
    print(f"Status: {best['status']}; events: {len(best.get('events', []))}; broken rules: {len(best.get('brokenRules', []))}")
