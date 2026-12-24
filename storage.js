// storage.js — ローカルストレージ保存・復元
// DXF Viewer V0_116
// 依存グローバル: strokes, dims, savedViews (var), tx, ty, scale, bwMode, currentFileName (viewer.js)
//               hiddenLayers (layer.js)
//               currentTool, currentColor, currentLW (var, HTML inline script)
//               openFiles, openFilesBufs, currentFileIdx (HTML inline script)
// 依存関数: loadPDF, parseDXF, detectScale, updateFileNameDisplay, scheduleDraw, scheduleOverlay (viewer.js)
//           buildLayerModal (layer.js)
//           updateViewmemoState (ui.js)
//           updateUndoRedo (HTML inline script)
//           saveCurrentFileState, updateFileNavUI (HTML inline script)

const SAVE_KEY='dxfview_v1';
const FILE_KEY='dxfview_v1_file';
const MULTI_KEY='dxfview_v1_multi'; // V0_112: マルチファイル復元用
let saveTimer=null;
let _bkTimer=null;   // V0_121: バックアップタイマー
let _bkLastTs=0;     // V0_121: 最後のバックアップ時刻(ms)

// =========================================================
// V0_114: IndexedDB（復元用バイナリ専用）
// 既存 dxfViewerDB(dxfIndex) とは完全に別DB — バージョン競合なし
// =========================================================
const _LS_IDB_NAME='dxfViewerFilesDB';
const _LS_IDB_VER=1;
const _LS_IDB_STORE='dxfFiles';

// V2_46: doSave()のたび（約800msデバウンスで高頻度）に呼ばれるが、従来は毎回
// indexedDB.open()で新規接続を開き、一度もclose()していなかった。_dvAutoSave()で
// 実際にクラッシュを引き起こしたのと同じ「未クローズ接続が溜まる」パターンのため、
// _dvOpenIdb()と同じ対策（接続キャッシュ＋onclose検知による自動再接続）を適用した
var _lsIdbConn=null;
function _lsIdbOpen(cb){
  if(_lsIdbConn){cb(null,_lsIdbConn);return;}
  var req=indexedDB.open(_LS_IDB_NAME,_LS_IDB_VER);
  req.onupgradeneeded=function(e){
    var db=e.target.result;
    // dxfFilesストアのみ作成。dxfViewerDB/dxfIndexには一切触れない。
    if(!db.objectStoreNames.contains(_LS_IDB_STORE))
      db.createObjectStore(_LS_IDB_STORE,{keyPath:'name'});
  };
  req.onsuccess=function(e){
    _lsIdbConn=e.target.result;
    _lsIdbConn.onclose=function(){_lsIdbConn=null;};
    cb(null,_lsIdbConn);
  };
  req.onerror=function(e){cb(e.target.error,null);};
}

// ArrayBufferをname(ファイル名)をキーとして保存
var _lsPutDone448={}; // V4_48: 書込み済みの図面本体は書き直さない(従来は保存のたびに開いている全図面の本体を書き直しており、iPadの負荷と保存失敗の一因だった)
function _lsIdbPut(name,buf){
  if(_lsPutDone448[name]===buf) return;
  _lsIdbOpen(function(err,db){
    if(err)return;
    var tx=db.transaction(_LS_IDB_STORE,'readwrite');
    tx.objectStore(_LS_IDB_STORE).put({name:name,buf:buf,ts:Date.now()});
    tx.oncomplete=function(){ _lsPutDone448[name]=buf; };
  });
}

// V2_24: ファイル本体(dxfFiles)を明示的に削除する。タブを閉じた時の自動削除
// (index.htmlのdoCloseTab)、設定パネルの一括削除機能から使う独立した追加関数。
// 既存のput/get処理(自動保存・復元)には一切影響しない
function _lsIdbDelete(name,cb){
  delete _lsPutDone448[name];
  _lsIdbOpen(function(err,db){
    if(err){ if(cb)cb(err); return; }
    try{
      var tx=db.transaction(_LS_IDB_STORE,'readwrite');
      tx.objectStore(_LS_IDB_STORE).delete(name);
      tx.oncomplete=function(){ if(cb)cb(null); };
      tx.onerror=function(e){ if(cb)cb(e.target.error); };
    }catch(e){ if(cb)cb(e); }
  });
}

// IDB優先→localStorageフォールバック。cb(ArrayBuffer|null)
function _lsIdbGet(name,lsKey,cb){
  _lsIdbOpen(function(err,db){
    if(err){_lsFromStorage(lsKey,cb);return;}
    var tx=db.transaction(_LS_IDB_STORE,'readonly');
    var req=tx.objectStore(_LS_IDB_STORE).get(name);
    req.onsuccess=function(e){
      if(e.target.result&&e.target.result.buf){cb(e.target.result.buf);}
      else{_lsFromStorage(lsKey,cb);}
    };
    req.onerror=function(){_lsFromStorage(lsKey,cb);};
  });
}

// localStorageのbase64バイナリをArrayBufferに変換して返す（旧データ互換）
function _lsFromStorage(lsKey,cb){
  try{
    var fr=localStorage.getItem(lsKey);
    if(!fr){cb(null);return;}
    var obj=JSON.parse(fr);
    if(!obj.b64){cb(null);return;}
    var bin=atob(obj.b64);
    var buf=new ArrayBuffer(bin.length);
    var arr=new Uint8Array(buf);
    for(var i=0;i<bin.length;i++)arr[i]=bin.charCodeAt(i);
    cb(buf);
  }catch(e){cb(null);}
}

// Promise版（tryRestore内でawait用）
function _lsIdbGetP(name,lsKey){
  return new Promise(function(resolve){_lsIdbGet(name,lsKey,resolve);});
}

// =========================================================
// 自動保存スケジュール
// =========================================================
// V4_49: 手が止まって0.8秒後に保存。書き続けている間も最長3秒ごとに保存する(保存に時間がかかる重い図面では自動で間隔を空ける)
var _saveFirst449=0, _saveCost449=0;
function _saveRun449(){ _saveFirst449=0; var t=performance.now(); doSave(); _saveCost449=performance.now()-t; }
function scheduleSave(){_ssDirty448();clearTimeout(saveTimer);var _n=Date.now();if(!_saveFirst449)_saveFirst449=_n;
  var _max=Math.max(3000,Math.min(15000,_saveCost449*20));
  saveTimer=setTimeout(_saveRun449,Math.max(0,Math.min(800,_saveFirst449+_max-_n)));if(typeof verify==='function')verify('scheduleSave');}

// =========================================================
// localStorage へ保存（DXFバイナリはIndexedDBへ）
// =========================================================
// V3_69: ツール設定(色・太さ・蛍光濃度・文字/図形の設定など)だけを、書込みデータとは別の小さな保存場所にも持つ。
// 従来は書込み(strokes)や寸法と同じ1つの大きな保存データに入っていたため、書込みが多くて保存容量を超えた時や、
// 保存処理の途中で失敗した時に、設定だけが巻き添えで保存されず初期値へ戻っていた
var TOOLSET_KEY='dxfview_toolsettings_v1';
function _saveToolSettings69(){
  try{
    localStorage.setItem(TOOLSET_KEY,JSON.stringify({
      bwMode:bwMode,colorLightBg:(typeof colorLightBg!=='undefined'?colorLightBg:false),
      currentTool:currentTool,currentColor:currentColor,currentLW:currentLW,
      currentTextColor:(typeof currentTextColor!=='undefined'?currentTextColor:currentColor),
      currentShapeColor:(typeof currentShapeColor!=='undefined'?currentShapeColor:currentColor),
      currentTextLW:(typeof currentTextLW!=='undefined'?currentTextLW:currentLW),
      currentShapeLW:(typeof currentShapeLW!=='undefined'?currentShapeLW:currentLW),
      currentHL_Color:currentHL_Color,currentHL_LW:currentHL_LW,
      currentHLAlpha:(typeof currentHLAlpha!=='undefined'?currentHLAlpha:0.5),
      currentDimColor:currentDimColor,
      ERASER_RADIUS_PX:(typeof ERASER_RADIUS_PX!=='undefined'?ERASER_RADIUS_PX:20),
      _lastMeasureTool:(typeof _lastMeasureTool!=='undefined'?_lastMeasureTool:null),
      scaleDenom:parseFloat((document.getElementById('scaleDenom')||{}).value)||1,
      dimensionTextMode:dimensionTextMode,inputMode:inputMode
    }));
  }catch(e){}
}
// V4_29: 複数ファイルを開いた時の自動保存失敗(localStorage容量超過)対策。
//   従来は開いている全ファイルの書込みを、小さな保存場所(localStorage: MULTI_KEY)へ毎回まとめて書いていたため、
//   枚数が増えると容量を超えて自動保存に失敗していた。実際に書込みを触れるのは表示中の1ファイルだけなので、
//   表示中ではないファイルの書込みは、容量の大きい別の保存場所(IndexedDB: dv)へ移し、
//   「IndexedDBに確かに書けた」と確認できた内容だけ、MULTI_KEY側の書込みを省略する(省略した印: wIdb=内容の指紋)。
//   復元時は、省略されたファイルの書込みをIndexedDB(dv)から戻す。確認前の内容は従来通りMULTI_KEYに入れる(消えない)
function _wsHash429(f){
  var j=JSON.stringify([f.strokes||[],f.dims||[]]);
  var h=5381; for(var i=0;i<j.length;i++){ h=((h<<5)+h+j.charCodeAt(i))|0; }
  return j.length+':'+(h>>>0);
}
function _wsFk429(f){
  return f.fileKey||(typeof _fileKey==='function'?_fileKey(f.currentFileName||f.name,f.fileSize||0):null)||f.currentFileName||f.name||'';
}
function _wsIdbPut429(f,hash){
  var fk=_wsFk429(f); if(!fk) return;
  if(_unread448[fk]){ _unreadResolve448(fk); return; } // V4_48: 前の書込みを読めるまで上書きしない
  var j=_wsJson448(f.strokes,f.dims); hash=_hashStr448(j);
  _histNote448(fk,f.currentFileName||f.name||'',j,hash);
  _dvWrite448(f,fk,j,hash,function(err,stale){ if(!err&&!stale) f._wIdbHash429=hash; });
}

// V4_45: 書込み履歴(dv)を、空または大幅に減った内容で上書きする直前に、いま入っている中身を保護付きバックアップへ退避する
//   (読み込み失敗などで「空の状態」が保存されても、直前の中身が別枠に残る。同じファイルは10分に1回まで)
var _dvGuardAt445={};
function _dvGuard445(db,rec){
  try{
    var ns=(rec.strokes||[]).length, nd=(rec.dims||[]).length, fk=rec.fk;
    var g=db.transaction('dv','readonly').objectStore('dv').get(fk);
    g.onsuccess=function(){
      var old=g.result; if(!old) return;
      var os=(old.strokes||[]).length, od=(old.dims||[]).length, oldN=os+od, newN=ns+nd;
      if(oldN===0) return;
      if(!(newN===0||(oldN>=10&&newN<oldN*0.5))) return;
      var now=Date.now(); if(now-(_dvGuardAt445[fk]||0)<600000) return; _dvGuardAt445[fk]=now;
      try{ _bkPutPinned443({fileKey:old.fk||fk,ts:Date.parse(old.savedAt)||now,dims:old.dims||[],strokes:old.strokes||[],pinned:true,label:'上書き前のIndexedDB'},function(){}); }catch(e){}
    };
  }catch(e){}
}
// V4_45: 読み込みに失敗した時は、接続を作り直して最大4回まで再読込する(一時的な失敗で「空」と判断しない)
function _wsIdbGetRetry445(fk){
  return new Promise(function(resolve){
    var n=0;
    function go(){
      _wsIdbGet429(fk).then(function(rec){
        if(rec||n>=3){ resolve(rec||null); return; }
        n++; _dvResetConn440(); setTimeout(go,200*n);
      });
    }
    go();
  });
}
var _lostTry445=0;
function _tryRecoverLost445(f,fk){ // 空のままの「読めなかった」ファイルについて、書込みをもう一度読みに行く(5秒に1回まで)
  var now=Date.now(); if(now-_lostTry445<5000) return; _lostTry445=now;
  _wsIdbGetRetry445(fk).then(function(rec){
    if(!rec||!((rec.strokes&&rec.strokes.length)||(rec.dims&&rec.dims.length))) return;
    if(f.strokes&&f.strokes.length) return;
    f._wLost445=null;
    try{
      _applyDxfviewJson176(JSON.stringify({format:'dxfview',strokes:rec.strokes||[],dims:rec.dims||[],
        savedViews:(typeof savedViews!=='undefined'?savedViews:[]),hiddenLayers:(typeof hiddenLayers!=='undefined'?Array.from(hiddenLayers):[])}),{});
      if(typeof showGuide==='function') showGuide('読めていなかった書込みを読み込みました(書込み'+(rec.strokes||[]).length+'件)',3500);
    }catch(e){}
  });
}
function _wsIdbGet429(fk){
  return new Promise(function(resolve){
    try{
      _dvOpenIdb(function(err,db){
        if(err||!db){ resolve(null); return; }
        try{ var g=db.transaction('dv','readonly').objectStore('dv').get(fk); g.onsuccess=function(){ resolve(g.result||null); }; g.onerror=function(){ resolve(null); }; }
        catch(e){ resolve(null); }
      });
    }catch(e){ resolve(null); }
  });
}
// V4_48: localStorageが満杯の時: まずIndexedDBへ保存・確認し、確認できた書込みをlocalStorageから省いて書き直す。
//   それでも書けない時だけ警告を出す。戻り値true=書き直しを予約した
var _lsFull448=false, _lsFullT448=null, _lsFullN448=0;
function _lsFullRetry448(){
  _lsFull448=true; _dvAutoSave(); try{ scheduleBkSave(); }catch(e){}
  if(_lsFullT448) return true;
  if(_lsFullN448>=3){ _lsFullN448=0; return false; } // 3回続けて書けない → 警告
  _lsFullN448++;
  _lsFullT448=setTimeout(function(){ _lsFullT448=null; doSave(); },2500);
  return true;
}
function doSave(){
  if(_restoring445){ if(openFiles.length) _dvAutoSave(); return; } // V4_45: 起動時の復元中は保存しない / V4_48: その間に開いたファイルの書込みだけはIndexedDBへ保存する
  // V2_17: 複数/単一ファイルオープン処理中(_isOpeningFileBusy)は、currentFileIdxと
  // currentFileNameが一時的に食い違う瞬間があるため、doSave()を実行するとタブへの
  // 誤書込みが起こりうる(V2_06で対策したscheduleSave()のno-op化はscheduleSave経由の
  // 呼び出ししか防げず、visibilitychange/pagehide/beforeunloadがdoSave()を直接
  // 呼ぶ経路や、単一ファイルオープン中に既存タイマーが発火する経路は未対策だった)。
  // ファイルオープン処理中は保存自体を1回スキップし、完了後にscheduleSave()が
  // 改めて呼ばれることで最終状態を正しく保存する(既存のV2_06対策と矛盾しない)
  if(typeof _isOpeningFileBusy!=='undefined'&&_isOpeningFileBusy){
    if(typeof verify==='function')verify('doSave:skipped(opening)');
    return;
  }
  if(typeof verify==='function')verify('doSave:start');
  _saveToolSettings69(); // V3_69: 設定は最初に小さな別保存へ(以降の大きな保存が失敗しても設定は残す)
  try{
    // V0_140: saveCurrentFileState廃止 — openFiles[]は常に最新（参照エイリアス）
    // ビュー状態（tx/ty/scale/hiddenLayersArr）のみ現在ファイルに同期する
    if(typeof openFiles!=='undefined'&&currentFileIdx>=0&&currentFileIdx<openFiles.length){
      var _cfsv=openFiles[currentFileIdx];
      _cfsv.tx=tx;_cfsv.ty=ty;_cfsv.scale=scale;_cfsv.fitScale=fitScale;
      _cfsv.hiddenLayersArr=Array.from(hiddenLayers);
      var _pnSv=1;try{if(typeof pdfPageNum!=='undefined')_pnSv=pdfPageNum;}catch(e){}
      _cfsv.pdfPageNum=_pnSv;
      _cfsv.currentFileName=currentFileName;_cfsv.fileSize=currentFileSize;
      if(typeof _diSyncStateToFile==='function') _diSyncStateToFile(); // V1_162: 図面番号欄インセットの状態も同期
    }
    const sd=parseFloat(document.getElementById('scaleDenom').value)||1;
    const _insetSv162=(typeof currentFileIdx!=='undefined'&&currentFileIdx>=0&&openFiles[currentFileIdx])?(openFiles[currentFileIdx].insetState||null):null;
    // V4_19: 保存データ(SAVE_KEY)は、複数タブ用(MULTI_KEY)にも同じ書込みが入るため、MULTI_KEYを使える時は書込み(strokes/dims)を省いて保存し、保存領域の使用量を減らす
    var _ly60=0; try{ var _lx60=window._lnkExtra52&&window._lnkExtra52(); if(_lx60) _ly60=_lx60.h; }catch(e){} // V4_60: 上下分割中はメイン画面が下へずれているので、分割前の位置に直して保存する(再起動時に図面が上へずれていた)
    var _saveObj419={
      wTs:(openFiles[currentFileIdx]||{})._wTs448||0, // V4_48
      strokes,dims,savedViews,tx,ty:ty+_ly60,scale,fitScale,
      bwMode,colorLightBg:(typeof colorLightBg!=='undefined'?colorLightBg:false),scaleDenom:sd,hiddenLayers:[...hiddenLayers], // V2_48: カラー(背景白)状態も保存
      currentTool,currentColor,currentLW,currentFileName,fileSize:currentFileSize,
      fileKey:(typeof _fileKey==='function'?_fileKey(currentFileName,currentFileSize):null),
      // V2_102: ペン(currentColor)から独立させた文字・図形の色。旧バージョンには無い項目のため、
      // 復元側(下記2箇所)は未定義ならcurrentColorへフォールバックする
      currentTextColor:(typeof currentTextColor!=='undefined'?currentTextColor:currentColor),
      currentShapeColor:(typeof currentShapeColor!=='undefined'?currentShapeColor:currentColor),
      // V2_103: ペン(currentLW)から独立させた文字・図形の太さ。旧バージョンには無い項目
      // のため、復元側(下記2箇所)は未定義ならcurrentLWへフォールバックする
      currentTextLW:(typeof currentTextLW!=='undefined'?currentTextLW:currentLW),
      currentShapeLW:(typeof currentShapeLW!=='undefined'?currentShapeLW:currentLW),
      currentHL_Color,currentHL_LW,currentDimColor,
      currentHLAlpha:(typeof currentHLAlpha!=='undefined'?currentHLAlpha:0.5), // V2_98: 蛍光ペン濃度を保存
      ERASER_RADIUS_PX:(typeof ERASER_RADIUS_PX!=='undefined'?ERASER_RADIUS_PX:20), // V1_207: 消しゴム範囲を保存
      _lastMeasureTool:(typeof _lastMeasureTool!=='undefined'?_lastMeasureTool:null), // V1_210: 前回選んだ計測ツールを保存
      dimensionTextMode,inputMode, // V0_154: dimTextManualPxは「サイズ指定」廃止に伴い削除
      pdfPageNum:(typeof pdfPageNum!=='undefined'?pdfPageNum:1), // V0_135: PDFページ番号保存
      pdfRot100:(typeof pdfDoc!=='undefined'&&pdfDoc&&pdfDoc._rotExtra&&Object.keys(pdfDoc._rotExtra).length)?pdfDoc._rotExtra:null, // V3_100: ページ回転
      insetState:_insetSv162 // V1_162: 図面番号欄インセットの位置・倍率・表示ON/OFF
    };
    var _multiExpected419=(typeof openFiles!=='undefined'&&openFiles.length>=1&&typeof openFilesBufs!=='undefined');
    if(_multiExpected419){
      // 先に省略版を書く(古い大きなデータを置き換えて空きを作ってから、複数タブ用を書くため)
      var _slim419=Object.assign({},_saveObj419); delete _slim419.strokes; delete _slim419.dims; _slim419.slim=true;
      try{ localStorage.setItem(SAVE_KEY,JSON.stringify(_slim419)); }catch(_eS){ if(!_lsFull448) throw _eS; } // V4_48: 満杯の時は、下のMULTI_KEYを小さくしてから書き直す
    }else{
      localStorage.setItem(SAVE_KEY,JSON.stringify(_saveObj419));
    }
    // V0_112: マルチファイル保存
    if(typeof openFiles!=='undefined'&&openFiles.length>=1&&typeof openFilesBufs!=='undefined'){ // V3_61: 1件のみでも保存する(従来は2件以上のみ。1件だけ開いた状態で別PDFを開くと、前のファイルがタブから消えていた)
      var _mStates=openFiles.map(function(f,_fi429){
        // V4_29: 表示中ではないファイルは、IndexedDBへの保存を確認できた内容だけ書込みを省略する(確認前は従来通り入れる)
        var _h429=_wsHash429(f), _omit429=false, _fk448=_wsFk429(f), _has448=!!((f.strokes&&f.strokes.length)||(f.dims&&f.dims.length));
        _wsStamp448(f,_fk448,_h429,!_has448);
        // V4_50: 書込みの多い図面(約30万文字〜)は、1枚だけでもiPadのlocalStorageの枠を使い切るため、表示中でもlocalStorageには入れず、
        //   IndexedDBに保存できていることを確認した上で「IndexedDBを見る」印だけにする。画面を離れる時だけは、書けなくてもよい前提で中身も入れる
        if(_fi429===currentFileIdx&&_has448&&parseInt(_h429,10)>300000&&_dvOk448[_fk448]&&_ss448.state!=='fail'&&document.visibilityState!=='hidden'&&!_unread448[_fk448]) _omit429=true;
        if(_fi429===currentFileIdx&&_has448&&_lsFull448&&_dvOk448[_fk448]===_h429&&!_unread448[_fk448]) _omit429=true; // V4_48: 満杯の時は、確認済みなら表示中の分も省く
        if(_fi429!==currentFileIdx&&((f.strokes&&f.strokes.length)||(f.dims&&f.dims.length))){
          if(f._wIdbHash429===_h429) _omit429=true; else _wsIdbPut429(f,_h429);
        }
        return {
          name:f.name,currentFileName:f.currentFileName,fileKey:f.fileKey||null,
          strokes:_omit429?[]:(f.strokes||[]),dims:_omit429?[]:(f.dims||[]),wIdb:_omit429?_h429:undefined,wTs:f._wTs448||0,unread448:_unread448[_fk448]?1:undefined,
          savedViews:f.savedViews||[null,null,null,null,null],
          hiddenLayersArr:f.hiddenLayersArr||[],
          tx:f.tx||0,ty:(f.ty||0)+(_fi429===currentFileIdx?_ly60:0),scale:f.scale||1,fitScale:f.fitScale||1,
          fileSize:f.fileSize||0,scaleDenom:sd,
          isPDF:!!(f.pdfDoc||f.pdfImage),
          isExcel:!!f.excelWb, excelSheetIdx:f.excelSheetIdx||0, // V1_76
          pdfPageNum:f.pdfPageNum||1, // V0_135: PDFページ番号保存
          pdfRot100:(f.pdfDoc&&f.pdfDoc._rotExtra&&Object.keys(f.pdfDoc._rotExtra).length)?f.pdfDoc._rotExtra:null, // V3_100: ページ回転
          insetState:f.insetState||null,locked:!!f.locked // V1_162: 図面番号欄インセットの位置・倍率・表示ON/OFF
        };
      });
      // V0_114: DXFバイナリはIndexedDBへ保存（サイズ制限・容量制限なし）
      for(var _i=0;_i<openFiles.length;_i++){
        var _buf=openFilesBufs[_i];
        var _fname=openFiles[_i].fileKey||openFiles[_i].currentFileName||openFiles[_i].name; // V0_116: fileKey優先
        if(_buf&&_fname)_lsIdbPut(_fname,_buf);
      }
      try{
        localStorage.setItem(MULTI_KEY,JSON.stringify({
          count:openFiles.length,
          currentFileIdx:currentFileIdx,
          files:_mStates
        }));
        _lsFullN448=0;
        if(_lsFull448) try{ localStorage.setItem(SAVE_KEY,JSON.stringify(_slim419)); }catch(_eS2){}
      }catch(e2){ if(_lsFullRetry448()) return; /* V3_16: 保存失敗時に前回の正常な複数タブ復元データを消さない(従来はremoveItemで全タブ復元不可になっていた) */
        // V4_19: 複数タブ用が書けなかった時は、書込み入りのSAVE_KEYに戻して、少なくとも現在のファイルは復元できるようにする(書けなければ下の通知と退避に任せる)
        try{ localStorage.setItem(SAVE_KEY,JSON.stringify(_saveObj419)); }catch(_e419){}
        try{ _dvAutoSave(); }catch(_e3){}
        _lsFailNotice(e2); }
    }else{
      localStorage.removeItem(MULTI_KEY);
    }
    if(typeof verify==='function')verify('doSave:done');
    scheduleBkSave(); // V0_121: クールダウン方式バックアップをスケジュール
    _dvAutoSave(); // V0_127: .dxfview自動保存
    // V1_01: Supabaseへも現在ファイルの注記(strokes/dims)を自動保存（非同期・失敗しても無視）
    if(typeof _sbPushCurrentAnnotations==='function'){try{_sbPushCurrentAnnotations();}catch(e){}}
  }catch(e){if(typeof verifyWarn==='function')verifyWarn('localStorage保存失敗');
    if(_lsFullRetry448()) return;
    // V4_18: localStorageが失敗しても、書込み(IndexedDB)と自動バックアップの保存は必ず行う(従来はここを通らず、満杯の間は何も保存されなかった)
    try{ _dvAutoSave(); }catch(_e1){} try{ scheduleBkSave(); }catch(_e2){}
    _lsFailNotice(e);}
}
// V3_16: 自動保存(localStorage)が失敗した時、無言で握りつぶさず画面下に警告を出す(60秒に1回まで)
// V4_18: 失敗した時は、開いている全タブの書込みを別の保存場所(IndexedDB: dv と backups)へ緊急退避してから、
//        実際の状態(容量不足か/別の原因か・退避できたか)を知らせる。データが消えないことを最優先にする
var _lsFailNoticeAt=0;
function _lsFailNotice(err){
  try{
    var now=Date.now(); if(now-_lsFailNoticeAt<60000) return; _lsFailNoticeAt=now;
    var quota=!!(err&&(err.name==='QuotaExceededError'||err.name==='NS_ERROR_DOM_QUOTA_REACHED'||err.code===22||err.code===1014));
    var msgHead=quota?'ブラウザの保存領域がいっぱいで、自動保存できませんでした。':'自動保存に失敗しました'+(err&&err.name?'('+err.name+')':'')+'。';
    _showSaveNotice418(msgHead+'書込みを別の保存場所へ退避しています…','#c0392b',6000);
    _emergencySaveAll417().then(function(r){
      var tail=(r.ok>0&&r.fail===0)?'書込みは別の保存場所(IndexedDB)に退避済みです。':(r.ok>0?'一部のタブの退避に失敗しました。':'退避にも失敗しました。');
      _showSaveNotice418(msgHead+tail+'念のため「Backup」で書き出してください。', r.fail===0&&r.ok>0?'#b9770e':'#c0392b', 12000);
    });
  }catch(e){}
}
function _showSaveNotice418(text,bg,ms){
  try{
    var old=document.getElementById('_saveNotice418'); if(old&&old.parentNode) old.parentNode.removeChild(old);
    var d=document.createElement('div'); d.id='_saveNotice418';
    d.textContent=text;
    d.style.cssText='position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:99999;background:'+bg+';color:#fff;font-size:13px;font-weight:700;padding:10px 16px;border-radius:10px;box-shadow:0 4px 18px rgba(0,0,0,.5);max-width:90vw;line-height:1.5;';
    d.addEventListener('click',function(){ if(d.parentNode) d.parentNode.removeChild(d); });
    document.body.appendChild(d); setTimeout(function(){ if(d.parentNode) d.parentNode.removeChild(d); },ms||6000);
  }catch(e){}
}
// V4_18: 開いている全タブの書込み(strokes/dims)を IndexedDB(dv)と自動バックアップ(backups)へ即時保存する。
//        localStorage が満杯でも、IndexedDB は別枠のため保存できることが多い。{ok:成功タブ数, fail:失敗タブ数}を返す
function _emergencySaveAll417(){
  return new Promise(function(resolve){
    var ok=0,fail=0;
    try{
      if(typeof openFiles==='undefined'||!openFiles.length||typeof _dvOpenIdb!=='function'){ resolve({ok:0,fail:0}); return; }
      _dvOpenIdb(function(err,db){
        if(err||!db){ resolve({ok:0,fail:openFiles.length}); return; }
        var jobs=openFiles.map(function(f){
          return new Promise(function(res){
            try{
              var fk=f.fileKey||(typeof _fileKey==='function'?_fileKey(f.currentFileName,f.fileSize):null)||f.currentFileName||f.name;
              if(!fk||_unread448[fk]){ res(null); return; }
              var st=(f.strokes||[]).map(function(x){return x.pts?Object.assign({},x,{pts:x.pts.slice()}):Object.assign({},x);});
              var dm=(f.dims||[]).slice();
              var rec={fk:fk,format:'dxfview',version:1,fileName:f.currentFileName||f.name||'',fileSize:f.fileSize||0,savedAt:new Date().toISOString(),dims:dm,strokes:st};
              _dvGuard445(db,rec); var tx=db.transaction('dv','readwrite'); tx.objectStore('dv').put(rec);
              tx.oncomplete=function(){ try{ if(typeof _bkPut==='function') _bkPut(fk,dm.slice(),st.slice()); }catch(e){} res(true); };
              tx.onerror=tx.onabort=function(){ res(false); };
            }catch(e){ res(false); }
          });
        });
        Promise.all(jobs).then(function(rs){ rs.forEach(function(r){ if(r===true) ok++; else if(r===false) fail++; }); resolve({ok:ok,fail:fail}); });
      });
    }catch(e){ resolve({ok:ok,fail:fail+1}); }
  });
}
// V4_18: IndexedDB への書込み保存(dv)が失敗した時も、無言にせず知らせる(60秒に1回まで)。1回だけ3秒後に再試行する
var _idbFailNoticeAt=0, _dvRetry418=0, _dvRetryN440=0, _idbFailActive440=false;
// V4_40: 失敗した時は 3秒→10秒→30秒 と最大3回、接続を作り直して再試行する(従来は1回だけで、壊れた接続を使い回していた)。
//        通知に失敗の種類を出し、保存できた時は「復旧しました」と知らせる
function _idbFailNotice418(err){
  try{
    _idbFailActive440=true;
    var delays=[3000,10000,30000];
    if(!_dvRetry418&&_dvRetryN440<delays.length){
      _dvRetry418=1; var d=delays[_dvRetryN440++];
      setTimeout(function(){ _dvRetry418=0; try{ _dvResetConn440(); _dvAutoSave(); }catch(e){} },d);
    }
    var now=Date.now(); if(now-_idbFailNoticeAt<60000) return; _idbFailNoticeAt=now;
    var nm=err&&err.name?String(err.name):''; var quota=(nm==='QuotaExceededError'||(err&&err.code===22));
    var head=quota?'保存領域がいっぱいで、書込みデータ(IndexedDB)を保存できません。':'書込みデータの保存(IndexedDB)に失敗しました'+(nm?'('+nm+')':'')+'。接続を作り直して再試行します。';
    _showSaveNotice418(head+'続くようなら「Backup」で書き出してください。','#c0392b',8000);
  }catch(e){}
}
// V4_40: 保存に成功した時。失敗後の復旧なら、赤い警告を消して緑で知らせる
function _idbOk440(){
  try{
    _dvRetryN440=0;
    if(!_idbFailActive440) return;
    _idbFailActive440=false; _idbFailNoticeAt=0;
    _showSaveNotice418('書込みデータの保存が復旧しました。','#1e8449',3500);
  }catch(e){}
}
// V4_18: ブラウザに「この保存領域は自動で消さないで」と依頼する(容量が逼迫しても書込みデータが勝手に削除されにくくなる)
try{ if(navigator.storage&&navigator.storage.persist) navigator.storage.persist(); }catch(e){}

// =========================================================
// ファイルを IndexedDB へ保存（V0_114: localStorageから移行）
// =========================================================
function saveFile(buf,name){
  if(!buf||!name)return;
  if(typeof verify==='function')verify('saveFile',{name:name});
  _lsIdbPut(name,buf); // V0_114: IDBのみ保存（サイズ・容量制限なし）
}

// =========================================================
// ページ読み込み時の復元
// =========================================================
// V3_66: 保存済みのツール設定(色・太さ・文字/図形の設定・ツール等)を復元する。通常の復元と、起動時にファイルを渡された時の
// 復元(前回タブだけ後ろへ追加する経路)の両方から使う。以前は後者で呼ばれず、設定が初期値に戻って上書き保存されていた
function _applySavedToolSettings66(){
  // V3_69: 小さな設定専用の保存(TOOLSET_KEY)があれば、それを優先して従来の保存データへ上書きして使う
  var _raw2=localStorage.getItem(SAVE_KEY), _tsRaw69=null;
  try{ _tsRaw69=localStorage.getItem(TOOLSET_KEY); }catch(e){}
  if(!_raw2&&_tsRaw69) _raw2='{}';
  if(_raw2){
    var _d2=JSON.parse(_raw2);
    if(_tsRaw69){ try{ var _ts69=JSON.parse(_tsRaw69); for(var _k69 in _ts69){ if(_ts69[_k69]!==undefined&&_ts69[_k69]!==null) _d2[_k69]=_ts69[_k69]; } }catch(e){} }
    bwMode=!!_d2.bwMode;
    colorLightBg=!!_d2.colorLightBg; // V2_48: カラー(背景白)状態を復元
    currentTool=_d2.currentTool||'sketch'; if(currentTool==='image')currentTool='sketch'; // V3_72
    if(currentTool==='dx'||currentTool==='dy')currentTool='dxdy';
    if(currentTool==='circDim'||currentTool==='radDim'||currentTool==='lp'||currentTool==='lineLen')currentTool='sketch'; // V0_148.1: DIM/LP系は状態機械(active)を復元できずボタン表示と実動作が食い違うためsketchに正規化 / V1_240: 線の長さも同様の理由でここに追加
    if(_d2.currentColor)currentColor=_d2.currentColor;
    // V2_102: 文字・図形の色を復元。旧バージョンのデータ(この項目自体が無い)を
    // 読み込んだ場合は、従来と見た目が変わらないようcurrentColorへフォールバックする
    currentTextColor=_d2.currentTextColor||currentColor;
    currentShapeColor=_d2.currentShapeColor||currentColor;
    // V2_102: .color-btnは#colorOverlay(ペン/文字共用)と#shapeToolPopup(図形専用)の
    // 2箇所にあり、それぞれ比較対象の色状態が異なるため、単純な一括toggleではなく
    // _syncColorBtnActive()(tool.js)にまとめて任せる
    if(typeof _syncColorBtnActive==='function'){
      _syncColorBtnActive();
    } else {
      document.querySelectorAll('.color-btn').forEach(b=>{
        const[r,g,b_]=b.dataset.color.split(',').map(Number);
        b.classList.toggle('active',r===currentColor.r&&g===currentColor.g&&b_===currentColor.b);
      });
    }
    if(_d2.currentLW)currentLW=_d2.currentLW;
    // V2_103: 文字・図形の太さを復元。旧バージョンのデータ(この項目自体が無い)を
    // 読み込んだ場合は、従来と見た目が変わらないようcurrentLWへフォールバックする
    currentTextLW=_d2.currentTextLW||currentLW;
    currentShapeLW=_d2.currentShapeLW||currentLW;
    // V2_103: .lw-btnも.color-btnと同じ理由(#colorOverlay=ペン/文字共用、
    // #shapeToolPopup=図形専用で比較対象の太さ状態が異なる)で、_syncLwBtnActive()
    // (tool.js)にまとめて任せる
    if(typeof _syncLwBtnActive==='function'){
      _syncLwBtnActive();
    } else {
      document.querySelectorAll('.lw-btn').forEach(b=>{
        b.classList.toggle('active',parseFloat(b.dataset.lw)===currentLW);
      });
    }
    const _lwl=document.getElementById('lwLabel');if(_lwl)_lwl.textContent=currentLW;
    const _tsl86=document.getElementById('textSizeLabel');if(_tsl86)_tsl86.textContent=currentTextLW; // V2_86/V2_103
    if(_d2.currentHL_Color)currentHL_Color=_d2.currentHL_Color;
    if(_d2.currentHL_LW)currentHL_LW=_d2.currentHL_LW;
    if(_d2.currentHLAlpha)currentHLAlpha=_d2.currentHLAlpha; // V2_98: 旧データ(未設定)はV3_08初期値0.5のまま維持
    if(_d2.currentDimColor)currentDimColor=_d2.currentDimColor;
    if(_d2.ERASER_RADIUS_PX)ERASER_RADIUS_PX=_d2.ERASER_RADIUS_PX; // V1_207
    if(_d2._lastMeasureTool)_lastMeasureTool=_d2._lastMeasureTool; // V1_210: 前回の計測ツールを復元
    document.querySelectorAll('.hl-color-btn').forEach(b=>{
      const[r,g,b_]=b.dataset.color.split(',').map(Number);
      b.classList.toggle('active',r===currentHL_Color.r&&g===currentHL_Color.g&&b_===currentHL_Color.b);
    });
    document.querySelectorAll('.hl-lw-btn').forEach(b=>{
      b.classList.toggle('active',parseFloat(b.dataset.lw)===currentHL_LW);
    });
    const _hlwl207=document.getElementById('hlLwLabel');if(_hlwl207)_hlwl207.textContent=currentHL_LW; // V1_207
    document.querySelectorAll('.hl-alpha-btn').forEach(b=>{ // V2_98
      b.classList.toggle('active',Math.round(parseFloat(b.dataset.alpha))===Math.round(currentHLAlpha*100));
    });
    const _hal117=document.getElementById('hlAlphaLabel');if(_hal117)_hal117.textContent=Math.round(currentHLAlpha*100)+'%'; // V2_117
    document.querySelectorAll('.dim-color-btn').forEach(b=>{
      b.classList.toggle('active',b.dataset.color===currentDimColor);
    });
    document.querySelectorAll('.er-btn').forEach(b=>{ // V1_207
      b.classList.toggle('active',parseFloat(b.dataset.er)===ERASER_RADIUS_PX);
    });
    const _erl207=document.getElementById('eraserSizeLabel');if(_erl207)_erl207.textContent=ERASER_RADIUS_PX; // V1_207
    if(_d2.scaleDenom)document.getElementById('scaleDenom').value=_d2.scaleDenom;
    if(typeof updateBwToggleBtn==='function')updateBwToggleBtn();
    document.querySelectorAll('.tool-btn').forEach(b=>{
      b.classList.toggle('active',b.dataset.tool===currentTool);
    });
    {const _mb207=document.getElementById('measureToggleBtn');if(_mb207)_mb207.classList.toggle('tool-active',['dxdy','diag','ll','lp','circDim','radDim','lineLen'].indexOf(currentTool)>=0);} // V1_207: tool.jsのconst _MEASURE_TOOL_LABELSは別scriptタグのためbareでは参照できず、ここでは同じ判定を直接書く
      // V2_19: 【注意】計測ツールの種類をtool.js側(_MEASURE_TOOL_LABELS/_MEASURE_TOOL_ICON_INNER/
      // _TOOL_COLOR_MODE等)で追加・変更した場合、この配列(および同じ配列を持つstorage.js内の
      // もう1箇所)も必ず手動で追従させること。ここは自動連動していないため、更新を怠ると
      // 復元直後だけ計測ボタンの枠ハイライトがずれる不具合が再発する(デバッグ計画での指摘事項)
    if(typeof _syncMeasureToggleBtnIcon==='function') _syncMeasureToggleBtnIcon(); // V1_219: 計測ボタンのアイコンも復元したcurrentToolに同期
    if(typeof _syncShapeToggleBtnIcon==='function') _syncShapeToggleBtnIcon(); // V2_96: 図形ボタンのアイコン/ラベルも復元したcurrentToolに同期
    if(_d2.dimensionTextMode&&_d2.dimensionTextMode!=='manual')dimensionTextMode=_d2.dimensionTextMode; // V0_154: manual廃止
    if(typeof updateDimTextModeUI==='function')updateDimTextModeUI();
    if(_d2.inputMode)inputMode=_d2.inputMode;
    if(typeof updateInputModeUI==='function')updateInputModeUI();
    if(typeof updateToolColorDots==='function')updateToolColorDots();
  }
}

// V4_45: 起動時の復元中(書込みの再読込で時間がかかる間)は、自動保存を止める。
//   復元が終わる前に保存が走ると、まだ空のタブ一覧(または空の書込み)が保存され、復元元の記録まで消えるため
var _restoring445=false;
async function tryRestore(){
  _restoring445=true;
  try{ return await _tryRestoreInner445(); }
  finally{ _restoring445=false; } // 復元直後に自動で保存はしない(復元に失敗した時、空の状態で保存して復元元を消さないため)
}
async function _tryRestoreInner445(){
  try{ _applySavedToolSettings66(); }catch(e66){} // V3_66: 最初に設定を戻す(起動直後にファイルを開いて自動保存が走っても、初期値で上書きされないようにする)
  if(typeof verify==='function')verify('tryRestore:start');

  // ── V0_112: マルチファイル復元 ──────────────────────────────
  var _multiOk=false;
  try{
    const _mr=localStorage.getItem(MULTI_KEY);
    if(_mr){
      const _md=JSON.parse(_mr);
      if(_md.files&&_md.files.length>=1){ // V3_61
        // V4_29: 書込みを省略して保存したファイル(wIdb)は、IndexedDB(dv)から書込みを戻す
        // V4_48: 全ファイルについてIndexedDBと比べ、新しい方を使う(容量不足で古いまま止まったlocalStorageの内容で上書きしない)
        var _lost429=[], _unr448=[];
        await Promise.all(_md.files.map(async function(_hf){
          if(!_hf||_hf.isExcel) return;
          var _pk=await _pickNewest448(_hf,_wsFk429(_hf)), _nm=_hf.currentFileName||_hf.name||'';
          if(_pk==='lost') _lost429.push(_nm); if(_pk==='unread') _unr448.push(_wsFk429(_hf));
        }));
        if(_unr448.length) setTimeout(function(){ _unr448.forEach(_unreadResolve448); },3000);
        if(_lost429.length&&typeof showGuide==='function') setTimeout(function(){ showGuide('書込みを読み込めなかったファイルがあります: '+_lost429.join(' / ')+'(設定の「書込みを戻す」から戻せます)',8000); },1500);
        var _restored=[];
        var _rbufs=[];
        var _activeLocal=-1;
        for(var _i=0;_i<_md.files.length;_i++){
          var _mf=_md.files[_i];
          var _fname=_mf.fileKey||_mf.currentFileName||_mf.name; // V0_116: fileKey優先（後方互換fallback付き）
          // V0_114: IDB優先→localStorageフォールバック
          var _buf2=await _lsIdbGetP(_fname,FILE_KEY+'_'+_i);
          if(!_buf2) continue;
          // V1_55: 従来はPDFタブを無条件でcontinueして復元対象から除外していたため、
          // DXFと一緒にPDFタブを開いていた場合、アプリを閉じて再度開くとPDFタブだけ
          // 消えてしまう不具合があった。pdfjsLib.getDocument()でpdfDocを再構築し、
          // 保存されていたページを再描画してpdfImageも復元するようにした
          if(_mf.isPDF){
            try{
              if(typeof pdfjsLib==='undefined') continue;
              var _pnR=_mf.pdfPageNum||1;
              var _pdocR=await pdfjsLib.getDocument(_pdfOpts71(_buf2.slice(0))).promise; // V1_52同様、bufをdetachさせないようコピーを渡す
              if(typeof _pdfWrapDoc100==='function'){ _pdfWrapDoc100(_pdocR); if(_mf.pdfRot100) _pdocR._rotExtra=_mf.pdfRot100; } // V3_100
              var _pageR=await _pdocR.getPage(_pnR);
              // V1_85: 基準解像度を固定3からPDF_BASE_SCALE(既定4)へ。メイン画面のrenderPdfPage()と
              // 同じ基準に揃える（このタブはアクティブになった時にswitchToFile側で改めて
              // 表示範囲に応じた高解像度化の対象になる）
              var _vpR=_pageR.getViewport({scale:(typeof PDF_BASE_SCALE!=='undefined'?PDF_BASE_SCALE:4)});
              var _offR=document.createElement('canvas');
              _offR.width=_vpR.width;_offR.height=_vpR.height;
              await _pageR.render({canvasContext:_offR.getContext('2d'),viewport:_vpR}).promise;
              var _pdfImgR={img:_offR,wx:0,wy:_vpR.height/_vpR.scale,ww:_vpR.width/_vpR.scale,wh:_vpR.height/_vpR.scale};
              var _sv3=(_mf.savedViews||[]).slice();
              while(_sv3.length<5)_sv3.push(null);
              var _fstP={
                name:_mf.currentFileName||_mf.name,
                currentFileName:_mf.currentFileName||_mf.name,
                fileKey:_mf.fileKey||_fname,
                doc:null,pdfDoc:_pdocR,pdfImage:_pdfImgR,pdfPageNum:_pnR,
                strokes:_mf.strokes||[],
                dims:_mf.dims||[],
                images:[],
                savedViews:_sv3,
                hiddenLayersArr:_mf.hiddenLayersArr||[],
                tx:_mf.tx||0,ty:_mf.ty||0,scale:_mf.scale||1,fitScale:_mf.fitScale||1,
                fileSize:_mf.fileSize||0,
                insetState:_mf.insetState||null,locked:!!_mf.locked, // V1_162: 図面番号欄インセット
                _wTs448:_mf.wTs||0 // V4_45
              };
              if(_i===_md.currentFileIdx) _activeLocal=_restored.length;
              _restored.push(_fstP);
              _rbufs.push(_buf2);
            }catch(e2){console.warn('[PDFタブ復元]',e2);}
            continue;
          }
          // V1_76: Excel(.xlsx/.xls/.csv)タブの復元。excelWb自体は保存していないため、
          // 保存済みのバイナリ(buf)からXLSX.read()で再構築する（PDFのpdfjsLib.getDocument()と同じ方針）
          if(_mf.isExcel){
            try{
              if(typeof XLSX==='undefined') continue;
              // V1_106: CSVは文字コード自動判定(UTF-8→Shift-JIS)してから文字列として渡す
              var _isCsv176=(_mf.currentFileName||_mf.name||'').toLowerCase().endsWith('.csv');
              var _wbR176=_isCsv176
                ?XLSX.read(_decodeTextAuto(_buf2.slice(0)),{type:'string'})
                :XLSX.read(_buf2.slice(0),{type:'array'});
              var _sv4=(_mf.savedViews||[]).slice();
              while(_sv4.length<5)_sv4.push(null);
              var _fstX={
                name:_mf.currentFileName||_mf.name,
                currentFileName:_mf.currentFileName||_mf.name,
                fileKey:_mf.fileKey||_fname,
                doc:null,pdfDoc:null,pdfImage:null,pdfPageNum:1,
                excelWb:_wbR176,excelSheetIdx:_mf.excelSheetIdx||0,
                strokes:_mf.strokes||[],
                dims:_mf.dims||[],
                images:[],
                savedViews:_sv4,
                hiddenLayersArr:_mf.hiddenLayersArr||[],
                tx:_mf.tx||0,ty:_mf.ty||0,scale:_mf.scale||1,fitScale:_mf.fitScale||1,
                fileSize:_mf.fileSize||0,
                insetState:_mf.insetState||null,locked:!!_mf.locked, // V1_162: 図面番号欄インセット
                _wTs448:_mf.wTs||0 // V4_45
              };
              if(_i===_md.currentFileIdx) _activeLocal=_restored.length;
              _restored.push(_fstX);
              _rbufs.push(_buf2);
            }catch(e2){console.warn('[Excelタブ復元]',e2);}
            continue;
          }
          try{
            var _pdoc=parseAnyDrawing(_buf2,_mf.currentFileName||_mf.name); // V1_173: .tdf対応
            var _sv=(_mf.savedViews||[]).slice();
            while(_sv.length<5)_sv.push(null);
            var _fst={
              name:_mf.currentFileName||_mf.name,
              currentFileName:_mf.currentFileName||_mf.name,
              fileKey:_mf.fileKey||_fname, // V0_160: 記憶(savedViews)のファイル横断ジャンプ判定に必須
              doc:_pdoc,pdfDoc:null,pdfImage:null,pdfPageNum:1,
              strokes:_mf.strokes||[],
              dims:_mf.dims||[],
              images:[],
              savedViews:_sv, // V0_160: 参照のみ残す（もはや読み出しには使わない。後方互換のため保持）
              hiddenLayersArr:_mf.hiddenLayersArr||[],
              tx:_mf.tx||0,ty:_mf.ty||0,scale:_mf.scale||1,fitScale:_mf.fitScale||1,
              fileSize:_mf.fileSize||0,
              insetState:_mf.insetState||null,locked:!!_mf.locked, // V1_162: 図面番号欄インセット
              _wTs448:_mf.wTs||0 // V4_45
            };
            if(_i===_md.currentFileIdx) _activeLocal=_restored.length;
            _restored.push(_fst);
            _rbufs.push(_buf2);
          }catch(e2){}
        }
        if(_restored.length>=1&&window._launched58){
          // V3_58: 起動時にダブルクリックで開いたファイルがある場合は、それを表示したまま、
          // 前回のタブだけ後ろへ追加する(画面を前回のファイルで上書きしない)
          for(var _w58=0;_w58<150&&(openFiles.length===0||(typeof _isOpeningFileBusy!=='undefined'&&_isOpeningFileBusy));_w58++){ await new Promise(function(r){setTimeout(r,200);}); }
          for(var _k58=0;_k58<_restored.length;_k58++){
            var _dup58=openFiles.some(function(x){return x.fileKey===_restored[_k58].fileKey;});
            if(_dup58) continue;
            openFiles.push(_restored[_k58]);
            if(typeof openFilesBufs!=='undefined') openFilesBufs[openFiles.length-1]=_rbufs[_k58];
          }
          try{ _applySavedToolSettings66(); }catch(e66){} // V3_66: 設定(色・太さ等)を前回の保存値へ戻す
          if(typeof updateFileNavUI==='function') updateFileNavUI();
          scheduleSave();
          if(typeof verify==='function')verify('tryRestore:done');
          return;
        }
        if(_restored.length>=1){// V0_113: 1ファイルのみ復元可能な場合もマルチパスを使用
          for(var _k=0;_k<_restored.length;_k++){
            openFiles.push(_restored[_k]);
            if(typeof openFilesBufs!=='undefined') openFilesBufs.push(_rbufs[_k]);
          }
          var _ai=(_activeLocal>=0)?_activeLocal:_restored.length-1;
          currentFileIdx=_ai;
          var _af=openFiles[_ai];
          // V1_55: PDFタブも復元対象になったため、_af.pdfDoc/_af.pdfImageを
          // そのまま採用する（従来はDXF専用の前提でpdfDoc/pdfImageを常にnullにしていた）
          doc=_af.doc||null; pdfDoc=_af.pdfDoc||null; pdfImage=_af.pdfImage||null;
          excelWb=_af.excelWb||null; excelSheetIdx=_af.excelSheetIdx||0; // V1_76
          if(typeof renderExcelView==='function') renderExcelView();
          try{if(typeof pdfPageNum!=='undefined')pdfPageNum=_af.pdfPageNum||1;}catch(e){}
          // V0_140: deep copy廃止 → 参照エイリアス（openFiles[]を唯一の本体とする）
          strokes=_af.strokes;
          dims=_af.dims;
          if(typeof images!=='undefined') images=_af.images||[];
          // V0_160: savedViewsはファイル横断のグローバル項目のため、ファイル毎ではなく
          // 単一のSAVE_KEYからまとめて1回だけ復元する（single-file復元パスと同じ方式）
          try{
            const _svRaw=localStorage.getItem(SAVE_KEY);
            const _svSrc=_svRaw?(JSON.parse(_svRaw).savedViews||[]):[];
            savedViews=[_svSrc[0]||null,_svSrc[1]||null,_svSrc[2]||null,_svSrc[3]||null,_svSrc[4]||null];
          }catch(e){savedViews=[null,null,null,null,null];}
          hiddenLayers=new Set(_af.hiddenLayersArr);
          currentFileName=_af.currentFileName;
          currentFileSize=_af.fileSize;
          tx=_af.tx; ty=_af.ty; scale=_af.scale;
          if(_af.fitScale) fitScale=_af.fitScale;
          _applySavedToolSettings66(); // V3_66: 設定復元は関数へ切り出し
          const _nd=document.getElementById('noDrawingMsg');if(_nd)_nd.style.display='none';
          // V1_55: PDFタブ復元時、ページ送りUI(#pdfPageCtrl/#pageInfo)もswitchToFile()と
          // 同じ内容で復元する（従来はDXF専用の前提でこのUIに一切触れていなかった）
          {var _ppcR=document.getElementById('pdfPageCtrl');
          if(_ppcR) _ppcR.style.display=pdfDoc?'':'none';
          if(pdfDoc){var _piR=document.getElementById('pageInfo');if(_piR)_piR.textContent=(pdfPageNum||1)+'/'+pdfDoc.numPages;}}
          // V4_01: 再起動で復元したPDFは、表示中ページの文字(pdfMoji)が空のままだったため、計算機の文字読込・画面検索が
          // ページを切り替えるまで効かなかった。タブ切替(switchToFile)と同様に、表示中ページの文字を非同期で再抽出する
          if(pdfDoc){
            var _rpd=pdfDoc,_rpn=pdfPageNum||1;
            _rpd.getPage(_rpn).then(function(pg){return _pdfPageTextItems(pg);}).then(function(items){
              if(pdfDoc===_rpd&&(pdfPageNum||1)===_rpn){ pdfMoji=items; if(typeof buildSearchIndex==='function') buildSearchIndex(); }
            }).catch(function(e){console.warn('[pdfMoji再取得(復元)]',e);});
          }
          updateFileNameDisplay();
          [0,1,2,3,4].forEach(function(i){updateViewmemoState(i);});
          buildLayerModal();
          if(typeof buildSnapCache==='function')buildSnapCache();
          if(typeof checkPerfMode==='function')checkPerfMode();
          scheduleDraw();scheduleOverlay();updateUndoRedo();
          if(typeof buildSearchIndex==='function')buildSearchIndex();
          if(typeof updateFileNavUI==='function')updateFileNavUI();
          if(typeof _diApplyStateFromFile==='function')_diApplyStateFromFile(); // V1_162: 図面番号欄インセットを復元
          _multiOk=true;
        }
      }
    }
  }catch(e){}
  if(_multiOk) return;
  if(window._launched58) return; // V3_58: 開いたファイルを単一ファイル復元で上書きしない

  // ── 単一ファイル復元（従来パス）─────────────────────────────
  try{
    var _restoreBuf=null;
    // V0_114: ファイル名をSAVE_KEY→FILE_KEYの順で取得し、IDB優先→localStorageで復元
    var _sfName=null,_sfKey=null;
    try{var _sfRaw=localStorage.getItem(SAVE_KEY);if(_sfRaw){var _sfParsed=JSON.parse(_sfRaw);_sfName=_sfParsed.currentFileName;_sfKey=_sfParsed.fileKey||null;}}catch(e){}
    if(!_sfName){try{var _sfFr=localStorage.getItem(FILE_KEY);if(_sfFr)_sfName=JSON.parse(_sfFr).name;}catch(e){}}
    if(_sfName){
      _restoreBuf=await _lsIdbGetP(_sfKey||_sfName,FILE_KEY); // V0_116: fileKey優先→name fallback→localStorageフォールバック
      if(_restoreBuf){
        currentFileName=_sfName;
        currentFileSize=_restoreBuf.byteLength;
        if(_sfName.toLowerCase().endsWith('.pdf')){
          await loadPDF(_restoreBuf);
        } else if(typeof _isExcelName==='function'&&_isExcelName(_sfName)){ // V1_76
          loadExcel(_restoreBuf,_sfName.toLowerCase().endsWith('.csv')); // V1_106: CSVは文字コード自動判定させる
        } else {
          doc=parseAnyDrawing(_restoreBuf,_sfName);detectScale(); // V1_173: .tdf対応
        }
        const nd=document.getElementById('noDrawingMsg');if(nd)nd.style.display='none';
        updateFileNameDisplay();
      }
    }
    const raw=localStorage.getItem(SAVE_KEY);if(!raw){buildLayerModal();return;}
    const _rawParsed=JSON.parse(raw);
    if(_restoreBuf&&_rawParsed.fileSize&&_rawParsed.fileSize!==currentFileSize){buildLayerModal();scheduleDraw();return;}
    const d=_rawParsed;
    try{ var _ts69b=localStorage.getItem(TOOLSET_KEY); if(_ts69b){ var _o69=JSON.parse(_ts69b); for(var _k69b in _o69){ if(_o69[_k69b]!==undefined&&_o69[_k69b]!==null) d[_k69b]=_o69[_k69b]; } } }catch(e69){} // V3_69: 設定専用の保存を優先
    strokes=d.strokes||[];dims=d.dims||[];
    // V4_19: 省略版(slim)の保存データは書込みを持たないため、複数タブ用(MULTI_KEY)から同じファイルの書込みを補う
    if(d.slim){ try{ var _mrS=localStorage.getItem(MULTI_KEY); if(_mrS){ var _mfs=(JSON.parse(_mrS).files)||[]; for(var _qi=0;_qi<_mfs.length;_qi++){ var _qf=_mfs[_qi]; if((d.fileKey&&_qf.fileKey===d.fileKey)||(!d.fileKey&&_qf.currentFileName===d.currentFileName)){ strokes=_qf.strokes||[]; dims=_qf.dims||[]; break; } } } }catch(_eS){} }
    if(d.fileKey){ // V4_48: 単一ファイル復元でも、IndexedDBと比べて新しい方を使う
      var _e448={strokes:strokes,dims:dims,wTs:d.wTs||0,currentFileName:d.currentFileName};
      if(await _pickNewest448(_e448,d.fileKey)==='unread') setTimeout(function(){ _unreadResolve448(d.fileKey); },3000);
      strokes=_e448.strokes||[]; dims=_e448.dims||[];
    }
    {const sv=d.savedViews||[];savedViews=[sv[0]||null,sv[1]||null,sv[2]||null,sv[3]||null,sv[4]||null];}
    tx=d.tx||0;ty=d.ty||0;scale=d.scale||1;
    if(d.fitScale) fitScale=d.fitScale;
    bwMode=!!d.bwMode;
    colorLightBg=!!d.colorLightBg; // V2_48: カラー(背景白)状態を復元
    if(d.hiddenLayers)hiddenLayers=new Set(d.hiddenLayers);
    currentTool=d.currentTool||'sketch'; if(currentTool==='image')currentTool='sketch'; // V3_72
    if(currentTool==='dx'||currentTool==='dy')currentTool='dxdy';
    if(currentTool==='circDim'||currentTool==='radDim'||currentTool==='lp'||currentTool==='lineLen')currentTool='sketch'; // V0_148.1: DIM/LP系は状態機械(active)を復元できずボタン表示と実動作が食い違うためsketchに正規化 / V1_240: 線の長さも同様の理由でここに追加
    if(d.currentColor)currentColor=d.currentColor;
    // V2_102: 文字・図形の色を復元。旧バージョンのデータ(この項目自体が無い)を
    // 読み込んだ場合は、従来と見た目が変わらないようcurrentColorへフォールバックする
    currentTextColor=d.currentTextColor||currentColor;
    currentShapeColor=d.currentShapeColor||currentColor;
    // V2_102: .color-btnは#colorOverlay(ペン/文字共用)と#shapeToolPopup(図形専用)の
    // 2箇所にあり、それぞれ比較対象の色状態が異なるため、単純な一括toggleではなく
    // _syncColorBtnActive()(tool.js)にまとめて任せる
    if(typeof _syncColorBtnActive==='function'){
      _syncColorBtnActive();
    } else {
      document.querySelectorAll('.color-btn').forEach(b=>{
        const[r,g,b_]=b.dataset.color.split(',').map(Number);
        b.classList.toggle('active',r===currentColor.r&&g===currentColor.g&&b_===currentColor.b);
      });
    }
    if(d.currentLW)currentLW=d.currentLW;
    // V2_103: 文字・図形の太さを復元。旧バージョンのデータ(この項目自体が無い)を
    // 読み込んだ場合は、従来と見た目が変わらないようcurrentLWへフォールバックする
    currentTextLW=d.currentTextLW||currentLW;
    currentShapeLW=d.currentShapeLW||currentLW;
    if(typeof _syncLwBtnActive==='function'){
      _syncLwBtnActive();
    } else {
      document.querySelectorAll('.lw-btn').forEach(b=>{
        b.classList.toggle('active',parseFloat(b.dataset.lw)===currentLW);
      });
    }
    const lwl=document.getElementById('lwLabel');if(lwl)lwl.textContent=currentLW;
    const tsl86=document.getElementById('textSizeLabel');if(tsl86)tsl86.textContent=currentTextLW; // V2_86/V2_103
    if(d.currentHL_Color)currentHL_Color=d.currentHL_Color;
    if(d.currentHL_LW)currentHL_LW=d.currentHL_LW;
    if(d.currentHLAlpha)currentHLAlpha=d.currentHLAlpha; // V2_98: 旧データ(未設定)はV3_08初期値0.5のまま維持
    if(d.currentDimColor)currentDimColor=d.currentDimColor;
    if(d.ERASER_RADIUS_PX)ERASER_RADIUS_PX=d.ERASER_RADIUS_PX; // V1_207
    if(d._lastMeasureTool)_lastMeasureTool=d._lastMeasureTool; // V1_210: 前回の計測ツールを復元
    document.querySelectorAll('.hl-color-btn').forEach(b=>{
      const[r,g,b_]=b.dataset.color.split(',').map(Number);
      b.classList.toggle('active',r===currentHL_Color.r&&g===currentHL_Color.g&&b_===currentHL_Color.b);
    });
    document.querySelectorAll('.hl-lw-btn').forEach(b=>{
      b.classList.toggle('active',parseFloat(b.dataset.lw)===currentHL_LW);
    });
    const hlwl207=document.getElementById('hlLwLabel');if(hlwl207)hlwl207.textContent=currentHL_LW; // V1_207
    document.querySelectorAll('.hl-alpha-btn').forEach(b=>{ // V2_98
      b.classList.toggle('active',Math.round(parseFloat(b.dataset.alpha))===Math.round(currentHLAlpha*100));
    });
    const hal117=document.getElementById('hlAlphaLabel');if(hal117)hal117.textContent=Math.round(currentHLAlpha*100)+'%'; // V2_117
    document.querySelectorAll('.dim-color-btn').forEach(b=>{
      b.classList.toggle('active',b.dataset.color===currentDimColor);
    });
    document.querySelectorAll('.er-btn').forEach(b=>{ // V1_207
      b.classList.toggle('active',parseFloat(b.dataset.er)===ERASER_RADIUS_PX);
    });
    const erl207=document.getElementById('eraserSizeLabel');if(erl207)erl207.textContent=ERASER_RADIUS_PX; // V1_207
    if(d.scaleDenom)document.getElementById('scaleDenom').value=d.scaleDenom;
    if(typeof updateBwToggleBtn==='function') updateBwToggleBtn();
    document.querySelectorAll('.tool-btn').forEach(b=>{
      b.classList.toggle('active',b.dataset.tool===currentTool);
    });
    {const mb207=document.getElementById('measureToggleBtn');if(mb207)mb207.classList.toggle('tool-active',['dxdy','diag','ll','lp','circDim','radDim','lineLen'].indexOf(currentTool)>=0);} // V1_207: tool.jsのconst _MEASURE_TOOL_LABELSは別scriptタグのためbareでは参照できず、ここでは同じ判定を直接書く
              // V2_19: 【注意】計測ツールの種類をtool.js側(_MEASURE_TOOL_LABELS/_MEASURE_TOOL_ICON_INNER/
              // _TOOL_COLOR_MODE等)で追加・変更した場合、この配列(および同じ配列を持つstorage.js内の
              // もう1箇所)も必ず手動で追従させること。ここは自動連動していないため、更新を怠ると
              // 復元直後だけ計測ボタンの枠ハイライトがずれる不具合が再発する(デバッグ計画での指摘事項)
    if(typeof _syncMeasureToggleBtnIcon==='function') _syncMeasureToggleBtnIcon(); // V1_219: 計測ボタンのアイコンも復元したcurrentToolに同期
            if(typeof _syncShapeToggleBtnIcon==='function') _syncShapeToggleBtnIcon(); // V2_96: 図形ボタンのアイコン/ラベルも復元したcurrentToolに同期
    [0,1,2,3,4].forEach(i=>updateViewmemoState(i));
    buildLayerModal();
    scheduleDraw();scheduleOverlay();updateUndoRedo();
    if(d.dimensionTextMode&&d.dimensionTextMode!=='manual')dimensionTextMode=d.dimensionTextMode; // V0_154: manual廃止
    if(typeof updateDimTextModeUI==='function')updateDimTextModeUI();
    if(d.inputMode)inputMode=d.inputMode;
    if(typeof updateInputModeUI==='function')updateInputModeUI();
    if(typeof updateToolColorDots==='function')updateToolColorDots();
    // V0_135: PDFページ番号復元（loadPDFはpage1を表示するため、保存ページに再移動）
    if(d.pdfRot100&&typeof pdfDoc!=='undefined'&&pdfDoc){ pdfDoc._rotExtra=d.pdfRot100; if(!(d.pdfPageNum>1)&&typeof renderPdfPage==='function') renderPdfPage(pdfPageNum); } // V3_100: ページ回転の復元
    if(d.pdfPageNum&&d.pdfPageNum>1&&typeof pdfDoc!=='undefined'&&pdfDoc&&typeof renderPdfPage==='function'){
      pdfPageNum=d.pdfPageNum;
      var _pi=document.getElementById('pageInfo');if(_pi)_pi.textContent=pdfPageNum+'/'+pdfDoc.numPages;
      renderPdfPage(pdfPageNum);
    }
    // V0_111: 復元ファイルをopenFiles[]に登録
    if(currentFileName && typeof openFiles!=='undefined' && openFiles.length===0){
      openFiles.push({name:currentFileName,fileKey:_sfKey||currentFileName});
      currentFileIdx=0;
      if(typeof openFilesBufs!=='undefined'&&_restoreBuf) openFilesBufs[0]=_restoreBuf; // V0_112
      // V0_140: saveCurrentFileState廃止 → strokes/dims/images/savedViewsを参照として設定
      {var _singleF=openFiles[0];_singleF.strokes=strokes;_singleF.dims=dims;_singleF.images=typeof images!=='undefined'?images:[];_singleF.savedViews=savedViews;_singleF.doc=doc;_singleF.hiddenLayersArr=Array.from(hiddenLayers);_singleF.tx=tx;_singleF.ty=ty;_singleF.scale=scale;_singleF.fitScale=fitScale;_singleF.currentFileName=currentFileName;_singleF.fileSize=currentFileSize;_singleF.excelWb=(typeof excelWb!=='undefined'?excelWb:null);_singleF.excelSheetIdx=(typeof excelSheetIdx!=='undefined'?excelSheetIdx:0);_singleF.insetState=d.insetState||null;} // V1_162: 図面番号欄インセット
      if(typeof updateFileNavUI==='function') updateFileNavUI();
      if(typeof _diApplyStateFromFile==='function') _diApplyStateFromFile(); // V1_162: 図面番号欄インセットを復元
    }
  }catch(e){}
  if(typeof verify==='function')verify('tryRestore:done');
}

// =========================================================
// V0_121: 自動バックアップ（dxfViewerBackupDB）
// 既存の dxfViewerFilesDB とは完全に別DB — 既存処理へ影響ゼロ
// =========================================================
const _BK_IDB_NAME='dxfViewerBackupDB';
const _BK_IDB_VER=1;
const _BK_IDB_STORE='backups';
const _BK_COOLDOWN=60000; // 60秒
const _BK_KEEP=5;         // ファイルごとに保持する世代数

// V2_46: 60秒クールダウンごとに呼ばれるが、従来は毎回indexedDB.open()で新規接続を
// 開き、一度もclose()していなかった。_dvOpenIdb()と同じ対策（接続キャッシュ＋
// onclose検知による自動再接続）を適用した
var _bkIdbConn=null;
function _bkIdbOpen(cb){
  if(_bkIdbConn){cb(null,_bkIdbConn);return;}
  var req=indexedDB.open(_BK_IDB_NAME,_BK_IDB_VER);
  req.onupgradeneeded=function(e){
    var db=e.target.result;
    if(!db.objectStoreNames.contains(_BK_IDB_STORE)){
      var store=db.createObjectStore(_BK_IDB_STORE,{keyPath:'id',autoIncrement:true});
      store.createIndex('fileKey','fileKey',{unique:false});
      store.createIndex('ts','ts',{unique:false});
    }
  };
  req.onsuccess=function(e){
    _bkIdbConn=e.target.result;
    _bkIdbConn.onclose=function(){_bkIdbConn=null;};
    cb(null,_bkIdbConn);
  };
  req.onerror=function(e){cb(e.target.error,null);};
}

// dims/strokes をバックアップ保存し、古い世代を削除する
function _bkPut(fileKey,dims,strokes){
  if(!fileKey) return;
  _bkIdbOpen(function(err,db){
    if(err) return;
    // 保存
    var wtx=db.transaction(_BK_IDB_STORE,'readwrite');
    wtx.onerror=function(e){console.warn('[Backup] wtx failed',e.target.error);};
    var store=wtx.objectStore(_BK_IDB_STORE);
    var addReq=store.add({fileKey:fileKey,ts:Date.now(),dims:dims,strokes:strokes});
    addReq.onerror=function(e){console.warn('[Backup] add failed',e.target.error);};
    wtx.oncomplete=function(){
      // 世代削除: fileKey の全レコードを ts 昇順で取得し、_BK_KEEP 超過分を削除
      var rtx=db.transaction(_BK_IDB_STORE,'readwrite');
      var rstore=rtx.objectStore(_BK_IDB_STORE);
      var idx=rstore.index('fileKey');
      var req2=idx.getAll(fileKey);
      req2.onerror=function(e){console.warn('[Backup] getAll failed',e.target.error);};
      req2.onsuccess=function(ev){
        var recs=ev.target.result.filter(function(r){return !r.pinned;}); // V4_43: 復元で保護した世代(pinned)は5世代の数に入れず、消さない
        if(recs.length<=_BK_KEEP) return;
        recs.sort(function(a,b){return a.ts-b.ts;});
        var del=recs.slice(0,recs.length-_BK_KEEP);
        var dtx=db.transaction(_BK_IDB_STORE,'readwrite');
        dtx.onerror=function(e){console.warn('[Backup] dtx failed',e.target.error);};
        var dstore=dtx.objectStore(_BK_IDB_STORE);
        del.forEach(function(r){dstore.delete(r.id);});
      };
    };
  });
}

// バックアップ実行
function _doBkSave(){
  _bkTimer=null;
  _bkLastTs=Date.now();
  if(typeof verify==='function')verify('_doBkSave');
  var fk=(typeof _fileKey==='function'?_fileKey(currentFileName,currentFileSize):null)||currentFileName;
  if(!fk) return;
  // V0_140: openFiles[currentFileIdx]を直接参照（グローバル変数ではなく）
  var _bkCf=(typeof openFiles!=='undefined'&&currentFileIdx>=0)?openFiles[currentFileIdx]:null;
  var _bkStrokes=_bkCf&&_bkCf.strokes?_bkCf.strokes:strokes;
  var _bkDims=_bkCf&&_bkCf.dims?_bkCf.dims:dims;
  // V2_80: 文字入力ツールの文字(isText)はptsを持たないため、s.pts.slice()が
  // クラッシュしないようptsがある場合のみ複製する
  _bkPut(fk,_bkDims.slice(),_bkStrokes.map(function(s){return s.pts?Object.assign({},s,{pts:s.pts.slice()}):Object.assign({},s);}));
}

// クールダウン方式スケジューラ
// 最後のバックアップから60秒以上経過 → 即時実行
// 60秒未満 → 残り時間後に実行（上書きスケジュール）
function scheduleBkSave(){
  clearTimeout(_bkTimer);
  var elapsed=Date.now()-_bkLastTs;
  var remaining=_BK_COOLDOWN-elapsed;
  if(remaining<=0){
    _doBkSave();
  }else{
    _bkTimer=setTimeout(_doBkSave,remaining);
  }
}

// =========================================================
// V0_127: .dxfview 自動保存（IndexedDB: dxfViewerDxfviewDB）
// doSave() のたびに dims/strokes を IDB へ自動保存する
// =========================================================
var _DV_IDB_NAME='dxfViewerDxfviewDB';
// V1_40: _dvAutoSave()はdoSave()のたび（編集操作のたび、約800msデバウンス）に
// 呼ばれる高頻度な処理だが、従来は毎回indexedDB.open()で新規接続を開き、
// 一度もclose()していなかった。これはV1_24/V1_36でdxfIndex用DB(_idbConn)側に
// 実際にクラッシュを引き起こしたのと同じ「未クローズ接続が溜まる」パターンで、
// 長時間の編集セッションで同様の問題が起きうるため、同じ対策（接続キャッシュ＋
// onclose検知による自動再接続）をこちらにも適用した
var _dvIdbConn=null;
// V4_40: IndexedDB保存が失敗した後も、壊れた接続を使い回して失敗し続けないよう、失敗時は接続を捨てて作り直す
function _dvResetConn440(){
  try{ if(_dvIdbConn){ var c=_dvIdbConn; _dvIdbConn=null; try{ c.close(); }catch(e){} } }catch(e){ _dvIdbConn=null; }
}
function _dvOpenIdb(cb){
  if(_dvIdbConn){cb(null,_dvIdbConn);return;}
  var req=indexedDB.open(_DV_IDB_NAME,1);
  req.onupgradeneeded=function(e){e.target.result.createObjectStore('dv',{keyPath:'fk'});};
  req.onsuccess=function(e){
    _dvIdbConn=e.target.result;
    _dvIdbConn.onclose=function(){_dvIdbConn=null;};
    _dvIdbConn.onversionchange=function(){ _dvResetConn440(); };
    cb(null,_dvIdbConn);
  };
  req.onerror=function(e){cb(e.target.error,null);};
}
function _dvAutoSave(){
  if(_restoring445&&!openFiles.length) return; // V4_45
  try{
    var fk=(typeof _fileKey==='function'?_fileKey(currentFileName,currentFileSize):null)||currentFileName||'';
    if(!fk) return; // V0_134: fileKeyなし（ファイル未読込）のみスキップ。空データも保存して削除操作を反映
    // V0_140: openFiles[currentFileIdx]を直接参照（グローバル変数ではなく）
    var _dvCf=(typeof openFiles!=='undefined'&&currentFileIdx>=0)?openFiles[currentFileIdx]:null;
    if(_unread448[fk]){ _unreadResolve448(fk); return; } // V4_48: 前の書込みを読めるまで上書きしない
    if(!_dvCf&&(!currentFileName||!(strokes.length||dims.length))) return; // V4_48: 開いているファイルが無い時に、空で書かない
    var _dvF=_dvCf||{strokes:strokes,dims:dims,currentFileName:currentFileName,fileSize:currentFileSize};
    var _j=_wsJson448(_dvF.strokes||strokes,_dvF.dims||dims), _h=_hashStr448(_j);
    if(!_dvF.currentFileName) _dvF.currentFileName=currentFileName;
    if(_dvF.fileSize==null) _dvF.fileSize=currentFileSize||0;
    // V4_48: 履歴へ追記 → dvへ書込み、読み直して一致を確認できたら「保存済」
    _histNote448(fk,_dvF.currentFileName||'',_j,_h);
    _dvWrite448(_dvF,fk,_j,_h,function(err,stale){
      if(stale) return;
      if(err){ if(typeof verifyWarn==='function')verifyWarn('IDB保存失敗',{fk:fk,err:String(err)}); console.warn('[dxfview auto-save]',err); _ssFail448(err); _idbFailNotice418(err); return; }
      if(typeof verify==='function')verify('IDB保存成功',{fk:fk});
      _dvF._wIdbHash429=_h; _idbOk440(); _ssSaved448();
    });
  }catch(e){console.warn('[dxfview auto-save]',e);}
}


// =========================================================
// V4_43: 自動バックアップ(dxfViewerBackupDB/backups)から書込みを戻す画面
//   従来は自動バックアップに直近5世代(60秒ごと)が溜まっていたが、中身を見て戻す画面が無かった。
//   設定の「自動バックアップから戻す」で一覧(日時・書込み数)を出し、選んだ世代を今のタブへ戻す。
//   安全策: ①戻す直前の「今の状態」を、5世代とは別枠(pinned)で必ず残す ②選んだ世代も消えないよう保護する
//   ③戻す処理は既存の.dxfview復元(_applyDxfviewJson176)をそのまま使う(記憶ビュー/レイヤ設定は今のまま維持)
// =========================================================
var _BK_PIN_MAX443=40;
function _bkCurFk443(){ return (typeof _fileKey==='function'?_fileKey(currentFileName,currentFileSize):null)||currentFileName||''; }
function _bkListMeta443(cb){ // 全バックアップの一覧用情報(中身は読み捨て)。cb(err,[{id,fileKey,ts,ns,nd,pinned,label}])
  _bkIdbOpen(function(err,db){
    if(err||!db){ cb(err||new Error('open'),[]); return; }
    var out=[];
    try{
      var tx=db.transaction(_BK_IDB_STORE,'readonly');
      var req=tx.objectStore(_BK_IDB_STORE).openCursor();
      req.onsuccess=function(e){
        var c=e.target.result;
        if(c){ var v=c.value||{}; out.push({id:v.id,fileKey:v.fileKey||'',ts:v.ts||0,ns:(v.strokes||[]).length,nd:(v.dims||[]).length,pinned:!!v.pinned,label:v.label||''}); c.continue(); }
      };
      tx.oncomplete=function(){ cb(null,out); };
      tx.onerror=tx.onabort=function(){ cb(tx.error||new Error('tx'),out); };
    }catch(e){ cb(e,out); }
  });
}
function _bkGetById443(id,cb){
  _bkIdbOpen(function(err,db){
    if(err||!db){ cb(null); return; }
    try{ var g=db.transaction(_BK_IDB_STORE,'readonly').objectStore(_BK_IDB_STORE).get(id); g.onsuccess=function(){ cb(g.result||null); }; g.onerror=function(){ cb(null); }; }
    catch(e){ cb(null); }
  });
}
function _bkPutPinned443(rec,cb){ // 保護付きで追加/更新。cb(ok)
  _bkIdbOpen(function(err,db){
    if(err||!db){ cb(false); return; }
    try{
      var tx=db.transaction(_BK_IDB_STORE,'readwrite'); tx.objectStore(_BK_IDB_STORE).put(rec);
      tx.oncomplete=function(){ cb(true); };
      tx.onerror=tx.onabort=function(){ cb(false); };
    }catch(e){ cb(false); }
  });
}
function _bkPrunePinned443(){
  _bkListMeta443(function(err,list){
    if(err) return;
    var pins=list.filter(function(r){return r.pinned;}).sort(function(a,b){return a.id-b.id;}); // V4_45: 登録順(古い登録から)で整理
    if(pins.length<=_BK_PIN_MAX443) return;
    _bkIdbOpen(function(e2,db){ if(e2||!db) return;
      try{ var st=db.transaction(_BK_IDB_STORE,'readwrite').objectStore(_BK_IDB_STORE); pins.slice(0,pins.length-_BK_PIN_MAX443).forEach(function(r){ st.delete(r.id); }); }catch(e){}
    });
  });
}
function _bkFmtTs443(ts){ try{ var d=new Date(ts),p=function(n){return (n<10?'0':'')+n;}; return d.getFullYear()+'/'+p(d.getMonth()+1)+'/'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds()); }catch(e){ return String(ts); } }
function _bkRestore443(meta,onDone){
  var curFk=_bkCurFk443();
  if(!curFk||typeof openFiles==='undefined'||currentFileIdx<0){ alert('先に、書込みを戻したいファイルを開いてください'); return; }
  var diff=(meta.fileKey!==curFk);
  var msg=(diff?'【注意】これは別のファイル('+meta.fileKey+')のバックアップです。\n\n':'')+
    _bkFmtTs443(meta.ts)+' の状態(書込み'+meta.ns+'件・寸法'+meta.nd+'件)を、今開いているタブへ戻しますか？\n\n今の状態は「復元前の状態」として別に残します(あとで戻せます)。';
  if(!confirm(msg)) return;
  _bkGetById443(meta.id,function(rec){
    if(!rec){ alert('バックアップを読み込めませんでした'); return; }
    // 1) 今の状態を保護付きで残す
    var cf=openFiles[currentFileIdx];
    var st=(cf&&cf.strokes)?cf.strokes:strokes, dm=(cf&&cf.dims)?cf.dims:dims;
    var pre={fileKey:curFk,ts:Date.now(),dims:dm.slice(),strokes:st.map(function(x){return x.pts?Object.assign({},x,{pts:x.pts.slice()}):Object.assign({},x);}),pinned:true,label:'復元前の状態'};
    _bkPutPinned443(pre,function(ok){
      if(!ok&&!confirm('今の状態を別に残すことに失敗しました。それでも戻しますか？')) return;
      // 2) 選んだ世代も消えないよう保護
      rec.pinned=true; if(!rec.label) rec.label='戻した世代';
      _bkPutPinned443(rec,function(){
        // 3) 既存の復元処理で適用(記憶ビュー・レイヤ設定は今のまま)
        try{
          _applyDxfviewJson176(JSON.stringify({format:'dxfview',strokes:rec.strokes||[],dims:rec.dims||[],
            savedViews:(typeof savedViews!=='undefined'?savedViews:[]),hiddenLayers:(typeof hiddenLayers!=='undefined'?Array.from(hiddenLayers):[])}),{});
        }catch(e){ alert('戻す処理に失敗しました: '+(e&&e.message)); return; }
        _bkPrunePinned443();
        if(typeof showGuide==='function') showGuide('自動バックアップから戻しました(書込み'+(rec.strokes||[]).length+'件)',3500);
        if(onDone) onDone();
      });
    });
  });
}
// V4_44: IndexedDB本体(dxfViewerDxfviewDB/dv)の書込み履歴も、一覧して戻せるようにする
function _dvListMeta444(cb){ // cb(err,[{fk,fileName,fileSize,ts,ns,nd}])
  _dvOpenIdb(function(err,db){
    if(err||!db){ cb(err||new Error('open'),[]); return; }
    var out=[];
    try{
      var tx=db.transaction('dv','readonly'); var req=tx.objectStore('dv').openCursor();
      req.onsuccess=function(e){ var c=e.target.result; if(c){ var v=c.value||{}; out.push({fk:v.fk||c.key||'',fileName:v.fileName||'',fileSize:v.fileSize||0,ts:Date.parse(v.savedAt)||0,ns:(v.strokes||[]).length,nd:(v.dims||[]).length}); c.continue(); } };
      tx.oncomplete=function(){ cb(null,out); }; tx.onerror=tx.onabort=function(){ cb(tx.error||new Error('tx'),out); };
    }catch(e){ cb(e,out); }
  });
}
function _dvGetByFk444(fk,cb){ _wsIdbGet429(fk).then(cb); }
function _applyRecToCurrent444(rec,doneMsg,onDone){ // 今の状態を保護して残し、既存の復元処理で適用
  var cf=openFiles[currentFileIdx], curFk=_bkCurFk443();
  var st=(cf&&cf.strokes)?cf.strokes:strokes, dm=(cf&&cf.dims)?cf.dims:dims;
  var pre={fileKey:curFk,ts:Date.now(),dims:dm.slice(),strokes:st.map(function(x){return x.pts?Object.assign({},x,{pts:x.pts.slice()}):Object.assign({},x);}),pinned:true,label:'復元前の状態'};
  _bkPutPinned443(pre,function(ok){
    if(!ok&&!confirm('今の状態を別に残すことに失敗しました。それでも戻しますか？')) return;
    try{
      _applyDxfviewJson176(JSON.stringify({format:'dxfview',strokes:rec.strokes||[],dims:rec.dims||[],
        savedViews:(typeof savedViews!=='undefined'?savedViews:[]),hiddenLayers:(typeof hiddenLayers!=='undefined'?Array.from(hiddenLayers):[])}),{});
    }catch(e){ alert('戻す処理に失敗しました: '+(e&&e.message)); return; }
    _bkPrunePinned443();
    if(typeof showGuide==='function') showGuide(doneMsg+'(書込み'+(rec.strokes||[]).length+'件)',3500);
    if(onDone) onDone();
  });
}
function _dvRestore444(meta,onDone){
  var curFk=_bkCurFk443();
  if(!curFk||typeof openFiles==='undefined'||currentFileIdx<0){ alert('先に、書込みを戻したいファイルを開いてください'); return; }
  var diff=(meta.fk!==curFk);
  var msg=(diff?'【注意】これは別のファイル('+(meta.fileName||meta.fk)+')の書込み履歴です。\n\n':'')+
    _bkFmtTs443(meta.ts)+' 保存の書込み履歴(書込み'+meta.ns+'件・寸法'+meta.nd+'件)を、今開いているタブへ戻しますか？\n\n今の状態は「復元前の状態」として別に残します(あとで戻せます)。';
  if(!confirm(msg)) return;
  _dvGetByFk444(meta.fk,function(rec){
    if(!rec){ alert('IndexedDBの書込み履歴を読み込めませんでした'); return; }
    _applyRecToCurrent444(rec,'IndexedDBの書込み履歴から戻しました',onDone);
  });
}

// V4_45: このアプリの保存領域(localStorage と、この端末にある全てのIndexedDB)を端から調べ、書込み(strokes/dims)が入っている記録を全て拾う。
//   古い版のDB・別の保存場所に残っているものも対象。各行は getRec(cb) で中身を読み直して、今のタブへ戻せる
function _scanAll445(onProgress,cb){
  var rows=[]; 
  function pushRow(r){ rows.push(r); }
  function cnt(v){ return [((v&&v.strokes)||[]).length,((v&&v.dims)||[]).length]; }
  // 1) localStorage
  try{
    var m=localStorage.getItem(MULTI_KEY);
    if(m){ var md=JSON.parse(m); (md.files||[]).forEach(function(f,i){ var c=cnt(f); if(c[0]+c[1]>0) pushRow({src:'localStorage(複数タブ)',name:f.fileKey||f.currentFileName||f.name||('タブ'+(i+1)),ts:0,ns:c[0],nd:c[1],getRec:function(done){ try{ var o=JSON.parse(localStorage.getItem(MULTI_KEY)); done(o.files[i]); }catch(e){ done(null); } }}); }); }
  }catch(e){}
  try{
    var sv=localStorage.getItem(SAVE_KEY);
    if(sv){ var so=JSON.parse(sv); var c0=cnt(so); if(c0[0]+c0[1]>0) pushRow({src:'localStorage(単体)',name:so.fileKey||so.currentFileName||'(単体保存)',ts:0,ns:c0[0],nd:c0[1],getRec:function(done){ try{ done(JSON.parse(localStorage.getItem(SAVE_KEY))); }catch(e){ done(null); } }}); }
  }catch(e){}
  // 2) 全IndexedDB
  function listDbs(next){
    try{
      if(indexedDB.databases){ indexedDB.databases().then(function(l){ next((l||[]).map(function(d){return d.name;}).filter(Boolean)); },function(){ next(['dxfViewerDxfviewDB','dxfViewerBackupDB','dxfViewerFilesDB','dxfViewerDB','dxfViewerSettingsDB']); }); return; }
    }catch(e){}
    next(['dxfViewerDxfviewDB','dxfViewerBackupDB','dxfViewerFilesDB','dxfViewerDB','dxfViewerSettingsDB']);
  }
  listDbs(function(names){
    var di=0;
    function nextDb(){
      if(di>=names.length){ cb(rows,names); return; }
      var name=names[di++]; if(onProgress) onProgress(name);
      var req; try{ req=indexedDB.open(name); }catch(e){ nextDb(); return; }
      req.onerror=function(){ nextDb(); }; req.onblocked=function(){ nextDb(); };
      req.onsuccess=function(){
        var db=req.result; var stores=[].slice.call(db.objectStoreNames||[]);
        if(!stores.length){ try{db.close();}catch(e){} nextDb(); return; }
        var left=stores.length;
        stores.forEach(function(sn){
          try{
            var tx=db.transaction(sn,'readonly'); var cr=tx.objectStore(sn).openCursor();
            cr.onsuccess=function(e){
              var c=e.target.result; if(!c) return;
              var v=c.value; var key=c.primaryKey;
              if(v&&typeof v==='object'&&(Array.isArray(v.strokes)||Array.isArray(v.dims))){
                var k=cnt(v);
                if(k[0]+k[1]>0){
                  (function(dbName,storeName,pk){
                    pushRow({src:dbName+' / '+storeName,name:v.fileName||v.fk||v.fileKey||String(pk),ts:(Date.parse(v.savedAt)||v.ts||0),ns:k[0],nd:k[1],pinned:!!v.pinned,label:v.label||'',
                      getRec:function(done){ var r2=indexedDB.open(dbName); r2.onerror=function(){ done(null); };
                        r2.onsuccess=function(){ var d2=r2.result; try{ var g=d2.transaction(storeName,'readonly').objectStore(storeName).get(pk); g.onsuccess=function(){ try{d2.close();}catch(e){} done(g.result||null); }; g.onerror=function(){ try{d2.close();}catch(e){} done(null); }; }catch(e){ try{d2.close();}catch(e2){} done(null); } }; }});
                  })(name,sn,key);
                }
              }
              c.continue();
            };
            tx.oncomplete=tx.onerror=tx.onabort=function(){ if(--left===0){ try{db.close();}catch(e){} nextDb(); } };
          }catch(e){ if(--left===0){ try{db.close();}catch(e2){} nextDb(); } }
        });
      };
    }
    nextDb();
  });
}
function openAutoBkRestore443(){
  var old=document.getElementById('_autoBkDlg443'); if(old&&old.parentNode) old.parentNode.removeChild(old);
  var curFk=_bkCurFk443(), curName=(typeof currentFileName!=='undefined'?currentFileName:''), allMode=false, src='hist';
  var dlg=document.createElement('div'); dlg.id='_autoBkDlg443';
  dlg.style.cssText='position:fixed;inset:0;z-index:9100;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.7)';
  var box=document.createElement('div');
  box.style.cssText='background:#131921;border:1px solid #2a3040;border-radius:14px;padding:16px;width:600px;max-width:94vw;max-height:84vh;display:flex;flex-direction:column;gap:10px;color:#cfe0f5;font-size:13px';
  var ttl=document.createElement('div'); ttl.style.cssText='font-weight:700;font-size:15px'; ttl.textContent='書込みを戻す'; box.appendChild(ttl);
  var tabs=document.createElement('div'); tabs.style.cssText='display:flex;gap:6px'; box.appendChild(tabs);
  function mkTab(k,label){ var b=document.createElement('button'); b.textContent=label; b.dataset.k=k; b.style.cssText='flex:1;padding:8px;border-radius:9px;border:1px solid #4a7a9a;cursor:pointer;font-size:13px;font-weight:700'; b.onclick=function(){ src=k; render(); }; tabs.appendChild(b); return b; }
  var tHi=mkTab('hist','履歴(最長30日)'), tDv=mkTab('dv','最新の保存内容'), tBk=mkTab('bk','自動バックアップ(直近5世代)'), tSc=mkTab('scan','保存領域を全て探す');
  var note=document.createElement('div'); note.style.cssText='font-size:12px;color:#8fa8c8;line-height:1.5'; box.appendChild(note);
  var tg=document.createElement('button'); tg.style.cssText='align-self:flex-start;padding:5px 10px;border-radius:8px;border:1px solid #4a7a9a;background:transparent;color:#bfe6ff;cursor:pointer;font-size:12px'; box.appendChild(tg);
  var qBox=document.createElement('input'); qBox.type='text'; qBox.placeholder='検索(ファイル名・保存場所・ラベル。スペースで複数語)'; qBox.autocomplete='off';
  qBox.style.cssText='padding:9px 10px;border-radius:9px;border:1px solid #4a7a9a;background:#0b121b;color:#cfe0f5;font-size:14px;outline:none';
  var qRow=document.createElement('div'); qRow.style.cssText='display:none;gap:8px;align-items:stretch'; qBox.style.flex='1'; qBox.style.minWidth='0';
  var sortSel=document.createElement('select'); sortSel.style.cssText='padding:8px;border-radius:9px;border:1px solid #4a7a9a;background:#0b121b;color:#cfe0f5;font-size:13px;outline:none';
  [['dateDesc','日付が新しい順'],['dateAsc','日付が古い順'],['count','書込みが多い順'],['name','ファイル名順']].forEach(function(o){ var op=document.createElement('option'); op.value=o[0]; op.textContent=o[1]; sortSel.appendChild(op); });
  try{ var _sv446=localStorage.getItem('dv_scanSort446'); if(_sv446&&['dateDesc','dateAsc','count','name'].indexOf(_sv446)>=0) sortSel.value=_sv446; }catch(e){}
  qRow.appendChild(qBox); qRow.appendChild(sortSel); box.appendChild(qRow);
  var scanRows=null, scanNames=[]; // V4_46: 全探索の結果は保持し、検索欄の入力で絞り込む(再探索しない)
  var list=document.createElement('div'); list.style.cssText='overflow-y:auto;display:flex;flex-direction:column;gap:6px;min-height:80px'; box.appendChild(list);
  var close=document.createElement('button'); close.textContent='閉じる'; close.style.cssText='padding:9px;border-radius:10px;border:1px solid #3a4a68;background:transparent;color:#9fb4d4;cursor:pointer;font-size:14px';
  close.onclick=function(){ if(dlg.parentNode) dlg.parentNode.removeChild(dlg); }; box.appendChild(close);
  dlg.appendChild(box); dlg.addEventListener('click',function(e){ if(e.target===dlg) close.onclick(); }); document.body.appendChild(dlg);
  function msgRow(t,color){ var d=document.createElement('div'); d.style.cssText='color:'+(color||'#8fa8c8')+';line-height:1.6'; d.textContent=t; list.appendChild(d); }
  function addRow(l1t,l2t,onGo){
    var row=document.createElement('div'); row.style.cssText='display:flex;align-items:center;gap:8px;border:1px solid #2a3040;border-radius:10px;padding:8px 10px;background:#0f1722';
    var tx=document.createElement('div'); tx.style.cssText='flex:1;min-width:0;line-height:1.5';
    var l1=document.createElement('div'); l1.style.cssText='font-weight:700;word-break:break-all'; l1.textContent=l1t;
    var l2=document.createElement('div'); l2.style.cssText='font-size:12px;color:#8fa8c8;word-break:break-all'; l2.textContent=l2t;
    tx.appendChild(l1); tx.appendChild(l2);
    var b=document.createElement('button'); b.textContent='これに戻す'; b.style.cssText='padding:8px 12px;border-radius:9px;border:none;background:#00d4ff;color:#000;font-weight:700;cursor:pointer;font-size:13px;white-space:nowrap'; b.onclick=onGo;
    row.appendChild(tx); row.appendChild(b); list.appendChild(row);
  }
  function render(){
    tHi.style.background=src==='hist'?'#00d4ff':'transparent'; tHi.style.color=src==='hist'?'#000':'#bfe6ff';
    tDv.style.background=src==='dv'?'#00d4ff':'transparent'; tDv.style.color=src==='dv'?'#000':'#bfe6ff';
    tBk.style.background=src==='bk'?'#00d4ff':'transparent'; tBk.style.color=src==='bk'?'#000':'#bfe6ff';
    tSc.style.background=src==='scan'?'#00d4ff':'transparent'; tSc.style.color=src==='scan'?'#000':'#bfe6ff';
    tg.style.display=(src==='scan')?'none':''; qRow.style.display=(src==='scan')?'flex':'none';
    note.textContent=src==='hist'?'書込みの履歴です。直近50回の保存は1回ごと(書込みの多い図面では間隔が空きます)、1時間以内は約1分ごと、24時間以内は1時間ごと、30日以内は1日ごとに残ります。閉じたファイルの分も残ります。戻す前の今の状態は別に残ります。':src==='dv'
      ?'この端末のIndexedDBに保存されている、ファイルごとの最新の書込み履歴です。「今のファイル」は、名前が同じものも含めて表示します。戻す前の今の状態は別に残ります。'
      :(src==='scan'?'このアプリの保存領域(localStorageと、この端末にある全てのIndexedDB)を端から調べ、書込みが入っている記録を全て拾います。古い版のデータが見つかることがあります。戻す前の今の状態は別に残ります。':'開いているタブのファイルについて、自動で残っているバックアップ(直近5世代・約60秒ごと)です。戻す前の今の状態は別に残ります。');
    tg.textContent=allMode?'今のファイルだけを表示':'すべてのファイルを表示';
    list.innerHTML=''; msgRow('読み込み中…');
    if(src==='hist'){
      _histMeta448().then(function(all){
        if(src!=='hist') return; list.innerHTML='';
        var rows=all.filter(function(r){return allMode||r.fk===curFk;}).sort(function(a,b){return b.ts-a.ts||b.id-a.id;});
        if(!rows.length){ msgRow(allMode?'履歴はまだありません。V4_48以降の書込みから残ります。':'このファイルの履歴はまだありません。「すべてのファイルを表示」で他のファイルも探せます。'); return; }
        rows.forEach(function(r){
          addRow(_bkFmtTs443(r.ts)+(r.label?'  〔'+r.label+'〕':''),'書込み '+r.ns+'件 / 寸法 '+r.nd+'件'+(allMode?'  ・ '+(r.name||r.fk):''),function(){
            if(!curFk||currentFileIdx<0){ alert('先に、書込みを戻したいファイルを開いてください'); return; }
            if(!confirm((r.fk!==curFk?'【注意】これは別のファイル('+(r.name||r.fk)+')の履歴です。\n\n':'')+_bkFmtTs443(r.ts)+' の状態(書込み'+r.ns+'件・寸法'+r.nd+'件)へ戻しますか？\n\n今の状態は「復元前の状態」として、自動バックアップの欄に残します。')) return;
            _histBody448(r.id).then(function(d){ if(!d){ alert('履歴を読み込めませんでした'); return; } _applyRecToCurrent444({strokes:d[0],dims:d[1]},'履歴から戻しました',function(){ render(); }); });
          });
        });
      },function(){ if(src!=='hist') return; list.innerHTML=''; msgRow('履歴を読み込めませんでした。少し待ってからもう一度開いてください。','#e8a0a0'); });
    }else if(src==='scan'){
      function showScan(){
        list.innerHTML='';
        var words=(qBox.value||'').toLowerCase().split(/[\s　]+/).filter(Boolean);
        var all=scanRows||[];
        var shown=all.filter(function(r){ var hay=(r.name+' '+r.src+' '+(r.label||'')+' '+(r.ts?_bkFmtTs443(r.ts):'')).toLowerCase(); return words.every(function(w){return hay.indexOf(w)>=0;}); });
        var mode=sortSel.value; // V4_47: 並び順(日付が無い記録=localStorage等は、日付順では末尾)
        shown=shown.slice().sort(function(a,b){
          if(mode==='name') return String(a.name).localeCompare(String(b.name),'ja',{numeric:true})||(b.ts-a.ts);
          if(mode==='count') return (b.ns+b.nd)-(a.ns+a.nd)||(b.ts-a.ts);
          if(mode==='dateAsc'){ if(!a.ts&&!b.ts) return 0; if(!a.ts) return 1; if(!b.ts) return -1; return a.ts-b.ts; }
          if(!a.ts&&!b.ts) return 0; if(!a.ts) return 1; if(!b.ts) return -1; return b.ts-a.ts;
        });
        var sum=document.createElement('div'); sum.style.cssText='font-size:12px;color:#8fa8c8;line-height:1.5';
        sum.textContent='調べたIndexedDB: '+(scanNames.length?scanNames.join(' / '):'(なし)')+'  ・  書込みを含む記録: '+all.length+'件'+(words.length?'(検索に一致: '+shown.length+'件)':'');
        list.appendChild(sum);
        if(!all.length){ msgRow('書込みが入っている記録は、この保存領域では見つかりませんでした。','#e8a0a0'); return; }
        if(!shown.length){ msgRow('検索に一致する記録はありません。'); return; }
        shown.forEach(function(r){
          addRow(r.name+(r.label?'  〔'+r.label+'〕':''),(r.ts?_bkFmtTs443(r.ts)+' ・ ':'')+'書込み '+r.ns+'件 / 寸法 '+r.nd+'件  ・  '+r.src,function(){
            if(!curFk||typeof openFiles==='undefined'||currentFileIdx<0){ alert('先に、書込みを戻したいファイルを開いてください'); return; }
            if(!confirm((r.name)+' の記録(書込み'+r.ns+'件・寸法'+r.nd+'件、'+r.src+')を、今開いているタブへ戻しますか？\n\n今の状態は「復元前の状態」として別に残します。')) return;
            r.getRec(function(rec){ if(!rec){ alert('記録を読み込めませんでした'); return; } _applyRecToCurrent444(rec,'保存領域の記録から戻しました',function(){ scanRows=null; render(); }); });
          });
        });
      }
      qBox.oninput=showScan; sortSel.onchange=function(){ try{ localStorage.setItem('dv_scanSort446',sortSel.value); }catch(e){} showScan(); };
      if(scanRows){ showScan(); }
      else{
        _scanAll445(function(n){ list.innerHTML=''; msgRow('調べています… '+n); },function(rows,names){
          rows.sort(function(a,b){ return (b.ns+b.nd)-(a.ns+a.nd); });
          scanRows=rows; scanNames=names; showScan();
        });
      }
    }else if(src==='dv'){
      _dvListMeta444(function(err,all){
        list.innerHTML='';
        var rows=all.filter(function(r){return allMode||r.fk===curFk||(curName&&r.fileName===curName);}).sort(function(a,b){return b.ts-a.ts;});
        if(err&&!rows.length){ msgRow('IndexedDBを読み込めませんでした','#e8a0a0'); return; }
        if(!rows.length){ msgRow(allMode?'書込み履歴はありません。':'このファイルの書込み履歴はありません。「すべてのファイルを表示」で他のファイルも探せます。'); return; }
        rows.forEach(function(r){
          addRow((r.fileName||r.fk)+(r.fk===curFk?'':'  〔別サイズ/別ファイル〕'),_bkFmtTs443(r.ts)+' 保存 ・ 書込み '+r.ns+'件 / 寸法 '+r.nd+'件'+(allMode?'  ・ '+r.fk:''),function(){ _dvRestore444(r,function(){ render(); }); });
        });
      });
    }else{
      _bkListMeta443(function(err,all){
        list.innerHTML='';
        var rows=all.filter(function(r){return allMode||r.fileKey===curFk;}).sort(function(a,b){return b.ts-a.ts;});
        if(err&&!rows.length){ msgRow('バックアップを読み込めませんでした','#e8a0a0'); return; }
        if(!rows.length){ msgRow(allMode?'自動バックアップはありません。':'このファイルの自動バックアップはありません。「すべてのファイルを表示」で他のファイルも探せます。'); return; }
        rows.forEach(function(r){
          addRow(_bkFmtTs443(r.ts)+(r.label?'  〔'+r.label+'〕':''),'書込み '+r.ns+'件 / 寸法 '+r.nd+'件'+(allMode?'  ・ '+r.fileKey:''),function(){ _bkRestore443(r,function(){ render(); }); });
        });
      });
    }
  }
  tg.onclick=function(){ allMode=!allMode; render(); };
  render();
}
document.addEventListener('click',function(e){ var t=e.target&&e.target.closest?e.target.closest('#autoBkRestoreBtn443'):null; if(t){ try{ openAutoBkRestore443(); }catch(err){ alert('開けませんでした: '+(err&&err.message)); } } });
