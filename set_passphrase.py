"""合言葉を決めて、銘柄の一覧を暗号化し、GitHub に合言葉を登録する。

使い方:  python set_passphrase.py
合言葉は画面に表示されず、どこのファイルにも書かれない。
  1. 手元の symbols.json を合言葉で暗号化して symbols.enc を作る
     （すでに symbols.enc があれば、今の合言葉で開いてから新しい合言葉で作り直す）
  2. GitHub のリポジトリに PASSPHRASE という名前で登録する（自動更新が使う）
"""
import getpass
import json
import os
import shutil
import subprocess
import sys

import update_data as u

REPO = "lurr2n-maker/stock-chart"
GH = shutil.which("gh") or r"C:\Program Files\GitHub CLI\gh.exe"


def main():
    if u.SYM_PLAIN.exists():
        symbols = json.loads(u.SYM_PLAIN.read_text(encoding="utf-8"))
    elif u.SYM_ENC.exists():
        old = getpass.getpass("今の合言葉: ")
        try:
            symbols = u.read_symbols_enc(old)[0]
        except Exception:
            print("今の合言葉が違います。")
            return 1
    else:
        print("symbols.json も symbols.enc もありません。")
        return 1

    p1 = getpass.getpass("新しい合言葉（4 文字以上。長いほど安全。入力は表示されません）: ")
    if len(p1) < 4:
        print("4 文字以上にしてください。")
        return 1
    if len(p1) < 12:
        print("（短い合言葉は総当たりで破られやすくなります。守るのは銘柄の一覧だけ、という前提で進めます）")
    if getpass.getpass("もう一度: ") != p1:
        print("2 回の入力が一致しません。")
        return 1

    salt = os.urandom(16)
    u.write_symbols_enc(symbols, salt, u.derive_key(p1, salt))
    print(f"symbols.enc を作りました（{len(symbols)} 銘柄）。")

    r = subprocess.run([GH, "secret", "set", "PASSPHRASE", "-R", REPO], input=p1.encode("utf-8"))
    if r.returncode != 0:
        print("GitHub への登録に失敗しました。gh にログインしているか確かめてください。")
        return 1
    print("GitHub に合言葉を登録しました。Claude に「合言葉を設定した」と伝えてください。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
