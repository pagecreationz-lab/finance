'use client';
import {RecordSearch,matchesRecord} from '@/components/record-search';

import {useState} from 'react';
import {SelectedLoanLedger,type LedgerLoan} from './selected-loan-ledger';
export function CollectionLedger({receipts,frequency,loans}:{receipts:{loan_id:string;amount:number;collected_at:number}[];frequency:string;loans:LedgerLoan[]}){
 const [id,setId]=useState('');
 const [query,setQuery]=useState('');
 const matches=loans.filter(l=>matchesRecord(l,query));
 const selected=matches.find(l=>l.id===id)||matches[0];
 return <section className="my-5 rounded-2xl border border-[#dbe5e0] bg-white p-4 sm:p-5">
  <h2 className="mb-4 font-bold capitalize">{frequency==='yearly'?'Monthly':frequency} collection ledger</h2>
  <div className="grid gap-x-4 md:grid-cols-2">
   <RecordSearch value={query} onChange={setQuery}/>
   {selected&&<select aria-label="Ledger customer and loan" value={selected.id} onChange={e=>setId(e.target.value)} className="mb-4 h-10 w-full min-w-0 rounded-xl border border-[#c9dbd2] bg-white px-3 text-sm">
    {matches.map(l=><option key={l.id} value={l.id}>{l.customer_name} · {l.loan_number||l.id} · ₹{Number(l.principal).toLocaleString('en-IN')}</option>)}
   </select>}
  </div>
  {selected?<SelectedLoanLedger embedded key={selected.id} loan={selected} receipts={receipts}/>:<p role="status" className="text-sm text-[#526d60]">{query?'No matching loans.':'No loans in this category.'}</p>}
 </section>;
}
