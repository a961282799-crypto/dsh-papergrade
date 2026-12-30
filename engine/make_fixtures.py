"""Build a synthetic example locally using the regular engine dependencies. No OCR/network needed."""
import io, json, os, sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont
import pymupdf as fitz

OUT = Path(__file__).resolve().parent / 'fixtures'
W, H = 1440, 2036
FONT = os.getenv("SAMPLE_FONT") or next((str(p) for p in map(Path, (
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "C:/Windows/Fonts/msyh.ttc", "/System/Library/Fonts/PingFang.ttc")) if p.exists()), None)
FONT_IDX = 2 if FONT and 'NotoSansCJK' in FONT else 0

def font(size):
    source = FONT or io.BytesIO(fitz.Font("china-s").buffer)
    return ImageFont.truetype(source, size, index=FONT_IDX)

def rect(x0,y0,x1,y1):
    return [round(a / b,6) for a,b in zip((x0,y0,x1,y1),(W,H,W,H))]

questions = [
    ("若 x + 3 = 8，求 x 的值。", ["3","4","5","6"],"C"),
    ("一次函数 y = 2x + 1 的斜率是？", ["1","2","3","4"],"B"),
    ("点（−2，3）位于第几象限？", ["第一","第二","第三","第四"],"B"),
    ("把 0.75 化成最简分数，结果是？", ["3/4","7/5","2/3","4/5"],"A")]
Y = [480,741,1002,1263]
X = [193,490,787,1084]
name_box = [214,263,646,349]
layout = {"nameBox":rect(*name_box),"aspectRatio":W/H, "items":[]}
for i,(q,answers,key) in enumerate(questions):
    y=Y[i]+89
    layout["items"].append({"id":str(i+1),"key":key,"maxPoints":2,"mark":[1200/W,(y-56)/H],
        "options":{k:rect(x-26,y-26,x+26,y+26) for k,x in zip('ABCD',X)}})
layout["items"].append({"id":"5","type":"manual","maxPoints":2,"mark":[1200/W,1550/H],"answerBox":rect(145,1580,1230,1830)})

pages=[
    ("LIN XIA",["C","D","B","A"],"x = (9 − 1) ÷ 2 = 4"),
    ("王小明",["A","AB","","A"],"x = 4"),
    ("",["C","B","B","light"],"")]
streaming = '--stdout' in sys.argv
doc = fitz.open()
doc.set_metadata({"title": "Papergrade - Synthetic scans"})
for n,(name,picks,show) in enumerate(pages):
    im=Image.new("RGB",(W,H),(253,253,252)); draw=ImageDraw.Draw(im)
    def text(x,y,s,size=32,c='#18212a',anchor='lm'):
        f=font(size)
        draw.text((x,y),s,font=f,fill=c,anchor=anchor)
    def line(y,c='#ced6db',width=2):
        draw.line((100,y,W-100,y),fill=c,width=width)
    text(100,90,"PAPERGRADE   /   数学随堂小测",29,'#33485a')
    text(1340,90,"演示卷   ·   虚构数据",26,'#586c7c','rm')
    line(139,'#425261',4)
    text(100,207,"基础练习  01",51)
    text(1340,207,"五道题  /  满分 10 分",31,'#33485a','rm')
    text(100,305,"姓名",34)
    draw.line((213,355,647,355),fill='#7b8185',width=2)
    if name:
        if n==0:
            f=font(50)
            draw.text((233,306),name,font=f,fill='#202020',anchor='lm')
        else: text(235,304,name,50,'#111111')
    text(847,305,"每题 2 分，单选题请涂满圆圈。",31,'#425261')
    line(404,'#405160',3)
    for i,(q,choices,key) in enumerate(questions):
        y=Y[i]
        text(103,y,f"{i+1:02d}",31,'#475868')
        text(176,y,q,36)
        text(1334,y,"2 分",23,'#607586','rm')
        for label,x,value in zip('ABCD',X,choices):
            sy=y+89
            draw.ellipse((x-26,sy-26,x+26,sy+26),outline='#222931',width=3)
            if label in picks[i]:
                draw.ellipse((x-23,sy-23,x+23,sy+23),fill='#202327')
            elif picks[i]=='light' and label=='A':
                draw.ellipse((x-18,sy-22,x+13,sy+21),fill='#bcbcbc')
            text(x+44,sy,f"{label}.  {value}",31)
        line(y+178)
    text(103,1530,"05",31,'#475868')
    text(176,1530,"写出方程 2x + 1 = 9 的解题步骤。",36)
    text(1334,1530,"2 分",23,'#607586','rm')
    if show:text(185,1660,show,44,'#344451')
    line(1740)
    line(1850)
    text(100,1940,"示例扫描件  /  非真实学生试卷",26,'#586c7c')
    text(1340,1940,f"样张  {n+1:02d}",26,'#586c7c','rm')
    buf=io.BytesIO(); im.save(buf,format='JPEG',quality=85);buf.seek(0)
    page = doc.new_page(width=W/2.4, height=H/2.4)
    page.insert_image(page.rect, stream=buf.getvalue())
if streaming:
    sys.stdout.buffer.write(doc.tobytes())
else:
    OUT.mkdir(exist_ok=True)
    target = OUT / 'sample.pdf'
    if not target.exists():
        target.write_bytes(doc.tobytes())
    layout_path = OUT / 'layout.json'
    if not layout_path.exists():
        layout_path.write_text(json.dumps(layout,ensure_ascii=False,indent=2)+chr(10), encoding='utf-8')
doc.close()
