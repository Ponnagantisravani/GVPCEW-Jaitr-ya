import { Router } from '../utils/router.js';
import { healthRouter } from "./health.js";
import { authRouter } from "./auth.js";
import { enrollmentRouter } from "./enrollment.js";
import { datasetRouter } from "./dataset.js";
import { studentRouter } from './student.js';
import { studentDirectoryRouter } from './studentDirectory.js';
import {coordinatorRouter} from './coordinator.js';
import { portalRouter } from './portal.js';
import { attendanceSessionRouter } from './attendanceSessions.js';
import { timetableRouter } from './timetable.js';
import { roomAllotmentRouter } from './roomAllotment.js';
import { labSetupRouter } from './labSetup.js';
import { facultyLeaveRequestsRouter } from './facultyLeaveRequests.js';
import { syllabusRouter } from './syllabus.js';

export const router = Router();
import { timetableActiveSemestersRouter } from './timetableActiveSemesters.js';
import { timetableRulesRouter } from './timetableRules.js';
import { assignmentSheetsRouter } from './assignmentSheets.js';
import {timetableRunsRouter} from './timetableRuns.js';

router.use("/health", healthRouter);
router.use("/auth", authRouter);
router.use("/enrollment", enrollmentRouter);
router.use("/dataset", datasetRouter);
router.use('/students', studentDirectoryRouter);
router.use('/students', studentRouter);
router.use('/coordinator',coordinatorRouter);
router.use('/', portalRouter);
router.use('/timetable', timetableActiveSemestersRouter);
router.use('/timetable', timetableRunsRouter);
router.use('/timetable', timetableRulesRouter);
router.use('/assignment-sheets',assignmentSheetsRouter);
router.use('/attendance-sessions', attendanceSessionRouter);
router.use('/timetables', timetableRouter);
router.use('/room-allotments', roomAllotmentRouter);
router.use('/timetable/room-settings', roomAllotmentRouter);
router.use('/lab-setup', labSetupRouter);
router.use('/timetable/lab-setup', labSetupRouter);
router.use('/faculty/leave-requests', facultyLeaveRequestsRouter);
router.use('/syllabi', syllabusRouter);

import { academicDocumentsRouter } from './academicDocuments.js';
router.use('/academic-documents',academicDocumentsRouter);

import { facultyRouter } from './faculty.js';
import { facultyDirectoryRouter } from './facultyDirectory.js';
import {attendanceUploadsRouter} from './attendanceUploads.js';
import { managementRouter } from './management.js';
import { notificationsRouter } from './notifications.js';
router.use('/faculty',facultyDirectoryRouter);
router.use('/faculty',facultyRouter);
router.use('/faculty/attendance-uploads',attendanceUploadsRouter);
router.use('/management',managementRouter);
router.use('/notifications',notificationsRouter);

import { faceAnalysisRouter } from './faceAnalysis.js';
router.use('/auth',faceAnalysisRouter);

import {bluetoothAttendanceRouter} from './bluetoothAttendance.js';
router.use('/bluetooth-attendance',bluetoothAttendanceRouter);
import {accessResponsibilitiesRouter} from './accessResponsibilities.js';
router.use('/admin/access-responsibilities',accessResponsibilitiesRouter);
import {facultyAssignmentsRouter} from './facultyAssignments.js';
router.use('/faculty-assignments',facultyAssignmentsRouter);

import {mobileAttendanceRouter} from './mobileAttendance.js';
import {mobileEnrollmentRouter,mobileDevicesRouter} from './mobileEnrollment.js';
router.use('/attendance',mobileAttendanceRouter);
router.use('/mobile/enrollment',mobileEnrollmentRouter);
router.use('/devices',mobileDevicesRouter);

import {localAttendanceDemoRouter} from './localAttendanceDemo.js';
router.use('/local-attendance-demo',localAttendanceDemoRouter);

import {subjectAttendanceRouter} from './subjectAttendance.js';
router.use('/attendance',subjectAttendanceRouter);
import {testAttendanceSessionsRouter} from './testAttendanceSessions.js';
router.use('/attendance/test-sessions',testAttendanceSessionsRouter);

import {hodRouter,syllabusStructuresRouter} from './hod.js';
router.use('/hod',hodRouter);
router.use('/syllabus-structures',syllabusStructuresRouter);
