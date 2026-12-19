import json
S=['A','B','C','D']
THEORY={'CNS':({'A':'KL','B':'BVL','C':'SS','D':'BD'},5),'OOSE':({'A':'DB','B':'AA','C':'AA','D':'DS'},5),'ML':({'A':'MS','B':'GA','C':'YG','D':'YS'},3),'IPR':({s:'CHN' for s in S},2)}
ELECT={'OE2':{'A':['BKHP','PSJ'],'B':['DK','PSJ'],'C':['YAVL','PSJ'],'D':['YAVL','PSJ']},'PE2':{'A':['KVSM','YS'],'B':['KVSM','YS'],'C':['DI','PSS'],'D':['DI','PSS']}}
LABS={'CNS Lab':({'A':['KL','SS','YAVL'],'B':['BVL','BKHP','BLVVK'],'C':['SS','KL','VSS'],'D':['YG','VSS','BD']},[['CSLAB1'],['CSLAB2']]),
 'OOSE Lab':({'A':['MA','DB','BS'],'B':['AA','MA','RA'],'C':['AA','DS','KL'],'D':['DS','RA','KS']},[['CSLAB3'],['CSI']]),
 'ML Lab':({'A':['DB','GA'],'B':['GA','YG','DB'],'C':['YG','KSir','YS'],'D':['YS','GA','BKHP']},[['CSLAB3'],['CSI']])}
def build(rule=None,first_limit=None,rooms_n=4):
    tids=set()
    tasks=[]
    for sub,(mp,n) in THEORY.items():
        for s in S:
            for i in range(n):
                tasks.append(dict(key=f'{sub}-{s}-{i}',subjectName=sub,subjectCode=sub,type='theory',periodCount=1,classIds=[s],teacherIds=[mp[s]],secondPersonIds=[]))
    for e,mp in ELECT.items():
        for i in range(4):
            for o in range(2):
                ts=sorted({mp[s][o] for s in S})
                tasks.append(dict(key=f'{e}-{o}-{i}',subjectName=f'{e} option {o+1}',subjectCode=f'{e}{o}',type='elective',periodCount=1,classIds=list(S),teacherIds=ts,secondPersonIds=[],electiveBlockId=e,electiveCourseCode=f'{e}{o}',alignmentKey=f'{e}-{i}'))
    for lab,(mp,groups) in LABS.items():
        for s in S:
            tasks.append(dict(key=f'{lab}-{s}',subjectName=lab,subjectCode=lab,type='lab',periodCount=3,classIds=[s],teacherIds=mp[s],secondPersonIds=[],roomGroups=groups,roomIds=[g[0] for g in groups],requiresAssistant=True))
    for s in S:
        tasks.append(dict(key=f'LIB-{s}',subjectName='Library',subjectCode='LIB',type='library',periodCount=1,classIds=[s],teacherIds=[],secondPersonIds=[]))
        tasks.append(dict(key=f'SS-{s}',subjectName='Soft Skills',subjectCode='SS',type='continuous',periodCount=3,classIds=[s],teacherIds=['BRD'],secondPersonIds=[]))
    for t in tasks:
        tids.update(t['teacherIds'])
    teachers=[]
    for t in sorted(tids):
        d=dict(id=t,name=t,maxPerWeek=30,maxPerDay=7)
        if first_limit is not None: d['firstPeriodLimit']=first_limit
        teachers.append(d)
    years=[dict(year=3,periodsPerDay=6,lunchAfter=3,days=[1,2,3,4,5,6])]
    classes=[dict(id=s,name=f'III CSE {s}',year=3,days=[1,2,3,4,5,6],periodsPerDay=6,lunchAfter=3) for s in S]
    rooms=[dict(id=f'R{i}',type='classroom',year=3,active=True,capacity=70) for i in range(1,rooms_n+1)]
    rooms+=[dict(id=x,type='lab',year=3,active=True) for x in ['CSLAB1','CSLAB2','CSLAB3','CSI']]
    p=dict(years=years,classes=classes,tasks=tasks,teachers=teachers,rooms=rooms,timeLimitSeconds=40,diagnose=False)
    if rule: p['roomCountRule']=rule
    return p
