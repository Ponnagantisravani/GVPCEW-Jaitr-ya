import sys,time,collections,copy
sys.path.insert(0,sys.argv[1] if len(sys.argv)>1 else "..")
from main import solve, SolveRequest
from checker import check_schedule
def payload(lab_len=2,sections=3,periods=7,lunch=4):
    S=[chr(65+i) for i in range(sections)]
    T=[f'T{i}' for i in range(1,13)]
    tasks=[]
    subs=[('MATH',4,0),('DSP',4,1),('EM',3,2),('NET',3,3),('SIG',3,4)]
    for s_i,s in enumerate(S):
        for name,n,ti in subs:
            for i in range(n): tasks.append(dict(key=f'{name}-{s}-{i}',subjectName=name,subjectCode=name,type='theory',periodCount=1,classIds=[s],teacherIds=[T[(ti+s_i)%8]],secondPersonIds=[]))
        for lab,(tt,lr) in {'DSP Lab':(['T8','T9'],['L1','L2']),'EM Lab':(['T10','T11'],['L3'])}.items():
            tasks.append(dict(key=f'{lab}-{s}',subjectName=lab,subjectCode=lab,type='lab',periodCount=lab_len,classIds=[s],teacherIds=[tt[0]] if s_i%2==0 else [tt[1]],secondPersonIds=[],secondPersonOptions=['T12'],roomGroups=[[r] for r in lr],roomIds=lr,requiresAssistant=True))
        tasks.append(dict(key=f'LIB-{s}',subjectName='Library',subjectCode='LIB',type='library',periodCount=1,classIds=[s],teacherIds=[],secondPersonIds=[]))
    per_sec=sum(t['periodCount'] for t in tasks if t['classIds']==['A'])
    need=6*periods
    fill=need-per_sec
    for s in S:
        for i in range(fill): tasks.append(dict(key=f'SPORT-{s}-{i}',subjectName='Sports',subjectCode='SPT',type='library',periodCount=1,classIds=[s],teacherIds=[],secondPersonIds=[]))
    return dict(years=[dict(year=2,periodsPerDay=periods,lunchAfter=lunch,days=[1,2,3,4,5,6])],
      classes=[dict(id=s,name=f'II ECE {s}',year=2,days=[1,2,3,4,5,6],periodsPerDay=periods,lunchAfter=lunch) for s in S],
      tasks=tasks,teachers=[dict(id=t,name=t,maxPerWeek=30,maxPerDay=7,firstPeriodLimit=7) for t in T],
      rooms=[dict(id=f'C{i}',type='classroom',year=2,active=True) for i in range(1,5)]+[dict(id=x,type='lab',year=2,active=True) for x in ['L1','L2','L3']],
      timeLimitSeconds=15,diagnose=False)
for lab_len,periods,lunch in [(3,6,3),(2,7,4),(4,8,4)]:
    p=payload(lab_len,3,periods,lunch)
    try:
        t=time.time(); r=solve(SolveRequest(**p)); el=time.time()-t
        line=f"lab={lab_len}p, {periods} periods/day, lunch after P{lunch}: {r['status']} events={len(r.get('events',[]))} {el:.1f}s"
        if r['status']=='feasible':
            c=check_schedule(p,r['events']); line+=f" | checker hard={len(c['hardViolations'])} {dict(collections.Counter(h['code'] for h in c['hardViolations']))}"
        else: line+=' | '+str(r.get('explanation'))[:150]
    except Exception as e:
        line=f"lab={lab_len}p, {periods} periods/day, lunch after P{lunch}: ERROR {type(e).__name__}: {getattr(e,'detail',e)}"
    print(line)
