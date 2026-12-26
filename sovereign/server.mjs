import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { Control, Fault } from './core.mjs';
import { serveAsset } from './local-assets.mjs';
import { BusinessLedger } from './business.mjs';
import {randomUUID} from 'node:crypto';
import {previewDocument} from './preview.mjs';
import {Workspaces,templates,specialists} from './workspaces.mjs';
import {PaymentVerification} from './verification.mjs';
import {PrivateInference} from './inference.mjs';
import { reviewSource } from './security.mjs';
import { createJwks, verifyIdToken, principalFromClaims } from './oidc.mjs';
const SCOPES=['read','write','approve','export','worker'];
export function server(control, { operatorToken, workerToken, tokens = [], bugython = null, oidc = null, webllmAssets = null, webllmConfig = null, inference = new PrivateInference(), paymentVerification = new PaymentVerification() }) {
  if (![operatorToken,workerToken].every(t=>typeof t==='string'&&t.length>=32)||operatorToken===workerToken) throw Error('Distinct operator and worker tokens of at least 32 characters required');
  const equal=(a,b)=>{const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);};
  // Installation tokens are unscoped. Extra tokens carry explicit scopes and may be bound to one or more projects.
  const principals=[];
  const addPrincipal=p=>{if(typeof p.token!=='string'||p.token.length<32)throw Error('Every token must be at least 32 characters');if(principals.some(x=>x.token===p.token))throw Error('Tokens must be distinct');principals.push({...p,scopes:new Set(p.scopes)});};
  addPrincipal({id:'operator',token:operatorToken,role:'operator',projects:null,scopes:['read','write','approve','export']});
  addPrincipal({id:'worker',token:workerToken,role:'worker',projects:null,scopes:['worker']});
  for(const t of tokens){
    if(!t||!['operator','worker'].includes(t.role))throw Error('Scoped token role must be operator or worker');
    if(!Array.isArray(t.scopes)||t.scopes.length===0||!t.scopes.every(x=>SCOPES.includes(x)))throw Error('Scoped token requires known scopes');
    if(t.role==='worker'&&(t.scopes.length!==1||t.scopes[0]!=='worker'||t.projects!=null))throw Error('Worker tokens carry only the worker scope and no project list');
    if(t.role==='operator'&&t.scopes.includes('worker'))throw Error('Operator tokens cannot carry the worker scope');
    const projects=t.projects==null?null:t.projects;
    if(projects!==null&&(!Array.isArray(projects)||projects.length===0||!projects.every(x=>typeof x==='string'&&/^[a-zA-Z0-9_.-]{1,80}$/.test(x))))throw Error('Project scope must list project names');
    addPrincipal({id:String(t.id??('scoped-'+principals.length)),token:t.token,role:t.role,projects,scopes:t.scopes});
  }
  // Dedicated integration principal: cannot create, approve, export or fetch raw artifacts.
  if(bugython){
    if(typeof bugython.project!=='string'||!/^bugython-[a-zA-Z0-9_.-]{1,60}$/.test(bugython.project))throw Error('Explicit Bugython project required');
    addPrincipal({id:'bugython-read',token:bugython.token,role:'operator',projects:[bugython.project],scopes:['read'],integrationOnly:true});
  }
  const oidcVerifier=oidc?(()=>{if(typeof oidc.issuer!=='string'||!oidc.issuer||typeof oidc.audience!=='string'||!oidc.audience||typeof oidc.jwksUri!=='string'||!/^https?:\/\//.test(oidc.jwksUri))throw Error('OIDC configuration requires issuer, audience and an http(s) jwksUri');return {issuer:oidc.issuer,audience:oidc.audience,jwks:createJwks({uri:oidc.jwksUri,fetchImpl:oidc.fetchImpl??fetch,now:oidc.now})};})():null;
  const business=new BusinessLedger(control),workspaces=new Workspaces(control);
  const previews=new Map();
  const html=readFileSync(new URL('./console.html',import.meta.url));
  return createServer(async(req,res)=>{
    const send=(status,data,type='application/json')=>{res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'"});res.end(type==='application/json'?JSON.stringify(data):data);};
    try {
      if(req.headers.host!==`127.0.0.1:${req.socket.localPort}`)throw new Fault(403,'Use the loopback endpoint');
      const origin='http://'+req.headers.host;
      if(req.headers.origin && req.headers.origin!==origin)throw new Fault(403,'Cross-origin request rejected');
      const path=new URL(req.url,origin).pathname;
      if(req.method==='GET'&&path==='/health')return send(200,{status:'ready',schema:'hackasandbox.sovereign.v1'});
      if(req.method==='GET'&&path.startsWith('/preview/')){const entry=previews.get(path.slice(9));if(!entry||entry.expires<=Date.now())throw new Fault(404,'Preview expired; open a fresh preview');res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; frame-ancestors 'self'; base-uri 'none'; object-src 'none'",'Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'});return res.end(entry.html);}
      if(req.method==='GET'&&path==='/builder')return send(200,readFileSync(new URL('./builder.html',import.meta.url)),'text/html; charset=utf-8');
      if(req.method==='GET'&&path==='/builder.mjs')return send(200,readFileSync(new URL('./builder.mjs',import.meta.url)),'text/javascript');
      if(req.method==='GET'&&path==='/builder.css')return send(200,readFileSync(new URL('./builder.css',import.meta.url)),'text/css');
      if(req.method==='GET'&&path==='/')return send(200,html,'text/html; charset=utf-8');
      if(req.method==='GET'&&path.startsWith('/local-model/'))return await serveAsset(webllmAssets,path,req,res);
      if(req.method==='GET'&&path==='/webllm.mjs')return send(200,readFileSync(new URL('./webllm.mjs',import.meta.url)),'text/javascript');
      if(req.method==='GET'&&path==='/console.mjs')return send(200,readFileSync(new URL('./console.mjs',import.meta.url)),'text/javascript');
      const auth=req.headers.authorization??'';
      let principal=principals.find(p=>equal(auth,'Bearer '+p.token));
      if(!principal&&oidcVerifier&&auth.startsWith('Bearer ')){
        const claims=await verifyIdToken(auth.slice(7),{issuer:oidcVerifier.issuer,audience:oidcVerifier.audience,jwks:oidcVerifier.jwks});
        principal=principalFromClaims(claims);
      }
      if(!principal)throw new Fault(401,'Authentication required');
      if(principal.integrationOnly){
        const evidence=path.match(/^\/v1\/evidence\/bugython\/([0-9a-f-]{36})$/);
        if(req.method!=='GET'||(path!=='/v1/status/bugython'&&!evidence))throw new Fault(403,'Integration token is read-only and endpoint-bound');
        if(evidence){
          const task=control.get(evidence[1]);
          if(task.spec.project!==principal.projects[0])throw new Fault(403,'Evidence belongs to a different project');
          if(!task.receipt)throw new Fault(409,'No signed evidence for this task');
          const artifacts=control.artifacts(task.id);
          if(artifacts.length>20||artifacts.reduce((n,a)=>n+Buffer.byteLength(a.content),0)>500000)throw new Fault(409,'Evidence exceeds authorized bound');
          return send(200,{schema:'hackasandbox.bugython.artifacts.v1',project:principal.projects[0],
            taskId:task.id,manifestDigest:task.receipt.manifestDigest,artifacts});
        }
        const tasks=control.listProject(principal.projects[0]).map(t=>({
          id:t.id,spec:t.spec,state:t.state,created:t.created,deadline:t.deadline,receipt:t.receipt
        }));
        return send(200,{schema:'hackasandbox.bugython.status.v1',project:principal.projects[0],
          executionEnabled:false,assurance:'control-plane metadata only; execution not qualified by this endpoint',
          trust:control.registry().keys.map(({keyId,publicKey,status})=>({keyId,publicKey,status})),tasks});
      }
      const role=principal.role;
      const isWorker=path.startsWith('/v1/worker/');if((role==='worker')!==isWorker)throw new Fault(403,'Role is not permitted');
      const scopeFor=(method,p)=>p.startsWith('/v1/worker/')?'worker':method==='GET'?'read':p.endsWith('/approve')||p==='/v1/keys/rotate'||p==='/v1/keys/revoke'?'approve':p.endsWith('/export')?'export':'write';
      if(!principal.scopes.has(scopeFor(req.method,path)))throw new Fault(403,'Token scope is not permitted for this route');
      if(principal.projects&&!/^\/v1\/(status|tasks|audit)(\/|$)/.test(path))throw new Fault(403,'Project-scoped tokens cannot use this route');
      const installationOnly=()=>{if(principal.projects)throw new Fault(403,'Installation token required for this route');};
      const projectAllowed=project=>!principal.projects||principal.projects.includes(project);
      const guardTask=id=>{const task=control.get(id);if(!projectAllowed(task.spec.project))throw new Fault(403,'Project is not permitted for this token');return task;};
      let input={};
      if(req.method==='POST') {
        if(req.headers['content-type']?.split(';')[0]!=='application/json')throw new Fault(415,'JSON required');
        let size=0;const chunks=[];for await(const c of req){size+=c.length;if(size>700000)throw new Fault(413,'Body too large');chunks.push(c);}
        try{input=JSON.parse(Buffer.concat(chunks));}catch{throw new Fault(400,'Invalid JSON');}
        if(!input||typeof input!=='object'||Array.isArray(input))throw new Fault(400,'JSON object required');
      }
      if(req.method==='GET'&&path==='/v1/status')return send(200,{name:'HackaSandbox Sovereign OS',brand:'CodesByFebin',execution:'offline_worker_available; operator_configuration_required',inference:inference.configured?'local_endpoint_configured; live_model_unverified':'not_configured',localModels:inference.models,zkProof:'not_connected',integrations:{opencode:'adapter_contract',metabos:'local_invoice_stock_ledger; upstream_not_connected',metapen:'local_source_review; upstream_not_connected',webllm:webllmAssets&&webllmConfig?'local_assets_configured; device_unverified':'assets_not_configured'},webllmConfig,tasks:control.list().filter(t=>projectAllowed(t.spec.project)),publicKey:control.publicKey,keyId:control.keyId,trust:control.registry().keys.map(k=>({keyId:k.keyId,publicKey:k.publicKey,status:k.status}))});
      if(req.method==='GET'&&path==='/v1/integrations')return send(200,{builder:{status:'implemented',route:'/builder'},localInference:{configured:inference.configured,models:inference.models,assurance:'configuration_only; model_not_probed'},browserInference:{configured:Boolean(webllmAssets&&webllmConfig),assurance:'device_unverified'},paymentVerification:{configured:paymentVerification.configured,networks:paymentVerification.networks,settlementEnabled:false},security:{sourceReview:'implemented',remoteScans:'not_connected'},evidence:{signedManifests:true,artifactByteVerification:true,zkProof:'not_generated'}});
      if(req.method==='POST'&&path==='/v1/payments/verify')return send(200,await paymentVerification.verify(input));
      if(req.method==='GET'&&path==='/v1/workspaces')return send(200,{workspaces:workspaces.list(),templates:templates.map(({id,name,description})=>({id,name,description})),specialists:Object.keys(specialists),models:inference.models});
      if(req.method==='POST'&&path==='/v1/workspaces')return send(201,workspaces.create(input));
      const workspaceRoute=path.match(/^\/v1\/workspaces\/([0-9a-f-]{36})(?:\/(save|chat|apply|preview|reject))?$/);
      if(workspaceRoute){const [,id,action]=workspaceRoute;if(req.method==='GET'&&!action)return send(200,workspaces.get(id));if(req.method==='POST'){if(action==='preview'){for(const [key,entry]of previews)if(entry.expires<=Date.now())previews.delete(key);if(previews.size>=100)throw new Fault(429,'Preview limit reached; wait one minute');const cap=randomUUID();previews.set(cap,{html:previewDocument(workspaces.row(id).files),expires:Date.now()+60000});return send(200,{url:'/preview/'+cap,expiresIn:60});}if(action==='save')return send(200,workspaces.save(id,input));if(action==='reject')return send(200,workspaces.reject(id,input));if(action==='apply')return send(200,workspaces.apply(id,input));if(action==='chat')return send(200,await workspaces.chat(id,input,inference));}}
      if(req.method==='POST'&&path==='/v1/inference')return send(200,await inference.generate(input));
      if(req.method==='GET'&&path==='/v1/business')return send(200,business.list());
      if(req.method==='POST'&&path==='/v1/business/stock')return send(200,business.stock(input));
      if(req.method==='POST'&&path==='/v1/business/invoices')return send(201,business.draft(input));
      if(req.method==='POST'&&path==='/v1/security/review')return send(200,reviewSource(input));
      const invoice=path.match(/^\/v1\/business\/invoices\/([0-9a-f-]{36})\/(approve|commit|reset-approval)$/);
      if(invoice&&req.method==='POST'){const [,id,action]=invoice;return send(200,action==='approve'?business.approve(id,input):action==='commit'?business.commit(id,input):business.resetApproval(id));}
      if(req.method==='GET'&&path==='/v1/audit'){const rows=control.audit();if(!principal.projects)return send(200,rows);const projects=control.taskProjects();return send(200,rows.filter(r=>projectAllowed(projects[r.task])));}
      if(req.method==='GET'&&path==='/v1/audit/checkpoint'){installationOnly();return send(200,control.checkpoint());}
      if(req.method==='POST'&&path==='/v1/audit/verify'){installationOnly();return send(200,control.verifyCheckpoint(input));}
      if(req.method==='GET'&&path==='/v1/keys'){installationOnly();return send(200,{keyId:control.keyId,publicKey:control.publicKey,registry:control.registry()});}
      if(req.method==='POST'&&path==='/v1/keys/rotate'){installationOnly();return send(200,control.rotateKey(input));}
      if(req.method==='POST'&&path==='/v1/keys/revoke'){installationOnly();return send(200,control.revokeKey(input.keyId,input));}
      if(req.method==='POST'&&path==='/v1/artifact-keys/rotate'){installationOnly();return send(200,control.rotateArtifactKey());}
      if(req.method==='POST'&&path==='/v1/tasks'){if(!projectAllowed(input.project))throw new Fault(403,'Project is not permitted for this token');return send(201,control.create(input));}
      if(req.method==='POST'&&path==='/v1/worker/claim')return send(200,control.claim(input.modules,input.modes));
      const m=path.match(/^\/v1\/(worker\/)?tasks\/([0-9a-f-]{36})(?:\/(heartbeat|finish|lease-status|approve|export|cancel|artifacts))?$/);
      if(m){const [,worker,id,action]=m;
        if(!worker)guardTask(id);
        if(!worker&&action==='artifacts'&&req.method==='GET')return send(200,control.artifacts(id));
        if(!worker&&!action&&req.method==='GET')return send(200,control.get(id));
        if(req.method==='POST'){
          if(worker&&action==='lease-status'){try{control.lease(id,input.lease);return send(200,{active:true});}catch(e){if(e instanceof Fault&&[404,409].includes(e.status))return send(200,{active:false});throw e;}}
          if(worker&&action==='heartbeat')return send(200,control.heartbeat(id,input.lease));
          if(worker&&action==='finish')return send(200,control.finish(id,input.lease,input));
          if(!worker&&action==='cancel')return send(200,control.cancel(id));
          if(!worker&&action==='approve')return send(200,control.approve(id,input));
          if(!worker&&action==='export')return send(200,control.consume(id,input));
        }
      }
      throw new Fault(404,'Not found');
    }catch(e){if(res.headersSent){res.destroy();return;}send(e.status??500,{error:e instanceof Fault?e.message:'Internal error'});}
  });
}
if(process.argv[1]===fileURLToPath(import.meta.url)) {
  const port=Number(process.env.SOVEREIGN_PORT??8788);
  const control=new Control(process.env.SOVEREIGN_DATA??'sovereign/data');
  const oidc=process.env.SOVEREIGN_OIDC_ISSUER&&process.env.SOVEREIGN_OIDC_AUDIENCE&&process.env.SOVEREIGN_OIDC_JWKS_URI?{issuer:process.env.SOVEREIGN_OIDC_ISSUER,audience:process.env.SOVEREIGN_OIDC_AUDIENCE,jwksUri:process.env.SOVEREIGN_OIDC_JWKS_URI}:null;
  const app=server(control,{operatorToken:process.env.SOVEREIGN_OPERATOR_TOKEN,workerToken:process.env.SOVEREIGN_WORKER_TOKEN,bugython:process.env.SOVEREIGN_BUGYTHON_TOKEN||process.env.SOVEREIGN_BUGYTHON_PROJECT?{token:process.env.SOVEREIGN_BUGYTHON_TOKEN,project:process.env.SOVEREIGN_BUGYTHON_PROJECT}:null,oidc,paymentVerification:new PaymentVerification({url:process.env.SOVEREIGN_X402_URL,networks:(process.env.SOVEREIGN_X402_NETWORKS??'').split(',').filter(Boolean)}),inference:new PrivateInference({url:process.env.SOVEREIGN_OLLAMA_URL,models:(process.env.SOVEREIGN_LOCAL_MODELS??'').split(',').filter(Boolean)}),webllmAssets:process.env.SOVEREIGN_WEBLLM_ASSETS,webllmConfig:process.env.SOVEREIGN_WEBLLM_CONFIG?JSON.parse(readFileSync(process.env.SOVEREIGN_WEBLLM_CONFIG,'utf8')):null});
  app.requestTimeout=30000;app.headersTimeout=10000;
  app.listen(port,'127.0.0.1',()=>console.log(`HackaSandbox Sovereign OS: http://127.0.0.1:${port}`));
  const timer=setInterval(()=>control.transaction(()=>control.expire()),5000);timer.unref();
  for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>{clearInterval(timer);app.close(()=>{control.close();process.exit(0);});});
}
