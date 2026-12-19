import cProfile, pstats, sys
sys.path.insert(0, ".")
sys.path.insert(0, "tests")
import stress_test, main

p, _ = stress_test.scenario(22)
p["timeLimitSeconds"] = 20
pr = cProfile.Profile()
pr.enable()
r = main.solve(main.SolveRequest(**p))
pr.disable()
print("status", r["status"], "stages", r.get("solverStages"))
pstats.Stats(pr).sort_stats("cumulative").print_stats(25)
