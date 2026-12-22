#!/bin/bash
# 전자결재 켜기 (맥: Finder에서 더블클릭)
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js가 없습니다. https://nodejs.org 에서 LTS 버전을 설치한 뒤 다시 켜세요."
  exit 1
fi
exec node server.js
