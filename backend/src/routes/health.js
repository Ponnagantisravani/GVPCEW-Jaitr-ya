import { Router } from '../utils/router.js';
import { pool } from '../config/db.js';

export const healthRouter = Router();

export async function healthHandler(req,res){
  res.set('Cache-Control','no-store');
  if(req.query.db!=='1'&&req.baseUrl!=='/api/health')return res.json({status:'ok',database:'not-checked',service:'gvpcew-attendance-backend'});
  try {
    await pool.query('SELECT 1');
    res.json({ status: "ok", database: "ok", service: "gvpcew-attendance-backend" });
  } catch {
    res.status(503).json({ status: "error", database: "unavailable", service: "gvpcew-attendance-backend" });
  }
}
healthRouter.get('/',healthHandler);
