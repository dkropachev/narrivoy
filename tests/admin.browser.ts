import {chromium} from '@playwright/test';
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
await mkdir('artifacts/verification',{recursive:true});
const browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE});const errors:string[]=[];
try{
 const page=await browser.newPage({viewport:{width:1440,height:1100}});page.on('pageerror',e=>errors.push(e.message));
 await page.goto('http://127.0.0.1:3000/admin/');await page.locator('#token').fill(process.env.ADMIN_TOKEN||'');await page.locator('#connect').click();
 await page.getByRole('button',{name:/La luz del faro|The Light of the Lighthouse/}).click();await page.locator('#editor').waitFor({state:'visible'});
 await page.locator('#language').selectOption('en');
 await page.waitForFunction(()=>document.querySelector('#scene-caption')?.textContent==='The Promise');
 await page.waitForFunction(()=>{const image=document.querySelector('#scene-layers .background') as HTMLImageElement|null;return image?.complete&&image.naturalWidth>0;});
 await page.screenshot({path:'artifacts/verification/admin-desktop.png',fullPage:true});
 await page.setViewportSize({width:390,height:844});await page.screenshot({path:'artifacts/verification/admin-mobile.png',fullPage:true});
 const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth);assert.equal(overflow,false,'Admin must fit a mobile viewport');assert.deepEqual(errors,[]);
 await page.locator('#language').selectOption('ru');await page.waitForFunction(()=>document.querySelector('#scene-caption')?.textContent==='Обещание');
 assert.equal(await page.locator('#token').inputValue(),'');
 console.log('Admin desktop/mobile render and browser error checks passed');
}finally{await browser.close();}
