'use client';
import {displayDate} from '@/lib/display-date';

import {loanLedger} from '@/lib/loan-ledger';
export type LedgerLoan={loan_number?:string|null;manual_monthly?:boolean;first_due_date?:string|null;next_due_date?:string;id:string;customer_name:string;repayment_frequency:string;principal:number;balance:number;given_date:string;end_date?:string|null};
type Receipt={loan_id:string;amount:number;collected_at:number};
export function SelectedLoanLedger({loan,receipts,embedded=false}:{embedded?:boolean;loan?:LedgerLoan;receipts:Receipt[]}){
 if(!loan)return null;
 const selected=receipts.filter(r=>r.loan_id===loan.id);
 const frequency=loan.repayment_frequency;
 const rows=loanLedger(selected,frequency,loan.given_date,loan.end_date||loan.given_date,loan.manual_monthly?loan.first_due_date||loan.next_due_date:undefined);
 const money=(v:number)=>'₹'+Number(v).toLocaleString('en-IN');
 return <section className={embedded?"min-w-0":"sm:col-span-2 min-w-0 rounded-xl border border-[#dbe5e0] p-3"}>
  {!embedded&&<div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-bold capitalize">{frequency==="yearly"?"Monthly":frequency} collection ledger</h3><span className="text-sm">From {displayDate(rows[0]?.date||loan.given_date)}</span></div>}
  <p className="my-2 text-xs text-[#71857c]">{loan.customer_name} · Principal {money(loan.principal)} · Balance {money(loan.balance)}. {rows.length} scheduled collections. {!embedded&&"Only saved payments appear here."}</p>
  <div className="max-h-64 overflow-auto"><table className="w-full text-left text-sm"><thead className="sticky top-0 bg-[#f5f9f7]"><tr><th className="p-2">Period</th><th className="p-2">Due date</th><th>Receipts</th><th className="text-right">Collected</th></tr></thead><tbody>{rows.map(r=><tr key={r.label} className="border-t border-[#e4ece8] tabular-nums"><td className="p-2">{r.label}</td><td className="p-2 whitespace-nowrap">{displayDate(r.date)}</td><td>{r.count}</td><td className="text-right">{money(r.amount)}</td></tr>)}</tbody><tfoot><tr className="border-t font-bold"><td className="p-2" colSpan={2}>Total</td><td>{rows.reduce((n,r)=>n+r.count,0)}</td><td className="text-right">{money(rows.reduce((n,r)=>n+r.amount,0))}</td></tr></tfoot></table></div>
 </section>;
}
