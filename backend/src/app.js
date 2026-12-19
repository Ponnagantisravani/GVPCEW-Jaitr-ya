import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { router } from './routes/index.js';
import { env } from './config/env.js';
import {requestTiming} from './services/performanceMetrics.js';
import compression from 'compression';
import {healthHandler} from './routes/health.js';
export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.trustProxy);
  app.use(requestTiming);
  app.use(compression({level:4,threshold:1024,filter(req,res){
    if(/^(application\/(pdf|zip)|text\/event-stream)/i.test(String(res.getHeader('Content-Type')||'')))return false;
    return compression.filter(req,res);
  }}));
  app.use(helmet({ contentSecurityPolicy: env.production ? { directives: {
    defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
    fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'], imgSrc: ["'self'", 'data:', 'blob:'],
    connectSrc: ["'self'", ...env.allowedOrigins], frameSrc: ["'self'", 'blob:'], objectSrc: ["'none'"],
    upgradeInsecureRequests: []
  }} : false }));
  app.use(cors({ exposedHeaders:['X-Request-Id','X-DB-Query-Count','Server-Timing'],origin(origin, callback) {
    const normalizedOrigin = typeof origin === 'string' ? origin.trim().replace(/\/+$/, '') : '';
    callback(null, Boolean(normalizedOrigin) && env.allowedOrigins.includes(normalizedOrigin));
  } }));
  // Base64 PDF uploads expand by roughly one third; allow the 25 MB HOD PDFs.
  app.use(express.json({ limit: '36mb' }));
  // A classroom can share one public IP. Pending successful requests count
  // against the IP budget until they finish, so leave room for a class burst.
  app.use('/api/auth/login', rateLimit({ windowMs: 15*60*1000, limit: 300, standardHeaders: true, legacyHeaders: false, skipSuccessfulRequests: true,
    message: {message:'Too many sign-in attempts from this network. Please try again later.'} }));
  app.use('/api/auth/login', rateLimit({ windowMs: 15*60*1000, limit: 10, standardHeaders: true, legacyHeaders: false, skipSuccessfulRequests: true,
    keyGenerator: req => typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase().slice(0,254) : 'invalid-email',
    message: {message:'Too many unsuccessful sign-in attempts for this account. Please try again in 15 minutes.'} }));
  app.use('/api/auth/register', rateLimit({ windowMs: 60*60*1000, limit: 10, standardHeaders: true, legacyHeaders: false }));
  app.use('/api/enrollment', rateLimit({ windowMs: 15*60*1000, limit: 40, standardHeaders: true, legacyHeaders: false }));
  app.get('/health',healthHandler);
  app.use('/api', router);
  app.use('/api', (_req,res) => res.status(404).json({message:'API route not found.'}));
  const dist = fileURLToPath(new URL('../../frontend/dist/', import.meta.url));
  if (existsSync(dist)) {
    app.use(express.static(dist, { index: false, maxAge: 0,setHeaders(res,path){
      if(/[\\/]assets[\\/]/.test(path))res.setHeader('Cache-Control','public, max-age=31536000, immutable');
    } }));
    const pages = { '/':'index.html', '/login':'index.html', '/register':'index.html', '/enroll':'index.html',
      '/student':'student.html','/faculty':'faculty.html','/admin':'admin.html','/student-coordinator':'student-coordinator.html','/academic-coordinator':'academic-coordinator.html','/hod':'hod.html',
      '/student-dashboard':'student.html', '/faculty-dashboard':'faculty.html', '/admin-dashboard':'admin.html',
      '/student/coordinator':'student-coordinator.html', '/academic-coordinator/dashboard':'academic-coordinator.html' };
    app.get(Object.keys(pages), (req,res) => res.sendFile(dist + pages[req.path]));
  }
  app.use((err, _req, res, _next) => {
    if (res.headersSent) return _next(err);
    const code = err.code;
    const status = [400,403,404,409,413,422,429,503].includes(err.status) ? err.status : err.type === 'entity.parse.failed' || ['22P02','22007','22008','23514'].includes(code) ? 400 : code === '23505' ? 409 : code === '23503' ? 409 : 500;
    if (status === 500) console.error('Request failed:', code || err.name, err.message, err.stack);
    res.status(status).json({message: err.message || (status===403 || status===400 ? 'Check the entered fields.' : status === 413 ? 'File or request is too large.' : status === 409 ? 'This record conflicts with existing or related records.' : 'The server could not complete this request. Please try again.'), code, detail: err.detail, stack: err.stack});
  });
  return app;
}
