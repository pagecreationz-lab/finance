'use client';

import {displayDate} from '@/lib/display-date';
import {CalendarDays} from 'lucide-react';
import * as React from 'react';
import {Calendar} from './calendar';
import {Popover,PopoverContent,PopoverTrigger} from './popover';

// Keep native date values and validation; calculated dates get a calendar preview.
export function DateInput({readOnly,onClick,onKeyDown,...props}:React.ComponentProps<'input'>){
 const [open,setOpen]=React.useState(false);
 const value=typeof props.value==='string'?props.value:'';
 const selected=/^\d{4}-\d{2}-\d{2}$/.test(value)?new Date(value+'T12:00:00'):undefined;
 const picker=(input:HTMLInputElement)=>{try{input.showPicker?.()}catch{/* Native keyboard entry remains available. */}};
 const [draft,setDraft]=React.useState(String(props.defaultValue||''));
 const shown=displayDate(props.value===undefined?draft:value);
 const face=<span className="pointer-events-none absolute inset-0 flex items-center justify-between gap-2 px-3 tabular-nums" aria-hidden="true"><span className={shown?'':'text-[#72877d]'}>{shown||'DD-MM-YY'}</span><CalendarDays size={16}/></span>;
 const wrapper='relative flex w-full items-center cursor-pointer focus-within:ring-2 focus-within:ring-[#70b99c] '+(props.className||'');
 if(!readOnly)return <span className={wrapper}>{face}<input {...props} onChange={e=>{setDraft(e.target.value);props.onChange?.(e)}} className="absolute inset-0 h-full w-full cursor-pointer opacity-0" type="date" onClick={e=>{onClick?.(e);if(!e.defaultPrevented)picker(e.currentTarget)}} onKeyDown={e=>{onKeyDown?.(e);if(!e.defaultPrevented&&(e.key==='Enter'||(e.altKey&&e.key==='ArrowDown'))){e.preventDefault();picker(e.currentTarget)}}}/><span aria-hidden="true" className="invisible">00-00-00</span></span>;
 return <Popover open={open} onOpenChange={setOpen}>
  <PopoverTrigger nativeButton={false} render={<span className={wrapper} role="button" tabIndex={0} aria-label={props['aria-label']||'Calculated date '+shown} onKeyDown={e=>{if(e.key==='Enter'||e.key===' '||(e.altKey&&e.key==='ArrowDown')){e.preventDefault();setOpen(true)}}}><span className="invisible">00-00-00</span>{face}</span>}/>
  <PopoverContent className="w-auto p-2" align="start">
   <p className="max-w-64 px-2 pb-2 text-sm">{selected?'Automatically calculated from the loan schedule.':'Select the start date and monthly end date to calculate this date.'}</p>
   <Calendar mode="single" selected={selected} defaultMonth={selected} disabled captionLayout="dropdown"/>
  </PopoverContent>
 </Popover>;
}
