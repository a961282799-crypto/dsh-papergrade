"""Render only displayable page content. Never run Office macros or fetch linked images."""
import base64
import io
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path

from defusedxml.ElementTree import fromstring
from PIL import Image, ImageOps
from worker import open_document, raster, require, page_number


def jpeg(image):
    image.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
    for quality in (91, 78, 60):
        buf = io.BytesIO()
        image.convert("RGB").save(buf, "JPEG", quality=quality)
        if buf.tell() <= 2200000:
            return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")
    raise ValueError("图片过大，请降低扫描精度")


def page_image(data):
    with open_document(data["pdfPath"]) as pdf:
        page = pdf[page_number(data["page"], pdf)]
        return {"image": jpeg(raster(page, 2048, False))}


def docx_parts(path):
    # Read paragraphs and tables in document order, including inline math text.
    with zipfile.ZipFile(path) as z:
        infos = z.infolist()
        require(len(infos) < 2000 and sum(i.file_size for i in infos) <= 64000000,
                "Word 解压后过大，请另存为 PDF")
        xml = z.read("word/document.xml")
        require(len(xml) <= 8000000, "Word 正文过大")
        root = fromstring(xml)
        parts = []
        for kind, elem in _events(root):
            tag = elem.tag.rsplit("}", 1)[-1]
            if kind == "start" and tag == "t":
                parts.append(elem.text or "")
            if kind == "end" and tag in ("p", "br", "tr", "tc", "tab"):
                parts.append("\t" if tag in ("tc", "tab") else "\n")
        body = "".join(parts).strip()
        require(len(body) <= 48000, "Word 正文过长，请分段导入或转换成 PDF")
        images = [i for i in infos if i.filename.startswith("word/media/") and not i.is_dir()]
        require(len(images) <= 24, "Word 图片过多，请另存为 PDF")
        # Only offer a lossless local path for a single plain table. Any
        # non-table text, formula, merged cell or inline artwork keeps the
        # existing document/model path.
        table = simple_table(root) if not images else None
        return body, [i.filename for i in images], table


def simple_table(root):
    def tag(node):
        return node.tag.rsplit("}", 1)[-1]

    bodies = [e for e in root if tag(e) == "body"]
    if len(bodies) != 1:
        return None
    tables = [e for e in bodies[0] if tag(e) == "tbl"]
    if len(tables) != 1:
        return None
    table = tables[0]
    if any(tag(e) in {"oMath", "oMathPara", "object", "drawing", "pict", "sym",
                      "fldSimple", "instrText", "gridSpan", "vMerge", "hMerge",
                      "del", "ins", "tab", "br", "txbxContent", "vanish", "vertAlign"}
           for e in bodies[0].iter()):
        return None
    texts = [e for e in bodies[0].iter() if tag(e) == "t" and (e.text or "").strip()]
    rows, covered = [], []
    for row in table:
        if tag(row) != "tr":
            continue
        cells = [cell for cell in row if tag(cell) == "tc"]
        if len(cells) != 4:
            return None
        values = []
        for cell in cells:
            if sum(tag(e) == "p" for e in cell.iter()) != 1:
                return None
            nodes = [e for e in cell.iter() if tag(e) == "t"]
            covered.extend(e for e in nodes if (e.text or "").strip())
            values.append("".join(e.text or "" for e in nodes).strip())
        rows.append(values)
    if texts != covered or not 2 <= len(rows) <= 201:
        return None
    if rows[0] != ["题号", "题型", "标准答案", "满分"]:
        return None
    return rows[1:]


def _events(root):
    stack = [(root, 0)]
    while stack:
        node, ending = stack.pop()
        if ending:
            yield "end", node
        else:
            yield "start", node
            stack.append((node, 1))
            stack.extend((e, 0) for e in reversed(node))


def answer_document(data):
    path = Path(data["file"])
    if path.suffix == ".doc":
        office = shutil.which("soffice") or r"C:\Program Files\LibreOffice\program\soffice.exe"
        require(Path(office).is_file(), "旧版 doc 需要 LibreOffice，或请用 Word 另存为 docx 或 PDF")
        with tempfile.TemporaryDirectory(dir=path.parent) as profile:
            subprocess.run([office, "-env:UserInstallation=" + Path(profile).as_uri(),
                            "--headless", "--convert-to", "pdf", "--outdir", str(path.parent), str(path)],
                           check=True, timeout=75, capture_output=True)
        path = path.with_suffix(".pdf")
    if path.suffix == ".pdf":
        with open_document(str(path)) as pdf:
            require(len(pdf) <= 40, "标准答案最多四十页")
            return {"pdf": True, "count": len(pdf)}
    require(path.suffix == ".docx" and zipfile.is_zipfile(path), "请使用有效的 docx 文件")
    body, images, table = docx_parts(path)
    require(body or images, "答案文档没有可读内容")
    return {"text": body, "images": images, "table": table}


def answer_image(data):
    with zipfile.ZipFile(data["file"]) as z, Image.open(io.BytesIO(z.read(data["image"]))) as img:
        require(img.width * img.height <= 24000000, "Word 图片过大，请另存为 PDF")
        return {"image": jpeg(ImageOps.exif_transpose(img))}
