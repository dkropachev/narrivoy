import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {pool,transaction,HttpError} from './db.js';

const codeHash=(code:string)=>createHash('sha256').update(code).digest('hex');
export async function familyFor(reader:string){
 const family=(await pool.query(`SELECT f.* FROM families f JOIN family_members m ON m.family_id=f.id WHERE m.reader_id=$1`,[reader])).rows[0];
 if(!family)return null;
 const members=(await pool.query('SELECT id,reader_id,display_name FROM family_members WHERE family_id=$1 ORDER BY joined_at,id',[family.id])).rows;
 return {id:family.id,name:family.name,isOwner:family.owner_id===reader,members:members.map(m=>({id:m.id,name:m.display_name,isYou:m.reader_id===reader,isOwner:m.reader_id===family.owner_id}))};
}
export async function createFamily(reader:string,name:string,displayName:string){
 await transaction(async db=>{
  await db.query('SELECT id FROM readers WHERE id=$1 FOR UPDATE',[reader]);
  if((await db.query('SELECT 1 FROM family_members WHERE reader_id=$1',[reader])).rowCount)throw new HttpError(409,'Leave your current family before creating another');
  const id=randomUUID();
  await db.query('INSERT INTO families(id,name,owner_id) VALUES($1,$2,$3)',[id,name,reader]);
  await db.query('INSERT INTO family_members(id,family_id,reader_id,display_name) VALUES($1,$2,$3,$4)',[randomUUID(),id,reader,displayName]);
 });
 return familyFor(reader);
}
export async function inviteToFamily(reader:string){
 return transaction(async db=>{
  const family=(await db.query('SELECT id FROM families WHERE owner_id=$1 FOR UPDATE',[reader])).rows[0];
  if(!family)throw new HttpError(403,'Only the family owner can invite members');
  const code=randomBytes(18).toString('base64url');
  const result=await db.query("INSERT INTO family_invitations(code_hash,family_id,expires_at) VALUES($1,$2,now()+interval '7 days') RETURNING expires_at",[codeHash(code),family.id]);
  return {code,expiresAt:result.rows[0].expires_at};
 });
}
export async function joinFamily(reader:string,code:string,displayName:string){
 await transaction(async db=>{
  await db.query('SELECT id FROM readers WHERE id=$1 FOR UPDATE',[reader]);
  const invitation=(await db.query(`SELECT i.*,f.owner_id FROM family_invitations i JOIN families f ON f.id=i.family_id WHERE code_hash=$1 FOR UPDATE OF i,f`,[codeHash(code)])).rows[0];
  if(!invitation||new Date(invitation.expires_at).getTime()<=Date.now()||(invitation.used_by&&invitation.used_by!==reader))throw new HttpError(400,'Invitation has expired or has already been used');
  const member=(await db.query('SELECT family_id FROM family_members WHERE reader_id=$1',[reader])).rows[0];
  if(member){if(member.family_id===invitation.family_id&&invitation.used_by===reader)return;throw new HttpError(409,'Leave your current family before joining another');}
  const count=(await db.query('SELECT count(*)::int AS count FROM family_members WHERE family_id=$1',[invitation.family_id])).rows[0].count;
  if(count>=6)throw new HttpError(409,'This family already has six members');
  await db.query('INSERT INTO family_members(id,family_id,reader_id,display_name) VALUES($1,$2,$3,$4)',[randomUUID(),invitation.family_id,reader,displayName]);
  await db.query('UPDATE family_invitations SET used_by=$2 WHERE code_hash=$1',[codeHash(code),reader]);
 });
 return familyFor(reader);
}
export async function leaveFamily(reader:string){
 await transaction(async db=>{
  await db.query('SELECT id FROM readers WHERE id=$1 FOR UPDATE',[reader]);
  const member=(await db.query(`SELECT f.id,f.owner_id FROM families f JOIN family_members m ON m.family_id=f.id WHERE m.reader_id=$1 FOR UPDATE OF f`,[reader])).rows[0];
  if(!member)return;
  if(member.owner_id===reader)await db.query('DELETE FROM families WHERE id=$1',[member.id]);
  else await db.query('DELETE FROM family_members WHERE reader_id=$1',[reader]);
 });
}
