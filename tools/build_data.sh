#!/usr/bin/env bash
# Rebuilds data/municipios.geojson, data/departamentos.geojson and data/seats_only.json.
#
# Inputs, downloaded by hand into any folder:
#   col_ADM2.geojson  gjDownloadURL of https://www.geoboundaries.org/api/current/gbOpen/COL/ADM2/
#   divipola.json     https://www.datos.gov.co/resource/gdxc-w37w.json?$limit=5000
#
# Usage: build_data.sh <col_ADM2.geojson> <divipola.json> <work folder>
# Needs Python 3 and mapshaper (npm i mapshaper; set MAPSHAPER to its bin/mapshaper if not on PATH).
set -euo pipefail

geo="$1"; divipola="$2"; work="$3"
here="$(cd "$(dirname "$0")" && pwd)"
data="$here/../data"
ms=(node --max-old-space-size=7000 "${MAPSHAPER:-mapshaper}")
detail="6%"   # share of the original points kept; 3% halves the download but coarsens close-ups
mkdir -p "$work" "$data"

python -I -X utf8 "$here/join_divipola.py" "$geo" "$divipola" "$work/lookup.csv"
cp "$work/lookup_seats.json" "$data/seats_only.json"

"${ms[@]}" -i "$geo" name=municipios \
  -join "$work/lookup.csv" keys=shapeID,shapeID string-fields=code,dept_code \
  -dissolve code copy-fields=name,dept_code,dept,kind \
  -simplify percentage="$detail" keep-shapes \
  -each 'lx=+this.innerX.toFixed(4), ly=+this.innerY.toFixed(4)' \
  -o "$data/municipios.geojson" format=geojson precision=0.0001 \
  -dissolve dept_code copy-fields=dept + name=departamentos \
  -each 'lx=+this.innerX.toFixed(4), ly=+this.innerY.toFixed(4)' \
  -o "$data/departamentos.geojson" format=geojson precision=0.0001
