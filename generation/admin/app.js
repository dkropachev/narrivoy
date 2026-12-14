import {adminSession} from './auth.js';
import {codexPanel} from './codex-panel.js';
import {setupLibrary} from './library.js';
import {setupOnboarding} from './onboarding.js';
import {setupSales} from './sales.js';

const $ = id => document.getElementById(id);
let activeView;
let signedIn = false;
let hosted = false;

const session = adminSession({
 signIn: $('sign-in'), signOut: $('sign-out'), status: $('notice'),
 onSignIn: configuration => {
  hosted = configuration.hosted;
  signedIn = true;
  $('sign-in-panel').hidden = true;
  $('backoffice-nav').hidden = false;
  showView();
 },
 onSignOut: () => {
  signedIn = false;
  activeView = undefined;
  $('sign-in-panel').hidden = false;
  $('backoffice-nav').hidden = true;
  $('codex-tools').hidden = true;
  codex.reset();
  for (const [name, view] of Object.entries(views)) {
   $(`${name}-view`).hidden = true;
   view.reset();
  }
 },
});

const onboarding = setupOnboarding(session);
const views = {onboarding, books: setupLibrary(session), sales: setupSales(session)};
async function codexAction(operation) {
 try { await operation(); }
 catch (error) {
  if (error.name !== 'AbortError' && signedIn) {
   $('codex-sign-in').hidden = false;
   $('codex-status').textContent = error.message;
  }
 }
}

const codex = codexPanel(
 async (_path, body) => (await session.request('/admin/api/codex', body === undefined ? {} : {method: 'POST'})).json(),
 session.isSignedIn,
 codexAction,
 onboarding.setCodexStatus,
);

function showView() {
 if (!signedIn) return;
 const requested = location.hash.slice(1);
 const view = Object.hasOwn(views, requested) ? requested : 'onboarding';
 if (view === activeView) return;
 activeView = view;
 for (const name of Object.keys(views)) {
  $(`${name}-view`).hidden = name !== view;
 }
 for (const link of $('backoffice-nav').querySelectorAll('a')) {
  if (link.hash === `#${view}`) link.setAttribute('aria-current', 'page');
  else link.removeAttribute('aria-current');
 }
 $('codex-tools').hidden = view === 'sales';
 if (view !== 'books') $('audio').pause();
 if (view === 'onboarding') void onboarding.load(hosted);
 else void views[view].load();
 if (view !== 'sales') void codexAction(codex.refresh);
}

window.addEventListener('hashchange', showView);
