import type {FastifyInstance,FastifyReply} from 'fastify';
import {randomBytes} from 'node:crypto';

export const privacyContactPattern=/^[A-Za-z0-9_%+-]+(?:\.[A-Za-z0-9_%+-]+)*@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const googleClientPattern=/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/;

function page(reply:FastifyReply,title:string,content:string,nonce:string,googleSignIn=false) {
 const google=googleSignIn
  ? " https://accounts.google.com/gsi/client; frame-src https://accounts.google.com/gsi/; connect-src 'self' https://accounts.google.com/gsi/; img-src data:"
  : '';
 // Google Identity Services injects styles for the account picker and a data URI for its logo.
 const styles=googleSignIn ? "'unsafe-inline' https://accounts.google.com/gsi/style" : `'nonce-${nonce}'`;
 reply.header('Content-Security-Policy',`default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; style-src ${styles}; script-src 'nonce-${nonce}'${google}`);
 reply.header('Cache-Control','no-store');
 if (googleSignIn) reply.header('Cross-Origin-Opener-Policy','same-origin-allow-popups')
  .header('Referrer-Policy','strict-origin-when-cross-origin');
 return reply.type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | Narrivoy</title><style nonce="${nonce}">
body{margin:0;background:#f6f2e9;color:#25352e;font:1rem/1.6 system-ui}main{max-width:39rem;margin:auto;padding:2rem 1.25rem}
h1,h2{font-family:Georgia,serif;line-height:1.2}h1{font-size:2.2rem}h2{font-size:1.35rem}a{color:#185949}
button{font:inherit;background:#782a29;color:white;border:0;border-radius:.25rem;padding:.55rem 1rem;cursor:pointer}
button:disabled{opacity:.65;cursor:default}
</style></head><body><main><h1>${title}</h1>${content}</main></body></html>`);
}

export function registerAccountPages(app:FastifyInstance) {
 app.get('/privacy',async(_request,reply)=>{
  const nonce=randomBytes(18).toString('base64');
  const email=process.env.PRIVACY_CONTACT_EMAIL??'';
  const contact=privacyContactPattern.test(email)
   ? `<p>For privacy inquiries, email Bluegrain LLC at <a href="mailto:${email}">${email}</a>.</p>`
   : '';
  return page(reply,'Narrivoy Privacy Policy',`
<p>Narrivoy is operated by Bluegrain LLC.</p>
<h2>Information we use</h2>
<p>Google signs you in and sends an ID token with your Google account identifier and profile information. We verify the token and use the account identifier to run your Narrivoy account. We do not store your Google name, email address or profile picture from sign-in.</p>
<p>We store your Narrivoy library entitlements, wallet and membership records, and the family and display names you choose. Members of your Narrivoy family can see the family name and member display names. Reading progress and reader preferences are stored on your device.</p>
<h2>Payments and hosting</h2>
<p>Google Play processes payments. We send purchase tokens to Google Play to verify orders and store order and entitlement records to provide access, restore purchases and handle refunds. We provide Google Play with a hashed Narrivoy account identifier to link purchases. Google Cloud hosts the service and processes operational request information such as IP addresses. Narrivoy uses HTTPS and restricts access to its hosted database and book files.</p>
<h2>Retention and deletion</h2>
<p>We keep account records while your account exists. You can <a href="/account-deletion">delete your Narrivoy account</a> here or in Preferences in the app. Deletion removes your account, book access, credit balance, family records and membership data from our active system. Recovery backups expire on their configured schedule. We retain order identifiers for voided payments and fingerprints of issued credits to prevent duplicate credits and fraud. Google Play manages its own payment records and subscriptions.</p>
<p>To clear data stored on another device, clear Narrivoy’s app storage or uninstall the app on that device.</p>
${contact}`,nonce);
 });

 app.get('/account-deletion',async(_request,reply)=>{
  const nonce=randomBytes(18).toString('base64');
  const clientId=process.env.GOOGLE_CLIENT_ID??'';
  const configured=googleClientPattern.test(clientId);
  const signIn=configured ? `
<p>Sign in with the Google account you use for Narrivoy, then confirm deletion.</p>
<div id="g_id_onload" data-client_id="${clientId}" data-callback="confirmAccount" data-auto_prompt="false"></div>
<div class="g_id_signin" data-type="standard" data-size="large"></div>
<form id="confirm" hidden>
 <p><label><input type="checkbox" required> I want to permanently delete this Narrivoy account.</label></p>
 <button type="submit">Delete account</button>
</form>
<p id="status" role="status"></p>
<script nonce="${nonce}">
const form = document.getElementById('confirm');
const statusMessage = document.getElementById('status');
const button = form.querySelector('button');
let credential;
window.confirmAccount = ({ credential: token }) => {
 if (button.disabled) return;
 credential = token;
 form.reset();
 form.hidden = false;
 statusMessage.textContent = '';
};
form.addEventListener('submit', async event => {
 event.preventDefault();
 if (!credential) return;
 button.disabled = true;
 try {
  const response = await fetch('/me', {method: 'DELETE', headers: {Authorization: 'Bearer ' + credential}});
  if (!response.ok) {
   if (response.status === 401) {
    credential = undefined;
    form.hidden = true;
    statusMessage.textContent = 'Your sign-in expired. Sign in again to delete your account.';
    return;
   }
   throw new Error();
  }
  credential = undefined;
  form.hidden = true;
  statusMessage.textContent = 'This Google account no longer has a Narrivoy account.';
 } catch {
  statusMessage.textContent = 'We could not delete your account. Try again.';
 } finally {
  button.disabled = false;
 }
});
</script>
<script src="https://accounts.google.com/gsi/client" async></script>`
   : '<p>Web sign-in is currently unavailable. You can request deletion in Narrivoy under Preferences.</p>';
  return page(reply,'Delete your Narrivoy account',`
<p>Deleting your account removes your credit balance, book access and family data. If you own a family, deletion removes the shared family for its members.</p>
<p>Manage or cancel an active Narrivoy subscription in <a href="https://play.google.com/store/account/subscriptions">Google Play subscriptions</a>. Account deletion does not cancel Play billing.</p>
${signIn}<p><a href="/privacy">Privacy Policy</a></p>`,nonce,configured);
 });
}
