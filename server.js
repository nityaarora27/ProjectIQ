require('dotenv').config();
const express=require('express'),fs=require('fs'),path=require('path'),crypto=require('crypto'),Database=require('better-sqlite3');
const app=express();app.use(express.json({limit:'2mb'}));app.use(express.static(path.join(__dirname,'public')));
const {questionsFor,reviewFor}=require('./bank');
const bad=(m,s=400)=>Object.assign(new Error(m),{status:s});

/* ---------- database (SQLite) ---------- */
const DB_PATH=process.env.DB_PATH||path.join(__dirname,'data','projectiq.db');
fs.mkdirSync(path.dirname(DB_PATH),{recursive:true});
const db=new Database(DB_PATH);db.pragma('journal_mode = WAL');db.pragma('foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS projects(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, context TEXT NOT NULL, source_url TEXT,
  complexity INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS analyses(
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK(mode IN('summary','interview','improve')),
  data TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(project_id,mode));
CREATE TABLE IF NOT EXISTS notes(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  topic TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS skills(
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  skill TEXT NOT NULL, PRIMARY KEY(project_id,skill));
CREATE INDEX IF NOT EXISTS idx_notes_project ON notes(project_id);`);
const q={
 list:db.prepare(`SELECT p.id,p.name,p.complexity,p.created_at createdAt,(SELECT group_concat(mode) FROM analyses a WHERE a.project_id=p.id) done FROM projects p ORDER BY p.created_at DESC,p.rowid DESC`),
 get:db.prepare('SELECT id,name,context,source_url sourceUrl,complexity,created_at createdAt FROM projects WHERE id=?'),
 insert:db.prepare('INSERT INTO projects(id,name,context,source_url) VALUES(?,?,?,?)'),
 del:db.prepare('DELETE FROM projects WHERE id=?'),
 results:db.prepare('SELECT mode,data FROM analyses WHERE project_id=?'),
 upsert:db.prepare(`INSERT INTO analyses(project_id,mode,data) VALUES(?,?,?) ON CONFLICT(project_id,mode) DO UPDATE SET data=excluded.data,updated_at=datetime('now')`),
 notes:db.prepare('SELECT topic,text,created_at at FROM notes WHERE project_id=? ORDER BY id DESC'),
 addNote:db.prepare('INSERT INTO notes(project_id,topic,text) VALUES(?,?,?)'),
 setCx:db.prepare('UPDATE projects SET complexity=? WHERE id=?'),
 clearSkills:db.prepare('DELETE FROM skills WHERE project_id=?'),
 addSkill:db.prepare('INSERT OR IGNORE INTO skills(project_id,skill) VALUES(?,?)'),
 timeline:db.prepare('SELECT id,name,created_at date,complexity FROM projects ORDER BY created_at,rowid'),
 skillCount:db.prepare('SELECT skill,COUNT(*) n FROM skills GROUP BY skill ORDER BY n DESC,skill'),
 noteCount:db.prepare('SELECT COUNT(*) n FROM notes')};
function full(id){const p=q.get.get(id);if(!p)return null;p.results={};for(const r of q.results.all(id))p.results[r.mode]=JSON.parse(r.data);p.notes=q.notes.all(id);p.instant=inspect(p.context).instant;p.bank=questionsFor(p.instant);p.checkup=reviewFor(p.instant);return p}
function refreshSkills(id,extra=[]){const r=Object.fromEntries(q.results.all(id).map(x=>[x.mode,JSON.parse(x.data)]));
 const all=[...(r.summary?.stack||[]),...(r.summary?.concepts||[]),...(r.improve?.skills||[]),...extra].map(s=>String(s).trim()).filter(Boolean);
 db.transaction(()=>all.forEach(s=>q.addSkill.run(id,s)))()}
const getP=id=>q.get.get(id)||(()=>{throw bad('Project not found.',404)})();

/* ---------- read a public GitHub repository ---------- */
const SKIP=/(^|\/)(node_modules|dist|build|vendor|\.git|__pycache__|\.next|coverage|\.venv|venv|target)\//i;
const OK=/\.(js|jsx|ts|tsx|py|java|go|rs|rb|php|c|cpp|h|cs|kt|swift|sh|html|css|scss|json|ya?ml|toml|md|txt|sql|vue|svelte|ini)$|(^|\/)(dockerfile|makefile)$/i;
const NOISE=/(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|\.min\.|\.map$|poetry\.lock|cargo\.lock|composer\.lock|\.svg$)/i;
function rank(p){const f=p.toLowerCase(),b=f.split('/').pop(),d=f.split('/').length;
 if(/^readme/.test(b))return 0;
 if(/^(package\.json|requirements\.txt|pyproject\.toml|go\.mod|cargo\.toml|pom\.xml|gemfile|composer\.json|dockerfile|docker-compose\.ya?ml|makefile)$/.test(b))return 1;
 if(/^(main|index|app|server|manage|__init__|__main__|cli|run)\./.test(b))return 2+d*.1;
 return 3+d*.3+(/test|spec|mock|fixture|example|docs?\//.test(f)?3:0)}
async function fromGitHub(url){
  const m=url.trim().match(/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[\/#?]|$)/);
  if(!m)throw bad('Use a link like https://github.com/owner/repo');const[,o,r]=m;
  const H={'user-agent':'ProjectIQ',accept:'application/vnd.github+json',...(process.env.GITHUB_TOKEN?{authorization:'Bearer '+process.env.GITHUB_TOKEN}:{})};
  const gj=async u=>{let x;try{x=await fetch(u,{headers:H,signal:AbortSignal.timeout(15000)})}catch{throw bad('Could not reach GitHub. Check your internet connection and try again.',504)}
   
    if(x.status===404)throw bad('Repository not found. Check the link, and note that private repositories are not supported.');
    if(x.status===403||x.status===429)throw bad('GitHub’s free request limit was reached. Wait a while, or add a GITHUB_TOKEN to your .env file.');
    if(!x.ok)throw bad('GitHub returned an error ('+x.status+').');return x.json()};
  const info=await gj(`https://api.github.com/repos/${o}/${r}`),br=info.default_branch;
  const tree=(await gj(`https://api.github.com/repos/${o}/${r}/git/trees/${encodeURIComponent(br)}?recursive=1`)).tree.filter(t=>t.type==='blob');
  const files=tree.filter(t=>OK.test(t.path)&&!SKIP.test(t.path)&&!NOISE.test(t.path)&&(t.size||0)<80000).sort((a,b)=>rank(a.path)-rank(b.path)).slice(0,22);
  const got=await Promise.all(files.map(async f=>{try{const x=await fetch(`https://raw.githubusercontent.com/${o}/${r}/${br}/${f.path.split('/').map(encodeURIComponent).join('/')}`,{signal:AbortSignal.timeout(10000)});return x.ok?{path:f.path,text:(await x.text()).slice(0,6000)}:null}catch{return null}}));
  let out=`REPOSITORY: ${o}/${r}\nDESCRIPTION: ${info.description||'(none)'}\nMAIN LANGUAGE: ${info.language||'unknown'}\nTOPICS: ${(info.topics||[]).join(', ')||'(none)'}\n\nFILE TREE (${tree.length} files, first 300 shown):\n${tree.slice(0,300).map(t=>t.path).join('\n')}\n`;
  for(const g of got.filter(Boolean)){if(out.length>50000)break;out+=`\n\n=== ${g.path} ===\n${g.text}`}
  return{name:r,context:out,url:`https://github.com/${o}/${r}`}}

/* ---------- instant analysis (no AI): read facts straight from the code ---------- */
const EXT={js:'JavaScript',jsx:'JavaScript (React)',ts:'TypeScript',tsx:'TypeScript (React)',py:'Python',java:'Java',go:'Go',rs:'Rust',rb:'Ruby',php:'PHP',c:'C',cpp:'C++',h:'C/C++',cs:'C#',kt:'Kotlin',swift:'Swift',sh:'Shell',html:'HTML',css:'CSS',scss:'SCSS',vue:'Vue',svelte:'Svelte',sql:'SQL'};
const STACK=[['Express',/\bexpress\b/i],['React',/\breact(-dom)?\b/i],['Next.js',/"next"\s*:|next\.js|from ['"]next\//i],['Vue',/\bvue\b/i],['Svelte',/\bsvelte\b/i],['Angular',/@angular\//i],['Tailwind CSS',/tailwind/i],['TypeScript',/typescript|\.tsx?\b/i],['Vite',/\bvite\b/i],['Webpack',/webpack/i],
 ['Flask',/\bflask\b/i],['Django',/\bdjango\b/i],['FastAPI',/fastapi/i],['SQLite',/sqlite/i],['PostgreSQL',/postgres|psycopg|"pg"\s*:/i],['MongoDB',/mongodb|mongoose|pymongo/i],['MySQL',/mysql/i],['Redis',/\bredis\b/i],['Prisma',/prisma/i],['Sequelize',/sequelize/i],
 ['Socket.IO',/socket\.io/i],['GraphQL',/graphql/i],['JWT auth',/jsonwebtoken|\bjwt\b|pyjwt/i],['bcrypt',/bcrypt/i],['Docker',/dockerfile|docker-compose/i],['Jest',/\bjest\b/i],['pytest',/pytest/i],['OpenAI API',/openai/i],['Anthropic API',/anthropic/i],['LangChain',/langchain/i],
 ['TensorFlow',/tensorflow/i],['PyTorch',/\btorch\b|pytorch/i],['pandas',/\bpandas\b/i],['NumPy',/\bnumpy\b/i],['scikit-learn',/scikit-learn|sklearn/i],['OpenCV',/opencv|cv2/i],['Selenium',/selenium/i],['Firebase',/firebase/i],['Supabase',/supabase/i],['Stripe',/stripe/i],
 ['Discord bot',/discord\.js|discord\.py/i],['Telegram bot',/telegraf|python-telegram-bot/i],['Node.js',/package\.json|require\(['"]|process\.env/i],['Python',/^import \w+|^from \w+ import|^def \w+\(/im]];
const detect=t=>STACK.filter(([,r])=>r.test(t)).map(([n])=>n).slice(0,14);
const PURPOSE=[[/(^|\/)readme/,'Project description and setup guide'],[/(^|\/)package\.json$/,'Node dependencies and run scripts'],[/(^|\/)(requirements\.txt|pyproject\.toml)$/,'Python dependencies'],[/(^|\/)(dockerfile|docker-compose)/,'Container setup'],[/(^|\/)\.env/,'Configuration variables'],
 [/(^|\/)\.github\/workflows/,'Automated build/test pipeline'],[/(^|\/)(server|app|main|index)\.(js|ts|py|go|rb|php)$/,'Main entry point of the program'],[/index\.html$/,'Main web page'],[/\.s?css$/,'Styling'],[/(^|\/)(routes?|controllers?|api)\//,'API routes and request handling'],
 [/(^|\/)(models?|schema|migrations?)\b|\.sql$/,'Database models and schema'],[/(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\./,'Automated tests'],[/(^|\/)components?\//,'UI building blocks'],[/(^|\/)(utils?|helpers?|lib)\//,'Shared helper code'],[/config/,'Configuration']];
const purpose=p=>{const f=p.toLowerCase();for(const[r,t]of PURPOSE)if(r.test(f))return t;return''};
const LAYERS=[['Frontend',/\.(html|s?css|jsx|tsx|vue|svelte)$|(^|\/)(public|static|client|frontend|templates)\//i],['Backend / API',/(^|\/)(server|app|main|index|routes?|api|controllers?|backend)[^\/]*\.(js|ts|py|go|rb|php|java)$|(^|\/)(routes?|api|controllers?|backend)\//i],
 ['Database',/(^|\/)(models?|schema|migrations?|db|database)\b|\.sql$/i],['Tests',/(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\./i],['Config & deploy',/(^|\/)(dockerfile|docker-compose|\.github|\.env|package\.json|requirements\.txt|pyproject\.toml)/i]];
const DIG=()=>+process.env.DIGEST_CHARS||(provider()==='ollama'?3500:7000);
function inspect(ctx){
  if(!/^REPOSITORY: /.test(ctx))return{instant:{stack:detect(ctx),stats:{lines:ctx.split('\n').length},languages:[],layers:[],files:[],run:[]},digest:ctx.slice(0,DIG())};
  const parts=ctx.split(/\n\n=== (.+?) ===\n/),head=parts[0],sec={};for(let i=1;i<parts.length;i+=2)sec[parts[i]]=parts[i+1]||'';
  const tm=head.match(/FILE TREE[^\n]*\n([\s\S]*)$/),tree=tm?tm[1].split('\n').filter(Boolean):[];
  const hv=k=>(head.match(new RegExp('^'+k+': (.*)$','m'))||[])[1]||'';
  const cnt={};tree.forEach(p=>{const n=EXT[p.split('.').pop().toLowerCase()];if(n&&!SKIP.test(p))cnt[n]=(cnt[n]||0)+1});
  const languages=Object.entries(cnt).sort((a,b)=>b[1]-a[1]).slice(0,5).map(([name,files])=>({name,files}));
  const corpus=tree.join('\n')+'\n'+Object.entries(sec).filter(([k])=>!/readme/i.test(k)).map(e=>e[1]).join('\n'),stack=detect(corpus);
  const lay={};tree.filter(p=>!SKIP.test(p)).forEach(p=>{for(const[n,r]of [LAYERS[3],...LAYERS.slice(0,3),LAYERS[4]])if(r.test(p)){(lay[n]=lay[n]||[]).push(p);break}});
  const layers=LAYERS.map(([n])=>n).filter(n=>lay[n]).map(n=>({name:n,count:lay[n].length,files:lay[n].slice(0,4)}));
  const files=tree.filter(p=>OK.test(p)&&!SKIP.test(p)&&!NOISE.test(p)).sort((a,b)=>rank(a)-rank(b)).slice(0,12).map(path=>({path,purpose:purpose(path)}));
  const run=[];if(sec['package.json']){run.push('npm install');try{const s=JSON.parse(sec['package.json']).scripts||{};['dev','start','build','test'].filter(k=>s[k]).forEach(k=>run.push((k==='start'?'npm start':'npm run '+k)+'    # '+String(s[k]).slice(0,50)))}catch{}}
  if(sec['requirements.txt'])run.push('pip install -r requirements.txt');const py=Object.keys(sec).find(k=>/(^|\/)(main|app|manage|run)\.py$/.test(k));if(py)run.push('python '+py);
  const key=Object.entries(sec).filter(([k])=>!/readme/i.test(k)).slice(0,5),rd=Object.entries(sec).find(([k])=>/readme/i.test(k));
  const digest=[`REPO: ${hv('REPOSITORY')} | ${hv('DESCRIPTION')} | main language: ${hv('MAIN LANGUAGE')} | topics: ${hv('TOPICS')}`,`DETECTED STACK: ${stack.join(', ')||'unknown'}`,`FILES (${tree.length}):\n${tree.slice(0,60).join('\n')}`,rd?`README (start):\n${rd[1].slice(0,1400)}`:'',
    'KEY FILE EXCERPTS:\n'+key.map(([k,v])=>`--- ${k} ---\n${v.slice(0,k==='package.json'?700:900)}`).join('\n')].filter(Boolean).join('\n\n').slice(0,DIG());
  const T=re=>tree.some(p=>re.test(p)),flags={tests:T(LAYERS[3][1]),readme:T(/(^|\/)readme/i),ci:T(/\.github\/workflows|\.gitlab-ci|circleci/i),docker:T(/(^|\/)dockerfile/i),envExample:T(/\.env\.(example|sample)/i),lock:T(/package-lock\.json|yarn\.lock|pnpm-lock|poetry\.lock|pipfile\.lock/i),license:T(/(^|\/)licen[sc]e/i)};
  return{instant:{stack,stats:{files:tree.length},languages,layers,files,run,flags},digest}}

/* ---------- AI providers (auto: hosted key first, with automatic fallback to the next one) ---------- */
const CHOICE=(process.env.PROVIDER||'auto').toLowerCase();
const OLLAMA=(process.env.OLLAMA_URL||'http://127.0.0.1:11434').replace('//localhost','//127.0.0.1');
const KEYS={groq:'GROQ_API_KEY',gemini:'GEMINI_API_KEY',openai:'OPENAI_API_KEY',anthropic:'ANTHROPIC_API_KEY'};
const chain=()=>CHOICE!=='auto'?[CHOICE]:[...Object.keys(KEYS).filter(k=>process.env[KEYS[k]]),'ollama'];
const provider=()=>chain()[0];
const PRESET={openai:{url:'https://api.openai.com/v1',model:'gpt-4o-mini',json:true},groq:{url:'https://api.groq.com/openai/v1',model:'llama-3.1-8b-instant',json:true},gemini:{url:'https://generativelanguage.googleapis.com/v1beta/openai',model:'gemini-2.5-flash',json:false}};
async function post(url,headers,body){const r=await fetch(url,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body),signal:AbortSignal.timeout(90000)});
  const j=await r.json().catch(()=>({}));
  if(r.status===429)throw bad('usage limit reached for now (free tier).',429);
  if(!r.ok)throw bad(j.error?.message||(typeof j.error==='string'?j.error:'')||(Array.isArray(j)&&j[0]?.error?.message)||'request failed ('+r.status+')',502);return j}
async function ollamaModel(){let names;
  try{names=(await(await fetch(OLLAMA+'/api/tags',{signal:AbortSignal.timeout(4000)})).json()).models.map(m=>m.name).filter(n=>!/embed/i.test(n))}
  catch{throw bad('Cannot reach Ollama at '+OLLAMA+'. Open the Ollama app (or run "ollama serve" in a terminal), then try again.',503)}
  if(!names.length)throw bad('Ollama is running but no chat model is installed. In a terminal run: ollama pull llama3.2',503);
  const want=process.env.OLLAMA_MODEL;
  return(want&&names.find(n=>n===want||n===want+':latest'))||names.find(n=>/llama3\.2|qwen2\.5|phi3|gemma/i.test(n))||names[0]}
async function call(prov,prompt,{max=1500,json=false,onChunk}={}){
  const msgs=[{role:'user',content:prompt}];
  if(prov==='ollama'){const model=await ollamaModel();let out='';
    try{const r=await fetch(OLLAMA+'/api/chat',{method:'POST',headers:{'content-type':'application/json'},signal:AbortSignal.timeout(240000),
        body:JSON.stringify({model,stream:true,keep_alive:'30m',...(json?{format:'json'}:{}),options:{num_ctx:+process.env.OLLAMA_CTX||4096,num_predict:max,temperature:0.2},messages:msgs})});
      if(!r.ok){const j=await r.json().catch(()=>({}));throw bad(j.error||'Ollama error ('+r.status+')',503)}
      const dec=new TextDecoder();let buf='';
      for await(const ch of r.body){buf+=dec.decode(ch,{stream:true});let i;while((i=buf.indexOf('\n'))>=0){const line=buf.slice(0,i).trim();buf=buf.slice(i+1);if(line){const j=JSON.parse(line);if(j.error)throw bad(j.error,503);const t=j.message?.content||'';out+=t;onChunk&&onChunk(t)}}}}
    catch(e){if(e.name==='TimeoutError'||e.name==='AbortError')throw bad('the local model took over 4 minutes. Use a smaller model (ollama pull llama3.2) or add a free Groq key.',504);if(e.status)throw e;throw bad('lost connection to Ollama. Make sure the Ollama app is still running.',503)}
    return out}
  if(PRESET[prov]){const P=PRESET[prov],key=process.env[KEYS[prov]];if(!key)throw bad('missing '+KEYS[prov]+' in .env',503);
    return(await post(P.url+'/chat/completions',{authorization:'Bearer '+key},{model:process.env.MODEL||P.model,messages:msgs,max_tokens:max,temperature:0.2,...(json&&P.json?{response_format:{type:'json_object'}}:{})})).choices[0].message.content}
  if(prov==='anthropic'){if(!process.env.ANTHROPIC_API_KEY)throw bad('missing ANTHROPIC_API_KEY in .env',503);
    return(await post('https://api.anthropic.com/v1/messages',{'x-api-key':process.env.ANTHROPIC_API_KEY,'anthropic-version':'2023-06-01'},{model:process.env.MODEL||'claude-sonnet-5-5',max_tokens:max,messages:msgs})).content.map(c=>c.text||'').join('')}
  throw bad('Unknown PROVIDER in .env. Use auto, ollama, groq, gemini, openai or anthropic.',500)}
async function ai(prompt,o={}){const errs=[];
  for(const prov of chain()){try{return{text:await call(prov,prompt,o),prov}}catch(e){errs.push(prov+': '+e.message);if(CHOICE!=='auto')throw e}}
  throw bad(errs.length>1?'No AI could answer. '+errs.join('  |  '):errs[0].replace(/^\w+: /,''),503)}
async function warm(){if(provider()!=='ollama')return;try{const m=await ollamaModel();await fetch(OLLAMA+'/api/generate',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:m,keep_alive:'30m'}),signal:AbortSignal.timeout(120000)})}catch{}}
async function status(){const prov=provider();
  if(prov==='ollama'){try{return{ready:true,model:await ollamaModel()}}catch(e){return{ready:false,hint:e.message+' Tip: a free Groq key (see README) is much faster than a local model.'}}}
  if(KEYS[prov])return process.env[KEYS[prov]]?{ready:true,model:process.env.MODEL||PRESET[prov]?.model||'claude-sonnet-5-5'}:{ready:false,hint:`Add ${KEYS[prov]} to your .env file and restart.`};
  return{ready:false,hint:'Unknown PROVIDER in .env.'}}

/* ---------- prompts (small input, capped output = fast) ---------- */
function jsonLines(t){const out=[];for(let l of t.split('\n')){l=l.trim().replace(/^[-*\d.)\s`]+/,'');const a=l.indexOf('{'),b=l.lastIndexOf('}');if(a<0||b<a)continue;try{out.push(JSON.parse(l.slice(a,b+1)))}catch{}}return out}
function parseLines(t){return jsonLines(t).filter(o=>o&&o.q).map(o=>({q:str(o.q),level:str(o.level||'Medium'),why:str(o.why),answer:str(o.answer)}))}
function parseSum(t){const d={stages:[],concepts:[],rebuild_steps:[]};for(const o of jsonLines(t)){if(o.t==='overview'){d.overview=str(o.text);d.difficulty=o.difficulty;d.complexity=o.complexity}else if(o.t==='stage')d.stages.push({name:str(o.name),detail:str(o.detail),tools:arr(o.tools).map(str)});else if(o.t==='concepts')d.concepts=arr(o.items).map(str);else if(o.t==='steps')d.rebuild_steps=arr(o.items).map(str)}return d}
function parseLoose(t){const m=t.match(/\{[\s\S]*/);const s=m?m[0]:t;
  const close=x=>{const st=[];let ins=false,es=false;for(const ch of x){if(ins){if(es)es=false;else if(ch==='\\')es=true;else if(ch==='"')ins=false}else if(ch==='"')ins=true;else if(ch==='{')st.push('}');else if(ch==='[')st.push(']');else if(ch==='}'||ch===']')st.pop()}return x+(ins?'"':'')+st.reverse().join('')};
  const tries=[()=>s,()=>s.slice(0,s.lastIndexOf('}')+1),()=>close(s),()=>close(s.replace(/,?\s*"[^"]*"\s*:\s*$/,'')),()=>close(s.slice(0,s.lastIndexOf(','))),()=>close(s.slice(0,s.lastIndexOf('},')+1))];
  for(const t of tries)try{return JSON.parse(t())}catch{}throw new Error('unreadable')}
const arr=x=>Array.isArray(x)?x:[];const str=x=>String(x??'');
function norm(mode,d){
  if(mode==='summary')return{overview:str(d.overview),difficulty:['Beginner','Intermediate','Advanced'].includes(d.difficulty)?d.difficulty:'Intermediate',complexity:Math.max(0,Math.min(100,Math.round(+d.complexity||50))),
    stages:arr(d.stages).map(s=>({name:str(s.name),detail:str(s.detail),tools:arr(s.tools).map(str)})),connections:arr(d.connections).map(c=>({from:str(c.from),to:str(c.to),how:str(c.how)})),
    concepts:arr(d.concepts).map(str),rebuild_steps:arr(d.rebuild_steps).map(str),key_details:arr(d.key_details).map(str),gaps:arr(d.gaps).map(str)};
  if(mode==='interview')return{questions:arr(d.questions).map(x=>({q:str(x.q),level:str(x.level||'Medium'),why:str(x.why),answer:str(x.answer)}))};
  return{score:Math.max(0,Math.min(100,Math.round(+d.score||0))),honest_view:str(d.honest_view),strengths:arr(d.strengths).map(str),weaknesses:arr(d.weaknesses).map(str),skills:arr(d.skills).map(str),
    improvements:arr(d.improvements).map(x=>({title:str(x.title),why:str(x.why),how:str(x.how),impact:str(x.impact||'Medium'),effort:str(x.effort||'Medium')}))}}
const SYS='You are ProjectIQ, a patient mentor for people learning to build projects. You see a digest (file list, README, key excerpts) of SOMEONE ELSE\'S project. Explain it in plain language, define jargon once, and stay strictly grounded in the digest: never invent files, features or tools; say so if unclear. Be concise. ';
const P={
 summary:c=>SYS+`Output exactly 7 lines. Each line is ONE compact JSON object and nothing else, in this order:
{"t":"overview","text":"2 short sentences: what it does and for whom","difficulty":"Beginner|Intermediate|Advanced","complexity":0-100}
then 4 lines like {"t":"stage","name":"2-4 words","detail":"max 14 words","tools":["max 3"]} (4 steps showing how the project is built and runs, in order)
then {"t":"concepts","items":["5 short concept names a learner must know"]}
then {"t":"steps","items":["5 steps, max 10 words each, to build something similar"]}
No code fences, no intro.\n\nDIGEST:\n${c}`,
 interview:c=>SYS+`Act as a tough interviewer. Output exactly 5 lines. Each line is ONE compact JSON object and nothing else: {"q":str,"level":"Easy|Medium|Tricky","why":"max 8 words","answer":"2 sentences, grounded in the project"}. Questions must be specific to THIS project (its files, stack, design choices). No numbering, no code fences, no intro.\n\nDIGEST:\n${c}`,
 improve:c=>SYS+`Give a candid, constructive review. Return ONLY compact JSON: {"score":0-100 maturity,"honest_view":"3 sentences","strengths":[str] (max 4),"weaknesses":[str] (max 4),"skills":[str] (max 6),"improvements":[{"title":str,"why":"one sentence","how":"one sentence","impact":"High|Medium|Low","effort":"Low|Medium|High"}]} with 5 improvements ordered by impact.\n\nDIGEST:\n${c}`};
const MAXT={summary:650,interview:900,improve:1400,learn:1500};
function build(p,mode,topic,level){const c=inspect(p.context).digest;
  if(P[mode])return P[mode](c)+(mode==='interview'||mode==='summary'?'':'\n\nJSON only, no commentary, no markdown fences.');
  if(mode==='learn'){if(!topic)throw bad('Enter a topic first.');
    return SYS+`Teach "${topic}" to a learner, using this project as the running example. Depth: ${level||'basic to advanced'}. Markdown notes, under 450 words, with sections: ## What it is (plain words + analogy), ## Why this project needs it, ## How it works step by step, ## Advanced concepts and pitfalls, ## Quick revision notes, ## Self-check questions.\n\nDIGEST:\n${c}`}
  throw bad('Unknown mode.')}
function store(p,mode,raw,topic){
  if(mode==='learn'){if(!raw.trim())throw bad('The AI returned nothing. Try again.',502);q.addNote.run(p.id,topic.trim(),raw.trim());refreshSkills(p.id,[topic.trim()]);return}
  let d;try{d=norm(mode,mode==='interview'?(()=>{const qs=parseLines(raw);return qs.length?{questions:qs}:parseLoose(raw)})():mode==='summary'?(()=>{const x=parseSum(raw);return x.overview?x:parseLoose(raw)})():parseLoose(raw));if(mode==='interview'&&!d.questions.length)throw 0;if(mode==='summary'&&!d.overview)throw 0}catch{throw Object.assign(bad('The AI’s answer could not be read. Try again, or use a larger model.',502),{code:'UNREADABLE'})}
  q.upsert.run(p.id,mode,JSON.stringify(d));if(mode==='summary')q.setCx.run(d.complexity,p.id);refreshSkills(p.id)}

/* ---------- routes ---------- */
const wrap=f=>(a,b)=>Promise.resolve().then(()=>f(a,b)).catch(e=>b.status(e.status||500).json({error:e.message}));
const jobs=new Map();
app.get('/api/config',wrap(async(a,b)=>{warm();b.json({provider:provider(),...await status()})}));
app.get('/api/projects',wrap((a,b)=>b.json(q.list.all().map(p=>({...p,done:p.done?p.done.split(','):[]})))));
app.post('/api/projects',wrap(async(a,b)=>{let{name,context,url}=a.body;context=str(context).trim();let src=null;
  if(url&&url.trim()){const g=await fromGitHub(url);src=g.url;name=name||g.name;context=g.context+(context?'\n\nEXTRA NOTES:\n'+context:'')}
  else if(context.length<30)throw bad('Paste a GitHub link, or at least a few sentences or some code to explain.');
  const id=crypto.randomBytes(8).toString('hex');q.insert.run(id,(name||'Untitled project').trim(),context,src);b.json(full(id))}));
app.get('/api/projects/:id',wrap((a,b)=>{getP(a.params.id);b.json(full(a.params.id))}));
app.delete('/api/projects/:id',wrap((a,b)=>{q.del.run(a.params.id);b.json({ok:true})}));
app.post('/api/projects/:id/analyze',wrap((a,b)=>{const p=getP(a.params.id),{mode,topic,level}=a.body,prompt=build(p,mode,topic,level),json=!['learn','interview','summary'].includes(mode);
  const jid=crypto.randomBytes(6).toString('hex'),job={status:'running',chars:0,error:null};jobs.set(jid,job);setTimeout(()=>jobs.delete(jid),15*60*1000);
  (async()=>{let acc='';const t0=Date.now(),go=()=>{acc='';return ai(prompt,{max:MAXT[mode],json,onChunk:t=>{job.chars+=t.length;if(mode==='interview'){acc+=t;job.partial=parseLines(acc)}else if(mode==='summary'){acc+=t;job.partial=parseSum(acc)}}})};
    try{let r=await go();try{store(p,mode,r.text,topic)}catch(e){if(e.code!=='UNREADABLE'||Date.now()-t0>90000)throw e;job.chars=0;job.partial=null;r=await go();store(p,mode,r.text,topic)}job.status='done'}
    catch(e){job.status='error';job.error=e.message}})();
  b.json({job:jid})}));
app.get('/api/jobs/:id',(a,b)=>{const j=jobs.get(a.params.id);j?b.json(j):b.status(404).json({error:'That request expired. Please try again.'})});
app.get('/api/growth',wrap((a,b)=>{const timeline=q.timeline.all(),sc=timeline.filter(t=>t.complexity!=null).map(t=>t.complexity),notes=q.noteCount.get().n;
  const avg=sc.length?sc.reduce((x,y)=>x+y)/sc.length:0,total=timeline.length+notes;
  b.json({timeline,skills:Object.fromEntries(q.skillCount.all().map(s=>[s.skill,s.n])),level:total<3?'Seedling':total<8?'Sprout':total<15?'Sapling':'Tree',avg:Math.round(avg),projects:timeline.length,notes})}));
app.get('*',(a,b)=>b.sendFile(path.join(__dirname,'public','index.html')));
const port=process.env.PORT||3000;
if(require.main===module)app.listen(port,()=>{warm();console.log('ProjectIQ running on http://localhost:'+port+' (AI order: '+chain().join(' > ')+')')});
module.exports=app;
