import sys
sys.path.insert(0, 'solver')
from test_e2e import fixture, request
p=fixture(); base=[x for x in p['tasks'] if x['type']!='elective']
elec=[x for x in p['tasks'] if x['type']=='elective']
cases=[('4groups',base+[x for x in elec if x['key'].endswith('AI')]),('all',p['tasks']),('oneclass',base+elec[:2]),('twoopts',base+elec[:4])]
for name,tasks in cases:
 q={**p,'tasks':tasks};r=request('/solve',q);print(name,r['status'],r.get('explanation'),flush=True)
