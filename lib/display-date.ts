const india = new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kolkata',day:'2-digit',month:'2-digit',year:'2-digit'});
const time = new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
export function displayDate(value?:string|Date|null){
 if(!value)return '';
 if(typeof value==='string')return value.replace(/^(?:\d{2})(\d{2})-(\d{2})-(\d{2})$/, '$3-$2-$1');
 return Number.isFinite(value.getTime())?india.format(value).replaceAll('/','-'):'';
}
export function displayTime(value:Date){
 return displayDate(value)?displayDate(value)+' '+time.format(value):'';
}
