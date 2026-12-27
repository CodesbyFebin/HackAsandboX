import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, stat, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve, extname, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { chromium, firefox, webkit } from 'playwright';
import { Control } from '../../sovereign/core.mjs';
import { server } from '../../sovereign/server.mjs';

const engine=process.argv[2], browserType={chromium,firefox,webkit}[engine];
if(!browserType)throw Error('Select chromium, firefox or webkit');
const root=resolve('_site');
const staticServer=createServer(async(req,res)=>{
  try{
    let path=resolve(root,'.'+decodeURIComponent(new URL(req.url,'http://127.0.0.1').pathname));
    if(path!==root&&!path.startsWith(root+sep))throw Error('Invalid path');
    if((await stat(path)).isDirectory())path=join(path,'index.html');
    const mime={'.mjs':'text/javascript','.html':'text/html; charset=utf-8','.css':'text/css','.json':'application/json'}[extname(path)]??'application/octet-stream';
    res.writeHead(200,{'content-type':mime});res.end(await readFile(path));
  }catch{res.writeHead(404);res.end();}
});
const listen=app=>new Promise(resolve=>app.listen(0,'127.0.0.1',()=>resolve('http://127.0.0.1:'+app.address().port)));
const close=app=>new Promise(resolve=>app.close(resolve));
const dir=await mkdtemp(join(tmpdir(),'sovereign-browser-')), control=new Control(dir);
const token=randomBytes(32).toString('hex');
const app=server(control,{operatorToken:token,workerToken:randomBytes(32).toString('hex')});
const portal=await listen(staticServer), sovereign=await listen(app);
let browser;
try{
  browser=await browserType.launch({headless:true,...(process.env.QUALIFICATION_BROWSER_EXECUTABLE?{executablePath:process.env.QUALIFICATION_BROWSER_EXECUTABLE}:{})});
  const context=await browser.newContext({viewport:{width:1280,height:900}});
  const page=await context.newPage(),errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  // No third-party network: all browser functionality below is served by actual loopback apps.
  await context.route('**/*',route=>[portal,sovereign].some(origin=>route.request().url().startsWith(origin+'/'))?route.continue():route.abort());
  for(const slug of ['', 'sponsors','hackathons','repositories','tools','updates','docs','status']){
    const response=await page.goto(portal+'/'+(slug?slug+'/':''));
    assert.equal(response.status(),200,slug);
    assert.ok(await page.locator('main#content').isVisible(),slug);
    assert.ok(await page.locator('h1').first().isVisible(),slug);
  }
  await page.goto(portal+'/sponsors/');
  await page.waitForLoadState('networkidle');
  await page.waitForFunction(()=>document.querySelector('#sponsor-results')?.textContent.includes('shortlist saved'));
  await page.locator('#sponsor-search').fill('unlikely-no-matching-sponsor');
  await page.waitForFunction(()=>document.querySelector('#sponsor-results')?.textContent.includes('0 categories'));
  await page.locator('#sponsor-search').fill('');
  await page.waitForFunction(()=>document.querySelector('#sponsor-results')?.textContent.includes('17 categories'));
  const first=page.locator('[data-save]').first();
  await first.click();
  assert.equal(await first.getAttribute('aria-pressed'),'true');
  await page.reload();
  await page.waitForLoadState('networkidle');
  await page.waitForFunction(()=>document.querySelector('[data-save]')?.getAttribute('aria-pressed')==='true');
  await page.locator('#saved-only').click();
  await page.waitForFunction(()=>document.querySelector('#sponsor-results')?.textContent.includes('1 categories'));
  await page.locator('#open-brief').click();
  assert.ok(await page.locator('#brief-dialog').isVisible());
  assert.ok((await page.locator('#build-brief').inputValue()).length>40);
  await page.locator('#close-brief').click();
  await page.goto(portal+'/tools/');
  await page.locator('#mode').selectOption('sha');
  await page.locator('#input').fill('abc');
  await page.locator('#run').click();
  await page.waitForFunction(()=>document.querySelector('#output')?.textContent.includes('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'));
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.locator('#run').isVisible());
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),'mobile viewport overflow');
  await page.goto(sovereign);
  await page.locator('#token').fill('incorrect');
  await page.locator('#connect').click();
  await page.waitForFunction(()=>document.querySelector('#notice')?.textContent==='Authentication required');
  await page.locator('#token').fill(token);
  await page.locator('#connect').click();
  await page.waitForFunction(()=>document.querySelector('#notice')?.textContent.startsWith('Connected'));
  for(const [name,value] of Object.entries({project:'browser-qualification',repository:'owner/repo',commit:'a'.repeat(40),prompt:'Check real control UI'}))await page.locator('#task [name="'+name+'"]').fill(value);
  await page.locator('#task button').click();
  await page.waitForFunction(()=>document.querySelector('#tasks')?.textContent.includes('browser-qualification'));
  assert.equal(control.list().length,1);
  await page.getByRole('button',{name:'Cancel mission'}).click();
  await page.waitForFunction(()=>document.querySelector('#tasks')?.textContent.includes('CANCELLED'));
  assert.equal(control.list()[0].state,'cancelled');
  assert.deepEqual(errors,[],'browser exceptions');
  console.log(JSON.stringify({engine,version:browser.version(),portalRoutes:8,shortlistPersistence:true,brief:true,sha256:true,mobile:true,realConsoleAuthAndTaskLifecycle:true}));
}finally{await browser?.close();await Promise.all([close(staticServer),close(app)]);control.close();await rm(dir,{recursive:true,force:true});}
