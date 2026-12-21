"""日本株の値動きを取得して site/data に書き出す。

使い方:  python update_data.py

合言葉（環境変数 PASSPHRASE）があるとき:
  銘柄の一覧は symbols.enc（暗号化済み）から読み、株価データも暗号化して書き出す。
  ファイル名も銘柄が分からない名前にする。画面への表示にも銘柄は出さない。
合言葉がないとき:
  GitHub 上では、株価を載せずに「合言葉が未設定」の印だけ置く。
  手元では、symbols.json を読んで暗号化なしで書き出す（確認用）。

銘柄の追加・削除: GitHub の実行画面の入力（add / remove）か、環境変数 ADD / REMOVE に番号をカンマ区切りで。
時刻はすべて日本時間に直した値（+9 時間）で保存する。
"""
import base64
import hashlib
import json
import os
import re
import secrets
import shutil
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone, timedelta
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE / "site" / "data"
SYM_PLAIN = HERE / "symbols.json"
SYM_ENC = HERE / "symbols.enc"
JST = 9 * 3600
ITER = 600_000
API = "https://query1.finance.yahoo.com/v8/finance/chart/{sym}?range={rng}&interval={itv}"
SEARCH = "https://query1.finance.yahoo.com/v1/finance/search?q={sym}&lang=ja-JP&region=JP&quotesCount=1&newsCount=0"
FRAMES = {"d": ("10y", "1d"), "h": ("730d", "1h"), "m": ("60d", "5m")}


# ---------- 暗号化（AES-GCM、鍵は合言葉から PBKDF2 で作る） ----------
def derive_key(passphrase, salt):
    return hashlib.pbkdf2_hmac("sha256", passphrase.encode("utf-8"), salt, ITER, 32)


def encrypt(key, data):
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    iv = os.urandom(12)
    return iv + AESGCM(key).encrypt(iv, data, None)


def decrypt(key, blob):
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    return AESGCM(key).decrypt(blob[:12], blob[12:], None)


def read_symbols_enc(passphrase):
    """symbols.enc = salt(16) + iv(12) + 暗号文。戻り値は (銘柄の一覧, salt, 鍵)。"""
    blob = SYM_ENC.read_bytes()
    salt = blob[:16]
    key = derive_key(passphrase, salt)
    return json.loads(decrypt(key, blob[16:])), salt, key


def write_symbols_enc(symbols, salt, key):
    SYM_ENC.write_bytes(salt + encrypt(key, json.dumps(symbols, ensure_ascii=False).encode("utf-8")))


# ---------- 取得 ----------
def fetch(sym, rng, itv):
    url = API.format(sym=urllib.parse.quote(sym), rng=rng, itv=itv)
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                res = json.load(r)["chart"]["result"][0]
            break
        except Exception:  # 通信の失敗は少し待ってやり直す
            if attempt == 2:
                raise
            time.sleep(2 + attempt * 3)
    ts = res.get("timestamp") or []
    q = res["indicators"]["quote"][0]
    rows = {}
    for i, t in enumerate(ts):
        o, h, l, c, v = (q[k][i] for k in ("open", "high", "low", "close", "volume"))
        if None in (o, h, l, c):
            continue
        t += JST
        if itv == "1d":
            t -= t % 86400
        rows[t] = [t, round(o, 2), round(h, 2), round(l, 2), round(c, 2), int(v or 0)]
    return [rows[k] for k in sorted(rows)]


def lookup_name(sym):
    """日本語の銘柄名を探す。見つからなければ None。"""
    req = urllib.request.Request(SEARCH.format(sym=urllib.parse.quote(sym)), headers={"User-Agent": "Mozilla/5.0"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            for q in json.load(r).get("quotes", []):
                if q.get("symbol") == sym:
                    return q.get("longname") or q.get("shortname")
    except Exception:
        pass
    return None


# ---------- 会社情報と業績（取れなくても株価の更新は止めない） ----------
FUND = ("https://query1.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/{sym}"
        "?type={types}&period1=1400000000&period2={now}")
SUMMARY = ("https://query2.finance.yahoo.com/v10/finance/quoteSummary/{sym}"
           "?modules=assetProfile,summaryDetail,defaultKeyStatistics,financialData,price,earningsTrend&lang=ja-JP&region=JP&crumb={crumb}")
ANNUAL = ["OperatingRevenue", "OperatingIncome", "NetIncome", "TotalAssets", "StockholdersEquity", "OperatingCashFlow", "FreeCashFlow"]
QUARTER = ["OperatingRevenue", "OperatingIncome", "NetIncome"]
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"
_session = {}


def session():
    """会社情報の取得に必要な通行証（cookie と crumb）を 1 回だけ用意する。"""
    if not _session:
        import http.cookiejar
        op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        op.addheaders = [("User-Agent", UA)]
        try:
            op.open("https://fc.yahoo.com", timeout=30)
        except Exception:
            pass  # ここはエラーを返すが cookie は受け取れる
        crumb = op.open("https://query2.finance.yahoo.com/v1/test/getcrumb", timeout=30).read().decode()
        _session.update(op=op, crumb=crumb)
    return _session["op"], _session["crumb"]


def fetch_financials(sym):
    types = ",".join(["annual" + t for t in ANNUAL] + ["quarterly" + t for t in QUARTER])
    req = urllib.request.Request(FUND.format(sym=urllib.parse.quote(sym), types=types, now=int(time.time())),
                                 headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=30) as r:
        res = json.load(r)["timeseries"]["result"]
    table = {"annual": {}, "quarterly": {}}
    for item in res:
        t = item["meta"]["type"][0]
        kind = "annual" if t.startswith("annual") else "quarterly"
        name = t[len(kind):]
        for x in item.get(t) or []:
            if x and x.get("reportedValue"):
                table[kind].setdefault(x["asOfDate"], {})[name] = x["reportedValue"].get("raw")
    rows = lambda kind, cols: [[d] + [table[kind][d].get(c) for c in cols] for d in sorted(table[kind])]
    return {"a": rows("annual", ANNUAL), "q": rows("quarterly", QUARTER)}


def fetch_profile(sym):
    op, crumb = session()
    with op.open(SUMMARY.format(sym=urllib.parse.quote(sym), crumb=urllib.parse.quote(crumb)), timeout=30) as r:
        res = json.load(r)["quoteSummary"]["result"][0]
    raw = lambda m, k: (res.get(m, {}).get(k) or {}).get("raw")
    ap = res.get("assetProfile", {})
    site = ap.get("website") or ""
    return {
        "sector": ap.get("sector"), "industry": ap.get("industry"), "employees": ap.get("fullTimeEmployees"),
        "city": ap.get("city"), "site": site if site.startswith("https://") else None,
        "about": ap.get("longBusinessSummary"),
        "cap": raw("price", "marketCap"), "per": raw("summaryDetail", "trailingPE"),
        "pbr": raw("defaultKeyStatistics", "priceToBook"), "eps": raw("defaultKeyStatistics", "trailingEps"),
        "yield": raw("summaryDetail", "dividendYield"), "roe": raw("financialData", "returnOnEquity"),
        "margin": raw("financialData", "operatingMargins"),
        "hi52": raw("summaryDetail", "fiftyTwoWeekHigh"), "lo52": raw("summaryDetail", "fiftyTwoWeekLow"),
        "est": estimates(res),
    }


def estimates(res):
    """アナリスト予想（今期・来期）。無い銘柄が多い。"""
    out = []
    for t in (res.get("earningsTrend", {}) or {}).get("trend", []) or []:
        if t.get("period") not in ("0y", "+1y"):
            continue
        g = lambda k, f: ((t.get(k) or {}).get(f) or {}).get("raw")
        row = {"period": t.get("period"), "end": t.get("endDate"), "rev": g("revenueEstimate", "avg"),
               "revGrowth": g("revenueEstimate", "growth"), "eps": g("earningsEstimate", "avg"),
               "n": g("revenueEstimate", "numberOfAnalysts") or g("earningsEstimate", "numberOfAnalysts")}
        if row["rev"] or row["eps"]:
            out.append(row)
    return out


def fetch_info(sym):
    info = {}
    for key, fn in (("fin", fetch_financials), ("prof", fetch_profile)):
        try:
            info[key] = fn(sym)
        except Exception as e:
            print(f"  会社情報の一部が取れない（{key}: {type(e).__name__}）", file=sys.stderr)
        time.sleep(0.3)
    return info


# ---------- 関連ニュース（Google ニュースの見出し） ----------
NEWS = "https://news.google.com/rss/search?q={q}&hl=ja&gl=JP&ceid=JP:ja"


def fetch_news(name, code, limit=10):
    import html
    from email.utils import parsedate_to_datetime
    q = urllib.parse.quote(f'"{name}" {code} when:60d')
    req = urllib.request.Request(NEWS.format(q=q), headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=30) as r:
        xml = r.read().decode("utf-8", "replace")
    items = []
    for it in re.findall(r"<item>(.*?)</item>", xml, re.S):
        g = lambda t: html.unescape((re.search(rf"<{t}[^>]*>(.*?)</{t}>", it, re.S) or [None, ""])[1]).strip()
        title, src, link = g("title"), g("source"), g("link")
        if not link.startswith("https://"):
            continue
        if src and title.endswith(" - " + src):
            title = title[: -len(src) - 3]
        try:
            ts = int(parsedate_to_datetime(g("pubDate")).timestamp())
        except Exception:
            ts = 0
        items.append({"t": ts, "title": title, "src": src, "url": link})
    items.sort(key=lambda x: -x["t"])
    return items[:limit]


# ---------- 貸借取引の残高（日証金が毎営業日に公表。買い=融資、売り=貸株） ----------
JSF = "https://www.taisyaku.jp/data/zandaka.csv"


def fetch_margin():
    """銘柄番号 → その日の残高と前日比。取れなければ空。"""
    import csv
    import io
    req = urllib.request.Request(JSF, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=60) as r:
        rows = list(csv.reader(io.StringIO(r.read().decode("cp932", "replace"))))
    num = lambda v: int(float(v)) if v not in ("", None) else 0
    out = {}
    for r in rows[1:]:
        if len(r) < 13:
            continue
        m = out.setdefault(r[2], {"date": r[0], "kind": r[6], "buy": [0, 0, 0], "sell": [0, 0, 0]})
        for i in range(3):  # 新規・返済・残高（取引所ごとの行を合算）
            m["buy"][i] += num(r[7 + i])
            m["sell"][i] += num(r[10 + i])
    return out


# ---------- 似た値動き（今の形に近い過去の区間を、一覧の銘柄の日足から探す） ----------
WIN, AFTER = 40, 20


def screen_stats(d):
    """絞り込みに使う数字。ボリンジャーバンドは 20 日・σ、RSI は 14 日。"""
    c = [r[4] for r in d]
    if len(c) < 30:
        return None

    def sigma(i, v):  # i 日目の時点で、値 v が平均から何 σ 離れているか
        w = c[i - 19:i + 1]
        m = sum(w) / 20
        sd = (sum((x - m) ** 2 for x in w) / 20) ** 0.5
        return (v - m) / sd if sd else 0.0

    n = len(c) - 1
    ago = next((k for k in range(5) if sigma(n - k, c[n - k]) <= -2), None)
    up = dn = 0.0
    for i in range(1, 15):
        up += max(c[i] - c[i - 1], 0) / 14
        dn += max(c[i - 1] - c[i], 0) / 14
    for i in range(15, len(c)):
        up = (up * 13 + max(c[i] - c[i - 1], 0)) / 14
        dn = (dn * 13 + max(c[i - 1] - c[i], 0)) / 14
    vols = [r[5] for r in d[-21:-1]]
    va = sum(vols) / len(vols)
    return {"z": round(sigma(n, c[n]), 2), "zl": round(sigma(n, d[n][3]), 2), "ago": ago,
            "rsi": round(100 - 100 / (1 + up / dn), 1) if dn else 100.0,
            "dev": round((c[n] / (sum(c[-25:]) / 25) - 1) * 100, 1), "vr": round(d[n][5] / va, 2) if va else 0}


def find_similar(datas, top=5):
    """datas: 取得済みの銘柄データ。各銘柄に sim（似た区間の一覧）を付ける。"""
    try:
        import numpy as np
        from numpy.lib.stride_tricks import sliding_window_view
    except Exception:
        print("似た値動きの検索は numpy が無いので飛ばす", file=sys.stderr)
        return
    series = [(d, np.array([r[0] for r in d["d"]]), np.log(np.array([r[4] for r in d["d"]], dtype=float))) for d in datas]
    for d, t, lc in series:
        if len(lc) < WIN + 5:
            continue
        cur = lc[-WIN:] - lc[-WIN]
        cz = (cur - cur.mean()) / (cur.std() or 1)
        span = cur.max() - cur.min()
        cands = []
        for d2, t2, lc2 in series:
            n = len(lc2) - WIN - AFTER + 1  # 後ろに AFTER 日分の続きがある区間だけ
            if n <= 0:
                continue
            w = sliding_window_view(lc2, WIN)[:n]
            rel = w - w[:, :1]
            sd = rel.std(axis=1)
            sd[sd == 0] = 1
            corr = ((rel - rel.mean(axis=1, keepdims=True)) / sd[:, None] * cz).mean(axis=1)
            span2 = rel.max(axis=1) - rel.min(axis=1)
            ok = (span2 > span * 0.5) & (span2 < span * 2.0)  # 値幅がかけ離れた区間は除く
            for i in np.argsort(-np.where(ok, corr, -9))[:40]:
                if ok[i]:
                    cands.append((float(corr[i]), d2, int(i)))
        cands.sort(key=lambda x: -x[0])
        picked = []
        for c, d2, i in cands:
            if any(p[1] is d2 and abs(p[2] - i) < WIN for p in picked):
                continue  # 同じ銘柄のほぼ同じ区間は 1 つだけ
            picked.append((c, d2, i))
            if len(picked) == top:
                break
        sim = []
        for c, d2, i in picked:
            rows = d2["d"][i: i + WIN + AFTER]
            base = rows[0][4]
            sim.append({"code": d2["code"], "name": d2["name"], "from": rows[0][0], "to": rows[WIN - 1][0], "corr": round(c, 3),
                        "path": [round((r[4] / base - 1) * 100, 2) for r in rows]})
        base = d["d"][-WIN][4]
        d["sim"] = {"win": WIN, "after": AFTER, "cur": [round((r[4] / base - 1) * 100, 2) for r in d["d"][-WIN:]], "list": sim}


# ---------- 考察（Claude が書いた文章。手元は analysis.json、GitHub 上は非公開の設定 ANALYSIS_B64 から読む） ----------
def load_analysis():
    import gzip
    try:
        packed = os.environ.get("ANALYSIS_B64", "")
        if packed:
            return json.loads(gzip.decompress(base64.b64decode(packed)).decode("utf-8"))
        path = HERE / "analysis.json"
        if path.exists():
            return json.loads(path.read_text(encoding="utf-8"))
    except Exception as e:
        print(f"考察を読めない（{type(e).__name__}）", file=sys.stderr)
    return {}


# ---------- 銘柄の追加・削除 ----------
def requested(key):
    """GitHub の実行画面の入力か環境変数から、銘柄番号の一覧を読む。"""
    text = os.environ.get(key.upper(), "")
    ev = os.environ.get("GITHUB_EVENT_PATH")
    if ev and Path(ev).exists():
        try:
            text += "," + ((json.loads(Path(ev).read_text(encoding="utf-8")).get("inputs") or {}).get(key.lower()) or "")
        except Exception:
            pass
    return [c for c in re.split(r"[\s,、，]+", text.upper()) if c]


def edit_symbols(symbols):
    """追加・削除の指定を symbols に反映する。変わったら True。銘柄は表示しない。"""
    changed = False
    for code in requested("remove"):
        kept = [s for s in symbols if s["code"] != code]
        if len(kept) != len(symbols):
            symbols[:] = kept
            changed = True
            print("1 件外した")
    for code in requested("add"):
        if not re.fullmatch(r"[0-9][0-9A-Z]{3}", code):
            print("追加できない番号が 1 件（形が違う）", file=sys.stderr)
            continue
        if any(s["code"] == code for s in symbols):
            continue
        sym = code + ".T"
        try:
            if len(fetch(sym, "1mo", "1d")) < 2:
                raise ValueError
        except Exception:
            print("追加できない番号が 1 件（株価が取れない）", file=sys.stderr)
            continue
        symbols.append({"code": code, "y": sym, "name": lookup_name(sym) or code})
        changed = True
        print("1 件足した")
    return changed


def main():
    passphrase = os.environ.get("PASSPHRASE", "")
    on_github = bool(os.environ.get("GITHUB_ACTIONS"))
    now = datetime.now(timezone(timedelta(hours=9)))
    stamp = now.strftime("%Y-%m-%d %H:%M")
    def fresh_out():
        if OUT.exists():
            shutil.rmtree(OUT)
        OUT.mkdir(parents=True)

    enc = bool(passphrase) and SYM_ENC.exists()
    if on_github and not enc:
        fresh_out()
        (OUT / "meta.json").write_text(json.dumps({"locked": "nokey", "updated": stamp}), encoding="utf-8")
        print("合言葉か銘柄の一覧（symbols.enc）がないので、株価は載せない")
        return 0

    if enc:
        try:
            symbols, salt, key = read_symbols_enc(passphrase)
        except Exception:
            print("symbols.enc を開けない（合言葉が違う）", file=sys.stderr)
            return 1
    else:
        symbols, salt, key = json.loads(SYM_PLAIN.read_text(encoding="utf-8")), None, None

    fresh_out()
    if edit_symbols(symbols):
        if enc:
            write_symbols_enc(symbols, salt, key)
        else:
            lines = ",\n".join("  " + json.dumps(s, ensure_ascii=False) for s in symbols)
            SYM_PLAIN.write_text("[\n" + lines + "\n]\n", encoding="utf-8")

    def save(name, obj):
        raw = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if enc:
            (OUT / (name + ".bin")).write_bytes(encrypt(key, raw))
        else:
            (OUT / (name + ".json")).write_bytes(raw)

    try:
        margin = fetch_margin()
    except Exception as e:
        margin = {}
        print(f"貸借残高が取れない（{type(e).__name__}）", file=sys.stderr)

    analysis = load_analysis()
    datas, failed = [], 0
    for n, s in enumerate(symbols, 1):
        try:
            data = {"code": s["code"], "name": s["name"], "updated": stamp}
            for k, (rng, itv) in FRAMES.items():
                data[k] = fetch(s["y"], rng, itv)
                time.sleep(0.4)
            if len(data["d"]) < 2:
                raise ValueError("日足が空")
            if not s["y"].startswith("^"):
                data["info"] = fetch_info(s["y"])
                try:
                    data["news"] = fetch_news(s["name"], s["code"])
                except Exception as e:
                    print(f"  ニュースが取れない（{type(e).__name__}）", file=sys.stderr)
                if s["code"] in margin:
                    data["margin"] = margin[s["code"]]
                if s["code"] in analysis.get("notes", {}):
                    data["note"] = {"date": analysis.get("date"), "items": analysis["notes"][s["code"]]}
            datas.append(data)
            print(f"ok {n}/{len(symbols)}")
        except Exception as e:
            failed += 1
            print(f"NG {n}/{len(symbols)} {type(e).__name__}", file=sys.stderr)

    find_similar(datas)

    index = []
    for data in datas:
        d = data["d"]
        fname = secrets.token_hex(8) if enc else data["code"]
        save(fname, data)
        last, prev = d[-1], d[-2]
        index.append({"code": data["code"], "name": data["name"], "f": fname, "t": last[0], "last": last[4],
                      "prev": prev[4], "hi": last[2], "lo": last[3], "s": screen_stats(d)})
    save("index", {"updated": stamp, "epoch": int(now.timestamp()), "symbols": index})
    meta = {"enc": enc, "updated": stamp, "epoch": int(now.timestamp())}
    if enc:
        meta.update(salt=base64.b64encode(salt).decode(), iter=ITER)
    (OUT / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    print("updated", stamp, "ok", len(index), "failed", failed, "encrypted" if enc else "plain")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
