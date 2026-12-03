# Inline engine.js and app.js into one self-contained index.html
import pathlib
src = pathlib.Path(__file__).parent
html = (src/"template.html").read_text()
html = html.replace("/*ENGINE*/", (src/"engine.js").read_text() + "\n" + (src/"card.js").read_text()).replace("/*APP*/", (src/"app.js").read_text())
out = src.parent/"index.html"
out.write_text(html)
print(out, len(html)//1024, "KB")
