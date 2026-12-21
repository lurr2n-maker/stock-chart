/* 株チャート帳: 画面の動き全部。データは data/index.json と data/<番号>.json（時刻は日本時間に直した秒）。 */
(function () {
  'use strict';
  const LC = window.LightweightCharts;
  const $ = id => document.getElementById(id);
  function el(tag, props, ...kids) {
    const e = document.createElement(tag);
    if (props) for (const k in props) {
      if (k === 'class') e.className = props[k];
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), props[k]);
      else if (k in e) e[k] = props[k];
      else e.setAttribute(k, props[k]);
    }
    for (const c of kids) if (c != null) e.append(c);
    return e;
  }
  const ls = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 保存できなくても動かす */ } },
  };

  const TFS = [
    { id: 'm5', label: '5分', intraday: true }, { id: 'm15', label: '15分', intraday: true },
    { id: 'h1', label: '1時間', intraday: true }, { id: 'd', label: '日足' },
    { id: 'w', label: '週足' }, { id: 'mo', label: '月足' },
  ];
  const IND_DEF = {
    sma1: { on: true, n: 5 }, sma2: { on: true, n: 25 }, sma3: { on: true, n: 75 },
    ema: { on: false, n: 20 }, bb: { on: false, n: 20 }, vol: { on: true },
    rsi: { on: false, n: 14 }, macd: { on: false },
  };
  const IND_ROWS = [
    ['sma1', '移動平均線 1', '--ma1'], ['sma2', '移動平均線 2', '--ma2'], ['sma3', '移動平均線 3', '--ma3'],
    ['ema', '指数平滑移動平均 (EMA)', '--ema'], ['bb', 'ボリンジャーバンド (±2σ)', '--bb'],
    ['vol', '出来高', null], ['rsi', 'RSI', '--ma3'], ['macd', 'MACD (12, 26, 9)', '--accent'],
  ];

  const state = { code: null, tf: 'd' };
  let index = null, chart = null, candle = null, rowsNow = [], calc = {}, dec = 0, patsNow = [];
  let movesNow = [];
  let patLines = ls.get('kabu.patLines', true), simFan = ls.get('kabu.simFan', true);
  const cache = {}, frames = {};
  const ind = Object.assign({}, IND_DEF, ls.get('kabu.ind', {}));
  for (const k in IND_DEF) ind[k] = Object.assign({}, IND_DEF[k], ind[k]);

  /* ---------- 保存（お気に入り・アラート・追加の依頼）。db があれば端末間で共有、なければこの端末だけ ---------- */
  const COLLS = ['favs', 'alerts', 'requests'];
  const store = { data: Object.assign({ favs: {}, alerts: {}, requests: {} }, ls.get('kabu.store', {})), db: null, ready: false };
  function saveLocal() { ls.set('kabu.store', store.data); }
  async function put(coll, id, obj) {
    store.data[coll] = Object.assign({}, store.data[coll], { [id]: obj });
    saveLocal(); renderAll();
    if (store.db) try { await store.db.collection(coll).doc(id).set(obj); } catch (e) { syncNote('保存できませんでした。この端末にだけ残っています。'); }
  }
  async function del(coll, id) {
    const m = Object.assign({}, store.data[coll]); delete m[id]; store.data[coll] = m;
    saveLocal(); renderAll();
    if (store.db) try { await store.db.collection(coll).doc(id).delete(); } catch (e) { syncNote('削除を保存できませんでした。'); }
  }
  function syncNote(t) { $('syncNote').textContent = t; }
  function localOnly() { store.ready = true; syncNote('お気に入りとアラートはこの端末にだけ保存されます。'); checkAlerts(); }
  function initDb() {
    if (!(window.claude && window.claude.use)) return localOnly();
    window.claude.use('db').then(db => {
      if (!db) return localOnly();
      store.db = db;
      const got = {};
      const timer = setTimeout(() => syncNote('保存先につながっていません。この端末の控えを表示しています。'), 10000);
      for (const coll of COLLS) {
        db.collection(coll).onSnapshot(snap => {
          const m = {};
          snap.docs.forEach(d => { m[d.id] = Object.assign({}, d.data()); });
          store.data[coll] = m; saveLocal();
          if (!snap.metadata.fromCache) {
            got[coll] = true;
            if (COLLS.every(c => got[c])) { clearTimeout(timer); store.ready = true; syncNote('お気に入りとアラートは、どの端末で開いても同じです。'); checkAlerts(); }
          }
          renderAll();
        }, () => { clearTimeout(timer); localOnly(); });
      }
    }, localOnly);
  }

  /* ---------- 合言葉と復号（データは AES-GCM、鍵は合言葉から PBKDF2） ---------- */
  let meta = null, aesKey = null;
  const b64d = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const b64e = u8 => btoa(String.fromCharCode(...u8));
  async function rawKeyFrom(pass) {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveBits']);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: b64d(meta.salt), iterations: meta.iter, hash: 'SHA-256' }, base, 256));
  }
  const useKey = async raw => { aesKey = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']); };
  async function loadData(name) {
    const v = '?v=' + (meta.epoch || '');
    if (!meta.enc) { const r = await fetch('data/' + encodeURIComponent(name) + '.json' + v); if (!r.ok) throw new Error('net'); return r.json(); }
    const r = await fetch('data/' + encodeURIComponent(name) + '.bin' + v); if (!r.ok) throw new Error('net');
    const buf = new Uint8Array(await r.arrayBuffer());
    let pt;
    try { pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf.slice(0, 12) }, aesKey, buf.slice(12)); } catch (e) { throw new Error('key'); }
    return JSON.parse(new TextDecoder().decode(pt));
  }
  // 覚えている鍵で開く。だめなら合言葉を聞き、合うまで待つ。戻り値は銘柄の一覧
  async function unlock() {
    const saved = ls.get('kabu.key', null);
    if (saved && saved.salt === meta.salt) {
      try { await useKey(b64d(saved.k)); return await loadData('index'); } catch (e) { if (e.message !== 'key') throw e; }
    }
    showMsg('合言葉を入れると表示されます');
    $('passSheet').hidden = false; $('passInput').focus();
    return new Promise((resolve, reject) => {
      $('passForm').addEventListener('submit', async e => {
        e.preventDefault();
        const note = $('passNote'); note.textContent = '確かめています';
        try {
          const raw = await rawKeyFrom($('passInput').value);
          await useKey(raw);
          const idx = await loadData('index');
          ls.set('kabu.key', { salt: meta.salt, k: b64e(raw) });
          $('passInput').value = ''; $('passSheet').hidden = true;
          resolve(idx);
        } catch (err) {
          if (err.message === 'key') note.textContent = '合言葉が違います。もう一度入れてください。';
          else { $('passSheet').hidden = true; reject(err); }
        }
      });
    });
  }

  /* ---------- 数字の書き方 ---------- */
  const decOf = v => (Math.round(v) === v ? 0 : Math.round(v * 10) === v * 10 ? 1 : 2);
  const fmt = (v, d) => v.toLocaleString('ja-JP', { minimumFractionDigits: d, maximumFractionDigits: d });
  const fmtAuto = v => fmt(v, decOf(v));
  function chgText(last, prev) {
    const diff = last - prev, pct = prev ? diff / prev * 100 : 0, s = diff > 0 ? '+' : '';
    return { text: s + fmt(diff, Math.max(decOf(last), decOf(prev))) + ' (' + s + pct.toFixed(2) + '%)', cls: diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat' };
  }
  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  function rgba(hex, a) {
    const h = hex.replace('#', ''); const n = parseInt(h.length === 3 ? h.replace(/./g, '$&$&') : h, 16);
    return 'rgba(' + (n >> 16 & 255) + ',' + (n >> 8 & 255) + ',' + (n & 255) + ',' + a + ')';
  }

  /* ---------- 足の作り方と指標の計算 ---------- */
  function aggregate(rows, keyOf) {
    const out = []; let cur = null, key = null;
    for (const r of rows) {
      const k = keyOf(r[0]);
      if (k !== key) { cur = r.slice(); out.push(cur); key = k; }
      else { cur[2] = Math.max(cur[2], r[2]); cur[3] = Math.min(cur[3], r[3]); cur[4] = r[4]; cur[5] += r[5]; }
    }
    return out;
  }
  function getRows(data, tf) {
    const k = data.code + ':' + tf;
    if (frames[k]) return frames[k];
    let r;
    if (tf === 'm5') r = data.m;
    else if (tf === 'm15') r = aggregate(data.m, t => Math.floor(t / 900));
    else if (tf === 'h1') r = data.h;
    else if (tf === 'd') r = data.d;
    else if (tf === 'w') r = aggregate(data.d, t => Math.floor((t / 86400 + 3) / 7)); // 月曜はじまり
    else r = aggregate(data.d, t => { const d = new Date(t * 1000); return d.getUTCFullYear() * 12 + d.getUTCMonth(); });
    return (frames[k] = r || []);
  }
  function sma(v, n) {
    const out = new Array(v.length).fill(null); let s = 0;
    for (let i = 0; i < v.length; i++) { s += v[i]; if (i >= n) s -= v[i - n]; if (i >= n - 1) out[i] = s / n; }
    return out;
  }
  function ema(v, n, from) {
    const out = new Array(v.length).fill(null), k = 2 / (n + 1); let e = null, s = 0, c = 0;
    for (let i = from || 0; i < v.length; i++) {
      if (v[i] == null) continue;
      if (e == null) { s += v[i]; c++; if (c === n) { e = s / n; out[i] = e; } }
      else { e = v[i] * k + e * (1 - k); out[i] = e; }
    }
    return out;
  }
  function bands(v, n, mult) {
    const mid = sma(v, n), up = mid.slice(), lo = mid.slice();
    for (let i = n - 1; i < v.length; i++) {
      let q = 0; for (let j = i - n + 1; j <= i; j++) q += (v[j] - mid[i]) ** 2;
      const sd = Math.sqrt(q / n); up[i] = mid[i] + mult * sd; lo[i] = mid[i] - mult * sd;
    }
    return { mid, up, lo };
  }
  function rsi(v, n) {
    const out = new Array(v.length).fill(null); let g = 0, l = 0;
    for (let i = 1; i < v.length; i++) {
      const d = v[i] - v[i - 1], up = Math.max(d, 0), dn = Math.max(-d, 0);
      if (i <= n) { g += up; l += dn; if (i === n) { g /= n; l /= n; out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); } }
      else { g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n; out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); }
    }
    return out;
  }
  function macd(v) {
    const a = ema(v, 12), b = ema(v, 26);
    const line = v.map((_, i) => (a[i] != null && b[i] != null ? a[i] - b[i] : null));
    const sig = ema(line, 9, line.findIndex(x => x != null));
    return { line, sig, hist: line.map((x, i) => (x != null && sig[i] != null ? x - sig[i] : null)) };
  }
  const toLine = (rows, vals) => { const o = []; for (let i = 0; i < rows.length; i++) if (vals[i] != null) o.push({ time: rows[i][0], value: vals[i] }); return o; };

  /* ---------- チャート ---------- */
  function showMsg(t) { $('msg').textContent = t; $('msg').hidden = false; }
  function build(keep) {
    const data = cache[state.code]; if (!data) return;
    const rows = rowsNow = getRows(data, state.tf);
    const range = keep && chart ? chart.timeScale().getVisibleLogicalRange() : null;
    if (!keep) zoomBack = null;
    if (chart) { chart.remove(); chart = null; candle = null; }
    $('legend').textContent = '';
    if (!rows.length) return showMsg('この足のデータがありません');
    if (!LC) return showMsg('チャートの部品を読み込めませんでした。通信を確かめて開き直してください。');
    $('msg').hidden = true;
    const tf = TFS.find(t => t.id === state.tf), box = $('chart');
    const c = { bg: css('--bg'), muted: css('--muted'), line: css('--line'), grid: css('--grid'), up: css('--up'), down: css('--down'), warn: css('--warn') };
    dec = Math.max(...rows.slice(-60).map(r => decOf(r[4])));
    chart = LC.createChart(box, {
      autoSize: true,
      layout: { background: { type: 'solid', color: c.bg }, textColor: c.muted, fontFamily: css('--num'), fontSize: 11, panes: { separatorColor: c.line } },
      grid: { vertLines: { color: c.grid }, horzLines: { color: c.grid } },
      rightPriceScale: { borderColor: c.line }, crosshair: { mode: 0 },
      timeScale: { borderColor: c.line, timeVisible: !!tf.intraday, secondsVisible: false, rightOffset: 4 },
      localization: { locale: 'ja-JP', dateFormat: 'yyyy/MM/dd' },
    });
    const quiet = { priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false };
    const closes = rows.map(r => r[4]);
    calc = {};
    if (ind.vol.on) {
      const v = chart.addSeries(LC.HistogramSeries, Object.assign({ priceFormat: { type: 'volume' }, priceScaleId: 'vol' }, quiet));
      chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
      v.setData(rows.map(r => ({ time: r[0], value: r[5], color: rgba(r[4] >= r[1] ? c.up : c.down, 0.35) })));
    }
    candle = chart.addSeries(LC.CandlestickSeries, {
      upColor: c.up, borderUpColor: c.up, wickUpColor: c.up, downColor: c.down, borderDownColor: c.down, wickDownColor: c.down,
      priceFormat: { type: 'price', precision: dec, minMove: 1 / 10 ** dec },
    });
    candle.setData(rows.map(r => ({ time: r[0], open: r[1], high: r[2], low: r[3], close: r[4] })));
    const addLine = (vals, color, pane, width) => {
      const s = chart.addSeries(LC.LineSeries, Object.assign({ color, lineWidth: width || 1 }, quiet), pane || 0);
      s.setData(toLine(rows, vals)); return s;
    };
    for (const k of ['sma1', 'sma2', 'sma3']) if (ind[k].on) { calc[k] = sma(closes, ind[k].n); addLine(calc[k], css('--ma' + k.slice(3)), 0, 2); }
    if (ind.ema.on) { calc.ema = ema(closes, ind.ema.n); addLine(calc.ema, css('--ema'), 0, 2); }
    if (ind.bb.on) { const b = bands(closes, ind.bb.n, 2); calc.bbU = b.up; calc.bbL = b.lo; addLine(b.up, css('--bb')); addLine(b.lo, css('--bb')); }
    let pane = 1;
    if (ind.rsi.on) {
      calc.rsi = rsi(closes, ind.rsi.n);
      const s = addLine(calc.rsi, css('--ma3'), pane++, 2);
      s.applyOptions({ priceFormat: { type: 'price', precision: 1, minMove: 0.1 }, lastValueVisible: true });
      for (const p of [70, 30]) s.createPriceLine({ price: p, color: c.muted, lineStyle: 2, lineWidth: 1, axisLabelVisible: false });
    }
    if (ind.macd.on) {
      const m = macd(closes); calc.macd = m.line; calc.sig = m.sig;
      const h = chart.addSeries(LC.HistogramSeries, Object.assign({}, quiet), pane);
      h.setData(rows.map((r, i) => m.hist[i] == null ? null : { time: r[0], value: m.hist[i], color: rgba(m.hist[i] >= 0 ? c.up : c.down, 0.5) }).filter(Boolean));
      addLine(m.line, css('--accent'), pane, 2); addLine(m.sig, css('--ma1'), pane, 1);
    }
    try { chart.panes().forEach((p, i) => p.setStretchFactor(i === 0 ? 3.5 : 1)); } catch (e) { /* 高さの指定は無くても表示できる */ }
    for (const id in store.data.alerts) {
      const a = store.data.alerts[id];
      if (a.code === state.code && !a.hit && isFinite(a.price)) candle.createPriceLine({ price: a.price, color: c.warn, lineStyle: 2, lineWidth: 1, axisLabelVisible: true, title: a.op === 'gte' ? '以上' : '以下' });
    }
    patsNow = window.KabuPatterns ? window.KabuPatterns.find(rows, v => fmt(v, decOf(Math.round(v * 10 ** dec) / 10 ** dec)), ymd) : [];
    $('openPat').textContent = patsNow.length ? '形 ' + patsNow.length : '形';
    const byT = new Map(rows.map((r, i) => [r[0], i]));
    movesNow = state.tf === 'd' ? (data.moves || []).filter(m => byT.has(m.t)).map(m => Object.assign({ i: byT.get(m.t) }, m)) : [];
    $('moveNote').hidden = true;
    const sim = state.tf === 'd' && simFan && data.sim && data.sim.fan ? data.sim : null;
    try { candle.attachPrimitive(overlay(patLines ? patsNow : [], sim, rows, movesNow)); } catch (e) { /* 重ねる図は無くてもチャートは出る */ }
    if (sim) chart.timeScale().applyOptions({ rightOffset: sim.after + 3 });
    const n = rows.length;
    chart.timeScale().setVisibleLogicalRange(range || { from: Math.max(0, n - 110), to: n + (sim ? sim.after + 3 : 4) });
    const byTime = new Map(rows.map((r, i) => [r[0], i]));
    chart.subscribeCrosshairMove(p => { const i = p && p.time != null && byTime.has(p.time) ? byTime.get(p.time) : n - 1; legend(i); if (p && p.time != null) moveNote(i); });
    legend(n - 1);
    renderBelow();
  }
  /* チャートの上に、形（半透明の塗りと線）と、似た例のその後の幅を重ねて描く */
  const hm = t => { const d = new Date((t + 9 * 3600) * 1000); return md(t) + ' ' + d.getUTCHours() + ':' + String(d.getUTCMinutes()).padStart(2, '0'); };
  const discList = list => el('ul', { class: 'news' }, ...list.map(n => el('li', null, n.url ? el('a', { href: n.url, target: '_blank', rel: 'noopener' }, n.title) : el('span', null, n.title), el('small', null, hm(n.t) + (n.url ? '' : '　PDF の公開は終了')))));
  function moveNote(i) { // 大きく動いた日にカーソルや指を合わせたら、その日のニュースを出す（× を押すまで残す）
    const m = movesNow.find(x => x.i === i); if (!m) return;
    const box = $('moveNote'), up = m.chg > 0, disc = m.disc || [];
    const close = el('button', { type: 'button', 'aria-label': '閉じる', onclick: () => { box.hidden = true; } }, '×');
    box.replaceChildren(close,
      el('b', null, ymd(m.t) + '　', el('span', { class: 'num ' + (up ? 'up' : 'down') }, '前日比 ' + sg2(m.chg) + '%'), Math.abs(m.gap) >= 3 ? '　寄り付きで ' + sg2(m.gap) + '%' : ''),
      m.cont ? el('small', null, 'この日の開示や記事は見つからず、前の営業日の大きな動きの続きとみられます。前の営業日のもの：') : '',
      disc.length ? el('small', { class: 'cap' }, '適時開示') : '', disc.length ? discList(disc) : '',
      m.items.length ? el('small', { class: 'cap' }, 'ニュース') : '',
      m.items.length ? el('ul', { class: 'news' }, ...m.items.map(n => el('li', null, el('a', { href: n.url, target: '_blank', rel: 'noopener' }, n.title), el('small', null, md(n.t) + '　' + (n.src || '')))))
        : disc.length ? '' : el('small', null, 'この日の前後に結び付く開示やニュースは見つかりませんでした。'),
      el('small', null, '前の営業日の 15 時から当日までに出た開示と記事を自動で結び付けています。値動きの原因とは限りません。'));
    box.hidden = false;
  }
  function overlay(pats, sim, rows, moves) {
    let ch = null, se = null;
    const tones = { up: css('--up'), down: css('--down'), flat: css('--accent') }, ink = css('--ink'), bg = css('--bg'), font = '12px ' + css('--font');
    const draw = g => {
      const ts = ch.timeScale(), X = i => ts.logicalToCoordinate(i), Y = v => se.priceToCoordinate(v);
      const xy = pts => { const o = pts.map(q => [X(q[0]), Y(q[1])]); return o.some(q => q[0] == null || q[1] == null) ? null : o; };
      const trace = (o, close) => { g.beginPath(); o.forEach((q, k) => k ? g.lineTo(q[0], q[1]) : g.moveTo(q[0], q[1])); if (close) g.closePath(); };
      const label = (text, x, y, color, align) => {
        g.font = font; const w = g.measureText(text).width + 10, lx = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
        g.fillStyle = rgba(bg, 0.8); g.beginPath(); g.roundRect(lx, y - 9, w, 18, 5); g.fill();
        g.fillStyle = color; g.textBaseline = 'middle'; g.textAlign = 'left'; g.fillText(text, lx + 5, y + 0.5);
      };
      g.lineJoin = g.lineCap = 'round';
      for (const p of pats) {
        const c = tones[p.tone] || tones.flat; let top = null;
        for (const f of p.fills || []) { const o = xy(f); if (!o) continue; trace(o, true); g.fillStyle = rgba(c, 0.16); g.fill(); for (const q of o) if (!top || q[1] < top[1] || (q[1] === top[1] && q[0] < top[0])) top = q; }
        if (p.zig) { const o = xy(p.zig); if (o) { trace(o); g.strokeStyle = rgba(c, 0.5); g.lineWidth = 4; g.setLineDash([]); g.stroke(); } }
        for (const l of p.lines || []) {
          const o = xy([l.a, l.b]); if (!o) continue;
          trace(o); g.strokeStyle = rgba(c, 0.9); g.lineWidth = 1.5; g.setLineDash(l.dash ? [5, 4] : []); g.stroke(); g.setLineDash([]);
          if (l.text) label(l.text, o[1][0], o[1][1] - 12, c, 'right');
        }
        for (const m of p.marks || []) {
          const o = xy([[m.i, m.p]]); if (!o) continue; const [x, y] = o[0];
          g.beginPath(); g.arc(x, y, 4, 0, 7); g.fillStyle = c; g.fill();
          if (m.ring) { g.beginPath(); g.arc(x, y, 11, 0, 7); g.strokeStyle = rgba(c, 0.8); g.lineWidth = 2; g.stroke(); }
          if (m.text) label(m.text, x, y + (m.up ? 20 : -20), c, 'center');
        }
        if (top && (p.zig || (p.lines || []).length)) label(p.name.split('（')[0], top[0], top[1] - 14, c);
      }
      const sp = (X(1) != null && X(0) != null) ? X(1) - X(0) : 0;
      (moves || []).forEach((m, k) => {
        const r = rows[m.i], x = X(m.i), up = m.chg > 0, y = Y(up ? r[2] : r[3]); if (x == null || y == null) return;
        const c = up ? tones.up : tones.down, yy = y + (up ? -12 : 12);
        g.beginPath(); g.moveTo(x, yy - 6); g.lineTo(x + 6, yy); g.lineTo(x, yy + 6); g.lineTo(x - 6, yy); g.closePath();
        const dc = m.disc || []; g.fillStyle = m.items.length || dc.length ? c : rgba(c, 0.35); g.fill(); g.strokeStyle = bg; g.lineWidth = 1.5; g.stroke();
        if (sp >= 5) { // 拡大しているときだけ文字を出す
          const t = dc.length ? dc[dc.length - 1].title : m.items.length ? m.items[0].title : '', cut = sp >= 12 ? 26 : 14;
          label(sg2(m.chg) + '%' + (t ? '　' + (t.length > cut ? t.slice(0, cut) + '…' : t) : ''), x, yy + (up ? -18 : 18) + (k % 2 ? (up ? -20 : 20) : 0), c, 'center');
        }
      });
      if (sim) {
        const n = rows.length - 1, base = rows[n][4], at = (arr, k) => [n + k + 1, base * (1 + arr[k] / 100)];
        const hi = sim.fan.hi.map((v, k) => at(sim.fan.hi, k)), lo = sim.fan.lo.map((v, k) => at(sim.fan.lo, k)), med = sim.fan.med.map((v, k) => at(sim.fan.med, k));
        const band = xy([[n, base]].concat(hi, lo.slice().reverse())), mid = xy([[n, base]].concat(med));
        const wide = sim.fan.hi2 ? xy([[n, base]].concat(sim.fan.hi2.map((v, k) => at(sim.fan.hi2, k)), sim.fan.lo2.map((v, k) => at(sim.fan.lo2, k)).reverse())) : null;
        if (wide) { trace(wide, true); g.fillStyle = rgba(ink, 0.07); g.fill(); }
        if (band && mid) {
          trace(band, true); g.fillStyle = rgba(ink, 0.13); g.fill();
          trace(mid); g.strokeStyle = rgba(ink, 0.8); g.lineWidth = 2; g.setLineDash([6, 4]); g.stroke(); g.setLineDash([]);
          const e = mid[mid.length - 1], st = sim.stat[sim.stat.length - 1];
          const yen = v => fmtAuto(Math.round(base * (1 + v / 100)));
          label(st.day + ' 日後の予想 ' + yen(st.med) + ' 円（' + yen(st.lo) + ' 〜 ' + yen(st.hi) + '）', e[0], e[1] - 14, ink, 'right');
        }
      }
    };
    return {
      attached(p) { ch = p.chart; se = p.series; }, detached() { ch = se = null; }, updateAllViews() {},
      paneViews() { return [{ zOrder: () => 'top', renderer: () => ({ draw: t => t.useMediaCoordinateSpace(s => { if (ch) { s.context.save(); try { draw(s.context); } finally { s.context.restore(); } } }) }) }]; },
    };
  }
  function legend(i) {
    const r = rowsNow[i], box = $('legend'); if (!r) return;
    const cls = r[4] > r[1] ? 'up' : r[4] < r[1] ? 'down' : 'flat';
    const it = (label, val, color, c2) => { const e = el('i', c2 ? { class: c2 } : null, label + ' ' + val); if (color) e.style.color = color; return e; };
    const kids = [it('始', fmt(r[1], dec), null, cls), it('高', fmt(r[2], dec), null, cls), it('安', fmt(r[3], dec), null, cls), it('終', fmt(r[4], dec), null, cls)];
    if (ind.vol.on) kids.push(it('出来高', r[5].toLocaleString('ja-JP')));
    const v = (k, label, color, d) => { if (calc[k] && calc[k][i] != null) kids.push(it(label, fmt(calc[k][i], d == null ? Math.max(dec, 1) : d), css(color))); };
    v('sma1', 'MA' + ind.sma1.n, '--ma1'); v('sma2', 'MA' + ind.sma2.n, '--ma2'); v('sma3', 'MA' + ind.sma3.n, '--ma3');
    v('ema', 'EMA' + ind.ema.n, '--ema'); v('bbU', '+2σ', '--bb'); v('bbL', '-2σ', '--bb');
    v('rsi', 'RSI', '--ma3', 1); v('macd', 'MACD', '--accent', 2); v('sig', 'シグナル', '--ma1', 2);
    box.replaceChildren(...kids);
  }

  /* ---------- ダブルタップ（ダブルクリック）で拡大、もう一度で元の広さに戻す ---------- */
  let zoomBack = null;
  function toggleZoom(clientX) {
    if (!chart) return;
    const ts = chart.timeScale(), r = ts.getVisibleLogicalRange(); if (!r) return;
    if (zoomBack) { ts.setVisibleLogicalRange(zoomBack); zoomBack = null; return; }
    const box = $('chart').getBoundingClientRect();
    let c = ts.coordinateToLogical(clientX - box.left); if (c == null) c = (r.from + r.to) / 2;
    const half = (r.to - r.from) / 4; // 見える本数を半分に
    zoomBack = { from: r.from, to: r.to };
    ts.setVisibleLogicalRange({ from: c - half, to: c + half });
  }
  function wireZoom() {
    const box = $('chart'); let lastT = 0, lastX = 0, lastY = 0;
    box.addEventListener('touchend', e => {
      if (e.touches.length || e.changedTouches.length !== 1) { lastT = 0; return; }
      const t = e.changedTouches[0], now = Date.now();
      if (now - lastT < 450 && Math.abs(t.clientX - lastX) < 40 && Math.abs(t.clientY - lastY) < 40) { e.preventDefault(); lastT = 0; toggleZoom(t.clientX); }
      else { lastT = now; lastX = t.clientX; lastY = t.clientY; }
    }, { passive: false, capture: true }); // チャートの部品より先に受け取る
    box.addEventListener('dblclick', e => toggleZoom(e.clientX));
  }

  /* ---------- 銘柄の一覧と見出し ---------- */
  const symOf = code => index && index.symbols.find(s => s.code === code);
  const sg2 = v => (v > 0 ? '+' : '') + v.toFixed(1);
  const SCREENS = [ // [id, 選ぶときの名前, 当てはまるか, 並べる値（小さい順）]。行は [番号, 名前, 市場, 業種, 終値, 前日比%, σ, 何日前, RSI, 乖離%]
    ['bbl', '終値が -2σ を下回っている', r => r[6] <= -2, r => r[6]],
    ['bb5', '直近 5 日に -2σ を下回った', r => r[7] != null, r => r[7] * 10 + r[6]],
    ['bbr', '-2σ を下回り、RSI も 30 以下', r => r[6] <= -2 && r[8] <= 30, r => r[6]],
    ['bbn', '-2σ に近い（-1.5σ 以下）', r => r[6] <= -1.5, r => r[6]],
    ['rsi', 'RSI が 30 以下', r => r[8] <= 30, r => r[8]],
    ['dev', '25 日平均より 10% 以上安い', r => r[9] <= -10, r => r[9]],
  ];
  let screenData = null;
  async function renderScreen() {
    const box = $('scrBody');
    if (!index.screen) { box.replaceChildren(el('p', { class: 'note' }, '今回の更新では全銘柄の株価を取れませんでした。次の更新のあとにもう一度開いてください。')); return; }
    if (!screenData) {
      box.replaceChildren(el('p', { class: 'note' }, '読み込んでいます'));
      try { screenData = await loadData(index.screen); } catch (e) { box.replaceChildren(el('p', { class: 'note' }, '読み込めませんでした。通信を確かめて開き直してください。')); return; }
    }
    const sc = SCREENS.find(x => x[0] === $('scrCond').value) || SCREENS[0], mk = $('scrMarket').value;
    const rows = screenData.rows.filter(r => sc[2](r) && (!mk || r[2] === mk)).sort((a, b) => sc[3](a) - sc[3](b));
    const have = new Set(index.symbols.map(s => s.code));
    const head = el('tr', null, ...['銘柄', '終値', '前日比', 'σ', 'RSI', '25日平均比'].map(h => el('th', null, h)));
    const body = rows.map(r => el('tr', null,
      el('td', null, el('b', null, r[1]), have.has(r[0]) ? ' ★' : '', el('small', null, r[0] + '　' + r[2] + '　' + r[3] + (r[7] ? '　' + r[7] + ' 日前に -2σ 割れ' : ''))),
      el('td', { class: 'num' }, fmtAuto(r[4])),
      el('td', { class: 'num ' + (r[5] > 0 ? 'up' : r[5] < 0 ? 'down' : 'flat') }, sg2(r[5]) + '%'),
      el('td', { class: 'num' }, sg2(r[6])), el('td', { class: 'num' }, r[8].toFixed(0)), el('td', { class: 'num' }, sg2(r[9]) + '%')));
    box.replaceChildren(
      el('p', { class: 'note' }, screenData.date + ' の終値で、東証の ' + screenData.total.toLocaleString('ja-JP') + ' 銘柄のうち ' + rows.length + ' 銘柄が当てはまります。'),
      rows.length ? el('div', { class: 'scroll' }, el('table', { class: 'fin scr' }, el('thead', null, head), el('tbody', null, ...body))) : el('p', { class: 'note' }, '当てはまる銘柄はありません。'),
      el('p', { class: 'note' }, 'ボリンジャーバンドは日足の終値・20 日、RSI は 14 日で計算しています。対象はプライム・スタンダード・グロースの国内株で、ETF や REIT は入っていません。★ はウォッチリストにある銘柄です。出来高は見ていないので、ほとんど売買のない銘柄も混ざります。'),
      el('p', { class: 'note' }, '条件に当てはまることを示すだけで、売買をすすめるものではありません。チャートで見たい銘柄は「株価を更新する」からウォッチリストに足してください。'));
  }
  function renderList() {
    if (!index) return;
    const q = $('filter').value.trim().toLowerCase(), favs = store.data.favs, list = $('list');
    const syms = index.symbols.filter(s => !q || s.code.toLowerCase().includes(q) || s.name.toLowerCase().includes(q))
      .map((s, i) => [favs[s.code] ? 0 : 1, i, s]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(x => x[2]);
    const items = syms.map(s => {
      const ch = chgText(s.last, s.prev), fav = !!favs[s.code];
      return el('li', { class: s.code === state.code ? 'sel' : '' },
        el('button', { class: 'star', type: 'button', 'aria-pressed': String(fav), 'aria-label': s.name + ' をお気に入りに' + (fav ? 'から外す' : '入れる'), onclick: () => fav ? del('favs', s.code) : put('favs', s.code, { at: Date.now() }) }, fav ? '★' : '☆'),
        el('button', { class: 'pick', type: 'button', onclick: () => select(s.code) }, el('b', null, s.name), el('small', null, s.code)),
        el('div', { class: 'quote num' }, el('span', null, fmtAuto(s.last)), el('span', { class: 'chg ' + ch.cls }, ch.text)));
    });
    for (const code in store.data.requests) if (!symOf(code)) {
      items.push(el('li', null, el('span'), el('span', { class: 'wait' }, code + '（追加待ち）'),
        el('button', { type: 'button', style: 'margin-right:10px', onclick: () => del('requests', code) }, '取り消す')));
    }
    if (!items.length) items.push(el('li', null, el('span'), el('span', { class: 'wait' }, '当てはまる銘柄がありません'), el('span')));
    list.replaceChildren(...items);
  }
  function renderHead() {
    const s = symOf(state.code); if (!s) return;
    $('tName').textContent = s.name; $('tCode').textContent = s.code;
    $('pLast').textContent = fmtAuto(s.last);
    const ch = chgText(s.last, s.prev); $('pChg').textContent = '前日比 ' + ch.text; $('pChg').className = 'chg ' + ch.cls;
    $('alHead').textContent = 'アラート: ' + s.name;
  }
  function renderTfs() {
    $('tfs').replaceChildren(...TFS.map(t => el('button', { type: 'button', 'aria-pressed': String(t.id === state.tf), onclick: () => { state.tf = t.id; remember(); renderTfs(); build(false); } }, t.label)));
  }
  function remember() { ls.set('kabu.view', state); }
  async function select(code) {
    state.code = code; remember();
    document.body.classList.remove('listOpen');
    renderList(); renderHead(); renderAlerts();
    if (!cache[code]) {
      showMsg('株価を読み込んでいます');
      try { cache[code] = await loadData(symOf(code).f || code); }
      catch (e) { if (state.code === code) showMsg('この銘柄の株価を読み込めませんでした。開き直してみてください。'); return; }
    }
    if (state.code === code) { renderEvents(); build(false); }
  }

  /* ---------- 指標の設定 ---------- */
  function renderInd() {
    $('indRows').replaceChildren(...IND_ROWS.map(([k, label, color]) => {
      const sw = el('span', { class: 'sw' }); if (color) sw.style.background = 'var(' + color + ')';
      const cb = el('input', { type: 'checkbox', id: 'ind_' + k, checked: ind[k].on, onchange: e => { ind[k].on = e.target.checked; ls.set('kabu.ind', ind); build(true); } });
      const num = 'n' in ind[k] ? el('input', { type: 'number', id: 'indn_' + k, min: 2, max: 400, value: ind[k].n, 'aria-label': label + ' の本数', onchange: e => { const v = Math.round(+e.target.value); if (v >= 2 && v <= 400) { ind[k].n = v; ls.set('kabu.ind', ind); build(true); } else e.target.value = ind[k].n; } }) : null;
      return el('div', { class: 'ind' }, el('label', { htmlFor: 'ind_' + k }, cb, sw, label), num);
    }));
  }

  /* ---------- 会社情報と業績 ---------- */
  const SECTORS = { 'Technology': 'テクノロジー', 'Consumer Cyclical': '一般消費財', 'Consumer Defensive': '生活必需品', 'Communication Services': '通信・メディア', 'Industrials': '資本財', 'Financial Services': '金融', 'Healthcare': 'ヘルスケア', 'Basic Materials': '素材', 'Energy': 'エネルギー', 'Utilities': '公益', 'Real Estate': '不動産' };
  const yen = v => { // 金額を億円・兆円で
    if (v == null) return '—';
    const a = Math.abs(v);
    if (a >= 1e12) return (v / 1e12).toFixed(2) + ' 兆円';
    if (a >= 1e10) return Math.round(v / 1e8).toLocaleString('ja-JP') + ' 億円';
    return (v / 1e8).toFixed(1) + ' 億円';
  };
  const pct = (v, d) => v == null ? '—' : (v * 100).toFixed(d == null ? 1 : d) + '%';
  const numOr = (v, d, unit) => v == null ? '—' : fmt(v, d) + (unit || '');
  const term = d => d.slice(0, 4) + '/' + d.slice(5, 7);
  function finTable(rows, cols, withYoY) {
    const max = Math.max(1, ...rows.map(r => Math.abs(r[1] || 0)));
    const head = el('tr', null, el('th', null, '決算期'), ...cols.map(c => el('th', null, c)), el('th', null, withYoY ? '売上高の伸び' : ''), el('th', { class: 'barcell' }, '売上高'));
    const body = rows.map((r, i) => {
      const prev = rows[i - 1], yoy = withYoY && prev && prev[1] && r[1] != null ? (r[1] - prev[1]) / Math.abs(prev[1]) : null;
      const bar = el('div', { class: 'bar' }); bar.style.width = Math.round(Math.abs(r[1] || 0) / max * 100) + '%';
      const cell = v => el('td', v != null && v < 0 ? { class: 'down' } : null, yen(v));
      return el('tr', null, el('td', null, term(r[0])), ...cols.map((_, j) => cell(r[j + 1])),
        el('td', yoy == null ? null : { class: yoy >= 0 ? 'up' : 'down' }, yoy == null ? '' : (yoy >= 0 ? '+' : '') + (yoy * 100).toFixed(1) + '%'), el('td', { class: 'barcell' }, bar));
    });
    return el('div', { class: 'scroll' }, el('table', { class: 'fin' }, el('thead', null, head), el('tbody', null, ...body)));
  }
  function renderInfo() {
    const s = symOf(state.code), data = cache[state.code], box = $('infoBody');
    $('infoTitle').textContent = s ? s.name : '会社情報';
    const info = data && data.info, p = (info && info.prof) || {}, f = (info && info.fin) || {};
    if (!info || (!info.prof && !info.fin)) { box.replaceChildren(el('p', { class: 'note' }, 'この銘柄の会社情報はまだ取れていません。次の更新のあとに開いてみてください。')); return; }
    const kids = [];
    const sub = [SECTORS[p.sector] || p.sector, p.industry, p.city, p.employees ? '従業員 ' + p.employees.toLocaleString('ja-JP') + ' 人' : null].filter(Boolean).join('　');
    const line = el('p', { class: 'sub' }, sub + '　');
    if (p.site && /^https:\/\//.test(p.site)) line.append(el('a', { href: p.site, target: '_blank', rel: 'noopener' }, '公式サイト'));
    kids.push(line);
    if (data.note && data.note.items) {
      kids.push(el('h3', null, 'Claude の考察（' + (data.note.date || '') + ' 時点）'), el('dl', { class: 'memo' }, ...data.note.items.flatMap(([k, v]) => [el('dt', null, k), el('dd', null, v)])),
        el('p', { class: 'note' }, '上の数字とニュースの見出しを Claude が読んで書いた見立てです。売買をすすめるものではなく、事実の確認は会社の開示資料で行ってください。自動では書き直されないので、日付が古いときは Claude に「考察を更新して」と頼んでください。'));
    }
    const a = f.a || [], lastA = a[a.length - 1];
    const eqRatio = lastA && lastA[4] && lastA[5] != null ? lastA[5] / lastA[4] : null;
    const tiles = [['時価総額', yen(p.cap)], ['PER（実績）', numOr(p.per, 1, ' 倍')], ['PBR', numOr(p.pbr, 2, ' 倍')], ['配当利回り', pct(p.yield, 2)],
      ['1株利益 (EPS)', numOr(p.eps, 1, ' 円')], ['ROE', pct(p.roe)], ['営業利益率', pct(p.margin)], ['自己資本比率', pct(eqRatio)],
      ['52週高値', numOr(p.hi52, decOf(p.hi52 || 0))], ['52週安値', numOr(p.lo52, decOf(p.lo52 || 0))]];
    kids.push(el('div', { class: 'tiles' }, ...tiles.map(([k, v]) => el('div', { class: 'tile' }, el('small', null, k), el('b', null, v)))));
    const mg = data.margin;
    if (mg) {
      const shares = v => v.toLocaleString('ja-JP') + ' 株';
      const diff = v => el('b', { class: v > 0 ? 'up' : v < 0 ? 'down' : 'flat' }, (v > 0 ? '+' : '') + v.toLocaleString('ja-JP') + ' 株');
      const bd = mg.buy[0] - mg.buy[1], sd = mg.sell[0] - mg.sell[1];
      kids.push(el('h3', null, '貸借取引の残高（' + mg.date + ' ' + (mg.kind || '') + '）'), el('div', { class: 'tiles' },
        el('div', { class: 'tile' }, el('small', null, '買い残（融資）'), el('b', null, shares(mg.buy[2]))),
        el('div', { class: 'tile' }, el('small', null, '買い残の前日比'), diff(bd)),
        el('div', { class: 'tile' }, el('small', null, '売り残（貸株）'), el('b', null, shares(mg.sell[2]))),
        el('div', { class: 'tile' }, el('small', null, '売り残の前日比'), diff(sd)),
        el('div', { class: 'tile' }, el('small', null, '貸借倍率'), el('b', null, mg.sell[2] ? (mg.buy[2] / mg.sell[2]).toFixed(2) + ' 倍' : '—'))),
        el('p', { class: 'note' }, '日証金が毎営業日に公表する貸借取引の分です。信用取引全体の残高（取引所が週 1 回公表）とは別の数字です。'));
    }
    if (a.length) {
      kids.push(el('h3', null, '通期の業績'), finTable(a.map(r => [r[0], r[1], r[2], r[3]]), ['売上高', '営業利益', '純利益'], true));
      kids.push(el('h3', null, '財務とキャッシュフロー（通期）'), el('div', { class: 'scroll' }, el('table', { class: 'fin' },
        el('thead', null, el('tr', null, ...['決算期', '総資産', '自己資本', '営業CF', 'フリーCF'].map(t => el('th', null, t)))),
        el('tbody', null, ...a.map(r => el('tr', null, el('td', null, term(r[0])), ...[r[4], r[5], r[6], r[7]].map(v => el('td', v != null && v < 0 ? { class: 'down' } : null, yen(v)))))))));
    }
    const fc = forecast(a);
    if (fc || (p.est && p.est.length)) {
      const rowsF = [];
      const g = (v, base) => v != null && base ? el('td', { class: v >= base ? 'up' : 'down' }, ((v / base - 1) * 100 >= 0 ? '+' : '') + ((v / base - 1) * 100).toFixed(1) + '%') : el('td', null, '');
      if (fc) rowsF.push(el('tr', null, el('td', null, '傾きを延ばした来期'), el('td', null, yen(fc.rev)), g(fc.rev, lastA[1]), el('td', fc.op < 0 ? { class: 'down' } : null, yen(fc.op)), el('td', fc.net < 0 ? { class: 'down' } : null, yen(fc.net))));
      for (const e of p.est || []) rowsF.push(el('tr', null, el('td', null, 'アナリスト予想 ' + (e.end ? term(e.end) : '') + '（' + (e.n || '?') + ' 人）'), el('td', null, yen(e.rev)), g(e.rev, e.period === '0y' && lastA ? lastA[1] : null), el('td', null, '—'), el('td', null, e.eps != null ? 'EPS ' + fmt(e.eps, 1) + ' 円' : '—')));
      kids.push(el('h3', null, 'この先の見込み（試算）'), el('div', { class: 'scroll' }, el('table', { class: 'fin' },
        el('thead', null, el('tr', null, ...['', '売上高', '前期比', '営業利益', '純利益'].map(t => el('th', null, t)))), el('tbody', null, ...rowsF))));
      const bits = [];
      if (fc && fc.cagr != null) bits.push('売上高は過去 ' + (fc.n - 1) + ' 年で年平均 ' + (fc.cagr >= 0 ? '+' : '') + (fc.cagr * 100).toFixed(1) + '%');
      if (fc && fc.qYoY != null) bits.push('直近の四半期は前年の同じ時期と比べて売上高 ' + (fc.qYoY >= 0 ? '+' : '') + (fc.qYoY * 100).toFixed(1) + '%');
      kids.push(el('p', { class: 'note' }, (bits.length ? bits.join('、') + '。' : '') + '「傾きを延ばした来期」は過去の通期の数字に直線を当てて 1 年先へ延ばしただけの機械的な計算で、会社の計画や将来の結果を示すものではありません。'));
    }
    if (f.q && f.q.length) kids.push(el('h3', null, '四半期の業績（3 か月ごと）'), finTable(f.q, ['売上高', '営業利益', '純利益'], false));
    if (data.tdnet && data.tdnet.length) kids.push(el('h3', null, '適時開示（新しい順）'), discList(data.tdnet));
    if (data.news && data.news.length) {
      kids.push(el('h3', null, '関連ニュース'), el('ul', { class: 'news' }, ...data.news.filter(n => /^https:\/\//.test(n.url)).map(n => {
        const d = n.t ? new Date(n.t * 1000) : null;
        return el('li', null, el('a', { href: n.url, target: '_blank', rel: 'noopener' }, n.title), el('small', null, (d ? (d.getMonth() + 1) + '/' + d.getDate() + '　' : '') + (n.src || '')));
      })));
    }
    if (p.about) kids.push(el('h3', null, '事業内容（英語の説明）'), el('p', { class: 'about' }, p.about));
    kids.push(el('p', { class: 'note' }, '数字は無料の公開データによるもので、遅れや抜け、会社発表との差がありえます。投資の判断には会社の開示資料を確かめてください。'));
    box.replaceChildren(...kids);
  }

  // 通期の数字に直線を当てて 1 年先へ延ばす（機械的な試算）
  function forecast(a) {
    const pts = (a || []).filter(r => r[1] != null);
    if (pts.length < 3) return null;
    const n = pts.length, line = col => {
      const ys = pts.map(r => r[col]); if (ys.some(v => v == null)) return null;
      const mx = (n - 1) / 2, my = ys.reduce((x, y) => x + y, 0) / n;
      let sxy = 0, sxx = 0; ys.forEach((y, i) => { sxy += (i - mx) * (y - my); sxx += (i - mx) ** 2; });
      return my + sxy / sxx * (n - mx);
    };
    const first = pts[0][1], last = pts[n - 1][1];
    const q = (cache[state.code].info.fin.q || []).filter(r => r[1] != null), lq = q[q.length - 1];
    const prevQ = lq && q.find(r => r[0].slice(5, 7) === lq[0].slice(5, 7) && +r[0].slice(0, 4) === +lq[0].slice(0, 4) - 1);
    return { n, rev: line(1), op: line(2), net: line(3), cagr: first > 0 && last > 0 ? (last / first) ** (1 / (n - 1)) - 1 : null,
      qYoY: prevQ && prevQ[1] ? lq[1] / prevQ[1] - 1 : null };
  }

  /* ---------- 似た値動き（今の 40 日の形に近い過去の区間と、その後の 20 日） ---------- */
  const SIM_COLORS = ['--ma1', '--ma2', '--ma3', '--ema', '--bb'];
  const ymd = t => { const d = new Date(t * 1000); return d.getUTCFullYear() + '/' + (d.getUTCMonth() + 1) + '/' + d.getUTCDate(); };
  function renderSim() {
    const s = symOf(state.code), data = cache[state.code], box = $('simBody'), sim = data && data.sim;
    $('simTitle').textContent = '似た動きと、その後: ' + (s ? s.name : '');
    if (!sim || !sim.list.length || !sim.fan) { box.replaceChildren(el('p', { class: 'note' }, 'この銘柄に近い値動きは見つかりませんでした。')); return; }
    const end = sim.cur[sim.win - 1], on = v => ((1 + end / 100) * (1 + v / 100) - 1) * 100; // 区間の最終日からの % を、初日からの % に直す
    const hi = sim.fan.hi.map(on), lo = sim.fan.lo.map(on), med = sim.fan.med.map(on);
    const W = 640, H = 340, L = 46, R = 12, T = 12, B = 24, total = sim.win + sim.after;
    const all = sim.cur.concat(hi, lo, ...sim.list.map(m => m.path)), mn = Math.min(...all, 0), mx = Math.max(...all, 0), pad = (mx - mn) * 0.06 || 1;
    const x = i => L + i / (total - 1) * (W - L - R), y = v => T + (mx + pad - v) / (mx - mn + pad * 2) * (H - T - B);
    const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H); svg.setAttribute('class', 'simchart'); svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', '今の値動きと、似ていた過去の例がその後にたどった幅');
    const add = (tag, attrs, text) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (text != null) e.textContent = text; svg.append(e); return e; };
    const muted = css('--muted'), grid = css('--line'), ink = css('--ink');
    const step = (mx - mn) / 4 || 1;
    for (let v = mn; v <= mx + 1e-9; v += step) { add('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: grid, 'stroke-width': 1 }); add('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end', 'font-size': 11, fill: muted }, (v > 0 ? '+' : '') + v.toFixed(0) + '%'); }
    add('line', { x1: x(sim.win - 1), x2: x(sim.win - 1), y1: T, y2: H - B, stroke: muted, 'stroke-dasharray': '4 4' });
    add('text', { x: x(sim.win - 1) - 6, y: H - 8, 'text-anchor': 'end', 'font-size': 11, fill: muted }, '← 直近 ' + sim.win + ' 日');
    add('text', { x: x(sim.win - 1) + 6, y: H - 8, 'font-size': 11, fill: muted }, '似た例のその後 ' + sim.after + ' 日 →');
    const P = (i, v) => x(i).toFixed(1) + ',' + y(v).toFixed(1), w0 = sim.win - 1;
    add('polygon', { points: [P(w0, end)].concat(hi.map((v, k) => P(w0 + k + 1, v)), lo.map((v, k) => P(w0 + k + 1, v)).reverse()).join(' '), fill: ink, 'fill-opacity': 0.14 });
    const path = (vals, color, w, from, extra) => add('polyline', Object.assign({ points: vals.map((v, i) => P((from || 0) + i, v)).join(' '), fill: 'none', stroke: color, 'stroke-width': w, 'stroke-linejoin': 'round' }, extra));
    sim.list.forEach((m, i) => path(m.path, css(SIM_COLORS[i % SIM_COLORS.length]), 1.2, 0, { 'stroke-opacity': 0.7 }));
    path([end].concat(med), ink, 2.5, w0, { 'stroke-dasharray': '6 4' });
    path(sim.cur, ink, 3);
    const px = s ? s.last : 0, yen = v => fmtAuto(Math.round(px * (1 + v / 100) * (px < 100 ? 10 : 1)) / (px < 100 ? 10 : 1));
    const tiles = sim.stat.map(t => el('div', { class: 'tile' }, el('small', null, t.day + ' 営業日後の予想'),
      el('b', { class: 'num ' + (t.med > 0 ? 'up' : t.med < 0 ? 'down' : 'flat') }, yen(t.med) + ' 円'), el('small', { class: 'num' }, '今より ' + sg2(t.med) + '%'),
      el('small', null, '5 割の幅 ' + yen(t.lo) + ' 〜 ' + yen(t.hi) + ' 円'), t.lo2 != null ? el('small', null, '8 割の幅 ' + yen(t.lo2) + ' 〜 ' + yen(t.hi2) + ' 円') : '',
      el('small', null, '上がった例 ' + t.up + ' / ' + sim.n)));
    const last = sim.stat[sim.stat.length - 1], rate = Math.round(last.up / sim.n * 100);
    const lean = sim.base ? (Math.abs(rate - sim.base.up) < 10 ? 'ふだんとほぼ変わらず、この形からはっきりした傾きは読み取れません。' : rate > sim.base.up ? 'ふだんより上がった例が多めです。' : 'ふだんより下がった例が多めです。') : '';
    const after = sim.list.map(m => (m.path[m.path.length - 1] + 100) / (m.path[sim.win - 1] + 100) * 100 - 100);
    const items = sim.list.map((m, i) => {
      const dot = el('span', { class: 'dot' }); dot.style.background = css(SIM_COLORS[i % SIM_COLORS.length]);
      return el('li', null, dot, el('span', null, m.name + '（' + m.code + '）', el('small', null, ymd(m.from) + ' 〜 ' + ymd(m.to) + '　似ている度合い ' + m.corr.toFixed(2))),
        el('span', { class: 'num ' + (after[i] > 0 ? 'up' : after[i] < 0 ? 'down' : 'flat') }, 'その後 ' + sg2(after[i]) + '%'));
    });
    const sw = el('input', { type: 'checkbox' }); sw.checked = simFan;
    sw.onchange = () => { simFan = sw.checked; ls.set('kabu.simFan', simFan); build(false); };
    box.replaceChildren(
      el('h3', null, '株価の予想（今の終値 ' + fmtAuto(px) + ' 円から）'), el('div', { class: 'tiles' }, ...tiles),
      el('p', { class: 'note' }, '形が似ていた過去 ' + sim.n + ' 例のその後の騰落率を、今の終値に当てはめた値です。予想は真ん中の例、5 割の幅は半分の例が、8 割の幅は 8 割の例が収まった範囲です。'),
      el('p', { class: 'note' }, sim.after + ' 営業日後に上がっていたのは ' + sim.n + ' 例中 ' + last.up + ' 例（' + rate + '%）、真ん中の例で ' + sg2(last.med) + '% でした。' + (sim.base ? '全銘柄・全期間でふつうに ' + sim.after + ' 営業日持った場合は、上がる割合 ' + sim.base.up + '%、真ん中 ' + sg2(sim.base.med) + '% です。' + lean : '')),
      svg,
      el('p', { class: 'note' }, '太い線が今の値動き、点線が予想（似た例の真ん中）、うすい帯が似た例の半分が収まった幅です。細い色の線は特に近かった 5 例です。'),
      el('label', { class: 'row' }, sw, ' 予想を日足チャートの右側にも出す'),
      el('h3', null, '特に近かった 5 例'), el('ul', { class: 'simlist' }, ...items),
      el('p', { class: 'note' }, '東証の ' + sim.pool.toLocaleString('ja-JP') + ' 銘柄の過去 5 年の日足から、直近 ' + sim.win + ' 営業日と形が近い区間を 1 銘柄につき 1 つ選び、近い順に ' + sim.n + ' 例を集計しています（似ている度合い ' + sim.corr[0].toFixed(2) + ' 〜 ' + sim.corr[1].toFixed(2) + '）。'),
      el('p', { class: 'note' }, '過去に形が似ていた例を機械的に集計した値で、当たることを示すものではなく、売買をすすめるものでもありません。この方法が過去にどれだけ当たったかは検証していません。例の数は ' + sim.n + ' と少なく、業績・決算・ニュースは見ていません。'));
  }

  /* ---------- チャートの下に並べる情報 ---------- */
  function renderBelow() {
    const s = symOf(state.code), data = cache[state.code], box = $('below'); if (!s || !data) { box.replaceChildren(); return; }
    const card = (title, more, ...kids) => el('section', { class: 'card' }, el('h3', null, title, more ? el('button', { type: 'button', onclick: more[1] }, more[0]) : ''), ...kids);
    const cards = [], sim = data.sim;
    if (sim && sim.fan) {
      const px = s.last, yen = v => fmtAuto(Math.round(px * (1 + v / 100) * (px < 100 ? 10 : 1)) / (px < 100 ? 10 : 1));
      cards.push(card('株価の予想（似た ' + sim.n + ' 例から）', ['くわしく', () => $('openSim').click()],
        el('div', { class: 'tiles' }, ...sim.stat.map(t => el('div', { class: 'tile' }, el('small', null, t.day + ' 営業日後'),
          el('b', { class: 'num ' + (t.med > 0 ? 'up' : t.med < 0 ? 'down' : 'flat') }, yen(t.med) + ' 円'), el('small', null, sg2(t.med) + '%　上がった例 ' + t.up + '/' + sim.n),
          el('small', null, '5 割の幅 ' + yen(t.lo) + ' 〜 ' + yen(t.hi))))),
        el('p', { class: 'note' }, '形が似ていた過去の例の集計です。当たることを示すものではありません。')));
    }
    if (patsNow.length) {
      cards.push(card('チャートの形（' + TFS.find(t => t.id === state.tf).label + '）', ['くわしく', () => $('openPat').click()],
        el('dl', { class: 'memo' }, ...patsNow.flatMap(p => { const now = p.items.find(i => i[0] === '今の位置') || p.items[0]; return [el('dt', null, p.name + '　', el('small', null, p.state)), el('dd', null, now[1])]; }))));
    }
    if (data.note && data.note.items) {
      cards.push(card('Claude の考察（' + (data.note.date || '') + ' 時点）', ['会社の数字', () => $('openInfo').click()],
        el('dl', { class: 'memo' }, ...data.note.items.flatMap(([k, v]) => [el('dt', null, k), el('dd', null, v)]))));
    }
    if (data.tdnet && data.tdnet.length) cards.push(card('適時開示', null, discList(data.tdnet.slice(0, 6))));
    if (data.news && data.news.length) {
      cards.push(card('ニュース', null, el('ul', { class: 'news' }, ...data.news.slice(0, 6).map(n => el('li', null, el('a', { href: n.url, target: '_blank', rel: 'noopener' }, n.title), el('small', null, md(n.t) + '　' + (n.src || '')))))));
    }
    const mg = data.margin;
    box.replaceChildren(...cards);
  }

  /* ---------- 関連しそうな政策・イベント（チャートの上の帯） ---------- */
  const md = t => { const d = new Date((t + 9 * 3600) * 1000); return (d.getUTCMonth() + 1) + '/' + d.getUTCDate(); };
  function eventGroups() {
    const data = cache[state.code];
    return ((data && data.events) || []).map(g => Object.assign({ own: true }, g)).concat((index && index.events) || []);
  }
  function earnChip() {
    const data = cache[state.code], e = data && data.info && data.info.prof && data.info.prof.earn; if (!e || !e.d.length) return null;
    const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10), from = e.d[0], to = e.d[e.d.length - 1];
    if (to < today) return null; // 過ぎた日付は出さない
    const left = Math.round((Date.parse(from) - Date.parse(today)) / 86400e3), sh = d => +d.slice(5, 7) + '/' + +d.slice(8, 10);
    return el('div', { class: 'earn' }, el('b', null, '決算発表'), el('span', null, sh(from) + (to !== from ? ' 〜 ' + sh(to) : '') + '（' + (left > 0 ? 'あと ' + left + ' 日' : left === 0 ? '今日' : '期間中') + '）'),
      el('small', null, e.est ? '取得元の見込み。会社の発表で確かめてください' : '取得元に載っている予定日'));
  }
  function renderEvents() {
    const box = $('events'), groups = eventGroups(), earn = earnChip();
    box.hidden = !groups.length && !earn; if (box.hidden) return;
    box.replaceChildren(el('span', { class: 'evHead' }, '政策・イベント'), earn || '', ...groups.map((g, i) => {
      const it = g.items[0];
      return el('button', { type: 'button', class: g.own ? 'own' : '', onclick: () => { renderEventSheet(i); openSheet('evSheet'); } },
        el('b', null, g.label), el('span', null, it.title), el('small', null, it.t ? md(it.t) : ''));
    }));
    box.scrollLeft = 0;
  }
  function renderEventSheet(focus) {
    const s = symOf(state.code), groups = eventGroups(), kids = [];
    $('evTitle').textContent = '政策・イベント: ' + (s ? s.name : '');
    groups.forEach((g, i) => {
      const h = el('h3', null, g.label + (g.own ? '（この銘柄のテーマ）' : '（全体）'));
      kids.push(h, el('ul', { class: 'news' }, ...g.items.map(n => el('li', null, el('a', { href: n.url, target: '_blank', rel: 'noopener' }, n.title), el('small', null, (n.t ? md(n.t) + '　' : '') + (n.src || ''))))));
      if (i === focus) setTimeout(() => h.scrollIntoView({ block: 'start' }), 0);
    });
    kids.push(el('p', { class: 'note' }, '銘柄ごとに決めたテーマの検索語で、直近 14 日のニュースの見出しを自動で拾っています。この銘柄に直接関係しない記事や、海外の記事が混ざることがあります。決算発表の予定日は、取得元に日程が載った銘柄だけ帯の先頭に出ます。'));
    $('evBody').replaceChildren(...kids);
  }

  /* ---------- チャートの形 ---------- */
  function renderPat() {
    const s = symOf(state.code), tf = TFS.find(t => t.id === state.tf), box = $('patBody');
    $('patTitle').textContent = 'チャートの形: ' + (s ? s.name : '') + '（' + tf.label + '）';
    const sw = el('input', { type: 'checkbox' }); sw.checked = patLines;
    sw.onchange = () => { patLines = sw.checked; ls.set('kabu.patLines', patLines); build(true); };
    const kids = [el('label', { class: 'row' }, sw, ' チャートに線と印を出す')];
    if (!patsNow.length) kids.push(el('p', { class: 'note' }, 'この足では、はっきりした形は見つかりませんでした。足の種類を変えると見つかることがあります。'));
    for (const p of patsNow) {
      const dl = el('dl', { class: 'memo' });
      for (const [h, t] of p.items) dl.append(el('dt', null, h), el('dd', null, t));
      kids.push(el('h3', null, p.name + '　', el('small', null, p.state)), dl);
    }
    kids.push(el('p', { class: 'note' }, '直近 160 本の高値と安値から、決まった条件で機械的に判定しています。形の読み方は一般に言われているもので、そのとおりに動くことを示すものではなく、売買をすすめるものでもありません。見る人や足の種類によって、違う形に見えることもあります。'));
    box.replaceChildren(...kids);
  }

  /* ---------- アラート ---------- */
  function checkAlerts() {
    if (!index || !store.ready) return;
    for (const id in store.data.alerts) {
      const a = store.data.alerts[id], s = symOf(a.code);
      if (!s || a.hit || !(index.epoch * 1000 > a.at)) continue;
      if (a.op === 'gte' ? s.hi >= a.price : s.lo <= a.price) put('alerts', id, Object.assign({}, a, { hit: index.updated }));
    }
  }
  const alText = a => fmtAuto(+a.price) + ' 円' + (a.op === 'gte' ? '以上' : '以下');
  function renderAlerts() {
    const all = Object.entries(store.data.alerts).sort((x, y) => (y[1].at || 0) - (x[1].at || 0));
    $('alList').replaceChildren(...(all.length ? all.map(([id, a]) => {
      const s = symOf(a.code);
      return el('li', null, el('span', null, (s ? s.name : String(a.code)) + '  ', el('span', { class: 'num' }, alText(a))),
        el('span', { class: 'row' }, el('span', { class: 'pill' + (a.hit ? ' hit' : '') }, a.hit ? '到達 ' + a.hit : '待機中'),
          el('button', { type: 'button', onclick: () => del('alerts', id) }, '消す')));
    }) : [el('li', null, el('span', { class: 'note' }, 'まだアラートはありません'))]));
    const hits = all.filter(([, a]) => a.hit && !a.ack), b = $('banner');
    b.hidden = !hits.length;
    b.replaceChildren(...hits.map(([id, a]) => {
      const s = symOf(a.code);
      return el('div', null, el('span', null, el('strong', null, '到達 '), (s ? s.name : String(a.code)) + ' が ' + alText(a) + ' になりました'),
        el('button', { type: 'button', onclick: () => put('alerts', id, Object.assign({}, a, { ack: true })) }, '確認した'));
    }));
  }
  let lastAlertKey = '';
  function renderAll() {
    renderList(); renderAlerts();
    const key = JSON.stringify(Object.entries(store.data.alerts).filter(([, a]) => a.code === state.code && !a.hit).map(([, a]) => [a.price, a.op]));
    if (key !== lastAlertKey) { lastAlertKey = key; if (chart) build(true); }
  }

  /* ---------- 画面の操作 ---------- */
  function openSheet(id) { $(id).hidden = false; }
  function wire() {
    $('openList').onclick = () => document.body.classList.add('listOpen');
    $('closeList').onclick = () => document.body.classList.remove('listOpen');
    $('filter').oninput = renderList;
    $('scrCond').append(...SCREENS.map(x => el('option', { value: x[0] }, x[1])));
    $('scrCond').onchange = $('scrMarket').onchange = renderScreen;
    $('openScreen').onclick = () => { document.body.classList.remove('listOpen'); openSheet('scrSheet'); renderScreen(); };
    $('openInfo').onclick = () => { renderInfo(); openSheet('infoSheet'); };
    $('openSim').onclick = () => { renderSim(); openSheet('simSheet'); };
    $('openPat').onclick = () => { renderPat(); openSheet('patSheet'); };
    $('openInd').onclick = () => { renderInd(); openSheet('indSheet'); };
    $('openAlert').onclick = () => { const s = symOf(state.code); if (s && !$('alPrice').value) $('alPrice').value = s.last; openSheet('alertSheet'); };
    document.querySelectorAll('.sheet:not(#passSheet)').forEach(sh => sh.addEventListener('click', e => { if (e.target === sh || e.target.closest('[data-close]')) sh.hidden = true; }));
    addEventListener('keydown', e => { if (e.key === 'Escape') document.querySelectorAll('.sheet:not(#passSheet)').forEach(s => { s.hidden = true; }); });
    $('alForm').addEventListener('submit', e => {
      e.preventDefault();
      const price = +$('alPrice').value; if (!(price > 0) || !state.code) return;
      put('alerts', 'a' + Date.now().toString(36), { code: state.code, op: $('alOp').value, price, at: Date.now() });
      $('alPrice').value = '';
    });
    $('reqForm').addEventListener('submit', e => {
      e.preventDefault();
      const code = $('reqCode').value.trim().toUpperCase(), note = $('reqNote');
      if (!/^[0-9][0-9A-Z]{3}$/.test(code)) { note.textContent = '銘柄番号は 4 文字で入れてください（例 7203、285A）。'; return; }
      if (symOf(code)) { note.textContent = code + ' はすでに一覧にあります。'; return; }
      put('requests', code, { code, at: Date.now() });
      $('reqCode').value = ''; note.textContent = code + ' を頼みました。次にデータを更新したときから表示されます。';
    });
    for (const ev of ['gesturestart', 'gesturechange', 'gestureend']) document.addEventListener(ev, e => e.preventDefault(), { passive: false });
    document.addEventListener('touchmove', e => { if (e.touches.length > 1 && !e.target.closest('#chart')) e.preventDefault(); }, { passive: false });
    wireZoom();
    const retheme = () => { if (chart) build(true); };
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', retheme);
    new MutationObserver(retheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  async function start(saved) {
    const view = Object.assign({}, ls.get('kabu.view', {}), saved || {});
    if (TFS.some(t => t.id === view.tf)) state.tf = view.tf;
    wire(); renderTfs(); initDb();
    // GitHub Pages で開いているときは、更新の実行画面へのリンクを出す（銘柄の追加・削除もそこで行う）
    const gh = /^([^.]+)\.github\.io$/.exec(location.hostname), repo = location.pathname.split('/')[1];
    if (gh && repo) {
      $('ghLink').href = 'https://github.com/' + gh[1] + '/' + repo + '/actions/workflows/update.yml';
      $('ghLink').hidden = false; $('reqForm').hidden = true;
      $('reqNote').textContent = '銘柄を足す・外すときは、チャート下の「株価を更新する」を開き、番号を入れて実行します。';
    }
    try {
      const r = await fetch('data/meta.json', { cache: 'no-store' }); if (!r.ok) throw 0; meta = await r.json();
      if (meta.locked) return showMsg('合言葉がまだ設定されていないため、株価を載せていません。');
      if (meta.enc && !(window.crypto && crypto.subtle)) return showMsg('このブラウザでは暗号化したデータを開けません。');
      index = meta.enc ? await unlock() : await loadData('index');
    } catch (e) { return showMsg('銘柄の一覧を読み込めませんでした。開き直してみてください。'); }
    $('updated').textContent = '更新 ' + index.updated;
    if (!index.symbols.length) return showMsg('銘柄がまだありません');
    checkAlerts(); renderAll();
    select(symOf(view.code) ? view.code : index.symbols[0].code);
  }

  const hot = window.claude && window.claude.hot;
  if (hot && hot.snapshot) hot.snapshot(() => ({ code: state.code, tf: state.tf }));
  if (hot && hot.ready) hot.ready(start); else start(hot && hot.data);
})();
