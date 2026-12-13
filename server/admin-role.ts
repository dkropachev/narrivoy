import {pool} from './db.js';

const [operation,accountId,...extra]=process.argv.slice(2);
try {
 if (!['grant','revoke'].includes(operation) || !/^[a-f0-9]{64}$/.test(accountId??'') || extra.length) {
  throw new Error('Usage: npm run admin:role -- grant|revoke NARRIVOY_ACCOUNT_ID');
 }
 const result=await pool.query('UPDATE readers SET is_admin=$1 WHERE play_account_id=$2',[operation==='grant',accountId]);
 if (!result.rowCount) throw new Error('No registered Narrivoy account has that ID');
 console.log(operation==='grant'?'Administrator access granted.':'Administrator access revoked.');
} catch(error) {
 console.error(error instanceof Error?error.message:error);
 process.exitCode=1;
} finally {
 await pool.end();
}
