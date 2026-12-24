import express from "express";
import dotenv from "dotenv";
import cron from "node-cron";
import Database from "better-sqlite3";
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs";

dotenv.config();
const {
  PORT=3001, ACCESS_KEY, GEMINI_API_KEY, GEMINI_MODEL="gemini-2.0-flash",
  LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET, N8N_WEBHOOK_URL,
  LINKEDIN_REDIRECT_URI="http://localhost:3001/api/linkedin/callback",
  APP_URL="http://localhost:5173", DATABASE_PATH="./data/postpilot.sqlite",
  TIMEZONE="Asia/Kolkata"
}=process.env;
if (!ACCESS_KEY) console.warn("ACCESS_KEY is missing. Configure backend/.env before use.");
const dbPath=path.resolve(DATABASE_PATH);
fs.mkdirSync(path.dirname(dbPath),{recursive:true});
const db=new Database(dbPath);
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS posts(
 id INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT NOT NULL, content TEXT NOT NULL,
 status TEXT NOT NULL, scheduled_at TEXT, published_at TEXT, linkedin_id TEXT,
 error TEXT, source TEXT DEFAULT 'manual', created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS plans(
 id INTEGER PRIMARY KEY AUTOINCREMENT, topics TEXT NOT NULL, duration INTEGER NOT NULL,
 posting_time TEXT NOT NULL, timezone TEXT NOT NULL, start_date TEXT NOT NULL,
 end_date TEXT NOT NULL, next_date TEXT NOT NULL, active INTEGER DEFAULT 1,
 created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
`);
const app=express();
// CORS configuration for production frontend
const allowedOrigins = [
  "https://post-pilot-linked-in-automation-44p.vercel.app",
  "http://localhost:5173"
];

app.use((req, res, next) => {
  const origin = req.headers.origin;

  if (allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }

  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, x-access-key"
  );

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});
app.use(express.json({limit:"100kb"}));
app.use((req,res,next)=>{res.setHeader("X-Content-Type-Options","nosniff");res.setHeader("Referrer-Policy","strict-origin-when-cross-origin");next();});
function auth(req,res,next){
 // Express strips the mounted "/api" prefix from req.path inside this middleware.
 // Use originalUrl so public OAuth/health routes are actually exempted.
 const publicRoutes = ["/api/health", "/api/linkedin/callback", "/api/linkedin/connect"];
 const requestPath = (req.originalUrl || req.url).split("?")[0];
 if(publicRoutes.includes(requestPath)) return next();
 if(!ACCESS_KEY) return res.status(503).json({error:"Server access is not configured. Set ACCESS_KEY in backend/.env."});
 if(req.get("x-access-key")!==ACCESS_KEY) return res.status(401).json({error:"Access key is incorrect. Please sign in again."});
 next();
}
app.use("/api",auth);
const nowISO=()=>new Date().toISOString();
const setting=(k)=>db.prepare("SELECT value FROM settings WHERE key=?").get(k)?.value;
const setSetting=(k,v)=>db.prepare("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k,String(v));
const linkedInToken=()=>setting("linkedin_access_token") || process.env.LINKEDIN_ACCESS_TOKEN;
const ownerUrn=()=>setting("linkedin_member_urn") || process.env.LINKEDIN_MEMBER_URN;
async function generatePost(topic, angle=""){
 if(!GEMINI_API_KEY) throw new Error("Gemini API key missing. Add GEMINI_API_KEY in backend/.env.");
 const prompt=`Write an original, useful LinkedIn post about: ${topic}. ${angle}
Use a compelling opening, concise readable paragraphs, practical insight and 3 relevant hashtags.
Use a professional, authentic tone. Do not invent personal experiences, facts, metrics or claims.
Return only the post text, no heading or commentary. Keep it under 1,300 characters.`;
 const r=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`,{
  method:"POST",headers:{"Content-Type":"application/json"},
  body:JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:{temperature:0.8,maxOutputTokens:700}})
 });
 const data=await r.json();
 if(!r.ok) throw new Error(data.error?.message || `Gemini request failed (${r.status})`);
 const content=data.candidates?.[0]?.content?.parts?.map(p=>p.text||"").join("").trim();
 if(!content) throw new Error("AI returned an empty post. Try another topic.");
 return content.slice(0,3000);
}
async function publishToLinkedIn(text){
 const token=linkedInToken(), author=ownerUrn();
 if(!token || !author) throw new Error("LinkedIn is not connected. Connect your personal LinkedIn account in Settings.");
 const r=await fetch("https://api.linkedin.com/rest/posts",{
  method:"POST",headers:{
   "Authorization":`Bearer ${token}`,"Content-Type":"application/json",
   "LinkedIn-Version":"202601","X-Restli-Protocol-Version":"2.0.0"
  },
  body:JSON.stringify({author,commentary:text,visibility:"PUBLIC",distribution:{feedDistribution:"MAIN_FEED",targetEntities:[]},lifecycleState:"PUBLISHED",isReshareDisabled:false})
 });
 const body=await r.text();
 if(!r.ok) throw new Error(`LinkedIn publishing failed (${r.status}): ${body.slice(0,500)}`);
 return r.headers.get("x-restli-id") || "published";
}

async function publishViaN8n(topic, content){
 if(!N8N_WEBHOOK_URL) throw new Error("n8n webhook is not configured. Add N8N_WEBHOOK_URL in backend/.env.");
 const r=await fetch(N8N_WEBHOOK_URL,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({topic,content,source:"PostPilot",publishedAt:nowISO()})});
 const raw=await r.text(); let data={}; try{data=JSON.parse(raw)}catch{}
 if(!r.ok) throw new Error(data.error||`n8n webhook failed (${r.status}): ${raw.slice(0,300)}`);
 if(data.success===false || data.error) throw new Error(data.error||"n8n could not publish the post.");
 return data.linkedinId || data.id || "published-via-n8n";
}

function dateAt(date,time,zone){
 // Convert a local wall-clock time to an ISO instant using Intl timezone offsets.
 const [h,m]=time.split(":").map(Number);
 const guess=new Date(Date.UTC(+date.slice(0,4),+date.slice(5,7)-1,+date.slice(8,10),h,m));
 const parts=new Intl.DateTimeFormat("en-CA",{timeZone:zone,year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).formatToParts(guess);
 const vals=Object.fromEntries(parts.map(p=>[p.type,p.value]));
 const represented=Date.UTC(+vals.year,+vals.month-1,+vals.day,+vals.hour,+vals.minute);
 return new Date(guess.getTime()+(Date.UTC(+date.slice(0,4),+date.slice(5,7)-1,+date.slice(8,10),h,m)-represented)).toISOString();
}
function addDays(date,n){const d=new Date(`${date}T12:00:00Z`);d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10);}
function localDate(zone=TIMEZONE){return new Intl.DateTimeFormat("en-CA",{timeZone:zone,year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());}
async function runDuePlans(){
 const plans=db.prepare("SELECT * FROM plans WHERE active=1 AND next_date<=?").all(localDate());
 for(const plan of plans){
  const topics=JSON.parse(plan.topics), day=Math.round((new Date(plan.next_date+"T12:00:00Z")-new Date(plan.start_date+"T12:00:00Z"))/86400000)+1;
  const topic=topics[(day-1)%topics.length];
  const scheduledAt=dateAt(plan.next_date,plan.posting_time,plan.timezone);
  if(new Date(scheduledAt)>new Date()) continue;
  let id;
  try{
   const content=await generatePost(topic,`This is day ${day} of a ${plan.duration}-day posting plan. Vary the angle.`);
   const ins=db.prepare("INSERT INTO posts(topic,content,status,scheduled_at,source) VALUES(?,?,'publishing',?,'automation')").run(topic,content,scheduledAt); id=ins.lastInsertRowid;
   const liId=await publishViaN8n(topic, content);
   db.prepare("UPDATE posts SET status='published',published_at=?,linkedin_id=? WHERE id=?").run(nowISO(),liId,id);
  }catch(e){
   if(id) db.prepare("UPDATE posts SET status='failed',error=? WHERE id=?").run(e.message,id);
   else db.prepare("INSERT INTO posts(topic,content,status,scheduled_at,error,source) VALUES(?,?,'failed',?,?, 'automation')").run(topic,"",scheduledAt,e.message);
  }
  const next=addDays(plan.next_date,1);
  db.prepare("UPDATE plans SET next_date=?,active=? WHERE id=?").run(next,next<=plan.end_date?1:0,plan.id);
 }
}
app.get("/api/health",(req,res)=>res.json({ok:true,service:"PostPilot API"}));
app.get("/api/dashboard",(req,res)=>{
 const counts=db.prepare("SELECT COUNT(*) total, SUM(status='published') published, SUM(status='scheduled') scheduled, SUM(status='failed') failed FROM posts").get();
 const planRemaining=db.prepare("SELECT COALESCE(SUM(MAX(0, CAST(julianday(end_date)-julianday(next_date) AS INTEGER)+1)),0) n FROM plans WHERE active=1").get().n||0;
 const activeDays=db.prepare("SELECT COUNT(DISTINCT substr(published_at,1,10)) n FROM posts WHERE status='published'").get().n||0;
 const recent=db.prepare("SELECT * FROM posts ORDER BY COALESCE(published_at,scheduled_at,created_at) DESC LIMIT 8").all();
 const plans=db.prepare("SELECT * FROM plans ORDER BY id DESC LIMIT 3").all().map(p=>({...p,topics:JSON.parse(p.topics)}));
 const activity=db.prepare("SELECT substr(published_at,1,10) day,COUNT(*) count FROM posts WHERE status='published' AND published_at>=datetime('now','-6 days') GROUP BY day ORDER BY day").all();
 res.json({counts:{total:counts.total||0,published:counts.published||0,scheduled:(counts.scheduled||0)+planRemaining,failed:counts.failed||0,activeDays},recent,plans,activity,linkedinConnected:!!(N8N_WEBHOOK_URL||(linkedInToken()&&ownerUrn()))});
});
app.get("/api/posts",(req,res)=>res.json(db.prepare("SELECT * FROM posts ORDER BY created_at DESC LIMIT 200").all()));
app.post("/api/generate",async(req,res)=>{
 const {topic}=req.body||{}; if(typeof topic!=="string"||!topic.trim()||topic.length>200)return res.status(400).json({error:"Enter a topic (maximum 200 characters)."});
 try{res.json({content:await generatePost(topic.trim())});}catch(e){res.status(502).json({error:e.message});}
});
app.post("/api/autopost",async(req,res)=>{
 const {topic}=req.body||{};
 if(typeof topic!=="string"||!topic.trim()||topic.length>200)return res.status(400).json({error:"A valid topic is required (maximum 200 characters)."});
 let content="", row;
 try{
  content=await generatePost(topic.trim());
  row=db.prepare("INSERT INTO posts(topic,content,status,source) VALUES(?,?,'publishing','n8n-one-click')").run(topic.trim());
  const liId=await publishViaN8n(topic.trim(),content);
  db.prepare("UPDATE posts SET status='published',published_at=?,linkedin_id=? WHERE id=?").run(nowISO(),liId,row.lastInsertRowid);
  res.json({ok:true,id:row.lastInsertRowid,linkedinId:liId,topic:topic.trim(),content});
 }catch(e){
  if(row)db.prepare("UPDATE posts SET status='failed',error=? WHERE id=?").run(e.message,row.lastInsertRowid);
  res.status(502).json({error:e.message,content});
 }
});

app.post("/api/publish",async(req,res)=>{
 const {topic,content}=req.body||{};
 if(typeof topic!=="string"||!topic.trim()||typeof content!=="string"||!content.trim()||content.length>3000)return res.status(400).json({error:"A topic and post content are required (maximum 3,000 characters)."});
 const row=db.prepare("INSERT INTO posts(topic,content,status,source) VALUES(?,?,'publishing','manual')").run(topic.trim(),content.trim());
 try{const liId=await publishViaN8n(topic.trim(), content.trim());db.prepare("UPDATE posts SET status='published',published_at=?,linkedin_id=? WHERE id=?").run(nowISO(),liId,row.lastInsertRowid);res.json({ok:true,id:row.lastInsertRowid,linkedinId:liId});}
 catch(e){db.prepare("UPDATE posts SET status='failed',error=? WHERE id=?").run(e.message,row.lastInsertRowid);res.status(502).json({error:e.message,postId:row.lastInsertRowid});}
});
app.post("/api/schedule", (req,res)=>{
 const {topics,duration,postingTime="09:00",timezone=TIMEZONE}=req.body||{};
 if(!Array.isArray(topics)||!topics.length||topics.length>30||!topics.every(t=>typeof t==="string"&&t.trim()&&t.length<=200))return res.status(400).json({error:"Add 1–30 valid topics."});
 if(!Number.isInteger(duration)||duration<1||duration>30)return res.status(400).json({error:"Automation can run from 1 to 30 days."});
 if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(postingTime))return res.status(400).json({error:"Choose a valid posting time."});
 const today=localDate(timezone);
 const todayTime=new Intl.DateTimeFormat("en-GB",{timeZone:timezone,hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).format(new Date());
 const start=postingTime>todayTime?today:addDays(today,1),end=addDays(start,duration-1);
 db.prepare("UPDATE plans SET active=0 WHERE active=1").run();
 const result=db.prepare("INSERT INTO plans(topics,duration,posting_time,timezone,start_date,end_date,next_date,active) VALUES(?,?,?,?,?,?,?,1)").run(JSON.stringify(topics.map(t=>t.trim())),duration,postingTime,timezone,start,end,start);
 res.json({ok:true,id:result.lastInsertRowid,startDate:start,endDate:end,nextPostAt:dateAt(start,postingTime,timezone),message:"Automation plan saved. It will publish automatically at the selected time."});
});
app.post("/api/plans/:id/:action",(req,res)=>{
 const id=Number(req.params.id),action=req.params.action;
 if(!["pause","resume","stop"].includes(action))return res.status(400).json({error:"Unknown plan action."});
 const plan=db.prepare("SELECT * FROM plans WHERE id=?").get(id);if(!plan)return res.status(404).json({error:"Plan not found."});
 db.prepare("UPDATE plans SET active=? WHERE id=?").run(action==="resume"?1:0,id);
 res.json({ok:true,active:action==="resume"});
});
app.get("/api/topics/suggest",async(req,res)=>{
 const seed=String(req.query.seed||"LinkedIn professional growth").slice(0,160);
 if(!GEMINI_API_KEY)return res.status(503).json({error:"Add GEMINI_API_KEY to enable AI topic suggestions."});
 try{
  const r=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({contents:[{parts:[{text:`Suggest 8 specific, engaging LinkedIn post topics related to "${seed}". Return only a JSON array of short strings, no markdown.`}]}]})});
  const d=await r.json();if(!r.ok)throw new Error(d.error?.message||"AI request failed");
  const raw=d.candidates?.[0]?.content?.parts?.[0]?.text||"[]";
  const topics=JSON.parse(raw.replace(/```json|```/g,"").trim());res.json({topics:Array.isArray(topics)?topics.slice(0,8):[]});
 }catch(e){res.status(502).json({error:e.message});}
});
app.get("/api/linkedin/status",(req,res)=>res.json({connected:!!(N8N_WEBHOOK_URL||(linkedInToken()&&ownerUrn())),n8nConnected:!!N8N_WEBHOOK_URL,memberUrn:ownerUrn()||null}));
app.get("/api/linkedin/connect",(req,res)=>{
 if(!LINKEDIN_CLIENT_ID||!LINKEDIN_CLIENT_SECRET)return res.status(400).send("Configure LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET in backend/.env first.");
 const state=crypto.randomBytes(24).toString("hex");setSetting("oauth_state",state);
 const url=new URL("https://www.linkedin.com/oauth/v2/authorization");
 url.search=new URLSearchParams({response_type:"code",client_id:LINKEDIN_CLIENT_ID,redirect_uri:LINKEDIN_REDIRECT_URI,state,scope:"openid profile w_member_social"}).toString();
 res.redirect(url.toString());
});
app.get("/api/linkedin/callback",async(req,res)=>{
 const {code,state,error}=req.query;
 if(error)return res.redirect(`${APP_URL}/?linkedin=error`);
 if(!code||!state||state!==setting("oauth_state"))return res.status(400).send("Invalid OAuth state. Return to PostPilot and try connecting again.");
 try{
  const tokenRes=await fetch("https://www.linkedin.com/oauth/v2/accessToken",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({grant_type:"authorization_code",code,redirect_uri:LINKEDIN_REDIRECT_URI,client_id:LINKEDIN_CLIENT_ID,client_secret:LINKEDIN_CLIENT_SECRET})});
  const tokenData=await tokenRes.json();if(!tokenRes.ok)throw new Error(tokenData.error_description||"Token exchange failed");
  const profileRes=await fetch("https://api.linkedin.com/v2/userinfo",{headers:{Authorization:`Bearer ${tokenData.access_token}`}});
  const profile=await profileRes.json();if(!profileRes.ok)throw new Error("Could not read LinkedIn profile");
  setSetting("linkedin_access_token",tokenData.access_token);setSetting("linkedin_member_urn",`urn:li:person:${profile.sub}`);setSetting("linkedin_name",profile.name||"LinkedIn member");
  setSetting("linkedin_expires_at",Date.now()+tokenData.expires_in*1000);
  res.redirect(`${APP_URL}/?linkedin=connected`);
 }catch(e){console.error(e);res.redirect(`${APP_URL}/?linkedin=error`);}
});
app.get("/api/settings",(req,res)=>res.json({timezone:TIMEZONE,model:GEMINI_MODEL,linkedinConnected:!!(N8N_WEBHOOK_URL||(linkedInToken()&&ownerUrn())),linkedinName:setting("linkedin_name")||null,tokenExpiresAt:setting("linkedin_expires_at")||null}));
cron.schedule("* * * * *",()=>runDuePlans().catch(e=>console.error("Scheduler error:",e.message)),{timezone:TIMEZONE});
app.use(express.static(path.resolve("../frontend/dist")));
app.listen(PORT,()=>console.log(`PostPilot API running on http://localhost:${PORT}`));
