import {pool} from './db.js';
import {readJson} from '../shared/io.js';
if(!process.argv[2])throw new Error('Usage: node --import tsx generation/seed.ts SOURCE.json');
const source=await readJson(process.argv[2]);
try{await pool.query('INSERT INTO books(id,product_id,metadata,version) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING',[source.id,'book_'+source.id.replaceAll('-','_'),{titles:{es:source.title},author:source.author},source.version]);console.log('Source registered:',source.id);}finally{await pool.end();}
