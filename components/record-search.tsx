'use client';
import {Search} from 'lucide-react';
type RecordRow={name?:string;customer_name?:string;phone?:string;id:string;loan_number?:string|null;customer_id?:string};
export function matchesRecord(row:RecordRow,query:string,loans?:RecordRow[]){
 const q=query.trim().toLowerCase();
 if(!q)return true;
 const includes=(value?:string|null)=>value?.toLowerCase().includes(q);
 return !!(includes(row.name)||includes(row.customer_name)||includes(row.phone)||includes(row.loan_number)||(!loans&&includes(row.id))||loans?.some(l=>l.customer_id===row.id&&includes(l.loan_number||l.id)));
}
export function RecordSearch({value,onChange}:{value:string;onChange:(s:string)=>void}){
 return <label className="relative mb-4 block w-full max-w-md">
  <Search aria-hidden className="absolute left-3 top-3 size-4 text-[#59756a]"/>
  <input type="search" aria-label="Customer name or loan number" placeholder="Search customer name or loan number" value={value} onChange={e=>onChange(e.target.value)} className="h-10 w-full rounded-xl border border-[#c9dbd2] bg-white pl-10 pr-3 text-sm outline-none focus:border-[#176447] focus:ring-2 focus:ring-[#d5eee2]"/>
 </label>;
}
