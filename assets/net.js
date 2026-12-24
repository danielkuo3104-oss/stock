/**
 * 股市助手 共用連線模組（首頁與個人化頁共用）
 *  - 每個請求都有逾時與重試；失敗時有清楚訊息與「重試」按鈕
 *  - 公開行情資料先顯示上次成功的版本，背景再更新（投資日誌等個人資料不存）
 *  - 回到前景、恢復連線時，資料過期就自動重抓
 */
(function () {
  'use strict';
  var CACHE = 'sp-data-v1';
  var SLOW_MS = 8000;            // 等超過 8 秒先告訴使用者
  var mem = {};                  // Cache API 不能用時的備援（同一次開啟有效）
  var running = {};              // url → 進行中的下載，避免同時抓兩次
  var status = {};               // key → { label, state: ok|loading|slow|error, ts, cached }
  var hiddenAt = 0, lastResume = 0, resumeFns = [], retryFn = null, dismissed = false;

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function hm(ts) {
    var d = new Date(ts + 8 * 3600e3).toISOString(), today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
    return (d.slice(0, 10) === today ? '' : d.slice(5, 10).replace('-', '/') + ' ') + d.slice(11, 16);
  }

  // ---------- 單次請求（含逾時）----------
  function once(url, opt, ms, ctl) {
    var timer = setTimeout(function () { ctl.why = ctl.why || 'timeout'; ctl.abort(); }, ms);
    var o = Object.assign({}, opt, { signal: ctl.signal });
    return fetch(url, o).then(function (res) {
      if (!res.ok) { var e = new Error('HTTP ' + res.status); e.http = res.status; throw e; }
      return res.text();
    }).catch(function (e) {
      if (e && e.name === 'AbortError') e = new Error(ctl.why === 'resume' ? '重新連線' : '超過 ' + Math.round(ms / 1000) + ' 秒沒有回應');
      else if (e instanceof TypeError) e = new Error(navigator.onLine === false ? '目前離線' : '無法連線');
      throw e;
    }).then(function (t) { clearTimeout(timer); return t; }, function (e) { clearTimeout(timer); throw e; });
  }

  /** 讀取文字：逾時 + 重試（間隔遞增）。check(text) 可丟出錯誤代表內容不正確 */
  function text(url, o) {
    o = o || {};
    var tries = (o.retries === undefined ? 2 : o.retries) + 1, base = o.timeout || 12000, n = 0, t0 = Date.now();
    function go() {
      var ctl = new AbortController();
      if (o.track) o.track.ctl = ctl;
      return once(url, o.init || { cache: 'no-store' }, base + n * 6000, ctl).then(function (t) {
        if (o.check) o.check(t);
        return t;
      }).catch(function (e) {
        n++;
        if (ctl.why === 'resume' || n >= tries || (n >= 2 && Date.now() - t0 > 20000) || navigator.onLine === false || (e.http >= 400 && e.http < 500 && e.http !== 429 && e.http !== 408)) throw e;
        return sleep(n * 1000).then(go);
      });
    }
    return go();
  }
  function json(url, o) { return text(url, o).then(function (t) { return JSON.parse(t); }); }

  /** 後端 POST。只有「重做也不會重複寫入」的動作才可以給 retries */
  function post(url, body, o) {
    o = o || {};
    return text(url, { timeout: o.timeout || 25000, retries: o.retries || 0, init: { method: 'POST', body: JSON.stringify(body), keepalive: !!o.keepalive } })
      .then(function (t) {
        try { return JSON.parse(t); }
        catch (e) { throw new Error('後端回應異常：' + (t.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || '空白內容')); }
      });
  }

  // ---------- 上次成功的資料 ----------
  function cacheGet(url) {
    if (mem[url]) return Promise.resolve(mem[url]);
    if (!window.caches) return Promise.resolve(null);
    // 舊版 iPadOS 偶爾會讓 Cache 一直不回應 → 最多等 1.5 秒
    return Promise.race([sleep(1500).then(function () { return null; }), caches.open(CACHE).then(function (c) { return c.match(url); }).then(function (r) {
      if (!r) return null;
      return r.text().then(function (t) { return (mem[url] = { text: t, ts: +r.headers.get('x-ts') || 0 }); });
    })]).catch(function () { return null; });
  }
  function cachePut(url, t, ts) {
    mem[url] = { text: t, ts: ts };
    if (!window.caches) return;
    caches.open(CACHE).then(function (c) { return c.put(url, new Response(t, { headers: { 'content-type': 'text/plain; charset=utf-8', 'x-ts': String(ts) } })); }).catch(function () {});
  }

  /**
   * 載入一份公開資料：先給上次成功的版本，再下載新的。
   *   key/label：狀態列顯示用；onData(text, {ts, cached})；maxAge：這段時間內抓過就不再下載
   * 回傳 { ok, cached, error }，不會丟出例外。
   */
  function load(o) {
    var st = status[o.key] || (status[o.key] = { label: o.label, state: 'loading', ts: 0, quiet: !!o.quiet });
    var shown = st.text !== undefined;
    function give(t, ts, cached) {
      st.ts = ts;
      if (st.text === t) { if (o.onSame) o.onSame({ ts: ts }); return; }
      var prev = st.text;
      st.text = t;
      try { o.onData(t, { ts: ts, cached: cached }); shown = true; }
      catch (e) { st.text = prev; throw e; }
    }
    if (st.state !== 'ok') st.state = 'loading';
    var first = shown ? Promise.resolve(null) : cacheGet(o.url).then(function (c) {
      if (!c || shown) return null;
      try { give(c.text, c.ts, true); return c; } catch (e) { console.warn(o.label + ' 舊資料無法使用', e); return null; }
    });
    return first.then(function () {
      if (o.maxAge && st.ts && Date.now() - st.ts < o.maxAge && shown && st.text !== undefined) { st.state = 'ok'; st.waiting = false; paint(); return { ok: true, cached: true }; }
      var run = running[o.url];
      if (!run) {
        run = running[o.url] = { at: Date.now() };
        st.waiting = true; st.slow = false;
        run.slow = setTimeout(function () { st.slow = true; paint(); }, SLOW_MS);
        run.p = text(o.url + (o.url.indexOf('?') < 0 ? '?' : '&') + '_t=' + Date.now(), { timeout: o.timeout, retries: o.retries, check: o.check, track: run });
      }
      function done() { if (running[o.url] === run) { clearTimeout(run.slow); delete running[o.url]; st.waiting = false; st.slow = false; } }
      return run.p.then(function (t) {
        var ts = Date.now();
        give(t, ts, false);
        cachePut(o.url, t, ts);
        done(); st.state = 'ok'; st.error = ''; dismissed = false; paint();
        return { ok: true };
      }).catch(function (e) {
        var stale = running[o.url] !== run;          // 回前景時已被新的下載取代
        done();
        if (stale) return { ok: false, replaced: true, error: e.message };
        st.state = 'error'; st.error = e.message || '讀取失敗'; paint();
        console.warn(o.label + ' 讀取失敗', e);
        return { ok: false, cached: shown, error: st.error };
      });
    });
  }
  function csvCheck(t) { if (!t || /^\s*<(!doctype|html)/i.test(t)) throw new Error('來源暫時沒有提供資料'); }

  // ---------- 狀態列（畫面底部，只有需要時才出現）----------
  function paint() {
    var el = document.getElementById('spNetBar');
    var keys = Object.keys(status), bad = [], slow = [];
    keys.forEach(function (k) { var s = status[k]; if (s.quiet) return; if (s.state === 'error' && !s.waiting) bad.push(s); else if (s.waiting && s.slow) slow.push(s); });
    var off = navigator.onLine === false;
    if ((!bad.length && !slow.length && !off) || (dismissed && !slow.length)) { if (el) el.className = ''; return; }
    if (!el) {
      el = document.createElement('div'); el.id = 'spNetBar'; el.setAttribute('role', 'status');
      el.innerHTML = '<span class="i"></span><span class="t"></span><button type="button" class="r">重試</button><button type="button" class="x" aria-label="關閉">✕</button>';
      document.body.appendChild(el);
      el.querySelector('.r').onclick = retry;
      el.querySelector('.x').onclick = function () { dismissed = true; el.className = ''; };
    }
    var list = bad.length ? bad : (slow.length ? slow : keys.map(function (k) { return status[k]; }));
    var old = list.filter(function (s) { return s.ts; }).map(function (s) { return s.ts; });
    var names = list.slice(0, 2).map(function (s) { return s.label; }).join('、') + (list.length > 2 ? '等 ' + list.length + ' 項' : '');
    var have = old.length ? '，先顯示 ' + hm(Math.min.apply(null, old)) + ' 的資料' : '';
    var msg = off ? '目前離線' + have : bad.length ? names + '更新失敗（' + bad[0].error + '）' + have : names + '連線較慢，仍在讀取' + have;
    el.querySelector('.t').textContent = msg;
    el.className = 'on ' + (off || bad.length ? 'bad' : 'slow');
  }
  function retry() {
    dismissed = false;
    abortReads();
    Object.keys(status).forEach(function (k) { if (status[k].state === 'error') { status[k].state = 'loading'; } status[k].slow = false; });
    paint();
    if (retryFn) retryFn();
  }
  // 只中止「讀取行情」，不碰寫入（關注、日誌、筆記）
  function abortReads() {
    Object.keys(running).forEach(function (u) {
      var r = running[u]; clearTimeout(r.slow); delete running[u];
      if (r.ctl) { r.ctl.why = 'resume'; r.ctl.abort(); }
    });
    Object.keys(status).forEach(function (k) { status[k].waiting = false; status[k].slow = false; });
  }

  // ---------- 回到前景 / 恢復連線 ----------
  function resume(reason) {
    if (document.hidden || Date.now() - lastResume < 1000) return;
    lastResume = Date.now();
    var away = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = 0;
    // 背景超過 5 秒，iPad 可能已經掐斷連線：丟掉卡住的下載，重新開始
    if (away > 5000 || reason === 'online' || reason === 'pageshow') abortReads();
    resumeFns.forEach(function (f) { try { f({ away: away, reason: reason }); } catch (e) { console.warn(e); } });
    flushWatch();
  }
  document.addEventListener('visibilitychange', function () { if (document.hidden) hiddenAt = Date.now(); else resume('visible'); });
  window.addEventListener('pageshow', function (e) { if (e.persisted) resume('pageshow'); });
  window.addEventListener('online', function () { dismissed = false; paint(); lastResume = 0; resume('online'); });
  window.addEventListener('offline', function () { dismissed = false; paint(); });

  /** 註冊「重新載入」：回前景、恢復連線，以及畫面開著時定期檢查。staleMs() 回傳多久算過期 */
  function keepFresh(o) {
    retryFn = o.retry;
    resumeFns.push(function (x) { if (x.reason === 'online' || oldest(o.keys) > Math.min(60000, o.staleMs()) || hasError()) o.refresh(); });
    setInterval(function () { if (!document.hidden && navigator.onLine !== false && !Object.keys(running).length && oldest(o.keys) > o.staleMs()) o.refresh(); }, 30000);
  }
  function oldest(keys) { return keys.reduce(function (a, k) { var s = status[k]; return Math.max(a, Date.now() - ((s && s.ts) || 0)); }, 0); }
  function hasError() { return Object.keys(status).some(function (k) { return status[k].state === 'error'; }); }

  // 登入過期提示：行情照常顯示，只有同步與個人資料需要重新登入
  function authBar(onLogin) {
    if (document.getElementById('spAuthBar')) return;
    var el = document.createElement('div'); el.id = 'spAuthBar'; el.setAttribute('role', 'status');
    el.innerHTML = '<span class="t">登入已過期。行情可以繼續看，重新登入後才能同步關注清單與日誌。</span><button type="button" class="r">重新登入</button><button type="button" class="x" aria-label="關閉">✕</button>';
    el.className = 'on';
    document.body.appendChild(el);
    el.querySelector('.r').onclick = onLogin;
    el.querySelector('.x').onclick = function () { el.remove(); };
  }

  // ---------- 關注清單同步：連續點選只送最後一次；失敗會保留並自動補送 ----------
  var PEND = 'sp_watch_pending', watchTimer = null, watchBusy = false, watchCfg = null;
  function pending() { try { return JSON.parse(localStorage.getItem(PEND) || 'null'); } catch (e) { return null; } }
  function syncWatch(cfg) {                      // { url, user, list, onState(state, message) }
    watchCfg = cfg;
    try { localStorage.setItem(PEND, JSON.stringify({ email: String(cfg.user.email).toLowerCase(), list: cfg.list, at: Date.now() })); } catch (e) {}
    cfg.onState('saving');
    clearTimeout(watchTimer);
    watchTimer = setTimeout(flushWatch, 500);
  }
  function flushWatch(leaving) {
    clearTimeout(watchTimer);
    var p = pending(), c = watchCfg;
    if (!p || !c || watchBusy || p.email !== String(c.user.email).toLowerCase()) return;
    watchBusy = true;
    post(c.url, { action: 'updateWatchlist', email: c.user.email, token: c.user.token || '', watchlist: p.list }, { retries: leaving === true ? 0 : 1, timeout: 20000, keepalive: leaving === true })
      .then(function (r) {
        watchBusy = false;
        var now = pending();
        if (r && r.success) {
          if (now && now.at !== p.at) return flushWatch();       // 送出期間又改了
          try { localStorage.removeItem(PEND); } catch (e) {}
          c.onState('saved');
        } else c.onState(r && r.code === 'AUTH' ? 'auth' : 'error', (r && r.message) || '後端沒有接受');
      }).catch(function (e) { watchBusy = false; c.onState('error', e.message); });
  }
  window.addEventListener('pagehide', function () { if (pending()) flushWatch(true); });
  /** 登入後：這個帳號若有還沒同步成功的清單，回傳它（否則 null） */
  function pendingWatch(email) { var p = pending(); return p && p.email === String(email).toLowerCase() && Array.isArray(p.list) ? p.list : null; }
  function watchReady(cfg) { watchCfg = cfg; if (pendingWatch(cfg.user.email)) flushWatch(); }

  window.SP = { text: text, json: json, post: post, load: load, csvCheck: csvCheck, keepFresh: keepFresh, status: status, hm: hm,
    syncWatch: syncWatch, pendingWatch: pendingWatch, watchReady: watchReady, abortReads: abortReads, paint: paint, authBar: authBar };
})();
