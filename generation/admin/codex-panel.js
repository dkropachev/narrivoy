export function codexPanel(api,isSignedIn,action,onStatus=()=>{}) {
 const $=id=>document.getElementById(id);
 let polling;
 async function refresh(start=false) {
  clearTimeout(polling);
  const {status,code,message}=await api('/codex',start?{}:undefined);
  if (!isSignedIn()) return;
  $('codex-sign-in').hidden=status==='signed-in';
  $('codex-connect').hidden=status!=='signed-out';
  $('codex-device').hidden=status!=='pending'||!code;
  $('codex-code').textContent=code||'';
  $('codex-status').textContent=message||({
   'signed-out':'Connect your ChatGPT account to start or resume book processing.',
   pending:code?'Waiting for Codex sign-in to finish…':'Requesting a Codex sign-in code…',
   busy:'A different administrator is signing in to Codex on the processing worker.',
  })[status]||'';
  onStatus(status);
  if(status==='pending'||status==='busy')polling=setTimeout(()=>action(refresh),2000);
 }
 $('codex-connect').onclick=()=>action(async()=>{
  $('codex-connect').disabled=true;
  try {await refresh(true);} finally {$('codex-connect').disabled=false;}
 });
 return {refresh,reset:()=>{
  clearTimeout(polling);
  $('codex-sign-in').hidden=true;
  $('codex-code').textContent='';
 }};
}
