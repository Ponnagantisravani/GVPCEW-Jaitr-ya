import os, sys, random, time, json, collections, traceback
sys.path.insert(0, sys.argv[1] if len(sys.argv) > 1 else '..')
from main import solve, SolveRequest
from checker import check_schedule

def scenario(seed):
    R = random.Random(seed)
    nd = R.choice([5, 6]); days = list(range(1, nd + 1))
    ppd = R.choice([5, 6, 6, 7, 8]); lunch = R.choice([x for x in (2, 3, 3, 4) if x < ppd])
    n_years = R.choice([1, 1, 2, 3, 4]); depts = R.choice([1, 1, 2])
    years_cfg = []; classes = []; tasks = []; teachers = {}; rooms = []
    tid = [0]
    def teacher(prefix):
        tid[0] += 1; t = f'{prefix}{tid[0]}'
        teachers[t] = dict(id=t, name=t, maxPerWeek=26, maxPerDay=6, firstPeriodLimit=R.choice([1, 2, 7]))
        return t
    shared = [teacher('SH') for _ in range(R.choice([0, 2, 3]))]   # shared across departments/years
    seg_min = min(lunch, ppd - lunch)
    slots = nd * ppd
    for y in range(1, n_years + 1):
        years_cfg.append(dict(year=y, periodsPerDay=ppd, lunchAfter=lunch, days=days))
        for d in range(depts):
            dname = ['CSE', 'ECE', 'MEC'][d]
            nsec = R.choice([1, 2, 3, 4]); secs = []
            for s in range(nsec):
                cid = f'{dname}{y}{chr(65+s)}'; secs.append(cid)
                classes.append(dict(id=cid, name=cid, year=y, days=days, periodsPerDay=ppd, lunchAfter=lunch))
            pool = [teacher(f'{dname}{y}_') for _ in range(max(4, nsec * 3))]
            # labs (block length must fit the shortest segment)
            n_labs = R.choice([0, 1, 2, 3]); lab_len = R.choice([l for l in (2, 3, 4) if l <= seg_min] or [2])
            lab_names = [f'{dname}{y}LAB{i}' for i in range(n_labs)]
            lab_rooms = [[f'{dname}{y}L{i}a', f'{dname}{y}L{i}b'] for i in range(n_labs)]
            for lr in lab_rooms:
                for r in lr: rooms.append(dict(id=r, type='lab', year=y, active=True))
            for _ in range(nsec + R.choice([2, 3])): rooms.append(dict(id=f'{dname}{y}C{len(rooms)}', type='classroom', year=y, active=True))
            n_cont = R.choice([0, 1]); cont_len = R.choice([l for l in (2, 3) if l <= seg_min] or [2])
            n_el = R.choice([0, 0, 1, 2]); el_per = R.choice([2, 3, 4])
            per_sec_used = n_labs * lab_len + n_cont * cont_len + n_el * el_per
            budget = slots - per_sec_used - 1
            n_th = R.choice([3, 4, 5, 6]); th = []
            for i in range(n_th): th.append(R.choice([2, 3, 4, 5]))
            while sum(th) > budget and th:
                th[th.index(max(th))] -= 1; th = [x for x in th if x > 0]
            for sec_i, cid in enumerate(secs):
                for si, n in enumerate(th):
                    t = pool[(si + sec_i) % len(pool)] if R.random() > .2 or not shared else R.choice(shared)
                    for k in range(n): tasks.append(dict(key=f'{cid}-T{si}-{k}', subjectName=f'TH{si}', subjectCode=f'TH{si}', type='theory', periodCount=1, classIds=[cid], teacherIds=[t], secondPersonIds=[]))
                for li, ln in enumerate(lab_names):
                    main_t = pool[(li + sec_i + 1) % len(pool)]; asst = pool[(li + sec_i + 2) % len(pool)]
                    tasks.append(dict(key=f'{cid}-{ln}', subjectName=ln, subjectCode=ln, type='lab', periodCount=lab_len, classIds=[cid], teacherIds=[main_t, asst], secondPersonIds=[], roomGroups=[[r] for r in lab_rooms[li]], roomIds=lab_rooms[li], requiresAssistant=True))
                for ci in range(n_cont):
                    tasks.append(dict(key=f'{cid}-CONT{ci}', subjectName='Continuous', subjectCode='CONT', type='continuous', periodCount=cont_len, classIds=[cid], teacherIds=[pool[-1 - ci]], secondPersonIds=[]))
                used = sum(th) + n_labs * lab_len + n_cont * cont_len + n_el * el_per
                for k in range(slots - used): tasks.append(dict(key=f'{cid}-LIB{k}', subjectName='Library', subjectCode='LIB', type='library', periodCount=1, classIds=[cid], teacherIds=[], secondPersonIds=[]))
            for e in range(n_el):
                opts = [[pool[(e * 2 + o) % len(pool)]] for o in range(2)]
                for i in range(el_per):
                    for o in range(2):
                        tasks.append(dict(key=f'{dname}{y}-EL{e}-{o}-{i}', subjectName=f'EL{e}opt{o}', subjectCode=f'EL{e}{o}', type='elective', periodCount=1, classIds=list(secs), teacherIds=opts[o], secondPersonIds=[], electiveBlockId=f'{dname}{y}EL{e}', electiveCourseCode=f'EL{e}{o}', alignmentKey=f'{dname}{y}-EL{e}-{i}'))
    for t in tasks:
        for x in t['teacherIds'] + t['secondPersonIds']:
            if x not in teachers: teachers[x] = dict(id=x, name=x, maxPerWeek=26, maxPerDay=6)
    p = dict(years=years_cfg, classes=classes, tasks=tasks, teachers=list(teachers.values()), rooms=rooms, timeLimitSeconds=int(os.environ.get("STRESS_TIME", "6")), diagnose=False)
    if R.random() < .3: p['roomCountRule'] = 'all_assigned_rooms'
    if R.random() < .3 and shared:
        p['blockedSlots'] = [dict(teacherId=shared[0], day=R.choice(days), period=R.randint(1, ppd)) for _ in range(3)]
    meta = dict(seed=seed, days=nd, ppd=ppd, lunch=lunch, years=n_years, depts=depts, sections=len(classes), tasks=len(tasks))
    return p, meta

def run(seed):
    p, meta = scenario(seed)
    t = time.time()
    try:
        r = solve(SolveRequest(**p)); el = time.time() - t
    except Exception as e:
        return dict(meta, outcome='CRASH', detail=f'{type(e).__name__}: {getattr(e, "detail", e)}'[:200], sec=round(time.time() - t, 1))
    if r['status'] == 'feasible':
        c = check_schedule(p, r['events'])
        hv = c['hardViolations']
        if hv: return dict(meta, outcome='MISMATCH', detail=dict(collections.Counter(h['code'] for h in hv)), example=hv[0]['message'][:160], sec=round(el, 1))
        return dict(meta, outcome='OK', sec=round(el, 1), notPlaced=len(r.get('notPlaced', [])))
    return dict(meta, outcome=r['status'].upper(), detail=str(r.get('explanation'))[:160], sec=round(el, 1))

if __name__ == '__main__':
    from multiprocessing import Pool
    a, b = int(sys.argv[2]), int(sys.argv[3])
    with Pool(int(os.environ.get("STRESS_WORKERS", "1"))) as pool:
        res = pool.map(run, range(a, b))
    json.dump(res, open(sys.argv[4], 'w'), indent=1)
    print(collections.Counter(r['outcome'] for r in res))
