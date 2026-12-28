begin;
alter table public.loans add column if not exists manual_monthly boolean not null default false;
alter table public.loan_requests add column if not exists manual_monthly boolean not null default false;
alter table public.loan_requests alter column end_date drop not null;
alter table public.loans alter column end_date drop not null;
alter table public.loans drop constraint if exists manual_monthly_terms;
alter table public.loans add constraint manual_monthly_terms check (not manual_monthly or
 (repayment_frequency='monthly' and interest_model='flat_term_v1' and first_due_date is not null
 and first_due_date>=given_date and (end_date is null or end_date>=first_due_date)));
alter table public.loan_requests drop constraint if exists manual_monthly_request_terms;
alter table public.loan_requests add constraint manual_monthly_request_terms check (
 case when manual_monthly then repayment_frequency='monthly' and interest_type='fixed' and next_due_date>=given_date
 else end_date is not null end);

-- Reuse the flat-term calculation for these inserts. Existing requests keep their original model.
drop trigger if exists rmv_monthly_insert on public.loans;
create trigger rmv_monthly_insert before insert on public.loans for each row
 when (new.manual_monthly) execute function public.rmv_calculate_loan();
drop trigger if exists rmv_upfront_loan on public.loans;
create trigger rmv_upfront_loan before insert or update on public.loans for each row
 when (not new.manual_monthly) execute function public.rmv_calculate_upfront_loan();

do $migration$
declare f text; sig text;
begin
 select pg_get_functiondef('public.rmv_calculate_loan()'::regprocedure) into f;
 if position('coalesce(new.end_date,new.first_due_date)' in f)=0 then
  f=replace(f,'new.first_due_date,new.end_date,new.repayment_frequency','new.first_due_date,coalesce(new.end_date,new.first_due_date),new.repayment_frequency');
  f=replace(f,'coalesce(next_date,new.end_date)','coalesce(next_date,new.end_date,new.first_due_date)');
  if position('coalesce(new.end_date,new.first_due_date)' in f)=0 then raise exception 'Unexpected flat loan calculation';end if;
  execute f;
 end if;
 foreach sig in array array['public.rmv_exact_installment(public.loans)','public.rmv_due_through_today(public.loans)'] loop
  select pg_get_functiondef(sig::regprocedure) into f;
  f=replace(f,'coalesce(l.first_due_date,l.next_due_date),l.end_date,l.repayment_frequency','coalesce(l.first_due_date,l.next_due_date),coalesce(l.end_date,l.first_due_date),l.repayment_frequency');
  if position('coalesce(l.end_date,l.first_due_date)' in f)=0 then raise exception 'Unexpected schedule function %',sig;end if;
  execute f;
 end loop;
 select pg_get_functiondef('public.rmv_loan_request(jsonb,text,text,text)'::regprocedure) into f;
 if position('r.manual_monthly' in f)=0 then
  if position('public.rmv_loan_dates(' in f)=0 then raise exception 'Apply monthly_selected_term first';end if;
  f=regexp_replace(f,$pat$if action='submit' then\s+perform public.rmv_upfront_interest$pat$,
   $new$if action='submit' and p_body->>'repayment_frequency'='monthly' then
     perform public.rmv_term_interest((p_body->>'principal')::bigint,(p_body->>'interest_rate')::double precision);
     perform public.rmv_installment_dates((p_body->>'next_due_date')::date,coalesce((p_body->>'end_date')::date,(p_body->>'next_due_date')::date),'monthly');
   elsif action='submit' then
     perform public.rmv_upfront_interest$new$);
  f=replace(f,'created_at,loan_number,new_customer)','created_at,loan_number,new_customer,manual_monthly)');
  f=replace(f,'stamp,number_text,new_borrower)','stamp,number_text,new_borrower,p_body->>''repayment_frequency''=''monthly'')');
  f=replace(f,'insert into public.loans(id,customer_id','insert into public.loans(manual_monthly,id,customer_id');
  f=replace(f,'values(number_text,r.customer_id','values(r.manual_monthly,number_text,r.customer_id');
  if position('values(r.manual_monthly' in f)=0 or position('new_customer,manual_monthly' in f)=0 or position('elsif action=''submit''' in f)=0 then raise exception 'Unexpected loan approval function';end if;
  execute f;
 end if;
 select pg_get_functiondef('public.rmv_record_collection(jsonb,text,text,jsonb)'::regprocedure) into f;
 f=replace(f,'if (p_role=''agent'' or penalty>0) and installment<>','if ((p_role=''agent'' and not l.manual_monthly) or penalty>0) and installment<>');
 if position('not l.manual_monthly' in f)=0 then raise exception 'Unexpected payment function';end if;
 execute f;
end $migration$;
commit;
notify pgrst,'reload schema';