import {readFile} from 'node:fs/promises';
import {join} from 'node:path';

export type Candidate = {
 id: string; title: string; author: string; age: string; readers: string; subject: string;
 editions: {lang: string; title: string; translator: string; rights: string; url: string}[];
 note?: string;
};

export const faro: Candidate = {
 id: 'faro', title: 'La luz del faro', author: 'Language from Books', age: '', readers: '', subject: 'Original story',
 editions: [
  {lang: 'es', title: 'La luz del faro', translator: '', rights: 'Project original', url: ''},
  {lang: 'en', title: 'The Lighthouse Light', translator: '', rights: 'Project original', url: ''},
  {lang: 'ru', title: 'Свет маяка', translator: '', rights: 'Project original', url: ''},
 ],
};

function csv(input: string) {
 const rows: string[][] = [[]];
 for (const match of input.replace(/^\uFEFF/u, '').matchAll(/(?:^|,|\r?\n)("(?:[^"]|"")*"|[^",\r\n]*)/gu)) {
  if (match[0].startsWith('\n') || match[0].startsWith('\r\n')) rows.push([]);
  const field = match[1];
  rows.at(-1)!.push(field.startsWith('"') ? field.slice(1, -1).replaceAll('""', '"') : field);
 }
 const header = rows.shift()!;
 return rows.filter(row => row.length === header.length).map(row =>
  Object.fromEntries(header.map((column, index) => [column, row[index]])));
}

const replacement = (title: string, author: string, note: string, editions: Candidate['editions']) =>
 ({title, author, note, editions});
const edition = (lang: string, title: string, rights: string, url: string, translator = '') =>
 ({lang, title, translator, rights, url});
const dash = (title: string, author: string, slug: string, note: string) =>
 replacement(title, author, note, [edition('en', title, 'CC BY 4.0', 'https://bookdash.org/books/' + slug + '/')]);
const canada = (code: string, en: string, es: string, ru: string, author: string, spanishTranslator: string, note: string) =>
 replacement(en, author, note, [
  edition('en', en, 'CC BY 3.0', 'https://www.storybookscanada.ca/stories/en/' + code + '/'),
  edition('es', es, 'CC BY 3.0', 'https://www.storybookscanada.ca/stories/es/' + code + '/', spanishTranslator),
  edition('ru', ru, 'CC BY 3.0', 'https://www.storybookscanada.ca/stories/ru/' + code + '/', 'Ania Voznaia'),
 ]);
const pd = (lang: string, title: string, id: number) =>
 edition(lang, title, 'U.S. public domain', 'https://www.gutenberg.org/ebooks/' + id);

const replacements: Partial<Record<string, Pick<Candidate, 'title' | 'author' | 'editions' | 'note'>>> = {
 '04-07-B02': dash('How Do You Eat?', 'Diane Awerbuck', 'how-do-you-eat', 'Editorial replacement. Confirm wording about sperm-whale echolocation and retain credits.'),
 '04-07-B07': canada('0087', 'I Like to Read!', '¡Me gusta leer!', 'Я люблю читать!', 'Letta Machoga', 'Espen Stranger-Johannessen', 'Editorial replacement. Retain illustrator credit for Wiehan de Jager.'),
 '04-07-G02': dash('Amo and the Missing Mielies', 'Makgethwa Phala', 'amo-and-the-missing-mielies', 'Editorial replacement. Retain the edition’s full credits.'),
 '04-07-G07': canada('0004', 'Goat, Dog, and Cow', 'Cabra, Perro y Vaca', 'Коза, Собака и Корова', 'Fabian Wakholi', 'Karina Vásquez', 'Editorial replacement. Retain illustrator credits for Marleen Visser and Ingrid Schechter.'),
 '04-07-G08': dash('Zanele Situ: My Story', 'Liz Sparg', 'zanele-situ-my-story', 'Editorial replacement. Retain the edition’s full credits.'),
 '12-14-G04': replacement('A Little Maid of Old Philadelphia', 'Alice Turner Curtis', 'Editorial replacement.', [pd('en', 'A Little Maid of Old Philadelphia', 22370)]),
 '35-64-G09': replacement('Corinne, or Italy', 'Madame de Staël', 'Editorial replacement. Check scene alignment before pairing the French and English texts.', [
  pd('en', 'Corinne, or Italy', 52077), pd('fr', 'Corinne ou l’Italie', 60810),
 ]),
};

export async function loadCatalog(directory: string, bundled: string): Promise<Candidate[]> {
 const readSources = (root: string) =>
  Promise.all(['books.csv', 'editions.csv'].map(name => readFile(join(root, name), 'utf8')));
 const inputs = await readSources(directory).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
  return readSources(bundled);
 });
 const [books, sources] = inputs.map(csv);
 if (!books.length) throw new Error('The book acquisition catalog is empty or unreadable.');
 const editions = new Map<string, Candidate['editions']>();
 for (const row of sources) {
  const url = row['Source links'].split(/\s+/u)[0];
  if (!/^https?:\/\//u.test(url)) continue;
  if (!editions.has(row.Slot)) editions.set(row.Slot, []);
  editions.get(row.Slot)!.push(edition(row.Language, row['Edition title'], row['Rights evidence'], url, row.Translator));
 }
 return [faro, ...books.map(row => ({
  id: row.Slot.toLowerCase(), title: row.Book, author: row.Author, age: row.Age, readers: row.Readers,
  subject: row.Subject, editions: editions.get(row.Slot) ?? [], note: row['Editorial notes'],
  ...replacements[row.Slot],
 }))];
}
