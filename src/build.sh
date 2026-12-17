#!/bin/bash
# Rebuild public/app-<hash>.js and public/en-<hash>.js from src/*.src.js, update index.html, sw.js and version.json.
# Usage: VER=<cache number> src/build.sh   (needs Node; esbuild is fetched by npx)
set -e
cd "$(dirname "$0")/.."; S=src; R=public; T=$(mktemp -d)
npx -y esbuild@0.24.2 $S/app.src.js --minify-whitespace --log-level=error > $T/app.js
npx -y esbuild@0.24.2 $S/en.src.js --minify-whitespace --log-level=error > $T/en.js
AH=$(sha256sum $T/app.js | cut -c1-10); EH=$(sha256sum $T/en.js | cut -c1-10)
OLDA=$(ls $R | grep -o '^app-[0-9a-f]*\.js$'); OLDE=$(ls $R | grep -o '^en-[0-9a-f]*\.js$')
sed "s/__APPBUILD__/$AH/" $T/app.js > $R/app-$AH.js; cp $T/en.js $R/en-$EH.js
[ "$OLDA" != "app-$AH.js" ] && rm -f $R/$OLDA; [ "$OLDE" != "en-$EH.js" ] && rm -f $R/$OLDE
sed -i "s/$OLDA/app-$AH.js/g; s/$OLDE/en-$EH.js/g" $R/index.html $R/sw.js
[ -n "$VER" ] && sed -i "s/quran-journal-v[0-9]*/quran-journal-v$VER/" $R/sw.js
echo "{\"v\":\"$AH\",\"t\":\"$(date -u +%Y-%m-%dT%H:%M:%S.000Z)\"}" > $R/version.json
echo "app-$AH.js en-$EH.js"
# Keep the CSP hashes of index.html's inline scripts in step with their content.
python3 - "$R" <<'PY'
import re, hashlib, base64, sys
R = sys.argv[1]
html = open(f"{R}/index.html").read()
hs = ["'sha256-" + base64.b64encode(hashlib.sha256(b.encode()).digest()).decode() + "'" for b in re.findall(r'<script(?![^>]*\bsrc=)[^>]*>(.*?)</script>', html, re.S)]
h = open(f"{R}/_headers").read()
h = re.sub(r"(script-src 'self')((?: 'sha256-[^']+')+)", lambda m: m.group(1) + " " + " ".join(hs), h, count=1)
open(f"{R}/_headers", "w").write(h)
PY
