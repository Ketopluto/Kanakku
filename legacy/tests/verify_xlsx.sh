#!/bin/sh
# Cross-checks the XLSX import/export against openpyxl in both directions (needs python3 with openpyxl; jsc on macOS, Node elsewhere).
cd "$(dirname "$0")/.." || exit 1
python3 -I tests/verify_xlsx.py "$@" || exit 1
python3 -I tests/verify_tables_xlsx.py || exit 1
exec python3 -I tests/verify_review_xlsx.py
