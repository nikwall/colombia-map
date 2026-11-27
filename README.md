# Colombia municipal map

An interactive map of Colombia's 1,122 municipalities and non-municipalized areas. Click a municipality or
search by name to open its institution boxes. The first box is the local administration, with opening hours
and a five-point history.

## Run it

Double-click `Start map.bat`, or from this folder:

```bash
python -m http.server 8795
```

Then open http://localhost:8795. Opening `index.html` directly does not work, because browsers block data
files on `file://` pages.

## Change things

| To change | Edit |
|---|---|
| Institutions, hours, histories, sources | `data/content.json` |
| Colours and fonts | the `:root` block at the top of `style.css` |
| Interface wording | `TEXT` at the top of `app.js` |

`data/content.json` is keyed by DANE (DIVIPOLA) code. Each municipality has a list of institutions, and each
institution becomes one collapsible box, so adding a second institution needs no code change:

```json
"05001": {
  "institutions": [
    {
      "name": "Alcaldía de Medellín",
      "hours": { "place": "Address", "lines": ["Monday to Friday: 8:00 a.m. to 5:00 p.m."] },
      "history": ["First point", "Second point"],
      "sources": [{ "label": "Source name", "url": "https://..." }],
      "checked": "5 Nov 2026"
    }
  ]
}
```

A municipality with no entry shows a "Not added yet" box.

## Data

- Boundaries: DANE Marco Geoestadístico Nacional, 2020 vintage, through
  [geoBoundaries](https://www.geoboundaries.org/) (CC BY 4.0), simplified to 6% of the original points.
- Names, codes and departments: [DIVIPOLA](https://www.datos.gov.co/resource/gdxc-w37w.json) on datos.gov.co.
  Each code is attached to a polygon by locating the municipal seat inside it.
- `tools/build_data.sh` rebuilds the map files from those two downloads.

Two differences between the 2020 boundaries and the current code list:

- **Mapiripana** no longer has its own code. Its polygon is merged into Barrancominas, which absorbed it under
  Guainía ordinance 248 of 2019.
- **Nuevo Belén de Bajirá** (27493) has no polygon in the boundary layer, so it appears as a dot at its seat.
  The land around that dot still belongs to the neighbouring polygons.

The map library is [MapLibre GL JS](https://maplibre.org/) 4.7.1 (BSD-3-Clause), stored in `vendor/`.

## Churches

`data/churches.json` holds churches only: name, locality, municipality, coordinates and how precisely each is
placed. It is built from a source list of people that never leaves this computer:

- `info_feed.xlsx` and everything in `private/` are git-ignored. `private/assignments.tsv` is the hand-read
  list of parish assignments, `private/matches.csv` links each source row to its church, and
  `private/match_report.md` summarizes the result.
- `tools/match_churches.py` places each church. It uses the OpenStreetMap church with the same name inside the
  stated municipality. When there is none, it uses the named locality (via Nominatim) or the municipal seat,
  and says so in the church's box. An assignment with no town given is left off the map, even when OSM has a
  church of that name elsewhere in the department.
- Only church and place names go to OpenStreetMap services, never people's names.
- Church locations from OpenStreetMap are © OpenStreetMap contributors (ODbL). If `churches.json` is
  published, it must be offered under the ODbL too.

```bash
python tools/match_churches.py . info_feed.xlsx
```
