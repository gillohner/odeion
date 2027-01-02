// Isolated browser fixtures for UI regressions. Real candidate assets, no live node,
// no credentials, no network egress, and no services or persistent data changed.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const assert = require('node:assert/strict');
// A context closed while the app opens its next socket: Playwright's own ask for that socket (WebSocketRoute,
// 1.49) can end as an unhandled rejection; only that one is let go. A test's own call on a page that is gone names the call
// first ("page.click: Target page, …"): that ends the run, or a test whose browser went away would pass.
if (!globalThis.__pmFixtureRejectionHook) {
  globalThis.__pmFixtureRejectionHook = true;
  process.on('unhandledRejection', (e) => {
    if (e && /^Target page, context or browser has been closed/.test(e.message)) return;
    console.error(e);
    process.exit(1);
  });
}
const ORIGIN = 'http://odeion-fixture.test';
const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const STATIC = path.join(ROOT, 'crates/pm-web/static');
const ui = require('./ui-src'); // app.js is joined from its parts, as the node's build does
const SONG = 'https://musicbrainz.org/recording/b1a9c0e9-d987-4042-ae91-78d6a3267d69';
const LINK = 'https://example.com/liner-notes';
const artists = [{id: 11, name: 'Sefa'}, {id: 22, name: 'Dr. Peacock'}];
const track = {id: 1, title: 'Journey Through Time', artists, album: {id: 7, title: 'Journey'}, duration_ms: 240000, mbid: SONG.split('/').pop(), canonical_uri: SONG, file: {container: 'flac', format: {kind:'pcm',bits:16,rate_hz:44100,channels:2}}};
const summary = {id: 'c1', name: 'Music and notes', items: 2, covers: [], visibility: 'private', synced: false, layout:'list'};
const detail = {summary, playlist:{...summary,items:[{uri:SONG},{uri:LINK}]}, tracks:[track,null], entries:[{kind:'track',uri:SONG},{kind:'link',uri:LINK}], local_tracks:[]};
const pf = {order:{order:['library'],services:[{id:'library',name:'Your library',connected:true}]},own_order:false,items:[{index:0,uri:SONG,title:track.title,artist:'Sefa, Dr. Peacock',track_id:1,plays_from:{service:'library',label:'Your library'},sources:[]},{index:1,uri:LINK,plays_from:null,sources:[]}]};
// The same collection with a second song (Shuffle shows from two songs: one would play as Play does).
// A test passes it as opts.fixtures['/playlists/c1'] and ['/playlists/c1/play-from'], with track2 in opts.tracks
const SONG2 = 'https://musicbrainz.org/recording/0d4a6c1e-5b0f-4e9a-9f3c-2a7e8b1c6d55';
const track2 = {...track, id: 2, title: 'Road Home', track_no: 2, mbid: SONG2.split('/').pop(), canonical_uri: SONG2};
const detail2 = {summary:{...summary,items:3}, playlist:{...summary,items:[{uri:SONG},{uri:SONG2},{uri:LINK}]}, tracks:[track,track2,null], entries:[{kind:'track',uri:SONG},{kind:'track',uri:SONG2},{kind:'link',uri:LINK}], local_tracks:[]};
const pf2 = {...pf, items:[pf.items[0],{index:1,uri:SONG2,title:track2.title,artist:'Sefa, Dr. Peacock',track_id:2,plays_from:{service:'library',label:'Your library'},sources:[]},{...pf.items[1],index:2}]};
const twoSongs = {'/playlists/c1':{body:detail2},'/playlists/c1/play-from':{body:pf2},'/library/tracks/2':{body:track2}};
// GET /v1/item/<kind>/<id>: a library song, album or artist page in the node's shape
// (crates/pm-api/src/item.rs library_song, library_album, library_artist) built from the fixture's
// songs, so those pages draw (the page reads its target, and artist/album are { name, id } links).
// 'lib-<n>' is song, album or artist n (none there: 404, as the node says). Another id (mb-…,
// deezer-…) is a catalogue page the fixture can't reach (a node would ask the service): a 404 in
// the same shape, never a library page in its place. No About facts (the page has no About section, only its hidden place at the foot).
// A test that needs another page passes its own answer in opts.fixtures.
const cover = (t) => (t.album ? `/v1/library/albums/${t.album.id}/cover` : null);
const itemRow = (t) => ({no:t.track_no??null,title:t.title,artist:(t.artists||[]).map((a)=>a.name).join(', ')||null,duration_ms:t.duration_ms??null,uri:null,track_id:t.id,page:null,image:cover(t),id:`lib-${t.id}`,artist_id:t.artists?.[0]?`lib-${t.artists[0].id}`:null,album:t.album?.title??null,album_id:t.album?`lib-${t.album.id}`:null,versions:[]});
function itemPage(kind, id, tracks) {
 if(!['song','album','artist'].includes(kind)) return {error:'kind is song, album or artist',status:400};
 const n=/^lib-\d+$/.test(id)?Number(id.slice(4)):null;
 const none={error:`no ${kind==='song'?'track':kind} ${n??id}`,status:404};
 if(n==null) return none;
 const base={kind,id,source:'Your library',source_id:'library',connect:[],reading:false,pending:false,versions:[],also_on:[],open_on:[],related:[],concerts:[],albums:[],about:[]};
 const from=(k,i,label='Your library')=>({service:'library',kind:k,id:String(i),label,url:null,mode:'full'});
 const total=(ts)=>ts.reduce((s,t)=>s+(t.duration_ms||0),0);
 const albumOf=(t)=>t.album?[{id:`lib-${t.album.id}`,title:t.album.title,year:t.album.year??null,image:cover(t),page:''}]:[];
 if(kind==='song'){
  const t=tracks.find((x)=>x.id===n);if(!t) return none;const a=t.artists?.[0];
  return {...base,id:`lib-${t.id}`,uri:t.canonical_uri||null,song_uri:t.canonical_uri||null,target:{track_id:t.id},title:t.title,artist:a?{name:(t.artists||[]).map((x)=>x.name).join(', '),id:`lib-${a.id}`}:null,album:t.album?{name:t.album.title,id:`lib-${t.album.id}`}:null,year:t.album?.year??null,image:cover(t),plays_from:from('track',t.id),total_ms:t.duration_ms||0,songs:[itemRow(t)],albums:albumOf(t),versions:[{page:null,source:'library',id:String(t.id),label:'Your library',url:'',uri:`track:${t.id}`}],section:'tracks'};
 }
 if(kind==='album'){
  const ts=tracks.filter((t)=>t.album&&t.album.id===n);if(!ts.length) return none;const al=ts[0].album;const a=ts[0].artists?.[0];
  return {...base,id:`lib-${al.id}`,target:{album_id:al.id},title:al.title,artist:a?{name:a.name,id:`lib-${a.id}`}:null,album:null,year:al.year??null,image:cover(ts[0]),plays_from:from('album',al.id),total_ms:total(ts),songs:ts.map(itemRow),section:'albums'};
 }
 if(kind==='artist'){
  const ts=tracks.filter((t)=>(t.artists||[]).some((a)=>a.id===n));if(!ts.length) return none;const ar=ts[0].artists.find((a)=>a.id===n);
  const albums=[...new Map(ts.flatMap(albumOf).map((a)=>[a.id,a])).values()];
  return {...base,id:`lib-${ar.id}`,target:{artist_id:ar.id},title:ar.name,artist:null,album:null,year:null,plays_from:from('artist',ar.id),total_ms:total(ts.slice(0,10)),songs:ts.slice(0,10).map(itemRow),albums,section:'artists'};
 }
}
const json = (r, body, status=200) => r.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
const MIME = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png'};
const staticEntryCache = new Map();
function staticResponse(p) {
 let entry = staticEntryCache.get(p);
 if (entry) return entry;
 const isHtml = p === '/' || !path.extname(p);
 const f = path.join(STATIC, isHtml ? 'index.html' : p.slice(1));
 const base = path.basename(f);
 if (ui.has(STATIC, base) && (fs.existsSync(f) || p === '/app.js')) {
  entry = {
   status: 200,
   body: ui.read(STATIC, base),
   contentType: MIME[path.extname(f)] || 'application/octet-stream',
   cacheControl: isHtml ? 'no-store' : 'public, max-age=3600',
  };
 } else {
  entry = { status: 404, body: Buffer.alloc(0), contentType: 'text/plain', cacheControl: 'no-store' };
 }
 staticEntryCache.set(p, entry);
 return entry;
}
let staticProxyPromise = null;
function getStaticProxy() {
 if (staticProxyPromise) return staticProxyPromise;
 staticProxyPromise = new Promise((resolve) => {
  const server = http.createServer((req, res) => {
   let u;
   try { u = new URL(req.url, ORIGIN); } catch { res.writeHead(400); res.end(); return; }
   if (u.origin !== ORIGIN || u.pathname.startsWith('/v1/')) { res.writeHead(404); res.end(); return; }
   const entry = staticResponse(u.pathname);
   res.writeHead(entry.status, {
    'Content-Type': entry.contentType,
    'Content-Length': entry.body.length,
    'Cache-Control': entry.cacheControl,
   });
   res.end(req.method === 'HEAD' ? undefined : entry.body);
  });
  server.listen(0, '127.0.0.1', () => {
   server.unref();
   resolve(`http://127.0.0.1:${server.address().port}`);
  });
 });
 return staticProxyPromise;
}
async function create(browser, width, opts={}) {
 const state = {role:'owner',token:'fixture-owner',offline:false,collections:[],favs:[],hits:[],errors:[],unhandled:[],...opts};
 // opts.mobile: a phone's viewport rules (a page wider than the screen is zoomed out to fit, as Android's WebView does)
 // opts.scale: a desktop screen's device pixels per CSS px (a 2x laptop screen: the mouse lands on half pixels)
 const isWebkit = browser.browserType && browser.browserType().name() === 'webkit';
 const proxyServer = await getStaticProxy();
 const context = await browser.newContext({viewport:{width,height:900},locale:'en-US',reducedMotion:'reduce',proxy:{server:proxyServer},hasTouch:!!opts.touch||!!opts.mobile,...(opts.mobile?{...(isWebkit?{}:{isMobile:true}),deviceScaleFactor:2.625}:opts.scale?{deviceScaleFactor:opts.scale}:{})});
 await context.addInitScript(([realAudio,token,zone]) => {localStorage.setItem('pm.token',token);if(zone)localStorage.setItem('pm.zone',zone);if(realAudio){document.addEventListener('play',e=>{if(e.target instanceof HTMLMediaElement){e.target.muted=true;e.target.volume=0;}},true);}else{HTMLMediaElement.prototype.play=async function(){};HTMLMediaElement.prototype.pause=function(){};}},[!!state.realAudio,state.token,state.zone===undefined?'browser':state.zone]);
 await context.route((u) => (u.protocol === 'http:' || u.protocol === 'https:') && (u.origin !== ORIGIN || u.pathname.startsWith('/v1/')), async r => {
  const req=r.request(), u=new URL(req.url()), p=u.pathname;
  if(u.origin!==ORIGIN) return r.abort();
  const v=p.slice(3), m=req.method();state.hits.push({v,m,q:u.search,body:req.postData(),at:Date.now(),auth:req.headers().authorization||''});
  // opts.delay: ms (or (path, method) => ms) before the answer, for loading states (ui-busy.js); a promise (held())
  // holds it until the test lets it go, whatever the machine's speed
  const wait=typeof state.delay==='function'?state.delay(v,m):state.delay; if(wait) await (wait.then?wait:new Promise(res=>setTimeout(res,wait)));
  if(state.fixtures?.[v]) return json(r,state.fixtures[v].body,state.fixtures[v].status||200);
  if(v==='/info') return json(r,{name:'Fixture node',offline:state.offline,collection_undo:true,library:{tracks:state.tracks?.length??1,albums:1,artists:2,files:1,missing_files:0}});
  if(v==='/me') return json(r,{role:state.role,key:null,zones:null});
  if(v==='/pubky') return json(r,{user:null});
  if(['/outputs','/zones','/sources','/presence','/smart','/shared/following','/library/albums','/library/artists','/library/genres'].includes(v)) return json(r,[]);
  if(v==='/playlists') {if(m==='POST'){state.collections=[summary];return json(r,detail);}return json(r,state.collections);}
  if(v==='/playlists/c1') return json(r,detail);
  if(v==='/playlists/c1/play-from') return json(r,pf);
  if(v==='/bookmarks'||v==='/favourites') {
   if(m==='PUT') {state.favs=[SONG];return json(r,{uri:SONG});}
   if(m==='DELETE') {state.favs=[];return json(r,{});}
   return json(r,{uris:state.favs,tracks:state.favs.length?[track]:[],albums:[],artists:[],other:[]});
  }
  if(v==='/library/tracks') return json(r,{tracks:state.tracks||[track],next:null});
  if(v==='/library/tracks/1') return json(r,(state.tracks||[track])[0]);
  if(v==='/library/albums/7') return json(r,{...track.album,tracks:state.tracks||[track],artists});
  if(v.startsWith('/item/')) {const [,,kind,id,more]=v.split('/');if(more==='extras') return json(r,{related:[],concerts:[],similar:[]});const pg=itemPage(kind,decodeURIComponent(id),state.tracks||[track]);return pg.status?json(r,{error:pg.error},pg.status):json(r,pg);}
  // Node library's lists as a node with none answers them (folders: [path, found]; hidden: nothing taken out; drives.rs list: both drives, neither set up)
  if(m==='GET'&&(v==='/library/folders'||v==='/library/webdav'||v==='/library/hidden')) return json(r,[]);
  if(m==='GET'&&v==='/library/drives') return json(r,{providers:[{id:'google',name:'Google Drive',configured:false,connected:false,user:null},{id:'onedrive',name:'OneDrive',configured:false,connected:false,user:null}],roots:[]});
  if(v==='/node/settings') return json(r,{contact:'',discovery:false,token_replaceable:true});
  if(v==='/me/prefs') return json(r,{});
  if(v==='/play-order') return json(r,{order:['library'],services:[{id:'library',name:'Your library',connected:true}]});
  if(v==='/cards') return json(r,{uri:u.searchParams.get('uri'),status:'found',kind:'Article',name:'Liner notes',site:'example.com',description:'How it was made'});
  if(v==='/storage') return json(r,{homeserver:{mode:'none'}});
  if(v==='/smart/preview') return json(r,{tracks:[],matched:0});
  if(m==='GET'&&v==='/tags'&&(!u.search||u.search==='?include_pending=1')) return json(r,{tags:[]}); // all of the owner's Pubky tags (tags.rs list): none yet
  if(v==='/offline/downloads') return json(r,{tracks:state.tracks||[track],playlists:[{id:'c1',name:summary.name,track_ids:[1],total:1}],favourites:{track_ids:[1]}});
  if(/^\/library\/albums\/\d+\/cover$/.test(v)) return r.fulfill({status:404,body:''}); // no artwork kept
  // pm-offline's GET /v1/offline answer (crates/pm-offline/src/server.rs).
  if(v==='/offline') return json(r,{offline:true,device_id:'fixture-device',synced_at:null,bytes:0,queued:0,tracks:state.tracks||[track],albums:[{...track.album,track_ids:[1],cover:false}],playlists:[{id:'c1',name:summary.name,track_ids:[1],total:1}],favourites:{track_ids:[1]}});
  if(v==='/search') return r.fulfill({contentType:'application/x-ndjson',body:JSON.stringify({source:'library',status:'ok',hits:state.searchHits||[],counts:[]})+'\n'});
  if(m==='GET'&&v==='/comments') return json(r,{comments:[],indexed:true}); // a thread (comments.rs list) with none yet
  if(v==='/discover/play') return json(r,{uri:SONG,title:track.title,artist:'Sefa, Dr. Peacock',track_id:1});
  if(m==='GET'&&/^\/(?:playlists|smart)\/[^/]+\/suggestions$/.test(v)) return json(r,{items:[],total:0,offset:0,has_more:false});
  if(v==='/ai/status') return json(r,{available:true,enabled:false,configured:false,model:'',running:false,disclosure:''});
  state.unhandled.push(v);return json(r,{error:'Fixture endpoint unavailable'},404);
 });
 await context.routeWebSocket(/\/v1\/events/, ws=>{ws.onMessage(m=>{let j;try{j=JSON.parse(m);}catch{return;}if(j.type==='ping')ws.send(JSON.stringify({type:'pong',id:j.id}));});ws.send(JSON.stringify({type:'snapshot',seq:0,boot:'fixture-boot',library_rev:0,zones:[]}));});
 const page=await context.newPage();page.on('pageerror',e=>state.errors.push(e.message));
 page.setDefaultTimeout(15000); // (a busy machine takes seconds for one step)
 const shot=page.screenshot.bind(page);page.screenshot=(o={})=>shot({timeout:60000,...o}); // (and a picture needs the whole browser: over 15 s when it gets hardly any processor time)
 return {context,page,state};
}
const go = async (page,p) => {await page.goto(ORIGIN+p);};
async function cleanCopy(page) {
 const text = await page.evaluate(() => {
  const attrs=[...document.querySelectorAll('[aria-label],[title],[placeholder]')].filter(e=>e.getClientRects().length).flatMap(e=>['aria-label','title','placeholder'].map(a=>e.getAttribute(a)||''));
  return document.body.innerText+'\n'+attrs.join('\n');
 });
 assert.doesNotMatch(text,/\bundefined\b|\[object Object\]/,'rendered text and accessible labels');
 const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);assert.ok(overflow<=0,`no horizontal overflow: ${overflow}`);
}
// Lets a held answer go (`go`) and waits until it has reached the page, or its request was ended, and what it
// starts there has run. A fixed sleep passes on a slow machine before the answer is in.
const landed=async(page,re,go)=>{
 const hit=(q)=>re.test(new URL(q.url()).pathname);
 const end=Promise.race(['requestfinished','requestfailed'].map((e)=>page.waitForEvent(e,{predicate:hit,timeout:30000}).then(()=>true,()=>false)));
 go();if(!await end)throw new Error(`no answer to ${re} reached the page`);
 await page.evaluate(()=>new Promise((res)=>{setTimeout(()=>requestAnimationFrame(()=>setTimeout(res,100)),50);}));
};
// An answer held until go(): `const h = held(); state.delay = (v, m) => (… ? h.wait : 0)`
const held=()=>{let go;const wait=new Promise(r=>{go=r;});return {wait,go};};
module.exports={held,landed,create,go,cleanCopy,itemPage,ORIGIN,track,artists,detail,summary,SONG,LINK,track2,detail2,pf2,twoSongs,SONG2};
