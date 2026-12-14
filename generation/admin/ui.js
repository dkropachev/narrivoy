const glyphs={
  catalog:'<path d="M3 5h6a3 3 0 0 1 3 3v13a4 4 0 0 0-3-1H3zM21 5h-6a3 3 0 0 0-3 3v13a4 4 0 0 1 3-1h6z"/>',
  runs:'<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 9h8m-8 6h5"/>',
  chart:'<path d="M4 4v16h16M8 15v2m4-7v7m4-11v11"/>',
  plus:'<path d="M12 5v14M5 12h14"/>',search:'<circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4 4"/>',
  right:'<path d="m9 6 6 6-6 6"/>',left:'<path d="m15 6-6 6 6 6"/>',close:'<path d="m6 6 12 12M18 6 6 18"/>',
  download:'<path d="M12 3v12m-4-4 4 4 4-4M4 17v3h16v-3"/>',arrow:'<path d="M5 12h13m-5-5 5 5-5 5"/>',
  info:'<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8v.1"/>',external:'<path d="M14 4h6v6m0-6-9 9m8 0v6H5V5h6"/>',
  sort:'<path d="m7 10 5-5 5 5m-10 4 5 5 5-5"/>',check:'<path d="m5 12 4 4 10-9"/>',refresh:'<path d="M20 11a8 8 0 1 0-2 6m2-11v5h-5"/>'
};
function icon(name){return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${glyphs[name]}</svg>`;}
const escape=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const button=(text,action,options={})=>`<button type="button" class="button ${options.kind??''}" data-action="${action}" ${options.disabled?'disabled':''} ${options.id?`data-id="${escape(options.id)}"`:''} ${options.label?`aria-label="${options.label}"`:''}>${options.icon?icon(options.icon):''}${text}</button>`;
const choice=(val,text,selected)=>`<option value="${escape(val)}" ${selected===val?'selected':''}>${escape(text)}</option>`;
const select=(id,label,all,items,selected)=>`<select id="${id}" aria-label="${label}">${choice('',all,selected)}${items.map(item=>choice(item[0],item[1],selected)).join('')}</select>`;
const note=(message,warning=false)=>`<div class="note ${warning?'warning':''}">${icon('info')}<p>${message}</p></div>`;
const header=(title,intro,cta='')=>`<header class="page-head"><div><h1>${title}</h1><p>${intro}</p></div>${cta}</header>`;
export {icon,escape,button,choice,select,note,header};
