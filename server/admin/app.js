import {adminSession} from '/admin/auth.js';

const $=id=>document.getElementById(id);
const format=new Intl.NumberFormat();
let books=[];

function renderRows() {
 const search=$('filter').value.trim().toLocaleLowerCase();
 const visible=books.filter(book=>[book.title,book.id].some(value=>value.toLocaleLowerCase().includes(search)));
 $('rows').replaceChildren(...visible.map(book=>{
  const row=document.createElement('tr');
  const bookCell=document.createElement('th');
  bookCell.scope='row';
  bookCell.textContent=book.title;
  row.append(bookCell);
  for(const value of [book.published?'Published':'Draft',book.purchases,book.redemptions,book.creditsSpent,book.revoked,book.reversed]) {
   const cell=document.createElement('td');
   cell.textContent=typeof value==='number'?format.format(value):value;
   row.append(cell);
  }
  return row;
 }));
 $('empty').hidden=visible.length>0;
 $('empty').textContent=books.length?'No titles match your search.':'No books have been added yet.';
}

async function refresh() {
 $('refresh').disabled=true;
 $('status').textContent='Loading sales…';
 try {
  const data=await (await session.request('/admin/sales/api')).json();
  if(!session.isSignedIn()) return;
  books=data.books;
  $('published').textContent=format.format(books.filter(book=>book.published).length);
  for(const [id,key] of [['purchases','purchases'],['redemptions','redemptions'],['credits','creditsSpent']]) {
   $(id).textContent=format.format(books.reduce((total,book)=>total+book[key],0));
  }
  renderRows();
  $('status').textContent='';
  $('report').hidden=false;
 } catch(error) {
  if(error.name!=='AbortError') $('status').textContent=error.message;
 } finally {
  $('refresh').disabled=false;
 }
}

const session=adminSession({
 signIn:$('sign-in'),signOut:$('sign-out'),status:$('status'),
 onSignIn:({localStudio})=>{$('onboarding-link').hidden=!localStudio;$('refresh').hidden=false;return refresh();},
 onSignOut:()=>{
  books=[];
  $('report').hidden=true;
  $('refresh').hidden=true;
  $('onboarding-link').hidden=true;
  $('rows').replaceChildren();
  for(const id of ['published','purchases','redemptions','credits','empty']) $(id).textContent='';
 },
});
$('refresh').addEventListener('click',refresh);
$('filter').addEventListener('input',renderRows);
