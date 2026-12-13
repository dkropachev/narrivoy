import {execFile,spawn,type ChildProcess} from 'node:child_process';
import {promisify} from 'node:util';
import {HttpError} from '../server/db.js';

const exec=promisify(execFile);
const verificationUrl='https://auth.openai.com/codex/device';
const deviceCode=/\b[A-Z0-9]{3,6}(?:-[A-Z0-9]{3,6}){1,2}\b/;

export function studioCodexSignIn() {
 let pending:{owner:string;process:ChildProcess;code?:string}|undefined;
 let failure:{owner:string;message:string}|undefined;

 async function status(owner:string) {
  try {
   const {stdout,stderr}=await exec('codex',['login','status'],{timeout:4000,maxBuffer:8192});
   if (/Logged in using ChatGPT/i.test(stdout+stderr)) return {status:'signed-in' as const};
  } catch(error) {
   if ((error as NodeJS.ErrnoException).code==='ENOENT') throw new HttpError(503,'Install the Codex CLI on this studio computer');
  }
  if (pending) {
   if (pending.owner!==owner) return {status:'busy' as const};
   return {status:'pending' as const,code:pending.code,verificationUrl};
  }
  return {status:'signed-out' as const,message:failure?.owner===owner?failure?.message:undefined};
 }

 async function start(owner:string) {
  const current=await status(owner);
  if (current.status!=='signed-out' || pending) return status(owner);
  failure=undefined;
  const child=spawn('codex',['login','--device-auth'],{stdio:['ignore','pipe','pipe'],env:{...process.env,NO_COLOR:'1'}});
  const attempt={owner,process:child,code:undefined as string|undefined};
  pending=attempt;
  let output='';
  const read=(chunk:Buffer)=>{
   output=(output+chunk.toString()).slice(-8192).replace(/\x1b\[[0-9;]*[a-zA-Z]/g,'');
   const beforeCode=output.indexOf(verificationUrl);
   if (beforeCode>=0) attempt.code=deviceCode.exec(output.slice(beforeCode+verificationUrl.length))?.[0];
  };
  child.stdout.on('data',read);
  child.stderr.on('data',read);
  const timeout=setTimeout(()=>child.kill(),10*60_000);
  timeout.unref();
  function finish(message?:string) {
   clearTimeout(timeout);
   if (pending!==attempt) return;
   pending=undefined;
   if (message) failure={owner,message};
  }
  child.once('error',()=>finish('Could not start Codex sign-in. Verify the CLI is installed and try again.'));
  child.once('close',code=>finish(code===0?undefined:'Codex sign-in did not finish. Check that device-code sign-in is enabled for your ChatGPT account and try again.'));
  return {status:'pending' as const,verificationUrl};
 }

 return {status,start,close:()=>pending?.process.kill()};
}
