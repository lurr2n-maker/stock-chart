/* チャートの形を機械的に見つけて、解説の文を作る。
   rows は [時刻, 始値, 高値, 安値, 終値, 出来高] の並び。見るのは直近 160 本まで。 */
(function () {
  'use strict';
  const SPAN = 160;

  function atrPct(rows) {
    const v = [];
    for (let i = Math.max(1, rows.length - 30); i < rows.length; i++) {
      const r = rows[i], pc = rows[i - 1][4];
      v.push(Math.max(r[2] - r[3], Math.abs(r[2] - pc), Math.abs(r[3] - pc)) / pc);
    }
    v.sort((a, b) => a - b);
    return v.length ? v[v.length >> 1] : 0.03;
  }

  /* 山と谷を拾う。th 以上の逆行があったときに、その前の高値・安値を山・谷として確定する */
  function pivots(rows, from, th) {
    const out = []; let dir = 0, hi = from, lo = from;
    for (let i = from + 1; i < rows.length; i++) {
      const h = rows[i][2], l = rows[i][3];
      if (dir >= 0 && h > rows[hi][2]) hi = i;
      if (dir <= 0 && l < rows[lo][3]) lo = i;
      if (dir === 0) {
        if (l < rows[hi][2] * (1 - th) && hi < i) { out.push({ i: hi, p: rows[hi][2], t: 'H' }); dir = -1; lo = i; }
        else if (h > rows[lo][3] * (1 + th) && lo < i) { out.push({ i: lo, p: rows[lo][3], t: 'L' }); dir = 1; hi = i; }
      } else if (dir > 0) {
        if (l < rows[hi][2] * (1 - th) && i > hi) { out.push({ i: hi, p: rows[hi][2], t: 'H' }); dir = -1; lo = i; }
      } else if (h > rows[lo][3] * (1 + th) && i > lo) { out.push({ i: lo, p: rows[lo][3], t: 'L' }); dir = 1; hi = i; }
    }
    return out;
  }

  function fit(pts) { // 最小二乗の直線。2 点ならその 2 点を通る
    const n = pts.length; let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (const p of pts) { sx += p.i; sy += p.p; sxx += p.i * p.i; sxy += p.i * p.p; }
    const k = (n * sxy - sx * sy) / (n * sxx - sx * sx), b = (sy - k * sx) / n;
    const at = i => k * i + b;
    return { k, at, err: Math.max(...pts.map(p => Math.abs(p.p - at(p.i)))) };
  }

  function find(rows, fmt, ymd) {
    const n = rows.length, res = [];
    if (n < 40) return res;
    const from = Math.max(0, n - SPAN), last = n - 1, close = rows[last][4];
    const th = Math.min(0.2, Math.max(0.05, 2.5 * atrPct(rows)));
    const pv = pivots(rows, from, th), k = pv.length - 1;
    const T = i => rows[i][0], D = p => ymd(T(p.i)), Y = v => fmt(v) + ' 円';
    const seg = (i1, p1, i2, p2) => ({ a: [i1, p1], b: [i2, p2] }), EXT = 12, pt = q => [q.i, q.p];
    const mark = (p, text) => ({ i: p.i, p: p.p, up: p.t === 'L', text });
    const near = (a, b, tol) => Math.abs(a - b) / Math.max(a, b) < tol;

    /* ---- 山 2 つ・谷 2 つ ---- */
    if (k >= 3) {
      const b = pv[k], m = pv[k - 1], a = pv[k - 2], pre = pv[k - 3];
      if (a.t === b.t && near(a.p, b.p, Math.max(0.03, th * 0.35)) && b.i - a.i >= 5) {
        const top = b.t === 'H', peak = top ? Math.max(a.p, b.p) : Math.min(a.p, b.p), h = Math.abs(peak - m.p);
        const cameFrom = top ? pre.p < m.p : pre.p > m.p, alive = top ? close < peak : close > peak;
        if (cameFrom && alive) {
          const done = top ? close < m.p : close > m.p, tgt = top ? m.p - h : m.p + h;
          res.push({
            name: top ? 'ダブルトップ（二番天井）' : 'ダブルボトム（二番底）', state: done ? 'ネックラインを抜けた' : '形成中',
            items: [
              ['形', D(a) + ' の ' + Y(a.p) + ' と ' + D(b) + ' の ' + Y(b.p) + ' で、ほぼ同じ' + (top ? '高さで 2 回はね返されています' : '安さで 2 回下げ止まっています') + '。間の' + (top ? '安値' : '高値') + ' ' + Y(m.p) + '（' + D(m) + '）がネックラインです。'],
              ['一般的な読まれ方', top
                ? '上昇のあとに同じ高さで 2 回止められた形で、上値の重さを表すとされます。終値でネックラインを割り込むと完成とみなされ、山の高さ（' + Y(h) + '）ぶん下の ' + Y(Math.max(tgt, 0)) + ' あたりが値幅の目安として語られます。'
                : '下落のあとに同じ安さで 2 回支えられた形で、売りが一巡したことを表すとされます。終値でネックラインを上に抜けると完成とみなされ、谷の深さ（' + Y(h) + '）ぶん上の ' + Y(tgt) + ' あたりが値幅の目安として語られます。'],
              ['今の位置', '終値 ' + Y(close) + ' は' + (done
                ? 'ネックラインを' + (top ? '下に' : '上に') + '抜けていて、形としては完成しています。抜けたあとにネックラインまで戻る動き（' + (top ? '戻り' : '押し') + '）が出ることもよくあります。'
                : 'まだネックラインの' + (top ? '上' : '下') + 'にあり、完成していません。' + Y(peak) + ' を' + (top ? '上に抜ければ' : '下に割れば') + 'この形は崩れます。')],
            ],
            tone: top ? 'down' : 'up', fills: [[[a.i, peak], [b.i, peak], [b.i, m.p], [a.i, m.p]]], zig: [pt(pre), pt(a), pt(m), pt(b), [last, close]],
            lines: [Object.assign(seg(a.i, m.p, last + EXT, m.p), { text: 'ネックライン' }), Object.assign(seg(last, tgt, last + EXT, tgt), { text: '値幅の目安', dash: true })],
            marks: [mark(a, top ? '山1' : '谷1'), mark(b, top ? '山2' : '谷2')],
          });
        }
      }
    }

    /* ---- 三尊・逆三尊 ---- */
    if (k >= 5) {
      const s2 = pv[k], n2 = pv[k - 1], hd = pv[k - 2], n1 = pv[k - 3], s1 = pv[k - 4], pre = pv[k - 5];
      const top = s2.t === 'H', sg = top ? 1 : -1;
      const headOut = sg * (hd.p - s1.p) / hd.p > th * 0.3 && sg * (hd.p - s2.p) / hd.p > th * 0.3;
      if (headOut && near(s1.p, s2.p, th * 0.8) && sg * (n1.p - pre.p) > 0 && sg * (n2.p - pre.p) > 0) {
        const nk = fit([n1, n2]), now = nk.at(last), h = Math.abs(hd.p - nk.at(hd.i));
        if (sg * (close - hd.p) < 0 && Math.abs(close - now) < h * 1.5 && Math.abs(n1.p - n2.p) < h * 0.7) { // ネックラインが急すぎるものは除く
          const done = sg * (close - now) < 0, tgt = now - sg * h;
          res.push({
            name: top ? '三尊（ヘッドアンドショルダー）' : '逆三尊', state: done ? 'ネックラインを抜けた' : '形成中',
            items: [
              ['形', '左肩 ' + Y(s1.p) + '（' + D(s1) + '）、頭 ' + Y(hd.p) + '（' + D(hd) + '）、右肩 ' + Y(s2.p) + '（' + D(s2) + '）と、真ん中がいちばん' + (top ? '高い 3 つの山' : '安い 3 つの谷') + 'になっています。間の' + (top ? '安値' : '高値') + ' 2 つを結んだ線がネックラインで、今日の位置では ' + Y(now) + ' です。'],
              ['一般的な読まれ方', top
                ? '頭を付けたあとの右肩で高値を更新できなかった形で、上昇の勢いが弱まったことを表すとされます。終値でネックラインを割ると完成とみなされ、頭からネックラインまでの幅（' + Y(h) + '）ぶん下の ' + Y(Math.max(tgt, 0)) + ' あたりが値幅の目安として語られます。'
                : '頭を付けたあとの右肩で安値を更新しなかった形で、下落の勢いが弱まったことを表すとされます。終値でネックラインを上に抜けると完成とみなされ、頭からネックラインまでの幅（' + Y(h) + '）ぶん上の ' + Y(tgt) + ' あたりが値幅の目安として語られます。'],
              ['今の位置', '終値 ' + Y(close) + ' は' + (done ? 'ネックラインを' + (top ? '下に' : '上に') + '抜けていて、形としては完成しています。' : 'まだネックラインの' + (top ? '上' : '下') + 'で、完成していません。右肩の ' + Y(s2.p) + ' を' + (top ? '上に抜ければ' : '下に割れば') + 'この形は崩れます。')],
            ],
            tone: top ? 'down' : 'up', fills: [[[s1.i, nk.at(s1.i)], pt(s1), pt(n1), pt(hd), pt(n2), pt(s2), [s2.i, nk.at(s2.i)]]], zig: [pt(pre), pt(s1), pt(n1), pt(hd), pt(n2), pt(s2), [last, close]],
            lines: [Object.assign(seg(s1.i, nk.at(s1.i), last + EXT, nk.at(last + EXT)), { text: 'ネックライン' }), Object.assign(seg(last, tgt, last + EXT, tgt), { text: '値幅の目安', dash: true })],
            marks: [mark(s1, '左肩'), mark(hd, '頭'), mark(s2, '右肩')],
          });
        }
      }
    }

    /* ---- 上の線と下の線にはさまれた形（三角・箱・くさび・チャネル） ---- */
    const hs = pv.filter(p => p.t === 'H').slice(-3), lws = pv.filter(p => p.t === 'L').slice(-3);
    if (hs.length >= 2 && lws.length >= 2 && hs.length + lws.length >= 5) {
      const pick = pts => { // 3 点がほぼ一直線ならその 3 点、だめなら新しい 2 点
        if (pts.length === 3) { const f = fit(pts); if (f.err / pts[1].p < Math.max(0.02, th * 0.3)) return { f, n: 3, s: pts[0].i, e: pts[2].i }; }
        const two = pts.slice(-2); return { f: fit(two), n: 2, s: two[0].i, e: two[1].i };
      };
      const U = pick(hs), L = pick(lws), s = Math.min(U.s, L.s), span = last - s;
      const h0 = U.f.at(s) - L.f.at(s), h1 = U.f.at(last) - L.f.at(last);
      const wide = x => x.e - x.s >= span * 0.4; // 近すぎる 2 点だけで引いた線は使わない
      if ((U.n === 3 || L.n === 3) && span >= 15 && h0 > 0 && h1 > 0 && wide(U) && wide(L)) {
        const du = (U.f.at(last) - U.f.at(s)) / h0, dl = (L.f.at(last) - L.f.at(s)) / h0, ratio = h1 / h0;
        const dirOf = d => d > 0.25 ? 1 : d < -0.25 ? -1 : 0, a = dirOf(du), b = dirOf(dl);
        const up = U.f.at(last), lo = L.f.at(last);
        let name = '', read = '';
        if (a === 0 && b === 0) { name = 'ボックス（レンジ）'; read = '高値も安値もほぼ同じ水準で止まっていて、買いと売りが釣り合っている形です。どちらかの線を終値で抜けた方向に動きが出やすいとされ、箱の高さ（' + Y(h0) + '）が抜けたあとの値幅の目安として語られます。'; }
        else if (a < 0 && b > 0) { name = '三角保ち合い'; read = '高値は切り下がり、安値は切り上がって、値幅がだんだん狭くなっている形です。力をためている状態とされ、線が交わる手前でどちらかに抜けることが多いと言われます。どちらに抜けるかは形だけでは決まりません。'; }
        else if (a === 0 && b > 0) { name = '上昇三角形（アセンディング・トライアングル）'; read = '上値は同じ水準で止められながら、安値が切り上がっている形です。買いが少しずつ上値に迫っているとされ、上の線を終値で抜けると上昇が続く形として語られます。下の線を割るとこの読みは崩れます。'; }
        else if (a < 0 && b === 0) { name = '下降三角形（ディセンディング・トライアングル）'; read = '下値は同じ水準で支えられながら、高値が切り下がっている形です。売りが少しずつ下値に迫っているとされ、下の線を終値で割ると下落が続く形として語られます。上の線を抜けるとこの読みは崩れます。'; }
        else if (a > 0 && b > 0 && ratio < 0.7) { name = '上昇ウェッジ（上向きのくさび）'; read = '高値も安値も切り上がっていますが、高値の伸びのほうが鈍く、値幅が狭まっている形です。上昇の勢いが弱まっているとされ、下の線を割ると下げに転じる形として語られます。'; }
        else if (a < 0 && b < 0 && ratio < 0.7) { name = '下降ウェッジ（下向きのくさび）'; read = '高値も安値も切り下がっていますが、安値の下げのほうが鈍く、値幅が狭まっている形です。下落の勢いが弱まっているとされ、上の線を抜けると上げに転じる形として語られます。'; }
        else if (a > 0 && b > 0 && ratio < 1.3) { name = '上昇チャネル'; read = '高値と安値がほぼ同じ傾きで切り上がっている形です。下の線が押し目の目安、上の線が上値の目安として見られます。下の線を終値で割ると、上昇の流れが変わったサインとされます。'; }
        else if (a < 0 && b < 0 && ratio < 1.3) { name = '下降チャネル'; read = '高値と安値がほぼ同じ傾きで切り下がっている形です。上の線が戻りの目安、下の線が下値の目安として見られます。上の線を終値で抜けると、下落の流れが変わったサインとされます。'; }
        const out = close > up ? 1 : close < lo ? -1 : 0, far = out > 0 ? close - up : lo - close;
        if (name && !(out && far > h0)) {
          res.push({
            name, state: out > 0 ? '上の線を抜けた' : out < 0 ? '下の線を割った' : '形成中',
            items: [
              ['形', ymd(T(s)) + ' ごろから ' + span + ' 本ぶん続いています。上の線は高値 ' + U.n + ' 点（' + hs.slice(-U.n).map(p => fmt(p.p)).join('、') + ' 円）、下の線は安値 ' + L.n + ' 点（' + lws.slice(-L.n).map(p => fmt(p.p)).join('、') + ' 円）を結んだものです。'],
              ['一般的な読まれ方', read],
              ['今の位置', '今日の位置で上の線は ' + Y(up) + '、下の線は ' + Y(lo) + '。終値 ' + Y(close) + ' は' + (out > 0 ? '上の線を抜けています。' : out < 0 ? '下の線を割っています。' : '2 本の線の間にあります（下の線から ' + Math.round((close - lo) / (up - lo) * 100) + '% の高さ）。')],
            ],
            tone: /^(上昇三角形|下降ウェッジ|上昇チャネル)/.test(name) ? 'up' : /^(下降三角形|上昇ウェッジ|下降チャネル)/.test(name) ? 'down' : 'flat',
            fills: [[[s, U.f.at(s)], [last, up], [last, lo], [s, L.f.at(s)]]],
            lines: [seg(s, U.f.at(s), last + EXT, U.f.at(last + EXT)), seg(s, L.f.at(s), last + EXT, L.f.at(last + EXT))],
            marks: hs.slice(-U.n).concat(lws.slice(-L.n)).map(q => mark(q, '')),
          });
        }
      }
    }

    /* ---- 移動平均の交差（25 本と 75 本） ---- */
    if (n >= 80) {
      const ma = (len, i) => { let t = 0; for (let j = i - len + 1; j <= i; j++) t += rows[j][4]; return t / len; };
      for (let i = last; i > last - 10 && i > 75; i--) {
        const d0 = ma(25, i - 1) - ma(75, i - 1), d1 = ma(25, i) - ma(75, i);
        if (d0 <= 0 === d1 <= 0) continue;
        const g = d1 > 0, ago = last - i;
        res.push({
          name: g ? 'ゴールデンクロス' : 'デッドクロス', state: ago ? ago + ' 本前' : '今日',
          items: [
            ['形', ymd(T(i)) + ' に、25 本の移動平均が 75 本の移動平均を' + (g ? '下から上へ' : '上から下へ') + '抜けました。'],
            ['一般的な読まれ方', (g ? '短い期間の平均が長い期間の平均を上回ったことを表し、中期の流れが上向きに変わったサインとされます。' : '短い期間の平均が長い期間の平均を下回ったことを表し、中期の流れが下向きに変わったサインとされます。') + '移動平均は遅れて動くので、交差した時点ですでに大きく動いたあとということも多く、横ばいの相場では交差を繰り返してだましになりやすい点に注意が要ります。'],
            ['今の位置', '終値 ' + Y(close) + '、25 本平均 ' + Y(ma(25, last)) + '、75 本平均 ' + Y(ma(75, last)) + '。'],
          ],
          tone: g ? 'up' : 'down', fills: [], lines: [], marks: [{ i, p: ma(25, i), up: !g, text: g ? 'ゴールデンクロス' : 'デッドクロス', ring: true }],
        });
        break;
      }
    }

    /* ---- いちばん新しい足の形 ---- */
    const c = rows[last], p = rows[last - 1], body = Math.abs(c[4] - c[1]), rng = c[2] - c[3], avg = atrPct(rows) * p[4];
    const one = (name, shape, read, tone, box) => res.push({ name, state: '最新の足', items: [['形', shape], ['一般的な読まれ方', read]], tone, lines: [],
      fills: [box || [[last - 1.5, Math.max(c[2], p[2])], [last + 0.5, Math.max(c[2], p[2])], [last + 0.5, Math.min(c[3], p[3])], [last - 1.5, Math.min(c[3], p[3])]]],
      marks: [{ i: last, p: tone === 'up' ? Math.min(c[3], p[3]) : Math.max(c[2], p[2]), up: tone === 'up', text: name }] });
    const daily = c[0] - p[0] > 80000; // 分足・時間足は日をまたぐたびに窓が開くので、窓は日足より長い足だけ
    if (!daily) { /* 窓は見ない */ }
    else if (c[3] > p[2]) one('窓を開けて上昇', '前の足の高値 ' + Y(p[2]) + ' より上（安値 ' + Y(c[3]) + '）で 1 本が収まり、間に値が付いていない空白（窓）ができています。', '強い買いが一気に入ったことを表します。窓の下端 ' + Y(p[2]) + ' が下値の目安として見られ、ここを割って窓を埋めると勢いが続かなかったと読まれます。', 'up', [[last - 1, c[3]], [last + EXT, c[3]], [last + EXT, p[2]], [last - 1, p[2]]]);
    else if (c[2] < p[3]) one('窓を開けて下落', '前の足の安値 ' + Y(p[3]) + ' より下（高値 ' + Y(c[2]) + '）で 1 本が収まり、間に値が付いていない空白（窓）ができています。', '強い売りが一気に出たことを表します。窓の上端 ' + Y(p[3]) + ' が上値の目安として見られ、ここを超えて窓を埋めると売りが一巡したと読まれます。', 'down', [[last - 1, p[3]], [last + EXT, p[3]], [last + EXT, c[2]], [last - 1, c[2]]]);
    if (p[4] < p[1] && c[4] > c[1] && c[1] <= p[4] && c[4] >= p[1] && body > avg * 0.6) one('陽線の包み足', '前の陰線（' + fmt(p[1]) + ' → ' + fmt(p[4]) + ' 円）を、今回の陽線（' + fmt(c[1]) + ' → ' + fmt(c[4]) + ' 円）がすっぽり包んでいます。', '前の足の売りを買いが上回ったことを表し、下げが続いたあとの安値圏で出ると反転のサインとされます。高値圏や横ばいの途中で出た場合は、意味が薄いとされます。', 'up');
    else if (p[4] > p[1] && c[4] < c[1] && c[1] >= p[4] && c[4] <= p[1] && body > avg * 0.6) one('陰線の包み足', '前の陽線（' + fmt(p[1]) + ' → ' + fmt(p[4]) + ' 円）を、今回の陰線（' + fmt(c[1]) + ' → ' + fmt(c[4]) + ' 円）がすっぽり包んでいます。', '前の足の買いを売りが上回ったことを表し、上げが続いたあとの高値圏で出ると反転のサインとされます。安値圏や横ばいの途中で出た場合は、意味が薄いとされます。', 'down');
    if (rng > avg * 0.8) {
      const lowW = Math.min(c[1], c[4]) - c[3], upW = c[2] - Math.max(c[1], c[4]);
      if (lowW > rng * 0.6 && lowW > body * 2) one('長い下ひげ', '安値 ' + Y(c[3]) + ' まで売られたあと、終値 ' + Y(c[4]) + ' まで戻して終わっています。', '下で買いが入って押し戻されたことを表します。下げが続いたあとに出ると下げ止まりのサインとされ、安値 ' + Y(c[3]) + ' を次に割るかどうかが見られます。', 'up');
      else if (upW > rng * 0.6 && upW > body * 2) one('長い上ひげ', '高値 ' + Y(c[2]) + ' まで買われたあと、終値 ' + Y(c[4]) + ' まで押し戻されて終わっています。', '上で売りが出て押し戻されたことを表します。上げが続いたあとに出ると上値の重さのサインとされ、高値 ' + Y(c[2]) + ' を次に超えるかどうかが見られます。', 'down');
    }
    return res;
  }

  const api = { find };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else window.KabuPatterns = api;
})();
