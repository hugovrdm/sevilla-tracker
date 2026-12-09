"""Genera index.html a partir de src/template.html, src/results.txt y src/photos.tsv."""
import json, pathlib
src = pathlib.Path(__file__).parent / "src"
ph = {}
for line in (src / "photos.tsv").read_text(encoding="utf8").splitlines():
    name, data = line.split("\t")
    b = data.split(",", 1)[1]
    ph[name] = "data:image/webp;base64," + b + "=" * (-len(b) % 4)
html = (src / "template.html").read_text(encoding="utf8")
html = html.replace("__RESULTS__", (src / "results.txt").read_text().strip())
html = html.replace("__PHOTOS__", json.dumps(ph, ensure_ascii=False))
(pathlib.Path(__file__).parent / "index.html").write_text(html, encoding="utf8")
