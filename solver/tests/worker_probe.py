import os, sys, time
sys.path.insert(0, ".")
sys.path.insert(0, "tests")
import stress_test, main

for workers in (1, 4):
    os.cpu_count = lambda w=workers: w   # main.py uses min(4, cpu_count) search workers
    for seed in (22, 26):
        p, _ = stress_test.scenario(seed)
        p["timeLimitSeconds"] = 20
        t = time.time()
        r = main.solve(main.SolveRequest(**p))
        print(f"workers={workers} seed={seed} status={r['status']} time={time.time()-t:.1f}s")
