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
           "?modules=assetProfile,summaryDetail,defaultKeyStatistics,financialData,price&lang=ja-JP&region=JP&crumb={crumb}")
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
    }


def fetch_info(sym):
    info = {}
    for key, fn in (("fin", fetch_financials), ("prof", fetch_profile)):
        try:
            info[key] = fn(sym)
        except Exception as e:
            print(f"  会社情報の一部が取れない（{key}: {type(e).__name__}）", file=sys.stderr)
        time.sleep(0.3)
    return info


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

    index, failed = [], 0
    for n, s in enumerate(symbols, 1):
        try:
            data = {"code": s["code"], "name": s["name"], "updated": stamp}
            for k, (rng, itv) in FRAMES.items():
                data[k] = fetch(s["y"], rng, itv)
                time.sleep(0.4)
            d = data["d"]
            if len(d) < 2:
                raise ValueError("日足が空")
            if not s["y"].startswith("^"):
                data["info"] = fetch_info(s["y"])
            fname = secrets.token_hex(8) if enc else s["code"]
            save(fname, data)
            last, prev = d[-1], d[-2]
            index.append({"code": s["code"], "name": s["name"], "f": fname, "t": last[0], "last": last[4],
                          "prev": prev[4], "hi": last[2], "lo": last[3]})
            print(f"ok {n}/{len(symbols)}")
        except Exception as e:
            failed += 1
            print(f"NG {n}/{len(symbols)} {type(e).__name__}", file=sys.stderr)
    save("index", {"updated": stamp, "epoch": int(now.timestamp()), "symbols": index})
    meta = {"enc": enc, "updated": stamp, "epoch": int(now.timestamp())}
    if enc:
        meta.update(salt=base64.b64encode(salt).decode(), iter=ITER)
    (OUT / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    print("updated", stamp, "ok", len(index), "failed", failed, "encrypted" if enc else "plain")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
