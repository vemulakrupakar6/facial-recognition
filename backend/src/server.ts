import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import pg from 'pg';
import argon2 from 'argon2';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import crypto from 'node:crypto';
import { getDatabaseConfig } from './database-config.js';

const required = [
  "AI_TOKEN",
  "JWT_SECRET",
  "BIOMETRIC_KEY_BASE64"
] as const;
for (const key of required) if (!process.env[key]) throw new Error(`Missing environment variable: ${key}`);
const cryptoKey = Buffer.from(process.env.BIOMETRIC_KEY_BASE64!, 'base64');
if (cryptoKey.length !== 32) throw new Error('BIOMETRIC_KEY_BASE64 must decode to exactly 32 bytes');
const db = new pg.Pool(getDatabaseConfig());
const app = express();
app.disable('x-powered-by');
app.use(helmet());
app.use(cors({origin:process.env.WEB_ORIGIN || 'http://localhost:5173',credentials:true}));
app.use(express.json({limit:'64kb'}));
app.use(cookieParser());
app.use('/api', rateLimit({windowMs:60_000,limit:100,standardHeaders:'draft-8',legacyHeaders:false}));
const sensitiveLimit = rateLimit({windowMs:15*60_000,limit:15,standardHeaders:'draft-8',legacyHeaders:false});
const upload = multer({storage:multer.memoryStorage(),limits:{fileSize:2_000_000,files:3},fileFilter:(_req,file,cb)=>cb(null,['image/jpeg','image/png','image/webp'].includes(file.mimetype))});
const sha=(s:string)=>crypto.createHash('sha256').update(s).digest('hex');
const randomToken=()=>crypto.randomBytes(32).toString('base64url');
const encrypted=(values:number[])=>{
  const iv=crypto.randomBytes(12); const cipher=crypto.createCipheriv('aes-256-gcm',cryptoKey,iv);
  const ciphertext=Buffer.concat([cipher.update(JSON.stringify(values),'utf8'),cipher.final()]);
  return [iv,cipher.getAuthTag(),ciphertext].map(b=>b.toString('base64')).join('.');
};
const decrypted=(s:string):number[]=>{
  const [iv,tag,ciphertext]=s.split('.').map(x=>Buffer.from(x,'base64'));
  const decipher=crypto.createDecipheriv('aes-256-gcm',cryptoKey,iv);
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(ciphertext),decipher.final()]).toString('utf8')) as number[];
};
const asyncWrap=(fn:(req:Request,res:Response)=>Promise<unknown>)=>(req:Request,res:Response,next:NextFunction)=>{Promise.resolve(fn(req,res)).catch(next);};
const bad=(res:Response,code:number,error:string)=>res.status(code).json({error});
const shortUser=(u:any)=>({employeeCode:u.employee_code,fullName:u.full_name,email:u.email,status:u.status});
const aiUrl=process.env.AI_URL || 'http://127.0.0.1:8000';
class AiServiceError extends Error {
  constructor(readonly status: number, readonly detail: unknown) {
    super(typeof detail === 'string' ? detail : 'AI_SERVICE_ERROR');
  }
}

async function callAi(path:string,form:FormData|object){
  const multipart=form instanceof FormData;
  const resp=await fetch(`${aiUrl}${path}`,{method:'POST',headers:{'x-internal-token':process.env.AI_TOKEN!,...(multipart?{}:{'content-type':'application/json'})},body:multipart?form:JSON.stringify(form),signal:AbortSignal.timeout(30000)});
  const body=await resp.json().catch(()=>({error:'AI_ERROR'})) as any;
  if(!resp.ok) throw new AiServiceError(resp.status,body?.error || body?.detail);
  return body;
}

const enrollmentAiError = z.object({ code: z.string(), photo: z.number().int().min(1).max(3).optional() });
const enrollmentAiMessages = new Map([
  ['THREE_IMAGES_REQUIRED', 'Capture all three photos before saving.'],
  ['INVALID_IMAGE_SIZE', 'Retake the capture. Each image must be less than 2 MB.'],
  ['INVALID_IMAGE', 'This capture could not be read. Retake it and try again.'],
  ['INVALID_IMAGE_DIMENSIONS', 'Retake the capture using a frame at least 160 pixels wide and tall and no more than 8 megapixels.'],
  ['EXACTLY_ONE_FACE_REQUIRED', 'Keep only your face in frame. Make sure your whole face is visible.'],
  ['FACE_DETECTION_UNCERTAIN', 'Use even front lighting, hold still, and turn only slightly.'],
  ['ENROLLMENT_SAMPLES_INCONSISTENT', 'Retake all three captures of the same person with similar lighting and only slight turns.'],
]);

function imageForm(files:Express.Multer.File[]){
  const form=new FormData();
  files.forEach((f,i)=>form.append('images',new Blob([new Uint8Array(f.buffer)],{type:f.mimetype}),`frame${i}.jpg`));
  return form;
}
async function enrollment(req:Request,res:Response){
  const code=String(req.params.code ?? '');
  const token=String(req.header('x-enrollment-token') || '');
  const {rows}=await db.query('SELECT * FROM employees WHERE employee_code=$1',[code]);
  const u=rows[0];
  if(!u||u.status!=='PENDING'||!token||sha(token)!==u.enrollment_token_hash||new Date(u.enrollment_expires_at)<new Date()){
    bad(res,403,'INVALID_ENROLLMENT_SESSION'); return null;
  }
  return u;
}
const registerSchema=z.object({fullName:z.string().trim().min(2).max(100),mobile:z.string().regex(/^\+?[0-9]{10,15}$/),email:z.email().transform(v=>v.toLowerCase()),consentAccepted:z.literal(true)});
app.get('/api/v1/health',asyncWrap(async (_req,res)=>{await db.query('SELECT 1');res.json({status:'ok'})}));
app.post('/api/v1/enrollment/start',sensitiveLimit,asyncWrap(async(req,res)=>{
  const parsed=registerSchema.safeParse(req.body);
  if(!parsed.success) return bad(res,400,'INVALID_REGISTRATION_DATA');
  const {fullName,mobile,email}=parsed.data;
  const token=randomToken();
  const client=await db.connect();
  try{
    await client.query('BEGIN');
    // Only used for a non-commercial, consenting demo; self-reported details are not proof of employment.
    const counter=await client.query("SELECT nextval('employee_code_seq') AS n");
    const employeeCode=`EMP${String(counter.rows[0].n).padStart(4,'0')}`;
    const {rows}=await client.query(`INSERT INTO employees(employee_code,full_name,mobile,email,consent_at,enrollment_token_hash,enrollment_expires_at)
      VALUES($1,$2,$3,$4,now(),$5,now()+interval '30 minutes') RETURNING employee_code`,
      [employeeCode,fullName,mobile,email,sha(token)]);
    await client.query('COMMIT');
    res.status(201).json({employeeCode:rows[0].employee_code,enrollmentToken:token,nextStep:'FACE_ENROLLMENT'});
  }catch(e:any){await client.query('ROLLBACK');if(e.code==='23505')return bad(res,409,'EMAIL_OR_MOBILE_ALREADY_REGISTERED');throw e;}finally{client.release();}
}));
app.post('/api/v1/enrollment/:code/face',sensitiveLimit,upload.array('images',3),asyncWrap(async(req,res)=>{
  const u=await enrollment(req,res);if(!u)return;
  const files=req.files as Express.Multer.File[]|undefined;
  if(!files || files.length!==3)return bad(res,400,'THREE_IMAGES_REQUIRED');
  let data;
  try {
    data = await callAi('/internal/enroll', imageForm(files));
  } catch (error) {
    if (!(error instanceof AiServiceError) || (error.status !== 400 && error.status !== 422)) throw error;
    const detail = typeof error.detail === 'string' ? { code: error.detail } : error.detail;
    const parsed = enrollmentAiError.safeParse(detail);
    const code = parsed.success ? parsed.data.code : '';
    const guidance = enrollmentAiMessages.get(code);
    const reason = guidance ? code : 'INVALID_ENROLLMENT_UPLOAD';
    const photo = parsed.success && guidance ? parsed.data.photo : undefined;
    console.warn('Face enrollment rejected by FastAPI', { status: error.status, reason, photo });
    const message = guidance ?? 'The AI service could not read the upload. Retake all three captures and try again.';
    return res.status(error.status).json({ error: reason, message: photo ? `Photo ${photo}: ${message}` : message, photo });
  }
  const vectors=data.embeddings as number[][];
  if(!Array.isArray(vectors)||vectors.length!==3||vectors.some(v=>v.length!==512))return bad(res,502,'INVALID_AI_EMBEDDINGS');
  const client=await db.connect();
  try{
    await client.query('BEGIN');
    await client.query('DELETE FROM face_templates WHERE employee_id=$1',[u.id]);
    for(const v of vectors)await client.query('INSERT INTO face_templates(employee_id,model_name,encrypted_embedding) VALUES($1,$2,$3)',[u.id,'buffalo_l',encrypted(v)]);
    await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
  res.json({status:'FACE_CAPTURED',acceptedSamples:3,nextStep:'SET_PIN'});
}));
app.post('/api/v1/enrollment/:code/complete',sensitiveLimit,asyncWrap(async(req,res)=>{
  const u=await enrollment(req,res);if(!u)return;
  const parse=z.object({pin:z.string().min(6).max(32).regex(/^\d+$/)}).safeParse(req.body);
  if(!parse.success)return bad(res,400,'PIN_MUST_BE_6_TO_32_DIGITS');
  const {rows}=await db.query('SELECT count(*)::int AS count FROM face_templates WHERE employee_id=$1',[u.id]);
  if(rows[0].count<3)return bad(res,409,'FACE_ENROLLMENT_NOT_COMPLETE');
  const pinHash=await argon2.hash(parse.data.pin,{type:argon2.argon2id});
  await db.query("UPDATE employees SET pin_hash=$1,status='ACTIVE',enrollment_token_hash=NULL,enrollment_expires_at=NULL WHERE id=$2 AND status='PENDING'",[pinHash,u.id]);
  res.json({status:'ENROLLED',nextStep:'LOGIN'});
}));
app.post('/api/v1/auth/face/start',sensitiveLimit,asyncWrap(async(_req,res)=>{
  const token=randomToken();
  const {rows}=await db.query("INSERT INTO login_challenges(token_hash,expires_at) VALUES($1,now()+interval '3 minutes') RETURNING id",[sha(token)]);
  res.json({challengeId:rows[0].id,challengeToken:token});
}));
async function challenge(req:Request,res:Response){
  const {challengeId,challengeToken}=req.body;
  if(typeof challengeId!=='string'||typeof challengeToken!=='string')return bad(res,400,'INVALID_CHALLENGE');
  const {rows}=await db.query('SELECT * FROM login_challenges WHERE id=$1',[challengeId]);
  const c=rows[0];
  if(!c||c.used||new Date(c.expires_at)<new Date()||c.attempts>=5||sha(challengeToken)!==c.token_hash){bad(res,403,'CHALLENGE_EXPIRED_OR_INVALID');return null;}
  return c;
}
async function gallery(){
  const {rows}=await db.query(`SELECT t.employee_id,t.encrypted_embedding FROM face_templates t JOIN employees e ON e.id=t.employee_id WHERE e.status='ACTIVE' ORDER BY t.employee_id`);
  return rows.map(r=>({employeeId:r.employee_id,embedding:decrypted(r.encrypted_embedding)}));
}
app.post('/api/v1/auth/face/identify',sensitiveLimit,upload.single('image'),asyncWrap(async(req,res)=>{
  const c=await challenge(req,res);if(!c)return;
  if(!req.file)return bad(res,400,'IMAGE_REQUIRED');
  const g=await gallery();if(!g.length)return bad(res,404,'NO_ENROLLED_EMPLOYEES');
  const form=imageForm([req.file]);form.append('gallery',JSON.stringify(g));
  const match=await callAi('/internal/identify',form);
  const threshold=Number(process.env.FACE_1N_THRESHOLD||0.45);
  // Research-only provisional threshold: NOT calibrated; PIN is still required.
  if(!match.employeeId||match.score<threshold||match.margin<0.03)return bad(res,401,'FACE_NOT_RECOGNIZED');
  await db.query('UPDATE login_challenges SET employee_id=$1 WHERE id=$2',[match.employeeId,c.id]);
  res.json({status:'CANDIDATE_FOUND',challengeId:c.id,requiresPin:true});
}));
app.post('/api/v1/auth/face/verify-id',sensitiveLimit,upload.single('image'),asyncWrap(async(req,res)=>{
  const c=await challenge(req,res);if(!c)return;
  if(!req.file)return bad(res,400,'IMAGE_REQUIRED');
  const employeeCode=String(req.body.employeeCode||'');
  const {rows}=await db.query("SELECT id FROM employees WHERE employee_code=$1 AND status='ACTIVE'",[employeeCode]);
  if(!rows.length)return bad(res,401,'FACE_NOT_RECOGNIZED');
  const {rows:templates}=await db.query('SELECT encrypted_embedding FROM face_templates WHERE employee_id=$1',[rows[0].id]);
  const form=imageForm([req.file]);form.append('gallery',JSON.stringify(templates.map(t=>({employeeId:rows[0].id,embedding:decrypted(t.encrypted_embedding)}))));
  const match=await callAi('/internal/identify',form);
  if(match.employeeId!==rows[0].id||match.score<Number(process.env.FACE_1TO1_THRESHOLD||0.45))return bad(res,401,'FACE_NOT_RECOGNIZED');
  await db.query('UPDATE login_challenges SET employee_id=$1 WHERE id=$2',[rows[0].id,c.id]);
  res.json({status:'CANDIDATE_FOUND',challengeId:c.id,requiresPin:true});
}));
app.post('/api/v1/auth/face/confirm',sensitiveLimit,asyncWrap(async(req,res)=>{
  const c=await challenge(req,res);if(!c)return;
  if(!c.employee_id)return bad(res,409,'FACE_SCAN_REQUIRED');
  const pin=String(req.body.pin||'');
  const {rows}=await db.query("SELECT * FROM employees WHERE id=$1 AND status='ACTIVE'",[c.employee_id]);
  const u=rows[0];
  if(!u||!u.pin_hash)return bad(res,401,'AUTH_FAILED');
  if(!await argon2.verify(u.pin_hash,pin)){
    await db.query('UPDATE login_challenges SET attempts=attempts+1 WHERE id=$1',[c.id]);
    return bad(res,401,'AUTH_FAILED');
  }
  const changed=await db.query('UPDATE login_challenges SET used=true WHERE id=$1 AND used=false AND expires_at>now() RETURNING id',[c.id]);
  if(!changed.rowCount)return bad(res,401,'CHALLENGE_EXPIRED_OR_INVALID');
  const token=jwt.sign({sub:u.id},process.env.JWT_SECRET!,{expiresIn:'2h',issuer:'face-attendance'});
  res.cookie('face_session',token,{httpOnly:true,secure:process.env.NODE_ENV==='production',sameSite:'strict',maxAge:7200000,path:'/'});
  res.json({status:'AUTHENTICATED',employee:shortUser(u)});
}));
async function currentUser(req:Request,res:Response){
  const token=req.cookies?.face_session;
  if(!token){bad(res,401,'NOT_AUTHENTICATED');return null;}
  try{
    const payload=jwt.verify(token,process.env.JWT_SECRET!,{issuer:'face-attendance'}) as jwt.JwtPayload;
    const {rows}=await db.query("SELECT * FROM employees WHERE id=$1 AND status='ACTIVE'",[payload.sub]);
    if(!rows.length){bad(res,401,'NOT_AUTHENTICATED');return null;}
    return rows[0];
  }catch{bad(res,401,'NOT_AUTHENTICATED');return null;}
}
app.get('/api/v1/auth/me',asyncWrap(async(req,res)=>{const u=await currentUser(req,res);if(u)res.json({employee:shortUser(u)});}));
app.post('/api/v1/auth/logout',(req,res)=>{res.clearCookie('face_session',{path:'/',sameSite:'strict',secure:process.env.NODE_ENV==='production'});res.json({status:'LOGGED_OUT'});});
// Demo uses Asia/Kolkata work dates; production requires configurable shift-aware timezone rules.
const workDate=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
app.get('/api/v1/attendance/today',asyncWrap(async(req,res)=>{
  const u=await currentUser(req,res);if(!u)return;
  const {rows}=await db.query('SELECT * FROM attendance WHERE employee_id=$1 AND work_date=$2',[u.id,workDate()]);
  res.json({attendance:rows[0]||null});
}));
app.post('/api/v1/attendance/check-in',asyncWrap(async(req,res)=>{
  const u=await currentUser(req,res);if(!u)return;
  const {rows}=await db.query(`INSERT INTO attendance(employee_id,work_date,check_in_at) VALUES($1,$2,now())
    ON CONFLICT(employee_id,work_date) DO NOTHING RETURNING *`,[u.id,workDate()]);
  if(!rows.length)return bad(res,409,'ALREADY_CHECKED_IN');
  res.status(201).json({attendance:rows[0]});
}));
app.post('/api/v1/attendance/check-out',asyncWrap(async(req,res)=>{
  const u=await currentUser(req,res);if(!u)return;
  const {rows}=await db.query('UPDATE attendance SET check_out_at=now() WHERE employee_id=$1 AND work_date=$2 AND check_out_at IS NULL RETURNING *',[u.id,workDate()]);
  if(!rows.length)return bad(res,409,'NOT_CHECKED_IN_OR_ALREADY_CHECKED_OUT');
  res.json({attendance:rows[0]});
}));
app.get('/api/v1/attendance/history',asyncWrap(async(req,res)=>{
  const u=await currentUser(req,res);if(!u)return;
  const {rows}=await db.query('SELECT work_date,check_in_at,check_out_at FROM attendance WHERE employee_id=$1 ORDER BY work_date DESC LIMIT 31',[u.id]);
  res.json({history:rows});
}));
app.use((err:any,_req:Request,res:Response,_next:NextFunction)=>{
  if(err instanceof multer.MulterError)return bad(res,400,err.code);
  console.error('Server error:',err?.message||'unknown');
  bad(res,err?.status>=400&&err.status<500?err.status:500,'REQUEST_FAILED');
});
const port=Number(process.env.PORT||5000);
await db.query('SELECT 1');
app.listen(port,()=>console.log(`Express ready: http://localhost:${port}/api/v1/health`));
