# Sample semester timetable input

`sample-hod-assignment-sheet.json` is the corresponding HOD sheet shape for a
four-section III CSE, semester 6 test batch. It includes five theory subjects,
two lab subjects with three assigned faculty each, and PE/OE electives across
all four sections. Its IDs are synthetic, so do not upload it to the live
college database as-is.

`sample-semester.json` is the normalized input for the solver's `POST /solve`
endpoint. It has 104 scheduled events. Each section has
exactly 36 weekly periods: 21 theory, 6 lab, 1 library, and 8 shared elective
periods. All four sections attend every PE and OE occurrence together.

The fixture includes strict first-period limits, a teacher barred from period
one, one-lab-per-teacher-per-day rules, a one-period free section/teacher cell
after a morning lab,
lab start and room-pool restrictions, library frequency, and a preferred
teacher gap rule. IDs are deliberately synthetic: this file is a solver test
input and cannot be published into the college database as a real timetable.

To run it when the OR-Tools Python package is permitted by Windows:

```powershell
python -m uvicorn solver.main:app --host 127.0.0.1 --port 8000
```

In another PowerShell window, from the repository root:

```powershell
$samplePayload = Get-Content solver/fixtures/sample-semester.json -Raw
$sampleResult = Invoke-RestMethod -Uri http://127.0.0.1:8000/solve -Method Post -ContentType 'application/json' -Body $samplePayload
$sampleResult | ConvertTo-Json -Depth 100 | Set-Content solver/fixtures/sample-result.json
$sampleResult.status
$sampleResult.solveTimeMs
$sampleResult.notPlaced.Count
```

Regenerate the checked-in fixture after changing its recipe with
`node solver/fixtures/build-sample-semester.mjs`.

The Academic Coordinator's Generate Timetable page also has **Run complex
sample (no save)**. It posts this input to the configured solver and runs the
independent checker; it never writes a draft or changes the HOD sheet.
