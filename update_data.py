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
import unicodedata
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
        if c is None and i == len(ts) - 1 and itv == "1d":  # 夜は最新日の終値だけ空で返ることがある
            c = (res.get("meta") or {}).get("regularMarketPrice")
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
           "?modules=assetProfile,summaryDetail,defaultKeyStatistics,financialData,price,earningsTrend,calendarEvents&lang=ja-JP&region=JP&crumb={crumb}")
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
        "earn": earnings_date(res),
    }


def earnings_date(res):
    """次の決算発表日。取得元は日程が近づくまで空のことが多い。"""
    e = (res.get("calendarEvents") or {}).get("earnings") or {}
    days = sorted(d["fmt"] for d in e.get("earningsDate") or [] if d.get("fmt"))
    return {"d": days, "est": bool(e.get("isEarningsDateEstimate"))} if days else None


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
    return news_search(f'"{name}" {code} when:60d', limit)


ROUNDUP = re.compile(r"パラボリック|一目均衡|ゴールデンクロス|デッドクロス|MACD|RSI|ボリンジャー|テクニカル|\d+\s*銘柄|銘柄一覧|ランキング|"
                     r"値上がり率|値下がり率|出来高変化率|売買代金|年初来(高値|安値)更新|ストップ(高|安).*(銘柄|一覧)|"
                     r"(大引け|前引け|寄り付き|前場|後場)[）)]?\s*[＝=]|信用残|レーティング日報|格付け?一覧|本日の【|"
                     r"今の株価の理由|の業績・財務|:\s*決算情報$|株価・株式情報|掲示板|株主優待はある")


def about_company(items, name, code):
    """銘柄の一覧やテクニカルのまとめのような記事を外し、題名に会社名か番号が入っている記事だけ残す。"""
    key = unicodedata.normalize("NFKC", name).lower()
    out = []
    for x in items:
        title = unicodedata.normalize("NFKC", x["title"])
        at = title.lower().find(key)
        if ROUNDUP.search(title) or not (0 <= at <= 45 or code in title):  # 会社名が題名の後ろのほうにしか出ない市況記事も外す
            continue
        out.append(x)
    return out


TDNET = "https://webapi.yanoshin.jp/webapi/tdnet/list/{code}.json?limit=300"


def fetch_disclosures(code):
    """適時開示の一覧（新しい順）。TDnet の内容を配っている外部の API から取る。PDF は公開から約 1 か月で消えるので、古いものはリンクを付けない。"""
    res = json.loads(get(TDNET.format(code=code)))
    out, now = [], time.time()
    for x in res.get("items") or []:
        td = x.get("Tdnet") or {}
        try:
            t = int(datetime.strptime(td["pubdate"], "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc).timestamp()) - JST
        except Exception:
            continue
        url = (td.get("document_url") or "").split("rd.php?")[-1]
        ok = url.startswith("https://www.release.tdnet.info/") and now - t < 28 * 86400
        out.append({"t": t, "title": unicodedata.normalize("NFKC", td.get("title") or "").strip(), "url": url if ok else None})
    return sorted(out, key=lambda x: -x["t"])


def find_moves(d, name, code, news, disc=(), keep=14, extra=6):
    """直近 1 年で大きく動いた日（前日比や寄り付きの窓）を拾い、前日の引け後から当日までのニュースを結び付ける。"""
    rows = d[-250:]
    if len(rows) < 30:
        return []
    chg = [abs(rows[i][4] / rows[i - 1][4] - 1) for i in range(1, len(rows))]
    usual = sorted(chg)[len(chg) // 2]
    moves = []
    for i in range(1, len(rows)):
        pc, r = rows[i - 1][4], rows[i]
        c, g = r[4] / pc - 1, r[1] / pc - 1
        if abs(c) >= max(0.07, usual * 3.5) or abs(g) >= max(0.05, usual * 2.5):
            # 前日の 15 時（引けの少し前）から当日の終わりまでに出た記事を対象にする。時刻は日本時間の日付を UTC に直す
            moves.append({"t": r[0], "chg": round(c * 100, 1), "gap": round(g * 100, 1),
                          "from": rows[i - 1][0] - JST + 15 * 3600, "to": r[0] - JST + 86400,
                          # 開示は、前の営業日の 15 時から当日の引け（15 時半）の前までに出たもの
                          "disc": sorted((x for x in disc if rows[i - 1][0] - JST + 15 * 3600 <= x["t"] < r[0] - JST + 15.5 * 3600),
                                         key=lambda x: x["t"])[:5]})
    moves = sorted(moves, key=lambda m: -max(abs(m["chg"]), abs(m["gap"])))[:keep]

    def attach(m, items):
        hit = sorted((x for x in items if m["from"] <= x["t"] < m["to"]), key=lambda x: x["t"])
        m["items"] = [{"t": x["t"], "title": x["title"], "src": x["src"], "url": x["url"]} for x in hit[:3]]
        return bool(hit)

    left = extra
    for m in moves:
        if attach(m, news) or m["disc"] or left <= 0:
            continue
        left -= 1  # 1 年ぶんの検索に無かった日は、その日の前後だけを探し直す（回数を絞る）
        day = lambda t: datetime.fromtimestamp(t + JST, timezone.utc).strftime("%Y-%m-%d")
        try:
            attach(m, about_company(news_search(f'"{name}" {code} after:{day(m["from"] - 86400)} before:{day(m["to"] + 86400)}', 30), name, code))
        except Exception:
            pass
    moves.sort(key=lambda m: m["t"])
    days = [r[0] for r in rows]
    for prev, m in zip(moves, moves[1:]):  # 記事が無い日が、記事のある急変の翌営業日なら、その続きとして前日の記事を出す
        if not m["items"] and not m["disc"] and (prev["items"] or prev["disc"]) and days.index(m["t"]) - days.index(prev["t"]) == 1:
            m["items"], m["disc"], m["cont"] = prev["items"], prev["disc"], True
    for m in moves:
        del m["from"], m["to"]
    return moves


# ---------- 今後の予定（日銀の会合、FOMC、主な経済指標） ----------
BOJ_PAGE = "https://www.boj.or.jp/mopo/mpmsche_minu/index.htm"
FOMC_PAGE = "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm"
INDICATORS = "https://fx.minkabu.jp/indicators?date={day}"
MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]


def fetch_calendar(weeks=7):
    """今日から数週間先までの予定を、日付の近い順に返す。取れなかった取得元は飛ばす。"""
    today = datetime.fromtimestamp(time.time() + JST, timezone.utc).date()
    out = []
    try:  # 日銀: 年ごとの表の最初の列「1月21日（木）・22日（金）」の 2 日目が結果の出る日
        text = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", get(BOJ_PAGE).decode("utf-8", "replace")))
        parts = re.split(r"表 (20\d\d)年 金融政策決定会合", text)
        for year, body in zip(parts[1::2], parts[2::2]):
            for m1, d1, m2, d2 in re.findall(r"(\d+)月\s*(\d+)日（.）・(?:(\d+)月)?\s*(\d+)日（.）", body):
                out.append({"d": f"{year}-{int(m2 or m1):02d}-{int(d2):02d}", "time": "昼ごろ", "title": "日銀 金融政策決定会合の結果発表", "tag": "金融政策"})
    except Exception as e:
        print(f"日銀の日程が取れない（{type(e).__name__}）", file=sys.stderr)
    try:  # FOMC: 2 日目（米国時間）の翌日未明が日本時間の結果発表
        page = get(FOMC_PAGE).decode("utf-8", "replace")
        for part in re.split(r"(?=(?:20\d\d) FOMC Meetings)", page)[1:]:
            year = int(part[:4])
            for mon, days in re.findall(r'fomc-meeting__month[^>]*><strong>([^<]+)</strong>.*?fomc-meeting__date[^>]*>([^<]+)<', part, re.S):
                mon = mon.split("/")[-1].strip()[:3]
                idx = next((i for i, name in enumerate(MONTHS) if name.startswith(mon)), None)
                last = re.findall(r"\d+", days)
                if idx is None or not last:
                    continue
                day = datetime(year, idx + 1, int(last[-1]), tzinfo=timezone.utc).date() + timedelta(days=1)
                out.append({"d": day.isoformat(), "time": "未明", "title": "米 FOMC の結果発表", "tag": "金融政策"})
    except Exception as e:
        print(f"FOMC の日程が取れない（{type(e).__name__}）", file=sys.stderr)
    seen = set()
    for w in range(weeks):  # 経済指標: 日本は重要度 4 以上、米国は 5（最高）だけ
        try:
            page = get(INDICATORS.format(day=(today + timedelta(days=7 * w)).isoformat())).decode("utf-8", "replace")
        except Exception as e:
            print(f"経済指標の予定が取れない（{type(e).__name__}）", file=sys.stderr)
            continue
        for y, mo, dd, body in re.findall(r'<caption[^>]*>(\d{4})年(\d+)月(\d+)日.*?</caption>(.*?)</table>', page, re.S):
            for imp, country, row in re.findall(r'<tr[^>]*data_importance="(\d)"[^>]*data_country="(\w+)"[^>]*>(.*?)</tr>', body, re.S):
                tm = re.search(r"<span>([^<]*)</span>", row)
                name = re.search(r"<p[^>]*>([^<\[]+)", row)
                if not name:
                    continue
                title = re.sub(r"\s+", " ", name.group(1)).strip()
                key_one = re.search(r"消費者物価指数|ＧＤＰ|GDP|短観|PCE" if country == "JP" else r"消費者物価指数（CPI）|PCE価格指数|雇用統計", title)
                if country not in ("JP", "US") or not (key_one or int(imp) >= (4 if country == "JP" else 5)):
                    continue  # 日本は重要度 4 以上、米国は 5（最高）と、物価・雇用・GDP の指標だけ
                if re.search(r"政策金利|FOMC|日銀金融政策", title):
                    continue  # 上の公式の日程と重なる
                key = (y, mo, dd, re.sub(r"[（(].*?[）)]| \S+$", "", title))  # 同じ指標の前月比・前年比は 1 つに
                if key in seen:
                    continue
                seen.add(key)
                out.append({"d": f"{y}-{int(mo):02d}-{int(dd):02d}", "time": tm.group(1).strip() if tm else "", "title": title, "tag": "日本の指標" if country == "JP" else "米国の指標"})
    lim = (today + timedelta(days=7 * weeks)).isoformat()
    out = [e for e in out if today.isoformat() <= e["d"] <= lim]
    return sorted(out, key=lambda e: (e["d"], {"未明": "00", "昼ごろ": "12"}.get(e["time"], e["time"] if re.match(r"\d", e["time"]) else "99")))


_events = {}


def fetch_events(themes, limit=3):
    """テーマごとの検索語でニュースの見出しを拾う（直近 14 日）。同じ検索語は 1 回だけ取る。"""
    out = []
    for label, query in themes:
        if query not in _events:
            try:
                _events[query] = news_search(query + " when:14d", limit, False)
            except Exception:
                _events[query] = []
        if _events[query]:
            out.append({"label": label, "items": _events[query]})
    return out


def news_search(query, limit, newest_first=True):
    import html
    from email.utils import parsedate_to_datetime
    q = urllib.parse.quote(query)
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
    if newest_first:
        items.sort(key=lambda x: -x["t"])
    return items[:limit]  # 並べ替えないときは、検索の関連度の順のまま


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


JPX_PAGE = "https://www.jpx.co.jp/markets/statistics-equities/misc/01.html"
SPARK = "https://query1.finance.yahoo.com/v8/finance/spark?symbols={syms}&range=5y&interval=1d"
MARKETS = {"プライム（内国株式）": "プライム", "スタンダード（内国株式）": "スタンダード", "グロース（内国株式）": "グロース"}


def get(url, timeout=30):
    for attempt in range(3):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=timeout) as r:
                return r.read()
        except Exception:
            if attempt == 2:
                raise
            time.sleep(2 + attempt * 3)


def listed_stocks():
    """東証の上場銘柄の一覧（取引所が毎月出している表）。[番号, 名前, 市場, 業種] の並び。"""
    import io
    import xml.etree.ElementTree as ET
    import zipfile
    page = get(JPX_PAGE).decode("utf-8", "replace")
    link = re.search(r'href="([^"]+data_j\.xlsx)"', page).group(1)
    z = zipfile.ZipFile(io.BytesIO(get(urllib.parse.urljoin(JPX_PAGE, link))))
    ns = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
    strings = ["".join(t.text or "" for t in si.iter(ns + "t")) for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall(ns + "si")]
    out = []
    for row in ET.fromstring(z.read("xl/worksheets/sheet1.xml")).iter(ns + "row"):
        cells = {}
        for c in row.findall(ns + "c"):
            v = c.find(ns + "v")
            text = "" if v is None else (strings[int(v.text)] if c.get("t") == "s" else v.text)
            cells[re.match(r"[A-Z]+", c.get("r")).group()] = text
        market = MARKETS.get(cells.get("D"))
        if market:
            out.append([str(cells["B"]).split(".")[0], unicodedata.normalize("NFKC", cells.get("C", "")), market, cells.get("F", "")])
    return out


def close_stats(c):
    """終値の並びから、絞り込みに使う数字を出す。ボリンジャーバンドは 20 日、RSI は 14 日。"""
    def sigma(i):  # i 日目の終値が、その日までの 20 日平均から何 σ 離れているか
        w = c[i - 19:i + 1]
        m = sum(w) / 20
        sd = (sum((x - m) ** 2 for x in w) / 20) ** 0.5
        return (c[i] - m) / sd if sd else 0.0

    n = len(c) - 1
    ago = next((k for k in range(5) if sigma(n - k) <= -2), None)
    up = dn = 0.0
    for i in range(1, 15):
        up += max(c[i] - c[i - 1], 0) / 14
        dn += max(c[i - 1] - c[i], 0) / 14
    for i in range(15, len(c)):
        up = (up * 13 + max(c[i] - c[i - 1], 0)) / 14
        dn = (dn * 13 + max(c[i - 1] - c[i], 0)) / 14
    return {"z": round(sigma(n), 2), "ago": ago, "rsi": round(100 - 100 / (1 + up / dn), 1) if dn else 100.0,
            "dev": round((c[n] / (sum(c[-25:]) / 25) - 1) * 100, 1)}


def fetch_market():
    """東証の全銘柄の日足の終値（5 年ぶん）。20 銘柄ずつまとめて取る。[番号, 名前, 市場, 業種, 時刻の並び, 終値の並び] のリスト。"""
    from concurrent.futures import ThreadPoolExecutor
    stocks = listed_stocks()

    def batch(part):
        try:
            res = json.loads(get(SPARK.format(syms=",".join(s[0] + ".T" for s in part)), 60))
        except Exception:
            return []
        out = []
        for code, name, market, sector in part:
            item = res.get(code + ".T") or {}
            closes = list(item.get("close") or [])
            if closes and closes[-1] is None:  # 夜は最新日の終値だけ空で返ることがある
                closes[-1] = item.get("fulldayPrice")
            pairs = [(t, v) for t, v in zip(item.get("timestamp") or [], closes) if v]
            if len(pairs) >= 30:
                out.append([code, name, market, sector, [t for t, _ in pairs], [v for _, v in pairs]])
        return out

    market = []
    with ThreadPoolExecutor(4) as ex:
        for got in ex.map(batch, [stocks[i:i + 20] for i in range(0, len(stocks), 20)]):
            market += got
    if len(market) < len(stocks) * 0.8:
        raise RuntimeError("株価を取れた銘柄が少なすぎる")
    return market


def screen_market(market):
    """全銘柄から、売られすぎの条件に近いものを拾う。"""
    rows = []
    for code, name, mk, sector, ts, c in market:
        st = close_stats(c[-70:])
        if st["z"] <= -1.5 or st["ago"] is not None or st["rsi"] <= 30 or st["dev"] <= -10:
            rows.append([code, name, mk, sector, round(c[-1], 1), round((c[-1] / c[-2] - 1) * 100, 2),
                         st["z"], st["ago"], st["rsi"], st["dev"], ts[-1]])
    newest = max((r[10] for r in rows), default=0)
    rows = [r[:10] for r in rows if newest - r[10] < 4 * 86400]  # 何日も値が付いていない銘柄は除く
    day = datetime.fromtimestamp(newest + JST, timezone.utc).strftime("%Y-%m-%d") if newest else ""
    return {"date": day, "total": len(market), "rows": rows}


POOL = 30  # その後の動きを集計する例の数


def find_similar(datas, market, top=5):
    """ウォッチリストの各銘柄の直近 WIN 日と形が近い区間を全銘柄の過去 5 年から探し、その後 AFTER 日の動きを集計する。"""
    try:
        import numpy as np
        from numpy.lib.stride_tricks import sliding_window_view
    except Exception:
        print("似た値動きの検索は numpy が無いので飛ばす", file=sys.stderr)
        return
    qs = [d for d in datas if len(d["d"]) >= WIN + 5]
    if not qs:
        return
    cur = np.array([np.log([r[4] for r in d["d"][-WIN:]]) for d in qs])
    cur -= cur[:, :1]
    sd = cur.std(axis=1)
    sd[sd == 0] = 1
    qz = ((cur - cur.mean(axis=1, keepdims=True)) / sd[:, None]).T  # WIN × 銘柄数
    span = cur.max(axis=1) - cur.min(axis=1)
    codes = [d["code"] for d in qs]
    cands = [[] for _ in qs]
    base_up = base_n = 0
    base_ret = []
    for m in market:
        lc = np.log(np.array(m[5], dtype=float))
        n = len(lc) - WIN - AFTER + 1  # 後ろに AFTER 日分の続きがある区間だけ
        if n <= 0:
            continue
        w = sliding_window_view(lc, WIN)[:n]
        rel = w - w[:, :1]
        s2 = rel.std(axis=1)
        s2[s2 == 0] = 1
        corr = ((rel - rel.mean(axis=1, keepdims=True)) / s2[:, None]) @ qz / WIN  # 区間 × 銘柄数
        span2 = rel.max(axis=1) - rel.min(axis=1)
        after = lc[WIN - 1 + AFTER: WIN - 1 + AFTER + n] - lc[WIN - 1: WIN - 1 + n]
        base_up += int((after > 0).sum())
        base_n += n
        base_ret.append(after[::5])
        for k in range(len(qs)):
            ok = (span2 > span[k] * 0.5) & (span2 < span[k] * 2.0)  # 値幅がかけ離れた区間は除く
            if m[0] == codes[k]:
                ok[max(0, n - WIN):] = False  # 自分自身の、今の区間と重なる部分は除く
            if not ok.any():
                continue
            i = int(np.argmax(np.where(ok, corr[:, k], -9)))  # 1 銘柄につき、いちばん近い 1 区間
            cands[k].append((float(corr[i, k]), m, i))
    base = {"up": round(base_up / base_n * 100, 1), "med": round(float(np.median(np.concatenate(base_ret))) * 100, 2)} if base_n else None
    pct = lambda v: round((float(np.exp(v)) - 1) * 100, 2)
    for k, d in enumerate(qs):
        best = sorted(cands[k], key=lambda x: -x[0])[:POOL]
        if len(best) < 5:
            continue
        paths = []  # 区間の最終日を 0 とした、その後の動き（対数）
        for c, m, i in best:
            lc = np.log(np.array(m[5][i + WIN - 1: i + WIN + AFTER], dtype=float))
            paths.append(lc[1:] - lc[0])
        paths = np.array(paths)
        p10, q1, med, q3, p90 = np.percentile(paths, [10, 25, 50, 75, 90], axis=0)
        days = [5, 10, AFTER]
        sim = []
        for c, m, i in best[:top]:
            seg = m[5][i: i + WIN + AFTER]
            day = lambda t: (t + JST) - (t + JST) % 86400
            sim.append({"code": m[0], "name": m[1], "from": day(m[4][i]), "to": day(m[4][i + WIN - 1]), "corr": round(c, 3),
                        "path": [round((v / seg[0] - 1) * 100, 2) for v in seg]})
        b0 = d["d"][-WIN][4]
        d["sim"] = {"win": WIN, "after": AFTER, "cur": [round((r[4] / b0 - 1) * 100, 2) for r in d["d"][-WIN:]], "list": sim,
                    "n": len(best), "corr": [round(best[-1][0], 2), round(best[0][0], 2)], "pool": len(market), "base": base,
                    "fan": {"lo": [pct(v) for v in q1], "med": [pct(v) for v in med], "hi": [pct(v) for v in q3],
                            "lo2": [pct(v) for v in p10], "hi2": [pct(v) for v in p90]},
                    "stat": [{"day": n, "up": int((paths[:, n - 1] > 0).sum()), "med": pct(np.median(paths[:, n - 1])),
                              "lo": pct(q1[n - 1]), "hi": pct(q3[n - 1]), "lo2": pct(p10[n - 1]), "hi2": pct(p90[n - 1]), "min": pct(paths[:, n - 1].min()), "max": pct(paths[:, n - 1].max())} for n in days]}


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
                    year = about_company(news_search(f'"{s["name"]}" {s["code"]} when:1y', 100), s["name"], s["code"])
                    data["news"] = year[:10]
                    disc = []
                    try:
                        disc = fetch_disclosures(s["code"])
                        data["tdnet"] = disc[:15]
                    except Exception as e:
                        print(f"  適時開示が取れない（{type(e).__name__}）", file=sys.stderr)
                    data["moves"] = find_moves(data["d"], s["name"], s["code"], year, disc)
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

    market = None
    try:
        t0 = time.time()
        market = fetch_market()
        find_similar(datas, market)
        print("market", len(market), f"{time.time() - t0:.0f}s")
    except Exception as e:
        print("全銘柄の株価を取れない（" + type(e).__name__ + "）", file=sys.stderr)

    index = []
    for data in datas:
        d = data["d"]
        fname = secrets.token_hex(8) if enc else data["code"]
        save(fname, data)
        last, prev = d[-1], d[-2]
        index.append({"code": data["code"], "name": data["name"], "f": fname, "t": last[0], "last": last[4],
                      "prev": prev[4], "hi": last[2], "lo": last[3]})
    screen_file = None
    try:
        scr = screen_market(market)
        screen_file = secrets.token_hex(8) if enc else "screen"
        save(screen_file, scr)
        print("screen", scr["total"], "hits", len(scr["rows"]))
    except Exception as e:
        print("全銘柄の絞り込みを飛ばす（" + type(e).__name__ + "）", file=sys.stderr)
    save("index", {"updated": stamp, "epoch": int(now.timestamp()), "symbols": index, "screen": screen_file,
                   "cal": fetch_calendar()})
    meta = {"enc": enc, "updated": stamp, "epoch": int(now.timestamp())}
    if enc:
        meta.update(salt=base64.b64encode(salt).decode(), iter=ITER)
    (OUT / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    print("updated", stamp, "ok", len(index), "failed", failed, "encrypted" if enc else "plain")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
