"""Local grading for upright, calibrated single-answer worksheets. JSON in, JSON out.

No network or chat APIs. One scanned student per page. Uncertain selections are
never graded as zero. A recognized name is only a suggestion to a human reviewer.
"""
import base64
import functools
import io
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

import pymupdf as fitz
from PIL import Image, ImageDraw, ImageFont, ImageOps

fitz.TOOLS.mupdf_display_errors(False)
fitz.TOOLS.mupdf_display_warnings(False)
MAX_PAGES = 200
MAX_BYTES = 100 * 1024 * 1024
MAX_ITEMS = 200
REVIEW = "review"


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def scalar(x):
    return type(x) in (int, float) and math.isfinite(x)


def coords(value, length, label):
    require(isinstance(value, list) and len(value) == length and
            all(scalar(p) and 0 <= p <= 1 for p in value), label + " 坐标无效")
    if length == 4:
        require(value[0] < value[2] and value[1] < value[3], label + " 范围为空")
    return value


def prepare_layout(layout):
    require(isinstance(layout, dict), "请先设置试卷版式")
    if layout.get("nameBox") is not None:
        coords(layout["nameBox"], 4, "姓名")
    ratio = layout.get("aspectRatio")
    require(ratio is None or (scalar(ratio) and 0.1 <= ratio <= 10), "版式宽高比无效")
    items = layout.get("items")
    require(isinstance(items, list) and 1 <= len(items) <= MAX_ITEMS, "每份版式支持 1–200 题")
    ids = set()
    seen = set()
    for item in items:
        require(isinstance(item, dict), "题目格式错误")
        key = item.get("id")
        require(type(key) in (int, str) and 0 < len(str(key).strip()) <= 64 and
                str(key).strip() not in ids, "题号不能为空或重复")
        ids.add(str(key).strip())
        coords(item.get("mark"), 2, "批注")
        points = item.get("maxPoints")
        require(scalar(points) and 0 < points <= 1000, "每题分值应大于 0 且不超过 1000")
        if item.get("answerBox") is not None:
            coords(item["answerBox"], 4, "作答区域")
        if item.get("type") == "manual":
            continue
        require(item.get("type", "mcq") in ("mcq", "single", "choice", "single-choice"),
                "不支持的题型请设为人工批改")
        options = item.get("options")
        require(isinstance(options, dict) and 2 <= len(options) <= 10 and
                isinstance(item.get("key"), str) and item["key"] in options,
                f"第 {key} 题请设置选项区域和正确答案")
        boxes = []
        for label, box in options.items():
            require(isinstance(label, str) and 0 < len(label.strip()) <= 12, "选项名称无效")
            x0, y0, x1, y1 = coords(box, 4, "选项")
            require(tuple(box) not in seen, "有重复的选项区域，请重新框选")
            seen.add(tuple(box))
            for a, b, c, d in boxes:
                overlap = max(0, min(c, x1) - max(a, x0)) * max(0, min(d, y1) - max(b, y0))
                require(overlap < .20 * min((x1-x0)*(y1-y0), (c-a)*(d-b)),
                        "同一题的选项区域重叠，请重新框选")
            boxes.append(box)
    return layout


def open_document(path):
    require(isinstance(path, str) and path, "未指定 PDF")
    require(Path(path).is_file() and Path(path).stat().st_size <= MAX_BYTES, "PDF 不存在或超过 100 MB")
    doc = fitz.open(path, filetype="pdf")
    if not doc.is_pdf or doc.needs_pass or not 0 < len(doc) <= MAX_PAGES:
        doc.close()
        raise ValueError("请使用未加密的 PDF，每批最多 200 页")
    return doc


def page_number(p, doc):
    require(type(p) is int and 0 <= p < len(doc), "页码超出范围")
    return p


def raster(page, limit=2400, gray=True):
    # Use the displayed page, including CropBox and rotation, for every action.
    rect = page.rect
    require(40 <= rect.width <= 5000 and 40 <= rect.height <= 5000 and
            .1 <= rect.width/rect.height <= 10, "页面尺寸异常")
    scale = limit / max(rect.width, rect.height)
    px = page.get_pixmap(matrix=fitz.Matrix(scale, scale),
                         colorspace=fitz.csGRAY if gray else fitz.csRGB, alpha=False)
    return Image.frombytes("L" if gray else "RGB", (px.width, px.height), px.samples)


def crop(image, box):
    return image.crop(tuple(round(v * d) for v, d in
                            zip(box, (image.width, image.height) * 2)))


@functools.lru_cache(maxsize=1)
def tesseract():
    cmd = os.getenv("TESSERACT_CMD") or shutil.which("tesseract")
    if not cmd and os.name == "nt":
        default = Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Tesseract-OCR/tesseract.exe"
        cmd = str(default) if default.is_file() else None
    if not cmd:
        return None, []
    try:
        proc = subprocess.run([cmd, "--list-langs"], capture_output=True, timeout=5,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        langs = proc.stdout.decode(errors="replace").splitlines()
        return cmd, [s for s in ("chi_sim", "eng") if s in langs]
    except (OSError, subprocess.TimeoutExpired):
        return None, []


def name_candidate(image, box):
    if not box:
        return None, 0.0, "未划定姓名栏"
    region = crop(image, box)
    return recognize(region)


def recognize(region, answer=False):
    if min(region.size) < 8 or region.getextrema()[0] >= 200:
        return None, 0.0, "姓名栏为空或过小"
    cmd, langs = tesseract()
    if not langs:
        return None, 0.0, "本机无可用 OCR 语言包，请手动填写"
    ratio = min((1000 if answer else 140) / region.height, 1600 / region.width, 3)
    region = ImageOps.autocontrast(region).resize(
        (max(1, round(region.width*ratio)), max(1, round(region.height*ratio))),
        Image.Resampling.LANCZOS)
    buffer = io.BytesIO()
    ImageOps.expand(region, 20, 255).save(buffer, "PNG")
    try:
        proc = subprocess.run(
            [cmd, "stdin", "stdout", "--psm", "6" if answer else "7", "-l", "+".join(langs),
             "-c", "tessedit_create_tsv=1"],
            input=buffer.getvalue(), capture_output=True, timeout=8,
            env={**os.environ, "OMP_THREAD_LIMIT": "1"},
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if proc.returncode:
            return None, 0.0, "本机 OCR 读取失败，请手动填写"
        scores, words = [], []
        for line in proc.stdout.decode("utf-8", "replace").splitlines():
            row = line.split("\t", 11)
            if len(row) != 12 or row[0] != "5" or not row[11].strip():
                continue
            words.append(row[11].strip())
            scores.append(max(0, min(float(row[10]) / 100, 1)))
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return None, 0.0, "本机 OCR 读取失败，请手动填写"
    text = " ".join(words)
    text = re.sub(r"(?<=[\u3400-\u9fff]) +(?=[\u3400-\u9fff])", "", text)
    if answer:
        return text[:2000] or None, round(min(scores, default=0.0), 3), ""
    text = re.sub(r"^姓名[：:\s]*", "", text).strip()
    confidence = round(min(scores, default=0.0), 3)
    if not re.fullmatch(r"[\u3400-\u9fffA-Za-z][\u3400-\u9fffA-Za-z ·.'-]{0,39}", text) or confidence < .45:
        return None, confidence, "姓名不清晰，请对照原卷填写"
    return text, confidence, "仅供参考，请核对姓名" if confidence >= .85 else "姓名置信度较低，请核对原卷"


def ink(region):
    w, h = region.size
    if min(w, h) < 10:
        return None
    # Remove printed bubble borders. A faint second selection is enough to defer.
    m, n = round(w * .23), round(h * .23)
    middle = region.crop((m, n, w-m, h-n))
    hist = middle.histogram()
    count = middle.width * middle.height
    return sum(hist[:145]) / count, sum(hist[:218]) / count


def grade_item(image, spec, unsafe=""):
    result = dict(id=spec["id"], maxPoints=spec["maxPoints"], mark=spec["mark"],
                  answer=None, points=None, status=REVIEW, reason=unsafe)
    if spec.get("answerBox") is not None:
        result["answerBox"] = spec["answerBox"]
    if unsafe:
        return result
    if spec.get("type") == "manual":
        result["reason"] = "此题需人工批改"
        return result
    stats = {key: ink(crop(image, box)) for key, box in spec["options"].items()}
    if any(v is None for v in stats.values()):
        result["reason"] = "选项区域过小，无法可靠识别"
        return result
    result["fillRatios"] = {key: round(r[0], 3) for key, r in stats.items()}
    ranked = sorted(stats, key=lambda key: stats[key][0], reverse=True)
    top, next_best = ranked[:2]
    if stats[next_best][0] >= .4:
        result["reason"] = "多个选项被填涂"
    elif max(v[1] for v in stats.values()) < .07:
        result["reason"] = "未检测到填涂"
    elif stats[top][0] < .60 or any(stats[k][1] > .14 for k in ranked[1:]):
        result["reason"] = "填涂过浅、存在擦痕或位置偏移"
    else:
        correct = top == spec["key"]
        result.update(answer=top, points=spec["maxPoints"] if correct else 0,
                      status="correct" if correct else "incorrect", reason="")
    return result


def layout_signature(image, layout):
    """Coarse ink occupancy outside answer/name boxes; never auto-shift marks.

    The first non-overridden sheet is a reference, not a proof of alignment.
    Substantial differences must be reviewed, even if both pages are A4.
    """
    ink_map = image.point([255 if value < 170 else 0 for value in range(256)])
    boxes = [layout.get("nameBox")]
    for item in layout["items"]:
        boxes.append(item.get("answerBox"))
        if item.get("type") != "manual":
            boxes.extend(item["options"].values())
    for box in filter(None, boxes):
        ink_map.paste(0, tuple(round(v*d) for v,d in zip(box, image.size * 2)))
    samples = ink_map.resize((54, 72), Image.Resampling.BOX).tobytes()
    return bytes(min(n, 55) if n >= 4 else 0 for n in samples)


def differs(reference, candidate):
    mass = sum(reference) + sum(candidate)
    if mass < 96:
        return False
    overlap = sum(min(a, b) for a, b in zip(reference, candidate))
    return (2 * overlap / mass) < .54


def scan(payload):
    template = prepare_layout(payload.get("layout"))
    overrides = template.get("overrides", {})
    require(isinstance(overrides, dict), "每页版式格式错误")
    pages = []
    with open_document(payload.get("pdfPath")) as doc:
        require(all(str(i).isdigit() and str(int(i)) == i and 0 <= int(i) < len(doc)
                    for i in overrides), "自定义版式的页码超出范围")
        initial = doc[0].rect
        reference = None
        for idx in range(len(doc)):
            page = doc[idx]
            layout = prepare_layout(overrides[str(idx)]) if str(idx) in overrides else template
            ratio = layout.get("aspectRatio") or initial.width / initial.height
            mismatch = abs((page.rect.width / page.rect.height) / ratio - 1) > .02
            image = raster(page)
            unsafe = "页面宽高比与版式不符，请重新框选或人工复核" if mismatch else ""
            if not mismatch and str(idx) not in overrides:
                candidate = layout_signature(image, layout)
                if reference is None:
                    reference = candidate
                elif differs(reference, candidate):
                    mismatch = True
                    unsafe = "页面内容或位置与首份版式差异较大，请单独框选或人工复核"
            name, confidence, note = (None, 0, unsafe) if mismatch else name_candidate(image, layout.get("nameBox"))
            items = [grade_item(image, q, unsafe) for q in layout["items"]]
            pages.append(dict(page=idx, name=name, nameNeedsReview=True, nameConfidence=confidence,
                              nameReason=note, layoutMismatch=mismatch, items=items))
    return {"pages":pages, "ocrLanguages":tesseract()[1]}


def _area(b):
    return (b[2] - b[0]) * (b[3] - b[1])


def _validate_sheet(layout, include_name):
    require(len(layout["items"]) <= 40, "模型识别每页最多 40 题，请拆分或人工复核")
    name = coords(layout.get("nameBox"), 4, "姓名")
    require(_area(name) <= .08, "姓名区域过大，请重新框选")
    total = _area(name) if include_name else 0
    rows = []
    for ordinal, q in enumerate(layout["items"], 1):
        manual = q.get("type") == "manual"
        labels = [] if manual else sorted(q["options"])
        require(all(re.fullmatch("[A-J]", label) for label in labels), "模型识别只支持 A 至 J 选项")
        box = q.get("answerBox")
        # The sheet only contains the chosen pixel crops. Neither the answer
        # key, task text, nor custom IDs are printed or embedded in metadata.
        boxes = [(b, .02) for b in (q["options"][k] for k in labels)]
        if box is not None:
            boxes.append((box,.30))
        for b, limit in boxes:
            require(_area(b) <= limit, "作答框过大，请缩小到单个选项或本题答案")
            require(max(b[0],name[0]) >= min(b[2],name[2]) or
                    max(b[1],name[1]) >= min(b[3],name[3]), "作答框与姓名栏重叠，请重新框选")
            if manual or b is not box:
                total += _area(b)
        rows.append(dict(ref=f"Q{ordinal}", id=q["id"], options=labels,
                         type="manual" if manual else "choice", mark=q["mark"],
                         maxPoints=q["maxPoints"], hasImage=not manual or box is not None))
    require(total <= .60, "取图范围合计过大，请缩小作答区或分批处理")
    return rows


def _sheet_url(image):
    # Grayscale, no original PDF/image metadata. Prefer lossless output.
    for fmt, settings in (("PNG", {}), ("JPEG", {"quality":92})):
        data = io.BytesIO()
        image.save(data, format=fmt, **settings)
        url = f"data:image/{fmt.lower()};base64," + base64.b64encode(data.getvalue()).decode("ascii")
        if len(url) <= 3 * 1024 * 1024:
            return url
    raise ValueError("识别拼图超过 3 MiB，请减少本页题目或缩小作答区")


def _compose_sheet(image, layout, rows, include_name):
    entries = [(row, spec) for row, spec in zip(rows, layout["items"]) if row["hasImage"]]
    if not entries and not include_name:
        return None
    columns = 2 if len(entries) >= 10 else 1
    options = max((len(row["options"]) for row, _ in entries), default=0)
    lane = (780 if columns == 2 else max(768, 110*options))
    width = lane * columns + 12
    header = 108 if include_name else 0
    nominal = 77 if columns == 2 else 102
    # In dense layouts, balance rows across columns; never mix pieces of a
    # question across lanes. Keep hand-written lines as a single rectangle.
    offsets = [header+6] * columns
    groups = []
    for row, spec in entries:
        c = min(range(columns), key=offsets.__getitem__)
        height = nominal
        if row["type"] == "manual":
            a,b,x,y = spec["answerBox"]
            aspect = image.height*(y-b)/(image.width*(x-a))
            height = min(392, max(nominal, 12 + round((lane-100) * aspect)))
        groups.append((c*lane+6, offsets[c], lane, height, row, spec))
        offsets[c] += height
    height = max(offsets) + 6
    require(height <= 2430, "手写作答区过密，请分批处理以保证清晰")
    out = Image.new("L", (width, height), 255)
    pen = ImageDraw.Draw(out)
    font = ImageFont.load_default(size=19 if columns == 2 else 24)
    def place(region, left, top, w, h):
        clip = crop(image, region)
        require(min(clip.size) >= 8, "有识别区域过小，请重新框选")
        clip.thumbnail((w,h), Image.Resampling.LANCZOS)
        out.paste(clip, (left+(w-clip.width)//2, top+(h-clip.height)//2))
    if include_name:
        pen.text((22, header//2), "NAME", fill=0, anchor="lm", font=font)
        place(layout["nameBox"], 112, 7, width-130, header-14)
        pen.line((10, header, width-10, header), fill=65, width=2)
    for left, top, span, high, row, spec in groups:
        pen.rectangle((left+2,top+2,left+span-3,top+high-3),outline=190,width=1)
        if row["type"] == "manual":
            pen.text((left+15,top+high//2),row["ref"],fill=0,font=font,anchor="lm")
            place(spec["answerBox"],left+82,top+7,span-94,high-14)
        else:
            cell = span//len(row["options"])
            for j, label in enumerate(row["options"]):
                x = left+j*cell
                label_h = 27 if columns == 2 else 34
                pen.text((x+cell//2,top+label_h//2+2),row["ref"]+"/"+label,
                         fill=0,font=font,anchor="mm")
                place(spec["options"][label], x+5,top+label_h,cell-10,high-label_h-6)
    out.thumbnail((1600, 1600), Image.Resampling.LANCZOS)
    return out


def recognition_sheet(payload):
    """Assemble a private, ungraded crop sheet for an opt-in model request.

    No Tesseract, local grade calculation, file upload, or network calls here.
    The server must not send the result unless its user consents.
    """
    template = prepare_layout(payload.get("layout"))
    overrides = template.get("overrides", {})
    require(isinstance(overrides, dict), "每页版式格式错误")
    include_name = payload.get("includeName", False)
    require(type(include_name) is bool, "是否包含姓名必须明确选择")
    with open_document(payload.get("pdfPath")) as doc:
        idx = page_number(payload.get("page", 0), doc)
        require(all(str(i).isdigit() and str(int(i)) == i and 0 <= int(i) < len(doc)
                    for i in overrides), "自定义版式的页码超出范围")
        layout = prepare_layout(overrides[str(idx)]) if str(idx) in overrides else template
        rows = _validate_sheet(layout, include_name)
        initial = doc[0].rect
        ratio = layout.get("aspectRatio") or initial.width / initial.height
        def wrong_ratio(page):
            return abs((page.rect.width / page.rect.height) / ratio - 1) > .02
        page = doc[idx]
        mismatch = wrong_ratio(page)
        if not mismatch:
            image = raster(page)
            if str(idx) not in overrides:
                ref = next((i for i in range(idx)
                            if str(i) not in overrides and not wrong_ratio(doc[i])), None)
                if ref is not None:
                    mismatch = differs(layout_signature(raster(doc[ref]), layout),
                                       layout_signature(image, layout))
        if mismatch:
            for row in rows:
                row["hasImage"] = False
            return dict(dataUrl=None, width=0, height=0, layoutMismatch=True,
                        rows=rows, nameIncluded=False)
        sheet = _compose_sheet(image, layout, rows, include_name)
        return dict(dataUrl=_sheet_url(sheet) if sheet is not None else None,
                    width=sheet.width if sheet is not None else 0,
                    height=sheet.height if sheet is not None else 0,
                    layoutMismatch=False, rows=rows, nameIncluded=include_name)


def safe_output(payload, suffix):
    output = Path(payload["outputPath"])
    require(output.suffix.lower() == suffix and output.resolve() != Path(payload["pdfPath"]).resolve(),
            "请指定与原卷不同的输出文件")
    require(not output.is_symlink(), "不能写入符号链接")
    return output


def preview(payload):
    with open_document(payload.get("pdfPath")) as doc:
        image = raster(doc[page_number(payload.get("page", 0), doc)], 1650, False)
        data = dict(width=image.width, height=image.height, pageCount=len(doc))
        if payload.get("outputPath"):
            image.save(safe_output(payload, ".png"), "PNG")
        else:
            buffer = io.BytesIO()
            image.save(buffer, "PNG")
            data["dataUrl"] = "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode("ascii")
        return data


def answer_crop(payload):
    box = coords(payload.get("box"), 4, "作答区域")
    masks = payload.get("maskBoxes", [])
    require(isinstance(masks, list) and len(masks) <= 32, "遮盖区域无效")
    with open_document(payload.get("pdfPath")) as doc:
        image = raster(doc[page_number(payload.get("page", 0), doc)])
        for mask in masks:
            rect = coords(mask, 4, "遮盖区域")
            xy = tuple(round(v*d) for v, d in zip(rect, image.size * 2))
            image.paste(255, xy)
        region = crop(image, box)
        require(min(region.size) >= 8, "作答区域太小")
        region.thumbnail((1600, 1600), Image.Resampling.LANCZOS)
        buf = io.BytesIO()
        region.save(buf, format="PNG")
        text, confidence, _ = recognize(region, True) if payload.get("ocr") is True else (None, 0.0, "")
        return dict(dataUrl="data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii"),
                    width=region.width, height=region.height, text=text, confidence=confidence)


@functools.lru_cache(maxsize=1)
def pen_strokes():
    # Unit = 1/100 of the conventional mark radius. Same outlines in both UIs.
    data = Path(__file__).resolve().parent.parent / "web" / "pen.json"
    return json.loads(data.read_text(encoding="utf-8"))


def draw_pen(page, x, y, size, status, source_page, ordinal):
    strokes = pen_strokes()
    trace = strokes[(source_page * 3 + ordinal * 5 + ordinal // 5 * 2) % len(strokes)]
    def point(pair):
        return (x + size * pair[0] / 100, y + size * pair[1] / 100)

    color = (208/255, 26/255, 41/255) if status == "correct" else (.85, .43, .02)
    pen = page.new_shape()
    cursor = point(trace[0])
    for segment in trace[1:]:
        a, b, end = (point(segment[j:j+2]) for j in (0, 2, 4))
        pen.draw_bezier(cursor, a, b, end)
        cursor = end
    pen.finish(color=None, fill=color, closePath=True)
    pen.commit()
    if status == "partial":
        page.draw_line(point((20, -80)), point((20, 80)), color=color, width=.16*size, lineCap=1)


def draw_mark(page, x, y, size, status, style="classic", source_page=0, ordinal=0):
    if style == "handwritten" and status in ("correct", "partial"):
        draw_pen(page, x, y, size, status, source_page, ordinal)
        return
    green, red, amber = (.015,.52,.29), (.82,.1,.17), (.85,.43,.02)
    if status == 'correct':
        paths = [[(-1,0),(-.32,.72),(1,-.82)]]
        color = green
    elif status == 'incorrect':
        paths = [[(-.74,-.74),(.74,.74)],[(-.74,.74),(.74,-.74)]]
        color = red
    elif status == 'partial':
        paths = [[(-1,0),(-.32,.72),(1,-.82)],[(.2,-.8),(.2,.8)]]
        color = amber
    else:
        paths = [[(-.53,-.44),(-.32,-.83),(.27,-.83),(.57,-.44),(.42,-.14),(0,.10),(0,.33)],
                 [(0,.77),(0,.82)]]
        color = amber
    for c, thickness in [((1,1,1),.42),(color,.25)]:
        for path in paths:
            page.draw_polyline([(x+a*size,y+b*size) for a,b in path], color=c,
                               width=thickness*size, lineCap=1, lineJoin=1)


def render(payload):
    style = payload.get("markStyle", "classic")
    require(style in ("classic", "handwritten"), "未知批改笔迹")
    out = safe_output(payload, ".pdf")
    pages = payload.get("pages")
    require(isinstance(pages, list) and 1 <= len(pages) <= MAX_PAGES, "没有待导出的页面")
    seen = set()
    with open_document(payload.get("pdfPath")) as source, fitz.open() as target:
        for record in pages:
            idx = page_number(record.get("page"), source)
            require(idx not in seen, "同一页不能重复导出")
            seen.add(idx)
            original = source[idx]
            w, h = original.rect.width, original.rect.height
            # Only include the visible scanned page, not document-level actions,
            # attachments, hidden layers or other students' pages.
            image = raster(original, 2600, False)
            image_bytes = io.BytesIO()
            image.save(image_bytes, format="JPEG", quality=94, subsampling=0)
            footer = min(27, w * .05)
            page = target.new_page(width=w, height=h+footer)
            page.insert_image((0,0,w,h), stream=image_bytes.getvalue(), keep_proportion=False)
            items = record.get("items")
            require(isinstance(items,list) and 0 <= len(items) <= MAX_ITEMS, "批改明细无效")
            score, out_of, pending = 0, 0, 0
            for ordinal, item in enumerate(items):
                x, y = coords(item.get("mark"), 2, "批注")
                status = item.get("status")
                require(status in ("correct","incorrect","partial",REVIEW), "批改状态错误")
                pts, maximum = item.get("points"), item.get("maxPoints")
                require(scalar(maximum) and 0 < maximum <= 1000, "分值错误")
                out_of += maximum
                if status == REVIEW:
                    pending += 1
                else:
                    require(scalar(pts) and 0 <= pts <= maximum, "得分超出范围")
                    require((status == "correct" and pts == maximum) or
                            (status == "incorrect" and pts == 0) or
                            (status == "partial" and 0 < pts < maximum), "批注状态与分值不一致")
                    score += pts
                size = min(w,h) * .016
                mx = min(w-size*1.3, max(size*1.3, x*w))
                my = min(h-size*1.3, max(size*1.3, y*h))
                draw_mark(page, mx, my, size, status, style, idx, ordinal)
            label = (f"REVIEW  /  {pending} pending" if pending else
                     f"SCORE  /  {round(score,5):g} of {round(out_of,5):g}")
            total = payload.get("studentTotal")
            if total is not None:
                require(isinstance(total, list) and len(total) == 2 and all(scalar(v) for v in total)
                        and 0 <= total[0] <= total[1], "总分格式错误")
                label += f"    |    TOTAL {total[0]:g} / {total[1]:g}"
            page.draw_rect((0,h,w,h+footer),color=None,fill=(.94,.96,.97))
            page.insert_text((footer*.55,h+footer*.65), f"PAPERGRADE     |     {label}",
                             fontsize=footer*.38, fontname="hebo", color=(.10,.24,.30))
            page.insert_text((w-footer*4.0,h+footer*.65), f"Source {idx+1:03d}",
                             fontsize=footer*.35,fontname="helv",color=(.22,.34,.42))
        temp = tempfile.NamedTemporaryFile(prefix=".papergrade-", suffix=".pdf",
                                           dir=out.parent, delete=False)
        temp.close()
        try:
            target.save(temp.name, garbage=4, deflate=True)
            os.replace(temp.name, out)
        finally:
            Path(temp.name).unlink(missing_ok=True)
    return {"outputPath":str(out), "pageCount":len(pages)}


def main():
    try:
        require(len(sys.argv) == 2, "未知操作")
        payload = json.loads(sys.stdin.buffer.read().decode("utf-8-sig"))
        require(isinstance(payload, dict), "请求必须为 JSON 对象")
        action = sys.argv[1]
        if action in ("pageImage", "answerDocument", "answerImage"):
            from documents import page_image, answer_document, answer_image
            result = {"pageImage":page_image, "answerDocument":answer_document, "answerImage":answer_image}[action](payload)
        elif action == "wechat":
            from wechat import wechat
            result = wechat(payload)
        else:
            result = {"scan":scan, "render":render, "preview":preview, "crop":answer_crop, "recognitionSheet":recognition_sheet}[sys.argv[1]](payload)
        exit_code = 0
    except (ValueError, FileNotFoundError) as exc:
        result, exit_code = {"error":str(exc)}, 1
    except Exception as exc:
        result, exit_code = {"error":"PDF 处理失败，请检查文件、版式与输出路径。", "type":type(exc).__name__}, 1
    sys.stdout.buffer.write((json.dumps(result, ensure_ascii=False, allow_nan=False)+"\n").encode("utf-8"))
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
