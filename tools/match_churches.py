"""Turn parish assignments into church locations for the map.

Reads private/assignments.tsv (one line per assignment, written by hand from the source list), finds each
church in OpenStreetMap inside its municipality, and falls back to the locality or the municipal seat when
OSM has no match. Writes:
  data/churches.json          churches only: name, place, coordinates, how precise the location is
  private/matches.csv         row-by-row matches, for checking (PRIVATE: contains the source rows)
  private/match_report.md     summary counts (PRIVATE)

Usage: python match_churches.py <project folder> <info_feed.xlsx>
Needs private/cache/divipola.json and private/cache/osm_pow.json (see README); looks up localities on
Nominatim once and caches them in private/cache/places.json. Church names only are sent, never people.
"""
import csv
import json
import math
import re
import sys
import time
import unicodedata
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from pathlib import Path

ROLE = {"P": "Parish priest", "V": "Vicar", "A": "Administrator", "D": "Attached", "C": "Chapel", "S": "Served"}
STOP = {
    "parroquia", "pquia", "iglesia", "templo", "capilla", "santuario", "basilica", "parroquial", "de", "del",
    "la", "las", "los", "el", "y", "en", "nuestra", "senora", "ntra", "sra", "san", "santa", "santo",
    "santisima", "santisimo", "sagrada", "sagrado", "apostol", "evangelista", "martir", "diacono",
}
# A parish sits in a town or village, so those hits count first, then smaller places, then vereda boundaries.
TIERS = [{"city", "town", "village"}, {"hamlet", "suburb", "neighbourhood", "quarter"},
         {"locality", "isolated_dwelling", "residential"}]
NOT_CATHOLIC = {
    "pentecostal", "evangelical", "jehovahs_witness", "adventist", "seventh_day_adventist", "baptist",
    "mormon", "methodist", "presbyterian", "lutheran", "anglican", "protestant", "mennonite", "orthodox",
    "nondenominational", "church_of_god", "assemblies_of_god", "foursquare", "quaker", "reformed",
}
ALIASES = {"bogota": "bogota d c", "cucuta": "san jose de cucuta", "since": "san luis de since"}
UA = "colombia-municipal-map/0.1 (pro bono mapping project)"


def plain(text):
    text = unicodedata.normalize("NFD", text or "")
    text = "".join(c for c in text if unicodedata.category(c) != "Mn").lower()
    return re.sub(r"[^a-z0-9]+", " ", text).strip()


def key_tokens(name):
    return frozenset(t for t in plain(name).split() if t not in STOP)


def rings(geometry):
    polys = geometry["coordinates"]
    if geometry["type"] == "Polygon":
        polys = [polys]
    return [ring for poly in polys for ring in poly]


def inside(x, y, all_rings):
    hit = False
    for ring in all_rings:
        x1, y1 = ring[-1]
        for x2, y2 in ring:
            if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1) + x1:
                hit = not hit
            x1, y1 = x2, y2
    return hit


def km(a, b):
    dx = (a[0] - b[0]) * 111.32 * math.cos(math.radians((a[1] + b[1]) / 2))
    dy = (a[1] - b[1]) * 110.57
    return math.hypot(dx, dy)


class Municipalities:
    def __init__(self, project, divipola):
        geo = json.loads((project / "data/municipios.geojson").read_text(encoding="utf-8"))
        self.shapes = []
        self.names = {}
        for f in geo["features"]:
            p = f["properties"]
            r = rings(f["geometry"])
            xs = [pt[0] for ring in r for pt in ring]
            ys = [pt[1] for ring in r for pt in ring]
            self.shapes.append((p["code"], r, (min(xs), min(ys), max(xs), max(ys))))
            self.names[p["code"]] = (p["name"], p["dept"], p["dept_code"])
        for s in json.loads((project / "data/seats_only.json").read_text(encoding="utf-8")):
            self.names[s["code"]] = (s["name"], s["dept"], s["dept_code"])
        self.by_name = {}
        self.seat = {}
        self.dept_name = {}
        for row in divipola:
            code = row["cod_mpio"]
            self.by_name[(row["cod_dpto"], plain(row["nom_mpio"]))] = code
            self.seat[code] = (float(row["longitud"].replace(",", ".")), float(row["latitud"].replace(",", ".")))
            self.dept_name[row["cod_dpto"]] = self.names.get(code, ("", row["dpto"], ""))[1]

    def find(self, name, dept):
        key = plain(name)
        return self.by_name.get((dept, ALIASES.get(key, key)))

    def at(self, lon, lat):
        for code, r, (w, s, e, n) in self.shapes:
            if w <= lon <= e and s <= lat <= n and inside(lon, lat, r):
                return code
        return None


class Places:
    """Locality look-ups on Nominatim, cached so each name is asked once (1 request per second)."""

    def __init__(self, path):
        self.path = path
        self.cache = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}

    def lookup(self, query):
        if query not in self.cache:
            url = "https://nominatim.openstreetmap.org/search?" + urllib.parse.urlencode(
                {"q": query, "format": "jsonv2", "countrycodes": "co", "limit": 5})
            request = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(request, timeout=30) as response:
                self.cache[query] = [
                    {"lon": float(r["lon"]), "lat": float(r["lat"]), "type": r.get("type"), "name": r.get("display_name")}
                    for r in json.load(response)]
            self.path.write_text(json.dumps(self.cache, ensure_ascii=False, indent=1), encoding="utf-8")
            time.sleep(1.1)
        return self.cache[query]


def load_churches(osm_path, munis):
    data = json.loads(osm_path.read_text(encoding="utf-8"))
    out = []
    for e in data["elements"]:
        tags = e.get("tags", {})
        if tags.get("religion") not in (None, "christian", "catolica"):
            continue
        if tags.get("denomination") in NOT_CATHOLIC:
            continue
        lon, lat = (e["lon"], e["lat"]) if "lon" in e else (e["center"]["lon"], e["center"]["lat"])
        name = tags.get("name", "")
        out.append({"osm": f"{e['type']}/{e['id']}", "name": name, "keys": key_tokens(name),
                    "lon": lon, "lat": lat, "code": munis.at(lon, lat), "plain": plain(name)})
    return out


def name_match(wanted, church):
    """2 = same key words, 1 = one set inside the other, 0 = no match."""
    if not wanted or not church["keys"]:
        return 0
    if wanted == church["keys"]:
        return 2
    if wanted <= church["keys"] or church["keys"] <= wanted:
        return 1
    return 0


def find_locality(locality, code, depts, munis, places):
    """Point and municipality of a named locality. With a municipality, the hit must lie inside it.
    Without one, the hit must lie in one of the departments and point to a single municipality;
    villages and towns count before vereda boundaries."""
    parts = [locality] + [p for p in re.split(r"\s+-\s+", locality) if p != locality]
    for part in parts:
        if code:
            queries = [f"{part}, {munis.names[code][0]}, {munis.names[code][1]}, Colombia"]
        else:
            queries = [f"{part}, {munis.dept_name.get(d, '')}, Colombia" for d in depts] + [f"{part}, Colombia"]
        hits = []
        for q in queries:
            for h in places.lookup(q):
                c = munis.at(h["lon"], h["lat"])
                if c and (c == code if code else c[:2] in depts):
                    tier = next((i for i, t in enumerate(TIERS) if h["type"] in t), len(TIERS))
                    hits.append((tier, c, (h["lon"], h["lat"])))
        for wanted in range(len(TIERS) + 1):
            found = [(c, pt) for tier, c, pt in hits if tier == wanted]
            if code and found:
                return found[0][1], code
            if not code and len({c for c, _ in found}) == 1:
                return found[0][1], found[0][0]
    return None, code


def main(project, xlsx):
    project = Path(project)
    private = project / "private"
    divipola = json.loads((private / "cache/divipola.json").read_text(encoding="utf-8"))
    munis = Municipalities(project, divipola)
    places = Places(private / "cache/places.json")
    osm = load_churches(private / "cache/osm_pow.json", munis)
    osm_by_code = defaultdict(list)
    for c in osm:
        osm_by_code[c["code"]].append(c)

    people = {}
    try:
        import openpyxl
        sheet = openpyxl.load_workbook(xlsx, read_only=True, data_only=True).worksheets[0]
        for i, r in enumerate(sheet.iter_rows(values_only=True), start=1):
            people[i] = r
    except Exception as error:  # the report still works without names
        print("could not read names:", error)

    lines = [l for l in (private / "assignments.tsv").read_text(encoding="utf-8").splitlines()
             if l and not l.startswith("#")]
    header = lines[0].split("\t")
    assignments = [dict(zip(header, (l.split("\t") + [""] * 7)[:7])) for l in lines[1:]]

    churches = {}
    results = []
    for a in assignments:
        name, locality, given = a["church"].strip(), a["locality"].strip(), a["municipality"].strip()
        depts = a["dept"].strip().split("/")
        dept = depts[0]
        wanted = key_tokens(name)
        note = []
        code = munis.find(given, dept) if given and given != "?" else None
        point = None   # where the locality is, if known

        if given and given != "?" and not code:
            note.append(f"municipality '{given}' not found")
        if locality and (code or given == "?"):
            point, code = find_locality(locality, code, depts, munis, places)
            if given == "?":
                note.append(f"municipality looked up from '{locality}'" if code else f"locality '{locality}' not found")
            elif not point and plain(locality) != plain(given):
                note.append(f"locality '{locality}' not confirmed in {given}")

        match, precision = None, None
        if code and wanted:
            pool = osm_by_code.get(code, [])
            if point:   # a locality inside the municipality: only churches nearby count
                pool = [c for c in pool if km((c["lon"], c["lat"]), point) <= 4]
            scored = [(name_match(wanted, c), c) for c in pool]
            best = max((s for s, _ in scored), default=0)
            top = [c for s, c in scored if s == best and s > 0]
            if "catedral" in wanted:
                top = [c for c in top if "catedral" in c["plain"]] or top
            if len(top) == 1:
                match, precision = top[0], "osm" if best == 2 else "osm-partial"
            elif len(top) > 1:
                note.append(f"{len(top)} OSM churches fit the name")
        elif not code and wanted and not given:
            # No place at all. OSM may show a candidate, but OSM misses many parishes, so a name that is
            # unique on the map is not proof: list candidates for a person to check, place nothing.
            pool = [c for c in osm if c["code"] and c["code"][:2] == dept and name_match(wanted, c) == 2]
            if len(pool) == 1:
                note.append(f"no municipality given; possible: {pool[0]['name']} in {munis.names[pool[0]['code']][0]}")
            else:
                note.append(f"no municipality given; {len(pool)} churches of that name in the department")

        if match:
            lon, lat, cid = match["lon"], match["lat"], match["osm"]
        elif code:
            lon, lat = point or munis.seat.get(code) or (None, None)
            precision = "locality" if point else "town"
            # an unconfirmed barrio name should not split one church into two
            cid = f"{code}|{plain(locality) if point else ''}|{'-'.join(sorted(wanted)) or plain(name)}"
        else:
            results.append({**a, "placed": "no", "note": "; ".join(note)})
            continue

        church = churches.setdefault(cid, {
            "id": f"c{len(churches) + 1}",
            "name": name or "Parish church (name not given)",
            "osm_name": match["name"] if match else "",
            "locality": locality,
            "code": code,
            "lon": round(lon, 5),
            "lat": round(lat, 5),
            "precision": precision,
            "osm": match["osm"] if match else "",
            "muni_looked_up": given == "?",
        })
        if locality and not church["locality"]:
            church["locality"] = locality
        results.append({**a, "placed": "yes", "church_id": church["id"], "precision": precision,
                        "osm_name": church["osm_name"], "code": code, "muni": munis.names[code][0],
                        "note": "; ".join(note)})

    public = sorted(churches.values(), key=lambda c: (c["code"], c["name"]))
    (project / "data/churches.json").write_text(json.dumps(public, ensure_ascii=False, indent=1), encoding="utf-8")

    with open(private / "matches.csv", "w", encoding="utf-8-sig", newline="") as f:
        cols = ["row", "person", "status", "diocese", "date", "role", "church", "locality", "municipality",
                "dept", "placed", "precision", "church_id", "osm_name", "code", "muni", "note"]
        w = csv.DictWriter(f, fieldnames=cols, extrasaction="ignore")
        w.writeheader()
        for r in results:
            src = people.get(int(r["row"]), (None,) * 4)
            w.writerow({**r, "person": src[0], "status": src[1], "diocese": src[2], "role": ROLE.get(r["role"], r["role"])})

    placed = [r for r in results if r["placed"] == "yes"]
    rows_with = {int(r["row"]) for r in placed}
    rows_any = {int(r["row"]) for r in results}
    all_rows = set(range(2, max(people) + 1)) if people else rows_any
    report = [
        "# Church matching report (private)", "",
        f"- People in the list: {len(all_rows)}",
        f"- People with at least one placed church: {len(rows_with)}",
        f"- People with parishes named but none placed: {len(rows_any - rows_with)}",
        f"- People whose entry names no usable parish: {len(all_rows - rows_any)}",
        f"- Assignments read: {len(results)}; placed: {len(placed)}; not placed: {len(results) - len(placed)}",
        f"- Distinct churches on the map: {len(public)}",
        "", "Churches by how precisely they are placed:", "",
    ]
    labels = {"osm": "found in OpenStreetMap, same name", "osm-partial": "found in OpenStreetMap, similar name",
              "locality": "at the named locality (church not found)",
              "town": "at the municipal seat (church not found)"}
    for p, n in Counter(c["precision"] for c in public).most_common():
        report.append(f"- {labels[p]}: {n}")
    report += ["", "Assignments not placed, by reason:", ""]
    for reason, n in Counter(re.sub(r"possible: .*", "one possible church in OSM", re.sub(r"\d+ churches", "N churches", r["note"]))
                             for r in results if r["placed"] == "no").most_common():
        report.append(f"- {reason}: {n}")
    checks = sorted({r["note"] for r in placed if r["note"]})
    if checks:
        report += ["", "Placed, but worth a look:", ""] + [f"- {c}" for c in checks]
    (private / "match_report.md").write_text("\n".join(report) + "\n", encoding="utf-8")
    print("\n".join(report))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
