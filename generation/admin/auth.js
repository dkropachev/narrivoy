export function adminSession({signIn,signOut,status,loading,onSignIn,onSignOut}) {
 const storageKey='narrivoy-admin-sign-in';
 const sessionUrl='/admin/auth/session';
 const sessionHeaders={'X-Narrivoy-Admin':'1'};
 let configuration;
 let session;
 let googleSignIn;
 let signingIn=false;

 function clearRetainedCredential() {
  try {sessionStorage.removeItem(storageKey);} catch { /* Browser settings may disable storage. */ }
 }

 function showSignIn(message='') {
  status.textContent=message;
  session=undefined;
  clearRetainedCredential();
  loading.hidden=true;
  loading.textContent='';
  signOut.hidden=true;
  onSignOut();
  if(!configuration.clientId){
   status.textContent='Google sign-in is unavailable for this server.';
   return;
  }
  googleSignIn??=new Promise((resolve,reject)=>{
   const script=document.createElement('script');
   script.src='https://accounts.google.com/gsi/client';
   script.onload=()=>{
    try {
     google.accounts.id.initialize({client_id:configuration.clientId,callback:signedIn});
     google.accounts.id.renderButton(signIn,{theme:'outline',size:'large',text:'signin_with'});
     resolve();
    } catch(error) {reject(error);}
   };
   script.onerror=reject;
   document.head.append(script);
  }).catch(()=>{
   status.textContent='Could not load Google sign-in. Refresh the page to retry.';
  });
 }

 async function request(url,options={}) {
  const current=session;
  if(!current)throw new DOMException('Sign-in changed','AbortError');
  const auth=current.token?{Authorization:`Bearer ${current.token}`}:sessionHeaders;
  const response=await fetch(url,{...options,headers:{...options.headers,...auth},cache:'no-store'});
  if(current!==session)throw new DOMException('Sign-in changed','AbortError');
  if(response.ok)return response;
  const {error}=await response.json().catch(()=>({}));
  if(current!==session)throw new DOMException('Sign-in changed','AbortError');
  let message=error||'The request could not be completed.';
  if(response.status===401)message='Your sign-in expired. Sign in again.';
  if(response.status===403)message=`${message}. Your account ID is ${current.accountId}.`;
  if([401,403].includes(response.status))showSignIn(message);
  throw Error(message);
 }

 function openWorkspace(profile,token) {
  session={accountId:profile.accountId,token};
  if(token){
   try {sessionStorage.setItem(storageKey,token);} catch { /* Browser settings may disable storage. */ }
  }else clearRetainedCredential();
  loading.hidden=true;
  loading.textContent='';
  signOut.hidden=false;
  status.textContent='';
  onSignIn(configuration);
 }

 async function checkGoogle(token) {
  const response=await fetch(configuration.hosted?'/admin/auth/profile':'/me',{
   method:'POST',headers:{Authorization:`Bearer ${token}`},cache:'no-store',
  });
  if(response.status===401)return 'Your sign-in expired. Sign in again.';
  if(!response.ok)throw Error('Could not check administrator access. Try again.');
  const profile=await response.json();
  if(!profile.isAdmin)return `This account needs administrator access. Your account ID is ${profile.accountId}.`;
  openWorkspace(profile,configuration.hosted?undefined:token);
 }

 async function signedIn({credential:token}) {
  if(signingIn||session)return;
  signingIn=true;
  status.textContent='Checking administrator access…';
  try {status.textContent=await checkGoogle(token)||'';}
  catch(error) {status.textContent=error.message;}
  finally {signingIn=false;}
 }

 async function initialize() {
  try {
   const response=await fetch('/admin/auth/config',{cache:'no-store'});
   if(!response.ok)throw Error('Could not load sign-in. Refresh the page to retry.');
   configuration=await response.json();
   if(configuration.hosted){
    const restored=await fetch(sessionUrl,{cache:'no-store'});
    if(restored.ok){
     openWorkspace(await restored.json());
     return;
    }
    if(restored.status===403){
     showSignIn('This account no longer has administrator access.');
     return;
    }
    if(restored.status!==401)throw Error('Could not check your session. Refresh the page to retry.');
   }
   let retained;
   try {retained=sessionStorage.getItem(storageKey);} catch { /* A blocked store leaves Google sign-in available. */ }
   const message=retained?await checkGoogle(retained):'';
   if(!session)showSignIn(message);
  } catch(error) {
   loading.textContent=error instanceof TypeError?'Could not connect to the back office. Refresh the page to retry.':error.message;
  }
 }

 signOut.addEventListener('click',async()=>{
  signOut.disabled=true;
  try {
   if(configuration.hosted){
    const response=await fetch(sessionUrl,{method:'DELETE',headers:sessionHeaders,cache:'no-store'});
    if(!response.ok)throw Error('Sign-out failed');
   }
   showSignIn('Signed out.');
  } catch {
   loading.textContent='Could not sign out. Try again.';
   loading.hidden=false;
  } finally {signOut.disabled=false;}
 });
 void initialize();
 return {request,isSignedIn:()=>Boolean(session)};
}
