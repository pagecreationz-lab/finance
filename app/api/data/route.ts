import { access, requirePermission, actionPermission } from '@/lib/rbac';
import { validSignature, validDate } from '@/lib/collection-records';
import {loanNumber} from '@/lib/loan-number';
import {approvedPenalty} from '@/lib/penalties';
import {UPFRONT_MODEL,isUpfrontModel,upfrontTerms,upfrontInterest} from '@/lib/upfront-loan';
import {loanSummary,monthlyTerms,flatInterest,installmentDates,refreshFlatLoan,dueCollectionAmount} from '@/lib/loan-calculation';
import { getSupabaseAdmin, hasSupabaseConfig } from '@/lib/supabase-admin';
import { AuthError, hashPassword, requireAdmin, requireSession, type AppSession } from '@/lib/auth';
import { mutateLocalStore, readLocalStore, type LocalFinanceData, type StoredAuditLog, type StoredCollection, type StoredLoan, type StoredUser } from '@/lib/local-data-store';
import { createAuditLog, type AuditAction } from '@/lib/audit-log';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type DbError = { message:string } | null;
class ApiError extends Error { constructor(message:string, public status=400){super(message)} }
const n=(value:unknown)=>Number(value)||0;
const ok=(error:DbError)=>{if(error)throw new Error(error.message)};
const hasSupabase=hasSupabaseConfig;
const isLocalRequest=(request:Request)=>['localhost','127.0.0.1','::1'].includes(new URL(request.url).hostname);
const useLocalStore=(request:Request)=>!hasSupabase()&&(process.env.NODE_ENV!=='production'||isLocalRequest(request));
const fail=(error:unknown)=>{
  const message=error instanceof Error?error.message:'Database request failed';
  const status=error instanceof AuthError?error.status:error instanceof ApiError?error.status:message.startsWith('Supabase is not configured')?503:500;
  return Response.json({error:message},{status});
};

function snapshot(users:StoredUser[], loanRows:StoredLoan[], collectionRows:StoredCollection[], auditRows:StoredAuditLog[] = [], penalties:import('@/lib/penalties').PenaltyRequest[] = []) {
  const userById=new Map(users.map(user=>[user.id,user])),loanById=new Map(loanRows.map(loan=>[loan.id,loan]));
  const customers=users.filter(user=>user.role==='customer').map(user=>{
    const active=loanRows.filter(loan=>loan.customer_id===user.id&&!['closed','foreclosed'].includes(loan.status));
    return {id:user.id,name:user.name,phone:user.phone,email:user.email,occupation:user.occupation||null,username:user.username||'',assigned_agent_id:user.assigned_agent_id,agent_name:user.assigned_agent_id?userById.get(user.assigned_agent_id)?.name||null:null,active_loans:active.length,outstanding:active.reduce((sum,loan)=>sum+n(loan.balance),0),kyc:'Verified'};
  });
  const loans=loanRows.map(loan=>{
    const customer=userById.get(loan.customer_id);
    const receiptPaid=collectionRows.filter(item=>item.loan_id===loan.id).reduce((sum,item)=>sum+n(item.amount)-n(item.penalty_amount),0);
    const calculated=loanSummary(loan);
    return {...loan,...calculated,approved_penalty:approvedPenalty(penalties,loan.id),next_collection_amount:loan.manual_monthly||['daily','weekly'].includes(loan.repayment_frequency)?0:Number(('due_through_today' in calculated?calculated.due_through_today:0)||0)>0?Number(('due_through_today' in calculated?calculated.due_through_today:0)||0)+approvedPenalty(penalties,loan.id):0,customer_name:customer?.name||'Unknown customer',phone:customer?.phone||'',assigned_agent_id:customer?.assigned_agent_id||null,agent_name:customer?.assigned_agent_id?userById.get(customer.assigned_agent_id)?.name||null:null,paid:receiptPaid+(loan.status==='foreclosed'?n(loan.foreclosure_amount):0)};
  });
  const collections=collectionRows.map(item=>{
    const loan=loanById.get(item.loan_id),customer=loan?userById.get(loan.customer_id):undefined;
    return {...item,customer_name:customer?.name||'Unknown customer',agent_name:item.collected_by_name||userById.get(item.agent_id||'')?.name||'Unknown collector',loan_balance:loan?.balance||0};
  });
  const agents=users.filter(user=>user.role==='agent').map(agent=>({id:agent.id,name:agent.name,phone:agent.phone,email:agent.email,username:agent.username||'',assigned:users.filter(user=>user.role==='customer'&&user.assigned_agent_id===agent.id).length,collected:collectionRows.filter(item=>item.agent_id===agent.id).reduce((sum,item)=>sum+n(item.amount),0)}));
  const summary={customer_count:customers.length,loan_count:loans.length,disbursed:loanRows.reduce((sum,loan)=>sum+n(loan.principal),0),outstanding:loanRows.filter(loan=>loan.status!=='closed').reduce((sum,loan)=>sum+n(loan.balance),0),collected:collectionRows.reduce((sum,item)=>sum+n(item.amount),0),agent_count:agents.length};
  return {customers,loans,collections,agents,summary,audit_logs:[...auditRows].sort((a,b)=>b.created_at-a.created_at)};
}

function scopeRows(data:LocalFinanceData,session:AppSession):LocalFinanceData{
  if(session.role==='admin'||session.role==='manager')return {...data,audit_logs:session.role==='admin'?data.audit_logs:[]};
  if(session.role==='agent'){
    const customerIds=new Set(data.users.filter(user=>user.role==='customer'&&user.assigned_agent_id===session.id).map(user=>user.id));
    const loanIds=new Set(data.loans.filter(loan=>customerIds.has(loan.customer_id)).map(loan=>loan.id));
    return {users:data.users.filter(user=>user.id===session.id||customerIds.has(user.id)),loans:data.loans.filter(loan=>loanIds.has(loan.id)),collections:data.collections.filter(item=>loanIds.has(item.loan_id)),audit_logs:[]};
  }
  const customer=data.users.find(user=>user.id===session.id&&user.role==='customer');
  const loanIds=new Set(data.loans.filter(loan=>loan.customer_id===session.id).map(loan=>loan.id));
  return {users:data.users.filter(user=>user.id===session.id||user.id===customer?.assigned_agent_id),loans:data.loans.filter(loan=>loanIds.has(loan.id)),collections:data.collections.filter(item=>loanIds.has(item.loan_id)),audit_logs:[]};
}

async function localAction(body:Record<string,unknown>,session:AppSession) {
  const action=String(body.action||''),now=Math.floor(Date.now()/1000);
  await mutateLocalStore((data:LocalFinanceData)=>{
    if(action==='create_customer'){
      if(!String(body.name||'').trim()||!String(body.phone||'').trim())throw new ApiError('Name and mobile number are required');
      data.users.push({id:String(body._entity_id),name:String(body.name).trim(),phone:String(body.phone).trim(),email:String(body.email||'').trim()||null,role:'customer',occupation:String(body.occupation).trim(),assigned_agent_id:String(body.agent_id||'')||null,created_at:now,username:null,password_hash:null});
    } else if(action==='update_customer'){
      const user=data.users.find(item=>item.id===String(body.id)&&item.role==='customer');if(!user)throw new ApiError('Customer not found',404);
      user.occupation=String(body.occupation).trim();user.name=String(body.name||'').trim();user.phone=String(body.phone||'').trim();user.email=String(body.email||'').trim()||null;
    } else if(action==='delete_customers'){
      const ids=Array.isArray(body.ids)?body.ids.map(String):[];
      const blocked=new Set(data.loans.filter(loan=>ids.includes(loan.customer_id)&&(n(loan.balance)>0||!['closed','foreclosed'].includes(loan.status))).map(loan=>loan.customer_id));
      const targets=data.users.filter(user=>user.role==='customer'&&ids.includes(user.id));
      body.deleted_ids=targets.filter(user=>!blocked.has(user.id)).map(user=>user.id);
      body.blocked_ids=targets.filter(user=>blocked.has(user.id)).map(user=>user.id);
      targets.forEach(user=>{if(!blocked.has(user.id)){user.role='archived_customer';user.assigned_agent_id=null;}});
    } else if(action==='assign_customer'){
      const customer=data.users.find(item=>item.id===String(body.customer_id)&&item.role==='customer');if(!customer)throw new ApiError('Customer not found',404);
      const agentId=String(body.agent_id||'')||null;
      if(agentId&&!data.users.some(item=>item.id===agentId&&item.role==='agent'))throw new ApiError('Agent not found',404);
      customer.assigned_agent_id=agentId;
    } else if(action==='create_loan'){
      const principal=Number(body.principal),customerId=String(body.customer_id||'');
      if(!customerId||!Number.isFinite(principal)||principal<=0)throw new ApiError('Customer and valid principal are required');
      if(!data.users.some(item=>item.id===customerId&&item.role==='customer'))throw new ApiError('Customer not found',404);
      data.loans.push({id:String(body._entity_id),customer_id:customerId,principal,balance:principal,interest_type:String(body.interest_type||'fixed'),interest_rate:Number(body.interest_rate||0),repayment_frequency:String(body.repayment_frequency||'monthly'),given_date:String(body.given_date),...(body.manual_monthly?{manual_monthly:true}:{}),end_date:body.end_date?String(body.end_date):null,next_due_date:String(body.next_due_date),security_type:String(body.security_type||'asset'),security_file_key:String(body.security_file_key||'')||null,remarks:String(body.remarks||'')||null,status:'active'});
    } else if(action==='create_collection'){
      const amount=Number(body.amount),loanId=String(body.loan_id||''),loan=data.loans.find(item=>item.id===loanId);
      if(!loanId||!Number.isSafeInteger(amount)||amount<=0)throw new ApiError('Loan and valid collection amount are required');
      if(!loan)throw new ApiError('Loan not found',404);if(session.role==='agent'&&!data.users.some(user=>user.id===loan.customer_id&&user.assigned_agent_id===session.id))throw new AuthError('This customer is not assigned to you',403);
      const flexible=['daily','weekly'].includes(loan.repayment_frequency);
      const approved=approvedPenalty(data.penalty_requests,loanId);
      if(!flexible&&Number(body.manual_penalty||0))throw new ApiError('Additional penalty is only available on daily and weekly loans.');
      if(body.expected_approved!==undefined&&body.expected_approved!==approved)throw new ApiError('Approved charges changed. Reopen the collection form.');
      const penalty=approved+Number(body.manual_penalty||0);
      if(amount<=penalty)throw new ApiError('Enter a positive loan payment in addition to the penalty.');
      if(['closed','foreclosed'].includes(loan.status))throw new ApiError('Loan is closed');if(amount>n(loan.balance)+penalty)throw new ApiError('Collection cannot exceed the outstanding balance plus approved penalties');
      if(!flexible&&((session.role==='agent'&&!loan.manual_monthly)||penalty>0)){
        let expected:number;try{expected=dueCollectionAmount(loan)+penalty}catch(error){throw new ApiError(error instanceof Error?error.message:'Invalid loan schedule')}
        if(amount!==expected)throw new ApiError(`Collect exactly ₹${expected}: all unpaid installments due through today plus approved penalties. Refresh the loan before retrying.`);
      }
      data.collections.unshift({id:String(body._entity_id),loan_id:loanId,agent_id:session.role==='agent'?session.id:null,collected_by_name:session.name,amount,penalty_amount:penalty,method:String(body.method||'Cash'),proof_file_key:String(body.proof_file_key||'')||null,remarks:String(body.remarks||'')||null,collected_at:now,customer_signature:validSignature(body.customer_signature)?body.customer_signature:null,signature_at:validSignature(body.customer_signature)?now:null});
      for(const p of data.penalty_requests||[])if(p.loan_id===loanId&&p.status==='approved'){p.status='collected';p.receipt_id=String(body._entity_id);}
      body.penalty_amount=penalty;body.installment_amount=amount-penalty;
      loan.balance=n(loan.balance)-(amount-penalty);if(loan.balance<=0)loan.status='closed';
    } else if(action==='foreclose_loan'){
      if((data.penalty_requests||[]).some(p=>p.loan_id===body.id&&['pending','approved'].includes(p.status)))throw new ApiError('Resolve pending penalties and collect approved penalties before foreclosure.');
      const loan=data.loans.find(item=>item.id===String(body.id));if(!loan)throw new ApiError('Loan not found',404);if(loan.status==='closed'||loan.status==='foreclosed')throw new ApiError('Only an open loan can be foreclosed');
      const originalBalance=n(loan.balance),amount=Number(body.amount),remarks=String(body.remarks||'').trim();if(!Number.isFinite(amount)||!Number.isInteger(amount)||amount<0||amount>originalBalance)throw new ApiError('Settlement amount must be a whole-rupee value between zero and the outstanding balance');if(!remarks)throw new ApiError('Foreclosure remarks are required');
      body.waived_amount=originalBalance-amount;body.original_balance=originalBalance;loan.foreclosed_at=now;loan.foreclosure_amount=amount;loan.foreclosure_waived=originalBalance-amount;loan.foreclosure_proof_file_key=String(body.proof_file_key||'')||null;loan.foreclosure_remarks=remarks;loan.foreclosed_by=session.name;loan.reopened_at=null;loan.reopen_reason=null;loan.reopened_by=null;loan.balance=0;loan.status='foreclosed';
    } else if(action==='reopen_loan'){
      const loan=data.loans.find(item=>item.id===String(body.id));if(!loan)throw new ApiError('Loan not found',404);if(loan.status!=='foreclosed')throw new ApiError('Only a foreclosed loan can be reopened');
      const reason=String(body.reason||'').trim();if(!reason)throw new ApiError('A reopen reason is required');const restored=n(loan.foreclosure_amount)+n(loan.foreclosure_waived);const customer=data.users.find(user=>user.id===loan.customer_id);if(customer?.role==='archived_customer')customer.role='customer';body.restored_balance=restored;body.previous_foreclosure={amount:loan.foreclosure_amount,waived:loan.foreclosure_waived,proof:loan.foreclosure_proof_file_key,remarks:loan.foreclosure_remarks,at:loan.foreclosed_at};loan.balance=restored;loan.status=loan.next_due_date<new Date().toISOString().slice(0,10)?'overdue':'active';loan.reopened_at=now;loan.reopen_reason=reason;loan.reopened_by=session.name;
    } else if(action==='update_loan'){
      const loan=data.loans.find(item=>item.id===String(body.id));if(!loan)throw new ApiError('Loan not found',404);if(session.role==='agent'&&!data.users.some(user=>user.id===loan.customer_id&&user.assigned_agent_id===session.id))throw new AuthError('This customer is not assigned to you',403);
      if(body.repayment_frequency!==undefined)loan.repayment_frequency=String(body.repayment_frequency);loan.end_date=body.end_date?String(body.end_date):null;loan.interest_rate=Number(body.interest_rate);loan.next_due_date=String(body.next_due_date);loan.remarks=String(body.remarks||'')||null;
    } else if(action==='update_collection'){
      const id=String(body.id),amount=Number(String(body.amount).replace(/[^0-9.]/g,'')),receipt=data.collections.find(item=>item.id===id);
      if(!Number.isFinite(amount)||amount<=0)throw new ApiError('Valid receipt and amount are required');
      if(!receipt)throw new ApiError('Receipt not found',404);if(receipt.customer_signature)throw new ApiError('Signed receipts cannot be edited.');if(session.role==='agent'&&receipt.agent_id!==session.id)throw new AuthError('You can edit only your own collections',403);
      const loan=data.loans.find(item=>item.id===receipt.loan_id);if(!loan)throw new ApiError('Loan not found',404);if(session.role==='agent'&&!data.users.some(user=>user.id===loan.customer_id&&user.assigned_agent_id===session.id))throw new AuthError('This customer is not assigned to you',403);
      if(loan.status==='foreclosed')throw new ApiError('Reopen the loan before editing its collections');body.loan_id=receipt.loan_id;
      const balance=n(loan.balance)+n(receipt.amount)-amount;if(balance<0)throw new ApiError('Collection cannot exceed the outstanding balance');
      receipt.amount=amount;receipt.method=String(body.method||'Cash');receipt.remarks=String(body.remarks||'')||null;
      loan.balance=balance;loan.status=balance<=0?'closed':loan.status==='closed'?'active':loan.status;
    } else if(action==='delete_agent'){
      const agent=data.users.find(item=>item.id===String(body.id)&&item.role==='agent');if(!agent)throw new ApiError('Active agent not found',404);
      data.users.forEach(user=>{if(user.assigned_agent_id===agent.id)user.assigned_agent_id=null});agent.role='archived_agent';
    } else if(action==='create_agent'){
      const username=String(body.username||'').trim().toLowerCase(),password=String(body.password||'');
      if(!String(body.name||'').trim()||!String(body.phone||'').trim()||!username||password.length<8)throw new ApiError('Name, mobile, username and an 8-character password are required');
      if(data.users.some(user=>user.username?.toLowerCase()===username))throw new ApiError('Username is already in use');
      data.users.push({id:String(body._entity_id),name:String(body.name).trim(),phone:String(body.phone).trim(),email:String(body.email||'').trim()||null,role:'agent',assigned_agent_id:null,created_at:now,username,password_hash:hashPassword(password)});
    } else if(action==='update_agent'){
      const agent=data.users.find(item=>item.id===String(body.id)&&item.role==='agent');if(!agent)throw new ApiError('Agent not found',404);
      agent.name=String(body.name||'').trim();agent.phone=String(body.phone||'').trim();agent.email=String(body.email||'').trim()||null;const username=String(body.username||'').trim().toLowerCase();if(username&&data.users.some(item=>item.id!==agent.id&&item.username?.toLowerCase()===username))throw new ApiError('Username is already in use');if(username)agent.username=username;if(String(body.password||''))agent.password_hash=hashPassword(String(body.password));
    } else throw new ApiError('Unknown action');
    data.users.forEach(user=>{if(user.role==='archived_customer'&&data.loans.some(loan=>loan.customer_id===user.id&&(n(loan.balance)>0||!['closed','foreclosed'].includes(loan.status))))user.role='customer';});
    data.audit_logs.unshift(createAuditLog(session,action as AuditAction,body,now));
  });
}

function permittedSnapshot(data:ReturnType<typeof snapshot>,permissions:string[],role:string){
  if(role==='admin'||role==='customer')return data;
  return {...data,customers:permissions.includes('customers')?data.customers:[],loans:permissions.includes('loans')?data.loans:[],collections:permissions.includes('collections')?data.collections:[],agents:permissions.includes('agents')?data.agents:[],summary:{},audit_logs:[]};
}
import {effectiveCollections} from '@/lib/receipt-corrections';
export async function GET(request:Request){
  try{
    const {session,permissions}=await access(request);
    if(useLocalStore(request)){const raw=await readLocalStore();const scoped=scopeRows({...raw,collections:effectiveCollections(raw.collections,raw.receipt_corrections)},session);return Response.json({...permittedSnapshot(snapshot(scoped.users,scoped.loans,scoped.collections,scoped.audit_logs,raw.penalty_requests),permissions,session.role),session},{headers:{'Cache-Control':'no-store','X-FundFlow-Storage':'local-file'}})}
    const db=getSupabaseAdmin();
    const [pr,ur,lr,cr]=await Promise.all([db.from('penalty_requests').select('*').eq('status','approved'),db.from('users').select('*').order('created_at',{ascending:true}),db.from('loans').select('*').order('given_date',{ascending:false}),db.from('collection_ledger').select('*').order('collected_at',{ascending:false})]);
    ok(ur.error);ok(lr.error);ok(cr.error);if(pr.error)throw new Error('Apply the agent penalty approval migration before recording payments.');
    const ar=session.role==='admin'?await db.from('audit_logs').select('*').order('created_at',{ascending:false}).limit(2000):{data:[],error:null};ok(ar.error);
    const scoped=scopeRows({users:(ur.data||[]) as StoredUser[],loans:(lr.data||[]) as StoredLoan[],collections:(cr.data||[]).map(r=>({...r,original_amount:r.amount,amount:r.effective_amount})) as StoredCollection[],audit_logs:(ar.data||[]) as StoredAuditLog[]},session);
    return Response.json({...permittedSnapshot(snapshot(scoped.users,scoped.loans,scoped.collections,scoped.audit_logs,pr.data||[]),permissions,session.role),session},{headers:{'Cache-Control':'no-store','X-FundFlow-Storage':'supabase'}});
  }catch(error){return fail(error)}
}

export async function POST(request:Request){
  try{
    const {session,permissions}=await access(request);const body=await request.json() as Record<string,unknown>,action=String(body.action||'');
    if(action==='create_customer')body._entity_id='customer-'+crypto.randomUUID();else if(action==='create_loan')body._entity_id=String(body.loan_number||'');else if(action==='create_collection')body._entity_id='RC-'+crypto.randomUUID().slice(0,8).toUpperCase();else if(action==='create_agent')body._entity_id='agent-'+crypto.randomUUID();
    const adminActions=new Set(['create_customer','update_customer','delete_customers','assign_customer','create_loan','update_loan','foreclose_loan','reopen_loan','delete_agent','create_agent','update_agent']);
    if(actionPermission[action])requirePermission(permissions,actionPermission[action]);else if(adminActions.has(action)||action==='update_collection')requireAdmin(session);
    if(!adminActions.has(action)&&!['create_collection','update_collection'].includes(action))throw new AuthError('This role cannot perform that action',403);
    if(session.role==='customer')throw new AuthError('Customer accounts are read-only',403);
    if(action==='update_collection')throw new ApiError('Use receipt corrections with a reason. Original receipts cannot be overwritten.');
    if(action==='update_loan'&&body.repayment_frequency!==undefined&&!['daily','weekly','monthly','yearly'].includes(String(body.repayment_frequency)))throw new ApiError('Invalid return basis');
    if(['create_customer','update_customer'].includes(action)&&(!String(body.occupation||'').trim()||String(body.occupation).trim().length>120))throw new ApiError('Customer occupation is required (maximum 120 characters).');
    if(['create_loan','update_loan'].includes(action)){
      let start=body.given_date;
      let oldLoan:StoredLoan|undefined;
      if(action==='update_loan'){
        if(useLocalStore(request)){oldLoan=(await readLocalStore()).loans.find(l=>l.id===String(body.id))}
        else{const existing=await getSupabaseAdmin().from('loans').select('*').eq('id',String(body.id)).single();ok(existing.error);oldLoan=existing.data as StoredLoan}
        if(!oldLoan)throw new ApiError('Loan not found',404);start=oldLoan.given_date;
      }
      const manual=action==='create_loan'?body.repayment_frequency==='monthly':!!oldLoan?.manual_monthly;
      body.manual_monthly=manual;
      if(manual){
        try{
          if(body.repayment_frequency!=='monthly')throw new Error('Monthly loans must retain their return basis.');
          const t=monthlyTerms(String(start),String(body.next_due_date||''),String(body.end_date||''));
          body.end_date=t.end_date;
        }catch(e){throw new ApiError(e instanceof Error?e.message:'Invalid monthly terms')}
      }else if(action==='create_loan'||isUpfrontModel(oldLoan?.interest_model)){
        try{const terms=upfrontTerms(String(start),String(body.repayment_frequency||oldLoan?.repayment_frequency||'monthly'),String(body.end_date||oldLoan?.end_date||''));body.repayment_frequency=terms.repayment_frequency;body.end_date=terms.end_date;body.next_due_date=action==='create_loan'?terms.first_due_date:oldLoan!.next_due_date;upfrontInterest(oldLoan?.principal??Number(body.principal),Number(body.interest_rate??0));}catch(e){throw new ApiError(e instanceof Error?e.message:'Invalid loan terms')}
      }
      if(!manual&&(!validDate(start)||!validDate(body.end_date)||!validDate(body.next_due_date)||body.end_date<start||body.next_due_date<start||(!isUpfrontModel(oldLoan?.interest_model)&&body.next_due_date>body.end_date)))throw new ApiError('Valid start, due and end dates are required. Due date must be between start and end dates.');
      try{
        if(action==='create_loan')body._entity_id=loanNumber(body.loan_number);
        flatInterest(oldLoan?.principal??Number(body.principal),Number(body.interest_rate??0));
        if(!manual&&!isUpfrontModel(oldLoan?.interest_model))installmentDates(String(body.next_due_date),String(body.end_date),String(body.repayment_frequency||oldLoan?.repayment_frequency||'yearly'));
        if(action==='create_loan'&&String(body.interest_type||'fixed')!=='fixed')throw new Error('New loans use flat interest on original principal for the entire term.');
        if(oldLoan)refreshFlatLoan({...oldLoan,interest_rate:Number(body.interest_rate),end_date:body.end_date?String(body.end_date):null,next_due_date:String(body.next_due_date),repayment_frequency:String(body.repayment_frequency||oldLoan.repayment_frequency)},oldLoan);
      }catch(error){throw new ApiError(error instanceof Error?error.message:'Invalid loan terms')}
    }
    if(action==='create_collection'){

      const charge=body.manual_penalty??0;
      if(typeof charge!=='number'||!Number.isSafeInteger(charge)||charge<0||charge>100000000)throw new ApiError('Invalid manual penalty.');
      if(body.customer_signature!=null&&!validSignature(body.customer_signature))throw new ApiError('Invalid customer signature. Please sign again.');
      body.agent_id=session.id;
    }
    if(action==='update_collection'&&!useLocalStore(request)){
      const signed=await getSupabaseAdmin().from('collections').select('customer_signature').eq('id',String(body.id)).single();ok(signed.error);
      if(signed.data?.customer_signature)throw new ApiError('Signed receipts cannot be edited.');
    }
    if(useLocalStore(request)){await localAction(body,session);return Response.json({ok:true,storage:'local-file',deleted_ids:body.deleted_ids,blocked_ids:body.blocked_ids})}
    const db=getSupabaseAdmin(),now=Math.floor(Date.now()/1000);
    if(action==='delete_customers'){
      const ids=Array.isArray(body.ids)?[...new Set(body.ids.map(String))]:[];
      const result=await db.rpc('fundflow_delete_customers',{p_ids:ids,p_event:createAuditLog(session,'delete_customers',body,now)});
      if(result.error)throw new ApiError(result.error.message);
      return Response.json({ok:true,...result.data,storage:'supabase'});
    }
    if(action==='foreclose_loan'||action==='reopen_loan'){
      const record=createAuditLog(session,action,body,now);
      const result=await db.rpc('fundflow_loan_transition',{p_action:action,p_loan_id:String(body.id||''),p_amount:action==='foreclose_loan'?Number(body.amount):null,p_reason:String(action==='reopen_loan'?body.reason||'':body.remarks||'').trim(),p_proof:String(body.proof_file_key||'')||null,p_event:record});
      if(result.error)throw new ApiError(result.error.message);
      return Response.json({ok:true,storage:'supabase'});
    }
    if(action==='create_customer'){if(!String(body.name||'').trim()||!String(body.phone||'').trim())throw new ApiError('Name and mobile number are required');const r=await db.from('users').insert({id:String(body._entity_id),name:String(body.name).trim(),phone:String(body.phone).trim(),email:String(body.email||'')||null,role:'customer',occupation:String(body.occupation).trim(),assigned_agent_id:String(body.agent_id||'')||null,created_at:now,username:null,password_hash:null});ok(r.error)}
    else if(action==='update_customer'){const changes:Record<string,unknown>={occupation:String(body.occupation).trim(),name:String(body.name||''),phone:String(body.phone||''),email:String(body.email||'')||null};const r=await db.from('users').update(changes).eq('id',String(body.id)).eq('role','customer');ok(r.error)}
    else if(action==='assign_customer'){if(body.agent_id){const agent=await db.from('users').select('id').eq('id',String(body.agent_id)).eq('role','agent').maybeSingle();ok(agent.error);if(!agent.data)throw new ApiError('Select an active collection agent');}const r=await db.from('users').update({assigned_agent_id:String(body.agent_id||'')||null}).eq('id',String(body.customer_id)).eq('role','customer');ok(r.error)}
    else if(action==='create_loan'){const principal=Number(body.principal);if(!String(body.customer_id||'')||!Number.isFinite(principal)||principal<=0)return Response.json({error:'Customer and valid principal are required'},{status:400});const r=await db.from('loans').insert({id:String(body._entity_id),customer_id:String(body.customer_id),principal,balance:principal,interest_type:String(body.interest_type||'fixed'),interest_rate:Number(body.interest_rate||0),repayment_frequency:String(body.repayment_frequency||'monthly'),given_date:String(body.given_date),...(body.manual_monthly?{manual_monthly:true}:{}),end_date:body.end_date?String(body.end_date):null,next_due_date:String(body.next_due_date),security_type:String(body.security_type||'asset'),security_file_key:String(body.security_file_key||'')||null,remarks:String(body.remarks||'')||null,status:'active'});ok(r.error)}
    else if(action==='create_collection'){
      const amount=Number(body.amount);
      if(!Number.isSafeInteger(amount)||amount<=0)throw new ApiError('Enter a positive whole-rupee amount');
      const result=await db.rpc(body.manual_penalty!==undefined?'rmv_manual_collection':'rmv_record_collection',{p_actor:session.id,p_role:session.role,p_receipt:{id:String(body._entity_id),loan_id:String(body.loan_id||''),amount,manual_penalty:body.manual_penalty,expected_approved:body.expected_approved,method:String(body.method||'Cash'),proof_file_key:String(body.proof_file_key||''),remarks:String(body.remarks||''),collected_at:now,customer_signature:validSignature(body.customer_signature)?body.customer_signature:null,collected_by_name:session.name},p_event:createAuditLog(session,'create_collection',body,now)});
      ok(result.error);return Response.json({ok:true});
    }
    else if(action==='foreclose_loan'){const id=String(body.id||''),loan=await db.from('loans').select('balance,status').eq('id',id).single();ok(loan.error);if(!loan.data)throw new ApiError('Loan not found',404);if(loan.data.status==='closed'||loan.data.status==='foreclosed')throw new ApiError('Only an open loan can be foreclosed');const originalBalance=n(loan.data.balance),amount=Number(body.amount),remarks=String(body.remarks||'').trim();if(!Number.isFinite(amount)||!Number.isInteger(amount)||amount<0||amount>originalBalance)throw new ApiError('Settlement amount must be a whole-rupee value between zero and the outstanding balance');if(!remarks)throw new ApiError('Foreclosure remarks are required');const result=await db.from('loans').update({balance:0,status:'foreclosed',foreclosed_at:now,foreclosure_amount:amount,foreclosure_waived:originalBalance-amount,foreclosure_proof_file_key:String(body.proof_file_key||'')||null,foreclosure_remarks:remarks,foreclosed_by:session.name,reopened_at:null,reopen_reason:null,reopened_by:null}).eq('id',id);ok(result.error)}
    else if(action==='reopen_loan'){const id=String(body.id||''),loan=await db.from('loans').select('status,foreclosure_amount,foreclosure_waived,next_due_date').eq('id',id).single();ok(loan.error);if(!loan.data)throw new ApiError('Loan not found',404);if(loan.data.status!=='foreclosed')throw new ApiError('Only a foreclosed loan can be reopened');const reason=String(body.reason||'').trim();if(!reason)throw new ApiError('A reopen reason is required');const restored=n(loan.data.foreclosure_amount)+n(loan.data.foreclosure_waived);body.restored_balance=restored;const status=String(loan.data.next_due_date)<new Date().toISOString().slice(0,10)?'overdue':'active';const result=await db.from('loans').update({balance:restored,status,reopened_at:now,reopen_reason:reason,reopened_by:session.name}).eq('id',id);ok(result.error)}
    else if(action==='update_loan'){const r=await db.from('loans').update({end_date:body.end_date?String(body.end_date):null,interest_rate:Number(body.interest_rate),next_due_date:String(body.next_due_date),remarks:String(body.remarks||'')||null,...(body.repayment_frequency!==undefined?{repayment_frequency:String(body.repayment_frequency)}:{})}).eq('id',String(body.id));ok(r.error)}
    else if(action==='update_collection'){const id=String(body.id),amount=Number(String(body.amount).replace(/[^0-9.]/g,''));if(!Number.isFinite(amount)||amount<=0)return Response.json({error:'Valid receipt and amount are required'},{status:400});const existing=await db.from('collections').select('amount,loan_id,agent_id').eq('id',id).single();ok(existing.error);if(!existing.data)return Response.json({error:'Receipt not found'},{status:404});if(session.role==='agent'&&existing.data.agent_id!==session.id)throw new AuthError('You can edit only your own collections',403);const loan=await db.from('loans').select('balance,status').eq('id',existing.data.loan_id).single();ok(loan.error);if(!loan.data)return Response.json({error:'Loan not found'},{status:404});if(loan.data.status==='foreclosed')throw new ApiError('Reopen the loan before editing its collections');body.loan_id=existing.data.loan_id;const balance=n(loan.data.balance)+n(existing.data.amount)-amount;if(balance<0)return Response.json({error:'Collection cannot exceed the outstanding balance'},{status:400});const receipt=await db.from('collections').update({amount,method:String(body.method||'Cash'),remarks:String(body.remarks||'')||null}).eq('id',id);ok(receipt.error);const status=balance<=0?'closed':loan.data.status==='closed'?'active':loan.data.status,update=await db.from('loans').update({balance,status}).eq('id',existing.data.loan_id);ok(update.error)}
    else if(action==='delete_agent'){const id=String(body.id||''),agent=await db.from('users').select('id').eq('id',id).eq('role','agent').maybeSingle();ok(agent.error);if(!agent.data)return Response.json({error:'Active agent not found'},{status:404});const unassign=await db.from('users').update({assigned_agent_id:null}).eq('assigned_agent_id',id);ok(unassign.error);const archive=await db.from('users').update({role:'archived_agent'}).eq('id',id).eq('role','agent');ok(archive.error)}
    else if(action==='create_agent'){const username=String(body.username||'').trim().toLowerCase(),password=String(body.password||'');if(!username||password.length<8)throw new ApiError('Username and an 8-character password are required');const r=await db.from('users').insert({id:String(body._entity_id),name:String(body.name||''),phone:String(body.phone||''),email:String(body.email||'')||null,role:'agent',created_at:now,username,password_hash:hashPassword(password)});ok(r.error)}
    else if(action==='update_agent'){const changes:Record<string,unknown>={name:String(body.name||''),phone:String(body.phone||''),email:String(body.email||'')||null};if(String(body.username||''))changes.username=String(body.username).trim().toLowerCase();if(String(body.password||''))changes.password_hash=hashPassword(String(body.password));const r=await db.from('users').update(changes).eq('id',String(body.id)).eq('role','agent');ok(r.error)}
    else return Response.json({error:'Unknown action'},{status:400});
    const audit=await db.from('audit_logs').insert(createAuditLog(session,action as AuditAction,body,now));ok(audit.error);
    return Response.json({ok:true,storage:'supabase'});
  }catch(error){return fail(error)}
}




