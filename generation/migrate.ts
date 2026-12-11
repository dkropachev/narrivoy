import {readFile} from 'node:fs/promises';
import {pool} from '../server/db.js';
try{for(const path of ['../server/schema.sql','./schema.sql'])await pool.query(await readFile(new URL(path,import.meta.url),'utf8'));console.log('Local studio schema ready');}finally{await pool.end();}
