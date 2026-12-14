import {startSubjectAttendanceWorker} from './services/subjectAttendance.js';
import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { verifyDatabaseConnection } from "./config/db.js";

import {startAttendanceLifecycleWorker} from './services/mobileAttendanceLifecycle.js';
import {startPushWorker} from './services/mobilePushQueue.js';
import {startHodPreferenceWorker} from './routes/hod.js';
import {startTimetableRunWorker} from './services/timetableRunWorker.js';
const app = createApp();
const demoOnly=process.env.NODE_ENV==='development'&&process.env.LOCAL_ATTENDANCE_DEMO==='true'&&process.env.LOCAL_ATTENDANCE_DEMO_ONLY==='true';
let databaseReady=false;

async function initializeDatabase() {
  while (!databaseReady) {
    try {
      await verifyDatabaseConnection();
      databaseReady=true;
    } catch (error) {
      console.error('Database is not ready; backend is listening and will retry in 5 seconds.', error);
      await new Promise(resolve=>setTimeout(resolve,5000));
    }
  }
  startSubjectAttendanceWorker();
  if (!demoOnly) {startPushWorker();startAttendanceLifecycleWorker();}
  if (!demoOnly) void startHodPreferenceWorker();
  if (!demoOnly) startTimetableRunWorker();
  console.log('Backend database connection ready.');
}

// Bind before checking PostgreSQL so Render can detect the service port even
// when the database is temporarily unavailable during startup.
app.listen(env.port, demoOnly ? '127.0.0.1' : '0.0.0.0', () => {
  console.log(`Backend listening on port ${env.port}`);
  void initializeDatabase().catch(error=>{
    console.error('Failed to start backend workers.');
    console.error(error);
    process.exit(1);
  });
});
