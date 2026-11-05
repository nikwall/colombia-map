"""Link each municipal polygon to its official DANE code.

The geoBoundaries layer has polygons and names but no DIVIPOLA code or department. The DIVIPOLA list
has codes, departments and the coordinates of each municipal seat. So each seat is placed in the
polygon that contains it, and the two names are compared as a check.

Usage: python join_divipola.py <geoBoundaries ADM2 geojson> <divipola json> <output csv>
"""
import csv
import json
import re
import sys
import unicodedata

LOWER = {"de", "del", "la", "las", "los", "el", "y", "e", "en", "a"}
KEEP = {"D.C.": "D.C.", "ANM": "ANM"}
TYPES = {"Municipio": "Municipality", "Isla": "Island"}  # anything else is a non-municipalized area

# The boundary layer dates from 2020 and the code list is newer. Two differences follow from that:
# Mapiripana was absorbed by Barrancominas (Guainia ordinance 248 of 2019), so its polygon joins that code.
ABSORBED = {"Mapiripana": "94343"}


def plain(text):
    """Upper case, no accents, no punctuation: for comparing names only."""
    text = unicodedata.normalize("NFD", text)
    text = "".join(c for c in text if unicodedata.category(c) != "Mn").upper()
    return re.sub(r"[^A-Z0-9]+", " ", text).strip()


def title_es(name):
    """MEDELLÍN -> Medellín, VALLE DEL CAUCA -> Valle del Cauca, keeping D.C. and hyphens."""
    out = []
    for i, word in enumerate(name.split()):
        bare = word.strip(",()")
        if bare in KEEP:
            out.append(word)
        elif i and bare.lower() in LOWER:
            out.append(word.lower())
        else:
            out.append(word.capitalize())
    return " ".join(out)


def rings(geometry):
    polys = geometry["coordinates"]
    if geometry["type"] == "Polygon":
        polys = [polys]
    return [ring for poly in polys for ring in poly]


def inside(x, y, all_rings):
    """Even-odd ray test across every ring, so holes count correctly."""
    hit = False
    for ring in all_rings:
        x1, y1 = ring[-1][0], ring[-1][1]
        for point in ring:
            x2, y2 = point[0], point[1]
            if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1) + x1:
                hit = not hit
            x1, y1 = x2, y2
    return hit


def main(geo_path, divipola_path, out_path):
    with open(geo_path, encoding="utf-8") as f:
        features = json.load(f)["features"]
    with open(divipola_path, encoding="utf-8") as f:
        rows = json.load(f)

    shapes = []
    for feature in features:
        all_rings = rings(feature["geometry"])
        xs = [p[0] for ring in all_rings for p in ring]
        ys = [p[1] for ring in all_rings for p in ring]
        shapes.append({
            "id": feature["properties"]["shapeID"],
            "name": feature["properties"]["shapeName"],
            "rings": all_rings,
            "box": (min(xs), min(ys), max(xs), max(ys)),
        })

    by_shape, no_polygon = {}, []
    for row in rows:
        x = float(row["longitud"].replace(",", "."))
        y = float(row["latitud"].replace(",", "."))
        found = [s for s in shapes
                 if s["box"][0] <= x <= s["box"][2] and s["box"][1] <= y <= s["box"][3]
                 and inside(x, y, s["rings"])]
        if len(found) == 1:
            by_shape.setdefault(found[0]["id"], []).append(row)
        else:
            no_polygon.append(row)

    # A seat that fell in no polygon, or in a neighbour's, is settled by its name inside the department.
    clashes = {k: v for k, v in by_shape.items() if len(v) > 1}
    for shape_id, claimed in clashes.items():
        shape = next(s for s in shapes if s["id"] == shape_id)
        keep = [r for r in claimed if plain(r["nom_mpio"]) == plain(shape["name"])] or claimed[:1]
        by_shape[shape_id] = keep[:1]
        no_polygon += [r for r in claimed if r is not keep[0]]

    free = [s for s in shapes if s["id"] not in by_shape]
    recovered = []
    for row in list(no_polygon):
        same = [s for s in free if plain(s["name"]) == plain(row["nom_mpio"])]
        if len(same) == 1:
            by_shape[same[0]["id"]] = [row]
            free.remove(same[0])
            no_polygon.remove(row)
            recovered.append(row["nom_mpio"])

    by_code = {r["cod_mpio"]: r for r in rows}
    for shape in list(free):
        if shape["name"] in ABSORBED:
            by_shape[shape["id"]] = [by_code[ABSORBED[shape["name"]]]]
            free.remove(shape)

    table, differ = [], []
    for shape in shapes:
        claimed = by_shape.get(shape["id"])
        if not claimed:
            continue
        row = claimed[0]
        if plain(row["nom_mpio"]) != plain(shape["name"]):
            differ.append((row["cod_mpio"], row["nom_mpio"], shape["name"]))
        kind = TYPES.get(row["tipo_municipio"], "Non-municipalized area")
        table.append({
            "shapeID": shape["id"],
            "code": row["cod_mpio"],
            "name": title_es(row["nom_mpio"]),
            "dept_code": row["cod_dpto"],
            "dept": title_es(row["dpto"]),
            "kind": kind,
        })

    with open(out_path, "w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=list(table[0]))
        writer.writeheader()
        writer.writerows(table)

    # Municipalities newer than the layer have no polygon of their own: keep their seat as a point.
    seats = [{
        "code": r["cod_mpio"], "name": title_es(r["nom_mpio"]), "dept_code": r["cod_dpto"],
        "dept": title_es(r["dpto"]), "kind": TYPES.get(r["tipo_municipio"], "Non-municipalized area"),
        "lon": float(r["longitud"].replace(",", ".")), "lat": float(r["latitud"].replace(",", ".")),
    } for r in no_polygon]
    with open(out_path.replace(".csv", "_seats.json"), "w", encoding="utf-8") as f:
        json.dump(seats, f, ensure_ascii=False, indent=1)

    print(f"polygons {len(shapes)} | codes {len(rows)} | linked {len(table)}")
    print(f"recovered by name {len(recovered)}: {recovered}")
    print(f"codes without polygon {len(no_polygon)}: {[r['nom_mpio'] for r in no_polygon]}")
    print(f"polygons without code {len(free)}: {[s['name'] for s in free]}")
    print(f"names that differ {len(differ)}:")
    for item in differ:
        print("  ", item)


if __name__ == "__main__":
    main(*sys.argv[1:4])
