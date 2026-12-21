"""手元の analysis.json（Claude の考察）を、GitHub の非公開の設定 ANALYSIS_B64 に登録する。

使い方:  python push_analysis.py
公開の場所には置かれず、次の更新のときに暗号化されてページに載る。
"""
import base64
import gzip
import shutil
import subprocess
import sys
from pathlib import Path

REPO = "lurr2n-maker/stock-chart"
GH = shutil.which("gh") or r"C:\Program Files\GitHub CLI\gh.exe"
raw = (Path(__file__).resolve().parent / "analysis.json").read_bytes()
packed = base64.b64encode(gzip.compress(raw, 9))
if len(packed) > 45000:
    sys.exit("考察が長すぎて登録できません（上限およそ 45,000 文字）。")
sys.exit(subprocess.run([GH, "secret", "set", "ANALYSIS_B64", "-R", REPO], input=packed).returncode)
