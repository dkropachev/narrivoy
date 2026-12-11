import {pool} from '../server/db.js';
import {readJson} from '../shared/io.js';
const source=await readJson(process.argv[2]||'books/la-luz-del-faro/source.json');
try{await pool.query('INSERT INTO books(id,product_id,metadata,version) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING',[source.id,'book_'+source.id.replaceAll('-','_'),{titles:{es:source.title},author:source.author},source.version]);console.log('Source registered:',source.id);}finally{await pool.end();}
