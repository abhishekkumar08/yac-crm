#!/usr/bin/env bash
# Builds yac-crm into ./_deploy for .github/workflows/deploy.yml (same command works locally).
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf _deploy && mkdir _deploy
[ -d ../kasumi ] || git clone -q --depth 1 https://github.com/abhishekkumar08/kasumi.git ../kasumi
(cd ../kasumi && pnpm install --frozen-lockfile)
npm ci --no-audit --no-fund
npm run build
cp -R server shared dist package.json _deploy/
node -e 'const f="_deploy/package.json",fs=require("fs"),p=JSON.parse(fs.readFileSync(f));const keep=process.argv.slice(1);p.dependencies=Object.fromEntries(Object.entries(p.dependencies||{}).filter(([k])=>keep.includes(k)));delete p.devDependencies;delete p.scripts;fs.writeFileSync(f,JSON.stringify(p,null,2)+"\n")' express nodemailer
