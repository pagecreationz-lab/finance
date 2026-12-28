// Isolated login regression tests. No production database or network access.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),Module=require('node:module'),ts=require('typescript');
const root=path.resolve(__dirname,'..'),temp=fs.mkdtempSync(path.join(os.tmpdir(),'fundflow-login-test-'));
process.env.FUNDFLOW_LOCAL_DATA_PATH=path.join(temp,'data.json');process.env.FUNDFLOW_SESSION_SECRET='test-only-session-secret';process.env.FUNDFLOW_ADMIN_USER=' admin ';process.env.FUNDFLOW_ADMIN_PASSWORD='test-only-password';process.env.NODE_ENV='production';
for(const key of ['NEXT_PUBLIC_SUPABASE_URL','SUPABASE_SECRET_KEY','SUPABASE_SERVICE_ROLE_KEY'])delete process.env[key];
const resolve=Module._resolveFilename;Module._resolveFilename=function(name,...args){return resolve.call(this,name.startsWith('@/')?path.join(root,name.slice(2)):name,...args)};
Module._extensions['.ts']=function(mod,file){mod._compile(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText,file)};
global.fetch=()=>{throw new Error('Network forbidden in test')};
const route=require('../app/api/data/route.ts'),auth=require('../lib/auth.ts'),store=require('../lib/local-data-store.ts'),db=require('../lib/supabase-admin.ts');
const penalties=require('../app/api/penalties/route.ts'),corrections=require('../app/api/receipt-corrections/route.ts');
const admin={id:'super-admin',name:'Admin',role:'admin'},manager={id:'manager-test',name:'Manager',role:'manager'},agent={id:'agent-deepak',name:'Agent',role:'agent'},other={id:'agent-meera',name:'Other',role:'agent'};
function request(body,actor){return new Request('http://localhost/api/penalties',{method:body?'POST':'GET',headers:{'content-type':'application/json',cookie:auth.createSessionCookie(actor,new Request('http://localhost')).split(';')[0]},...(body?{body:JSON.stringify(body)}:{})})}
const call=(body,actor=agent)=>penalties.POST(request(body,actor));
const pay=(amount,actor=agent)=>route.POST(request({action:'create_collection',loan_id:'PENALTY-TEST',amount,method:'Cash'},actor));
const RealDate=Date;let clock=RealDate.parse('2026-11-23T06:00:00Z');global.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[clock]))}static now(){return clock}};
(async()=>{
 const {dueThroughToday}=require('../lib/loan-calculation.ts');
 const base={id:'PENALTY-TEST',customer_id:'customer-arjun',principal:10000,balance:10000,interest_type:'fixed',interest_rate:10,repayment_frequency:'daily',given_date:'2026-11-21',next_due_date:'2026-11-21',security_type:'asset',security_file_key:null,remarks:null,status:'active'};
 await store.mutateLocalStore(d=>{d.users.push({...manager,phone:'123',email:null,assigned_agent_id:null,created_at:1});d.loans.push(base)});
 const loan=(await store.readLocalStore()).loans.find(l=>l.id===base.id);
 assert.equal(dueThroughToday(loan,'2026-11-23'),300);
 assert.equal(dueThroughToday({...loan,balance:9850},'2026-11-23'),150);
 assert.equal(dueThroughToday(loan,'2026-11-20'),0);
 assert.equal(dueThroughToday({...loan,status:'closed'},'2026-11-23'),0);
 assert.equal(dueThroughToday({...loan,repayment_frequency:'weekly',given_date:'2026-11-02'},'2026-11-23'),3000);
 assert.equal(dueThroughToday({...loan,repayment_frequency:'yearly',given_date:'2026-08-23'},'2026-11-23'),2502);
 clock=RealDate.parse('2026-11-22T18:29:59Z');assert.equal(dueThroughToday(loan),200);
 clock=RealDate.parse('2026-11-22T18:30:00Z');assert.equal(dueThroughToday(loan),300);
 const proposal={action:'request',id:crypto.randomUUID(),loan_id:base.id,amount:50,missed_dates:['2026-11-21','2026-11-22'],reason:'Two missed days'};
 assert.equal((await call(proposal,manager)).status,403);assert.equal((await call(proposal,other)).status,400);
 assert.equal((await call(proposal)).status,200);assert.equal((await call({...proposal,id:crypto.randomUUID()})).status,400);
 assert.equal((await call({action:'approve',id:proposal.id})).status,403);
 let snapshot=await (await route.GET(request(null,agent))).json();assert.equal(snapshot.loans.find(l=>l.id===base.id).next_collection_amount,0);
 assert.equal((await call({action:'approve',id:proposal.id},manager)).status,200);
 assert.equal((await call({action:'approve',id:proposal.id},admin)).status,400);
 snapshot=await (await route.GET(request(null,agent))).json();assert.equal(snapshot.loans.find(l=>l.id===base.id).next_collection_amount,0);
 for(const amount of [0,49,50,10051])assert.equal((await pay(amount)).status,400);
 const response=await pay(350);assert.equal(response.status,200,await response.text());
 let data=await store.readLocalStore();assert.equal(data.loans.find(l=>l.id===base.id).balance,9700);assert.equal(data.penalty_requests[0].status,'collected');assert.equal(data.collections[0].penalty_amount,50);
 assert.equal((await pay(9701)).status,400);
 const receipt=data.collections[0];assert.equal((await corrections.POST(request({action:'request',id:crypto.randomUUID(),receipt_id:receipt.id,before_amount:350,amount:0,base_revision:null,reason:'Reverse payment for testing'},admin))).status,400);
 const html=require('../lib/receipt-download.ts').receiptHtml({...receipt,customer_name:'Test'});assert.match(html,/Penalty collected/);assert.match(html,/Installment portion/);
 snapshot=await (await route.GET(request(null,agent))).json();assert.equal(snapshot.loans.find(l=>l.id===base.id).paid,300);assert.equal(snapshot.loans.find(l=>l.id===base.id).next_collection_amount,0);
 await assert.rejects(store.mutateLocalStore(d=>{d.penalty_requests[0].amount=999}),/Invalid penalty transition|immutable/);
 clock=RealDate.parse('2026-11-25T06:00:00Z');
 const next={...proposal,id:crypto.randomUUID(),missed_dates:['2026-11-24']};assert.equal((await call(next)).status,200);assert.equal((await call({action:'reject',id:next.id},admin)).status,200);
 const next2={...next,id:crypto.randomUUID()};assert.equal((await call(next2)).status,200);assert.equal((await call({action:'approve',id:next2.id},admin)).status,200);
 assert.equal((await pay(250,admin)).status,200);data=await store.readLocalStore();assert.equal(data.loans.find(l=>l.id===base.id).balance,9500);
 const direct=(amount,manual_penalty,actor)=>route.POST(request({action:'create_collection',loan_id:base.id,amount,manual_penalty,expected_approved:0,method:'Cash'},actor));
 assert.equal((await direct(525,25,manager)).status,403);
 await store.mutateLocalStore(d=>{d.role_permissions=structuredClone(require('../lib/permissions.ts').defaultPolicy);d.role_permissions.manager.push('create_collection')});
 for(const actor of [agent,manager,admin]){
   assert.equal((await direct(525,25,actor)).status,200);
   assert.equal((await direct(500,-5,actor)).status,400);
 }
 data=await store.readLocalStore();assert.equal(data.loans.find(l=>l.id===base.id).balance,8000);
 assert.equal(data.collections[0].amount,525);assert.equal(data.collections[0].penalty_amount,25);
 console.log('PASS: due-through-today daily/weekly/monthly, partial credits, IST midnight, agent-only penalties, both reviewers, gross amount, overpayment protection, principal and receipts.');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{global.Date=RealDate;fs.rmSync(temp,{recursive:true,force:true})});
