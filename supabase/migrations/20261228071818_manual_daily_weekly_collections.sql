begin;
create or replace function public.rmv_record_collection(p_receipt jsonb,p_actor text,p_role text,p_event jsonb)
returns void language plpgsql security invoker set search_path='' as $$
declare extra numeric; l public.loans;amount_received bigint;penalty bigint;installment bigint;sig jsonb;policy jsonb;
begin
 if p_role is null or p_role not in ('admin','agent','manager') then raise exception 'Forbidden';end if;
 if p_role<>'admin' then
  if not exists(select 1 from public.users where id=p_actor and role=p_role) then raise exception 'Account no longer active';end if;
  select rp.policy into policy from public.role_permissions rp where id=1;
  if not coalesce(policy->p_role ? 'create_collection',false) then raise exception 'Permission denied';end if;
 end if;
 select * into l from public.loans where id=p_receipt->>'loan_id' for update;
 if not found then raise exception 'Loan not found';end if;
 if l.status in ('closed','foreclosed') then raise exception 'Loan is closed';end if;
 if p_role='agent' and not exists(select 1 from public.users where id=l.customer_id and assigned_agent_id=p_actor) then raise exception 'Customer is not assigned to this agent';end if;
 select coalesce(sum(amount),0) into penalty from public.penalty_requests where loan_id=l.id and status='approved';
 extra=coalesce((p_receipt->>'manual_penalty')::numeric,0);
 if extra<0 or extra>100000000 or extra<>trunc(extra) then raise exception 'Invalid manual penalty';end if;
 if extra>0 and l.repayment_frequency not in ('daily','weekly') then raise exception 'Invalid penalty for loan frequency';end if;
 if p_receipt ? 'expected_approved' and (p_receipt->>'expected_approved')::bigint is distinct from penalty then raise exception 'Approved charges changed. Reopen the collection form.';end if;
 penalty=penalty+extra::bigint;
 if (p_receipt->>'amount')::numeric<>trunc((p_receipt->>'amount')::numeric) then raise exception 'Whole rupees required';end if;
 amount_received=(p_receipt->>'amount')::bigint;
 if amount_received is null or amount_received<=penalty or amount_received>l.balance+penalty then raise exception 'Invalid collection amount';end if;
 installment=amount_received-penalty;
 if l.repayment_frequency not in ('daily','weekly') and ((p_role='agent' and not l.manual_monthly) or penalty>0) then
  if installment<>public.rmv_due_through_today(l) then raise exception 'Collect exactly ₹% for all unpaid installments due through today plus approved penalty. Refresh before retrying.',public.rmv_due_through_today(l)+penalty;end if;
 end if;
 sig=nullif(p_receipt->'customer_signature','null'::jsonb);
 insert into public.collections(id,loan_id,agent_id,amount,penalty_amount,method,proof_file_key,remarks,collected_at,customer_signature,signature_at,collected_by_name)
 values(p_receipt->>'id',l.id,case when p_role='agent' then p_actor else null end,amount_received,penalty,p_receipt->>'method',nullif(p_receipt->>'proof_file_key',''),nullif(p_receipt->>'remarks',''),(p_receipt->>'collected_at')::bigint,sig,case when sig is not null then (p_receipt->>'collected_at')::bigint else null end,p_receipt->>'collected_by_name');
 update public.penalty_requests set status='collected',receipt_id=p_receipt->>'id' where loan_id=l.id and status='approved';
 update public.loans set balance=balance-installment,status=case when balance-installment=0 then 'closed' else status end where id=l.id;
 p_event=jsonb_set(p_event,'{metadata}',coalesce(p_event->'metadata','{}'::jsonb)||jsonb_build_object('penalty_amount',penalty,'installment_amount',installment));
 insert into public.audit_logs select * from jsonb_populate_record(null::public.audit_logs,p_event);
end $$;
revoke all on function public.rmv_record_collection(jsonb,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.rmv_record_collection(jsonb,text,text,jsonb) to service_role;

-- The new form uses a separate entry point so an older server cannot silently credit penalties to principal.
create or replace function public.rmv_manual_collection(p_receipt jsonb,p_actor text,p_role text,p_event jsonb)
returns void language sql security invoker set search_path='' as $$
 select public.rmv_record_collection(p_receipt,p_actor,p_role,p_event);
$$;
revoke all on function public.rmv_manual_collection(jsonb,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.rmv_manual_collection(jsonb,text,text,jsonb) to service_role;
commit;
notify pgrst,'reload schema';
