import { Router } from '../utils/router.js';
import { pool } from '../config/db.js';

export const healthRouter = Router();

healthRouter.get("/", async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: "ok", database: "ok", service: "gvpcew-attendance-backend" });
  } catch {
    res.status(503).json({ status: "error", database: "unavailable", service: "gvpcew-attendance-backend" });
  }
});
