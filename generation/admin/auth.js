export function adminSession({signIn,signOut,status,onSignIn,onSignOut}) {
 const storageKey='narrivoy-admin-sign-in';
 let credential;
 let accountId;
 let configuration;

 function end(message) {
  credential=undefined;
  accountId=undefined;
  try {sessionStorage.removeItem(storageKey);} catch { /* Signing out still clears the in-memory session. */ }
  signIn.hidden=false;
  signOut.hidden=true;
  onSignOut();
  status.textContent=message;
 }

 async function request(url,options={}) {
  const current=credential;
  const response=await fetch(url,{
   ...options,headers:{...options.headers,Authorization:`Bearer ${current}`},cache:'no-store',
  });
  if(current!==credential) throw new DOMException('Sign-in changed','AbortError');
  if(response.ok) return response;
  const {error}=await response.json().catch(()=>({}));
  const message=error||'The request could not be completed.';
  if(response.status===401) end('Your sign-in expired. Sign in again.');
  if(response.status===403) end(accountId?`${message}. Your account ID is ${accountId}.`:message);
  throw Error(status.textContent && [401,403].includes(response.status)?status.textContent:message);
 }

 async function signedIn({credential:token}) {
  credential=token;
  accountId=undefined;
  status.textContent='Checking administrator access…';
  try {
   const profile=await (await request(configuration.hosted?'/admin/auth/profile':'/me',{method:'POST'})).json();
   if(credential!==token) return;
   accountId=profile.accountId;
   if(!profile.isAdmin) {
    end(`This account needs administrator access. Your account ID is ${accountId}.`);
    return;
   }
   signIn.hidden=true;
   try {sessionStorage.setItem(storageKey,token);} catch { /* Private browser settings may disable storage. */ }
   signOut.hidden=false;
   status.textContent='';
   await onSignIn(configuration);
  } catch(error) {
   if (credential===token && error.name!=='AbortError') end(error.message);
  }
 }

 async function initialize() {
  try {
   const response=await fetch('/admin/auth/config');
   if(!response.ok) throw Error('Could not load Google sign-in. Refresh the page to retry.');
   configuration=await response.json();
   const {clientId}=configuration;
   if(!clientId) throw Error('Google sign-in is unavailable for this server.');
   const script=document.createElement('script');
   script.src='https://accounts.google.com/gsi/client';
   script.onload=()=>{
    google.accounts.id.initialize({client_id:clientId,callback:signedIn});
    google.accounts.id.renderButton(signIn,{theme:'outline',size:'large',text:'signin_with'});
    let retained;
    try {retained=sessionStorage.getItem(storageKey);} catch { /* A blocked store leaves Google sign-in available. */ }
    if(retained)void signedIn({credential:retained});
    else status.textContent='';
   };
   script.onerror=()=>{status.textContent='Could not load Google sign-in. Refresh the page to retry.';};
   document.head.append(script);
  } catch(error) {status.textContent=error.message;}
 }

 signOut.addEventListener('click',()=>end('Signed out.'));
 void initialize();
 return {request,isSignedIn:()=>Boolean(credential)};
}
