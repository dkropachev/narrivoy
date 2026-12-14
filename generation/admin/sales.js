export function setupSales(session) {
 const $=id=>document.getElementById(id);
 const format=new Intl.NumberFormat();
 let books=[],sortKey='',descending=false;

 function clearReport(){
  books=[];
  $('report').hidden=true;
  $('rows').replaceChildren();
  for(const id of ['published','purchases','redemptions','credits','empty','sales-source']) $(id).textContent='';
 }

 function renderRows() {
  const search=$('filter').value.trim().toLocaleLowerCase();
  const status=$('sales-filter-status').value;
  const visible=books.filter(book=>(!status||(book.published?'published':'draft')===status)&&
   [book.title,book.id].some(value=>value.toLocaleLowerCase().includes(search)));
  if(sortKey)visible.sort((a,b)=>{
   const order=sortKey==='title'?a.title.localeCompare(b.title):a[sortKey]-b[sortKey];
   return (descending?-order:order)||a.title.localeCompare(b.title);
  });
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
  $('empty').textContent=visible.length?`${visible.length} matching titles`:books.length?'No titles match these filters.':'No books have been added yet.';
 }

 async function refresh() {
  $('refresh-sales').disabled=true;
  $('sales-status').textContent='Loading sales…';
  try {
   const data=await (await session.request('/admin/api/sales')).json();
   if(!session.isSignedIn()) return;
   books=data.books;
   $('sales-source').textContent=data.source==='production'?'Production sales.':'Local sales.';
   $('published').textContent=format.format(books.filter(book=>book.published).length);
   for(const [id,key] of [['purchases','purchases'],['redemptions','redemptions'],['credits','creditsSpent']]) {
    $(id).textContent=format.format(books.reduce((total,book)=>total+book[key],0));
   }
   renderRows();
   $('sales-status').textContent='';
   $('report').hidden=false;
  } catch(error) {
   if(error.name!=='AbortError'&&session.isSignedIn()){
    clearReport();
    $('sales-status').textContent=error.message;
   }
  } finally {
   $('refresh-sales').disabled=false;
  }
 }


 $('refresh-sales').addEventListener('click',refresh);
 $('filter').addEventListener('input',renderRows);
 $('sales-filter-status').addEventListener('change',renderRows);
 for(const button of $('report').querySelectorAll('[data-sales-sort]')){
  button.onclick=()=>{
   const key=button.dataset.salesSort;
   descending=key===sortKey?!descending:key!=='title';
   sortKey=key;
   $('report').querySelector('[aria-sort]')?.removeAttribute('aria-sort');
   button.closest('th').setAttribute('aria-sort',descending?'descending':'ascending');
   renderRows();
  };
 }
 return {
  load:refresh,
  reset(){
   clearReport();
   $('filter').value='';$('sales-filter-status').value='';
   sortKey='';descending=false;$('report').querySelector('[aria-sort]')?.removeAttribute('aria-sort');
   $('sales-status').textContent='';
  },
 };
}
