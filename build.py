"""Genera index.html a partir de src/template.html, src/data.json, src/videos.json y src/photos.tsv.
Los datos los regenera scripts/update.mjs (lo lanza GitHub Actions varias veces al día)."""
import json, pathlib
root = pathlib.Path(__file__).parent
src = root / "src"
ph = {}
for line in (src / "photos.tsv").read_text(encoding="utf8").splitlines():
    name, data = line.split("\t")
    b = data.split(",", 1)[1]
    ph[name] = "data:image/webp;base64," + b + "=" * (-len(b) % 4)
data = json.loads((src / "data.json").read_text(encoding="utf8"))
videos = json.loads((src / "videos.json").read_text(encoding="utf8"))
safe = lambda o: json.dumps(o, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")
html = (src / "template.html").read_text(encoding="utf8")
html = html.replace("__DATA__", safe(data)).replace("__VIDEOS__", safe(videos)).replace("__PHOTOS__", json.dumps(ph, ensure_ascii=False))
(root / "index.html").write_text(html, encoding="utf8")
