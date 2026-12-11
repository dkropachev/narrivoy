import pg from 'pg';
export const pool=new pg.Pool({
 ...(process.env.INSTANCE_CONNECTION_NAME?{
  host:'/cloudsql/'+process.env.INSTANCE_CONNECTION_NAME,
  user:process.env.DB_USER||'books',password:process.env.DB_PASSWORD,database:process.env.DB_NAME||'books',
 }: {connectionString:process.env.DATABASE_URL||'postgres://books:books@localhost:55432/books'}),
 max:5,connectionTimeoutMillis:10000,idleTimeoutMillis:30000,
});
pool.on('error',()=>console.error('Idle database connection failed; the pool will reconnect'));
export async function transaction<T>(fn:(db:pg.PoolClient)=>Promise<T>):Promise<T>{
 const db=await pool.connect();try{await db.query('BEGIN');const result=await fn(db);await db.query('COMMIT');return result;}catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}
}
export class HttpError extends Error{constructor(public statusCode:number,message:string){super(message);}}
