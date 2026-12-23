// =========================================================
// history.js (V4_48) 書込みを失わないための保存まわり
//   ① 追記式の履歴(dxfViewerHistoryDB): 上書きせず、変更のたびに新しい版を足す
//   ③ 保存状態の表示(#saveStat448): 保存後に読み直して一致を確認できた時だけ「保存済」にする
//   ほか: IndexedDBの「読めなかった」と「記録が無い」を区別する読込(_dvRead448)、読み直し確認つきの書込(_dvWrite448)
// 依存: storage.js(_dvOpenIdb/_dvResetConn440/_dvGuard445/_wsFk429 等)。関数は全て実行時に参照する
// =========================================================
function _hashStr448(j){ var h=5381; for(var i=0;i<j.length;i++){ h=((h<<5)+h+j.charCodeAt(i))|0; } return j.length+':'+(h>>>0); } // _wsHash429と同じ値
function _wsJson448(st,dm){ return JSON.stringify([st||[],dm||[]]); }

// ---------- dvの読込(失敗と「無し」を区別) ----------
var _unread448={};   // {fk:true} まだ前の書込みを読めていないファイル。読めるまでdvを上書きしない
var _opened448={};   // {fk:{ts,hash}} 開いた時点でdvに入っていた内容
function _dvReadOnce448(fk){
  return new Promise(function(resolve){
    var done=false; function fin(v){ if(!done){ done=true; clearTimeout(t); resolve(v); } }
    var t=setTimeout(function(){ fin({ok:false}); },4000); // iPadではopenが返ってこないことがある
    try{
      _dvOpenIdb(function(err,db){
        if(err||!db){ fin({ok:false}); return; }
        try{
          var tx=db.transaction('dv','readonly'), g=tx.objectStore('dv').get(fk);
          g.onsuccess=function(){ fin({ok:true,rec:g.result||null}); };
          g.onerror=function(){ fin({ok:false}); }; tx.onabort=function(){ fin({ok:false}); };
        }catch(e){ fin({ok:false}); }
      });
    }catch(e){ fin({ok:false}); }
  });
}
async function _dvRead448(fk,tries){
  for(var i=0;i<(tries||4);i++){
    var r=await _dvReadOnce448(fk); if(r.ok) return r;
    _dvResetConn440(); await new Promise(function(s){ setTimeout(s,200*(i+1)); });
  }
  return {ok:false};
}
// ファイルを開く時の読込。読めなければ印を付け、後で読めた時に合流させる(空で上書きしない)
async function _dvOpenRead448(fk){
  var r=await _dvRead448(fk);
  if(!r.ok){ _unread448[fk]=true; setTimeout(function(){ _unreadResolve448(fk); },3000); return null; }
  delete _unread448[fk];
  if(r.rec) _opened448[fk]={ts:Date.parse(r.rec.savedAt)||0,hash:_hashStr448(_wsJson448(r.rec.strokes,r.rec.dims))};
  return r.rec;
}
var _unreadBusy448={};
function _unreadResolve448(fk){
  if(!_unread448[fk]||_unreadBusy448[fk]) return;
  _unreadBusy448[fk]=true; _ssRender448();
  _dvRead448(fk,1).then(function(r){
    _unreadBusy448[fk]=false;
    var f=openFiles.find(function(x){return _wsFk429(x)===fk;});
    if(!f){ if(r.ok||!_isOpeningFileBusy) delete _unread448[fk]; else setTimeout(function(){_unreadResolve448(fk);},3000); return; }
    if(!r.ok){ setTimeout(function(){ _unreadResolve448(fk); },5000); return; }
    delete _unread448[fk];
    var rec=r.rec, n=rec?((rec.strokes||[]).length+(rec.dims||[]).length):0;
    if(n){
      var cur=(openFiles[currentFileIdx]===f);
      // 配列は同じものを書き換える(strokes/dimsとopenFiles[]が同じ配列を指しているため)
      var add=function(arr,old){ var seen={}; arr.forEach(function(x){ seen[JSON.stringify(x)]=1; }); var miss=(old||[]).filter(function(x){ return !seen[JSON.stringify(x)]; }); Array.prototype.unshift.apply(arr,miss); };
      if(cur){ f.strokes=strokes; f.dims=dims; }
      f.strokes=f.strokes||[]; f.dims=f.dims||[];
      add(f.strokes,rec.strokes); add(f.dims,rec.dims);
      if(cur){ scheduleDraw(); if(typeof scheduleOverlay==='function') scheduleOverlay(); }
      if(typeof showGuide==='function') showGuide('読めていなかった書込みを読み込みました('+n+'件)',3500);
    }
    scheduleSave();
  });
}

// ---------- 内容が変わった時刻(新旧の判定に使う) ----------
function _wsStamp448(f,fk,hash,empty){
  if(f._wHash448===hash) return f._wTs448||0;
  if(f._wHash448===undefined){
    var o=_opened448[fk];
    f._wTs448=(o&&o.hash===hash)?o.ts:(f._wTs448||(empty?0:Date.now()));
    if(o&&o.hash!==hash) f._wTs448=Date.now();
  }else f._wTs448=Date.now();
  f._wHash448=hash; return f._wTs448;
}

// ---------- dvへの書込(書いた後に読み直して一致を確認) ----------
var _dvOk448={}, _dvSeq448={};
function _dvWrite448(f,fk,j,hash,cb){
  if(_dvOk448[fk]===hash&&!_dvPending448[fk]){ cb(null); return; }
  if(_dvPending448[fk]===hash) { (_dvWait448[fk]=_dvWait448[fk]||[]).push(cb); return; }
  var seq=_dvSeq448[fk]=(_dvSeq448[fk]||0)+1; _dvPending448[fk]=hash;
  var a=JSON.parse(j), ts=_wsStamp448(f,fk,hash,!(a[0].length||a[1].length));
  var rec={fk:fk,format:'dxfview',version:1,fileName:f.currentFileName||f.name||'',fileSize:f.fileSize||0,
    savedAt:new Date(ts||Date.now()).toISOString(),dims:a[1],strokes:a[0],wHash429:hash};
  var done=false, t=null;
  function stale(){ return _dvSeq448[fk]!==seq; }
  function fin(err){
    if(done) return; done=true; clearTimeout(t);
    if(stale()){ cb(null,true); return; } // もっと新しい保存に置き換わった
    delete _dvPending448[fk];
    if(err) _dvResetConn440(); else _dvOk448[fk]=hash;
    var w=_dvWait448[fk]||[]; delete _dvWait448[fk];
    cb(err||null); w.forEach(function(x){ try{ x(err||null); }catch(e){} });
  }
  t=setTimeout(function(){ var e=new Error('timeout'); e.name='TimeoutError'; fin(e); },12000);
  function attempt(n){
    function again(e){ if(done) return; if(stale()){ fin(null); return; } if(n<1){ _dvResetConn440(); attempt(n+1); } else fin(e||new Error('unknown')); }
    _dvOpenIdb(function(err,db){
      if(done) return;
      if(stale()){ fin(null); return; }
      if(err||!db){ again(err); return; }
      try{
        _dvGuard445(db,rec);
        var tx=db.transaction('dv','readwrite'), bad=false; tx.objectStore('dv').put(rec);
        tx.onabort=tx.onerror=function(ev){ if(bad) return; bad=true; again((ev&&ev.target&&ev.target.error)||tx.error); };
        tx.oncomplete=function(){
          try{
            var g=db.transaction('dv','readonly').objectStore('dv').get(fk);
            g.onsuccess=function(){
              if(stale()){ fin(null); return; }
              var v=g.result; if(v&&_hashStr448(_wsJson448(v.strokes,v.dims))===hash) fin(null);
              else { var e=new Error('verify'); e.name='VerifyError'; again(e); }
            };
            g.onerror=function(){ again(g.error); };
          }catch(e){ again(e); }
        };
      }catch(e){ again(e); }
    });
  }
  attempt(0);
}
var _dvPending448={}, _dvWait448={};

// ---------- 起動時: 小さい保存場所(localStorage)とIndexedDBの、新しい方を採用する ----------
// 従来は無条件でlocalStorage側を使っていたため、容量不足で古いまま止まっていた内容が、IndexedDBの新しい書込みを上書きしていた
async function _pickNewest448(e,fk){
  var r=await _dvRead448(fk);
  var ej=_wsJson448(e.strokes,e.dims), en=(e.strokes||[]).length+(e.dims||[]).length;
  if(!r.ok){ _unread448[fk]=true; return 'unread'; }
  var rec=r.rec, rn=rec?((rec.strokes||[]).length+(rec.dims||[]).length):0;
  if(rec) _opened448[fk]={ts:Date.parse(rec.savedAt)||0,hash:_hashStr448(_wsJson448(rec.strokes,rec.dims))};
  if(e.unread448&&rec){ // 前回、読めないまま終わっていた → 両方を合わせる
    var seen={}; (e.strokes||[]).concat(e.dims||[]).forEach(function(x){ seen[JSON.stringify(x)]=1; });
    var miss=function(x){ return !seen[JSON.stringify(x)]; };
    e.strokes=(rec.strokes||[]).filter(miss).concat(e.strokes||[]); e.dims=(rec.dims||[]).filter(miss).concat(e.dims||[]); e.wTs=Date.now(); return 'merged';
  }
  if(!rec){
    if(!e.wIdb) return 'ls';
    var h=await _histLatest448(fk); // 記録が無い → 履歴の最新を使う
    if(h){ e.strokes=h.data[0]; e.dims=h.data[1]; e.wTs=h.meta.ts; return 'hist'; }
    return 'lost';
  }
  var rj=_wsJson448(rec.strokes,rec.dims), rts=Date.parse(rec.savedAt)||0;
  if(rj===ej){ e.wTs=rts; return 'same'; }
  var useDv=e.wIdb?true:(e.wTs?rts>e.wTs:rn>=en); // 旧版の保存データは時刻が無いので、書込みが多い方
  var name=e.currentFileName||e.name||'';
  if(useDv){
    if(en) _histAdd448(fk,name,ej,'起動時に使わなかった方',e.wTs||0,true);
    e.strokes=rec.strokes||[]; e.dims=rec.dims||[]; e.wTs=rts; return 'dv';
  }
  if(rn) _histAdd448(fk,name,rj,'起動時に使わなかった方',rts,true);
  return 'ls';
}

// ---------- ① 追記式の履歴 ----------
// meta: 一覧用の小さい記録 / body: 中身(JSON文字列)。分けておくと、一覧で中身を読まずに済む
var _histConn448=null, _HIST_MAX448=150*1024*1024;
function _histOpen448(cb){
  if(_histConn448){ cb(null,_histConn448); return; }
  var done=false,t=setTimeout(function(){ if(!done){ done=true; cb(new Error('timeout')); } },8000);
  function fin(e,db){ if(done){ if(db) try{db.close();}catch(x){} return; } done=true; clearTimeout(t); cb(e,db); }
  try{
    var q=indexedDB.open('dxfViewerHistoryDB',1);
    q.onupgradeneeded=function(){ var d=q.result; var m=d.createObjectStore('meta',{keyPath:'id',autoIncrement:true}); m.createIndex('fk','fk'); d.createObjectStore('body',{keyPath:'id'}); };
    q.onsuccess=function(){ var db=q.result; if(!done){ _histConn448=db; db.onclose=function(){ _histConn448=null; }; } fin(null,db); };
    q.onerror=function(){ fin(q.error||new Error('open')); };
  }catch(e){ fin(e); }
}
function _histReset448(){ var c=_histConn448; _histConn448=null; if(c) try{ c.close(); }catch(e){} }
function _histMeta448(fk){ // fk省略で全件
  return new Promise(function(res,rej){ _histOpen448(function(e,db){ if(e){ rej(e); return; }
    try{ var s=db.transaction('meta','readonly').objectStore('meta'), g=fk?s.index('fk').getAll(fk):s.getAll(); g.onsuccess=function(){ res(g.result||[]); }; g.onerror=function(){ rej(g.error); }; }catch(x){ _histReset448(); rej(x); } }); });
}
function _histBody448(id){
  return new Promise(function(res){ _histOpen448(function(e,db){ if(e){ res(null); return; }
    try{ var g=db.transaction('body','readonly').objectStore('body').get(id); g.onsuccess=function(){ try{ res(g.result?JSON.parse(g.result.data):null); }catch(x){ res(null); } }; g.onerror=function(){ res(null); }; }catch(x){ _histReset448(); res(null); } }); });
}
async function _histLatest448(fk){
  try{ var l=(await _histMeta448(fk)).filter(function(m){return m.ns+m.nd>0&&!m.label;}).sort(function(a,b){return b.ts-a.ts;});
    for(var i=0;i<l.length;i++){ var d=await _histBody448(l[i].id); if(d) return {meta:l[i],data:d}; } }catch(e){}
  return null;
}
function _histDel448(ids){
  return new Promise(function(res){ if(!ids.length){ res(); return; } _histOpen448(function(e,db){ if(e){ res(); return; }
    try{ var tx=db.transaction(['meta','body'],'readwrite'); ids.forEach(function(i){ tx.objectStore('meta').delete(i); tx.objectStore('body').delete(i); }); tx.oncomplete=tx.onabort=function(){ res(); }; }catch(x){ res(); } }); });
}
// 残す版を決める(1ファイル分)。直近50版=全部 / 1時間=1分ごと / 24時間=1時間ごと / 30日=1日ごと。
// 次は必ず残す: 新しい5版、中身のある最新の版、書込みが大きく減る直前の版(30日間)
function _histThin448(list,now){
  var l=list.slice().sort(function(a,b){return b.ts-a.ts||b.id-a.id;}), keep={}, seen={}, H=3600000, D=24*H;
  var full=l.find(function(m){return m.ns+m.nd>0;}); if(full) keep[full.id]=2;
  l.forEach(function(m,i){
    var age=now-m.ts, k=null;
    if(i<5) keep[m.id]=2; else if(i<50&&age<=30*D) keep[m.id]=1; // V4_49: 直近50版はそのまま残す
    if(age<=H) k='m'+Math.floor(m.ts/60000); else if(age<=D) k='h'+Math.floor(m.ts/H); else if(age<=30*D){ var d=new Date(m.ts); k='d'+d.getFullYear()+'-'+d.getMonth()+'-'+d.getDate(); }
    if(k&&!seen[k]){ seen[k]=1; keep[m.id]=keep[m.id]||1; }
    var nx=l[i-1]; // 1つ新しい版
    if(nx&&age<=30*D&&!m.label&&(m.ns+m.nd)>0&&(nx.ns+nx.nd)<(m.ns+m.nd)*0.5) keep[m.id]=2;
    if(m.label&&age<=30*D) keep[m.id]=keep[m.id]||1;
  });
  return keep;
}
async function _histCleanup448(fk,limit){
  var all=await _histMeta448(), by={}, del=[], now=Date.now();
  all.forEach(function(m){ (by[m.fk]=by[m.fk]||[]).push(m); });
  var rest=[], tot=0;
  Object.keys(by).forEach(function(k){ var kp=_histThin448(by[k],now); by[k].forEach(function(m){ if(!kp[m.id]) del.push(m.id); else { tot+=m.len; if(kp[m.id]===1) rest.push(m); } }); });
  if(tot>limit){ rest.sort(function(a,b){return a.ts-b.ts;}); for(var i=0;i<rest.length&&tot>limit;i++){ del.push(rest[i].id); tot-=rest[i].len; } }
  await _histDel448(del);
}
var _histChain448=Promise.resolve();
function _histAdd448(fk,name,j,label,ts,force){ // 順番に1件ずつ追記する。結果: true=記録済み
  var p=_histChain448.then(function(){ return _histAddNow448(fk,name,j,label,ts,force,0); });
  _histChain448=p.catch(function(){}); return p;
}
async function _histAddNow448(fk,name,j,label,ts,force,n){
  try{
    var a=JSON.parse(j), hash=_hashStr448(j), ns=a[0].length, nd=a[1].length;
    var l=(await _histMeta448(fk)).sort(function(x,y){return y.ts-x.ts||y.id-x.id;});
    if(label){ if(l.some(function(m){return m.hash===hash;})) return true; }
    else { if(l[0]&&l[0].hash===hash) return true; if(!l.length&&!(ns+nd)) return true; }
    await new Promise(function(res,rej){ _histOpen448(function(e,db){ if(e){ rej(e); return; }
      var tx=db.transaction(['meta','body'],'readwrite'), q=tx.objectStore('meta').add({fk:fk,name:name,ts:ts||Date.now(),ns:ns,nd:nd,hash:hash,len:j.length,label:label||''});
      q.onsuccess=function(){ tx.objectStore('body').put({id:q.result,data:j}); };
      tx.oncomplete=function(){ res(); }; tx.onabort=function(){ rej(tx.error||new Error('abort')); }; }); });
    if(Date.now()-_histClean449>30000){ _histClean449=Date.now(); try{ await _histCleanup448(fk,_HIST_MAX448); }catch(e){} } // 整理は30秒に1回まで
    return true;
  }catch(e){
    _histReset448();
    if(n<1){ if(e&&e.name==='QuotaExceededError'){ try{ await _histCleanup448(fk,_HIST_MAX448/4); }catch(x){} } return _histAddNow448(fk,name,j,label,ts,force,n+1); }
    console.warn('[履歴] 追記失敗',e); throw e;
  }
}
// V4_49: 保存のたびに1版。書込みの多い図面は、動作と容量のため間隔を空ける。画面を離れる時はすぐ書く
var _histClean449=0;
function _histGap449(len){ return len<300000?0:len<1000000?5000:len<3000000?20000:60000; }
var _histPend448={}, _histLast448={}, _histTimer448=null;
function _histNote448(fk,name,j,hash){
  var L=_histLast448[fk]; if(L&&L.hash===hash){ delete _histPend448[fk]; return; }
  var q=JSON.parse(j), n=q[0].length+q[1].length, P=_histPend448[fk];
  if(!L&&!P&&!n) return; // 書込みの無い図面を開いただけ
  if(P&&n<P.n*0.5){ // 次の版を待っている間に大きく減った → 減る前の版を先に残す
    delete _histPend448[fk]; _histAdd448(fk,P.name,P.j,'',P.at).catch(function(){}); }
  _histPend448[fk]={name:name,j:j,hash:hash,n:n,at:Date.now()}; _histFlush448(document.visibilityState==='hidden');
}
function _histFlush448(now){
  clearTimeout(_histTimer448); var wait=Infinity;
  Object.keys(_histPend448).forEach(function(fk){
    var L=_histLast448[fk], p=_histPend448[fk], left=L?(L.fail?30000:_histGap449(p.j.length))-(Date.now()-L.at):0;
    if(!now&&left>0){ wait=Math.min(wait,left); return; }
    delete _histPend448[fk]; _histLast448[fk]={hash:p.hash,at:Date.now()};
    _histAdd448(fk,p.name,p.j,'',p.at).then(function(){ _ss448.hist=true; _ssRender448(); },function(){
      _ss448.hist=false; _ssRender448(); _histLast448[fk]={hash:null,at:Date.now(),fail:true}; if(!_histPend448[fk]) _histPend448[fk]=p; _histFlush448(false); });
  });
  if(wait<Infinity) _histTimer448=setTimeout(function(){ _histFlush448(false); },wait+50);
}
document.addEventListener('visibilitychange',function(){ if(document.visibilityState==='hidden') _histFlush448(true); });
window.addEventListener('pagehide',function(){ _histFlush448(true); });

// ---------- ③ 保存状態の表示 ----------
var _ss448={state:'idle',at:0,dirtyAt:0,err:'',hist:true};
function _ssDirty448(){ if(typeof openFiles==='undefined'||!openFiles.length) return; if(_ss448.state!=='dirty'){ if(_ss448.state!=='fail') _ss448.state='dirty'; if(!_ss448.dirtyAt) _ss448.dirtyAt=Date.now(); } _ssRender448(); }
function _ssSaved448(){ _ss448.state='saved'; _ss448.at=Date.now(); _ss448.dirtyAt=0; _ss448.err=''; _ssRender448(); }
function _ssFail448(err){ _ss448.state='fail'; _ss448.err=(err&&err.name)||''; _ssRender448(); }
function _ssRender448(){
  var b=document.getElementById('saveStat448'); if(!b) return;
  var f=(typeof openFiles!=='undefined'&&currentFileIdx>=0)?openFiles[currentFileIdx]:null;
  if(!f){ b.style.display='none'; return; }
  var s=_ss448, t='', c='#8fa8c8', bg='transparent', p=function(n){return (n<10?'0':'')+n;}, d=new Date(s.at);
  if(_unread448[_wsFk429(f)]){ t='前の書込みを\n読込中…'; c='#fff'; bg='#c0392b'; }
  else if(s.state==='fail'){ t='未保存\n再試行中'; c='#fff'; bg='#c0392b'; }
  else if(s.state==='dirty'&&Date.now()-s.dirtyAt>15000){ t='未保存'; c='#fff'; bg='#c0392b'; }
  else if(s.state==='dirty'){ t='保存中…'; c='#f1c40f'; }
  else if(s.state==='saved'){ t='保存済 '+d.getHours()+':'+p(d.getMinutes())+(s.hist?'':'\n履歴は失敗'); c=s.hist?'#2ecc71':'#f39c12'; }
  else { b.style.display='none'; return; }
  b.style.display=''; if(b.textContent!==t) b.textContent=t; b.style.color=c; b.style.background=bg;
}
setInterval(function(){ // 見張り: 保存中のまま、または失敗のまま止まっていたら、もう一度保存する
  if(typeof openFiles==='undefined'||!openFiles.length||document.visibilityState==='hidden') return;
  if(_ss448.state==='fail'||(_ss448.state==='dirty'&&Date.now()-_ss448.dirtyAt>15000)){ try{ _dvAutoSave(); }catch(e){} }
  _ssRender448();
},5000);
document.addEventListener('click',function(e){ if(e.target&&e.target.closest&&e.target.closest('#saveStat448')) openAutoBkRestore443(); });
