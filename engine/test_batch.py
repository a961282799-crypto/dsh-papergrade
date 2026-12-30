import tempfile
from pathlib import Path
import unittest
import zipfile
import pymupdf
from documents import answer_document, page_image
from wechat import execute, choose
from worker import render


class Driver:
    def __init__(self, changed=False):
        self.events = []
        self.changed = changed

    def contacts(self, name):
        self.events.append("lookup")
        return [("英语虚构甲家长", 1), ("虚构乙爸爸", 2)]

    def open(self, row, title):
        self.events.append(("open", row))

    def check_chat(self, title):
        self.events.append("check")
        if self.changed:
            raise ValueError("标题变化")

    def send_pdf(self, title, file):
        self.events.append(("file", file.name))

    def send_text(self, title, message):
        self.events.append(("message", message))


class BatchTest(unittest.TestCase):
    def test_wechat(self):
        d = Driver()
        data = dict(name="虚构甲", send=False)
        self.assertEqual(execute(data, d)["title"], "英语虚构甲家长")
        self.assertEqual(d.events, ["lookup"])
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder)/"sample.pdf"
            file.write_bytes(b"%PDF-")
            data.update(send=True, file=str(file), expected="英语虚构甲家长", message="演示")
            changed = Driver(True)
            with self.assertRaises(ValueError):
                execute(data, changed)
            self.assertEqual(changed.events, ["lookup", ("open", 1), "check"])
            self.assertEqual(execute(data,d)["status"], "submitted")
            self.assertEqual(d.events[-4:], ["check", ("file","sample.pdf"), "check", ("message","演示")])

    def test_ambiguous(self):
        rows = [("初一张三家长", 1), ("初二张三妈妈", 2)]
        with self.assertRaises(ValueError):
            choose(rows,"张三","")
        self.assertEqual(choose(rows,"张三","初二张三妈妈")[1],2)
        with self.assertRaises(ValueError):
            choose(rows*2,"张三","初二张三妈妈")

    def test_docx_table(self):
        with tempfile.TemporaryDirectory() as folder:
            f = Path(folder)/"a.docx"
            with zipfile.ZipFile(f,"w") as z:
                z.writestr("word/document.xml",'<doc><p><t>英语</t></p><tbl><tr><tc><t>1</t></tc><tc><t>B</t></tc></tr></tbl></doc>'.encode())
            self.assertEqual(answer_document({"file":str(f)})["text"],"英语\n1\tB")

    def test_86_page_source(self):
        with tempfile.TemporaryDirectory() as folder:
            source,target = [str(Path(folder)/n) for n in ("input.pdf","student.pdf")]
            with pymupdf.open() as pdf:
                for i in range(86):
                    page=pdf.new_page()
                    page.insert_text((80,120), "Example page %d"%i)
                pdf.save(source)
            self.assertTrue(page_image({"pdfPath":source,"page":85})["image"].startswith("data:image/jpeg"))
            item=dict(id="1",maxPoints=1.5,points=1.5,status="correct",mark=[.7,.3])
            render(dict(pdfPath=source,outputPath=target,pages=[dict(page=p,items=[item]) for p in [84,85]]))
            with pymupdf.open(target) as pdf:
                self.assertEqual(len(pdf),2)
                self.assertIn("Source 085",pdf[0].get_text())
                self.assertIn("Source 086",pdf[1].get_text())
                self.assertTrue(all(p.get_drawings() for p in pdf))

    def test_mixed_word_content_falls_back(self):
        with tempfile.TemporaryDirectory() as folder:
            f = Path(folder)/"key.docx"
            rows = [["题号","题型","标准答案","满分"],["01","选择题","AB","1.5"]]
            table = "<tbl>" + "".join("<tr>" + "".join("<tc><p><t>"+v+"</t></p></tc>" for v in r) + "</tr>" for r in rows) + "</tbl>"
            for extra in ("", "<p><t>说明：特殊情况另计</t></p>", "<oMath/>", "<drawing/>"):
                with zipfile.ZipFile(f,"w") as z:
                    z.writestr("word/document.xml", ("<document><body>"+extra+table+"</body></document>").encode())
                self.assertEqual(answer_document({"file":str(f)})["table"],None if extra else rows[1:])

    def test_handwritten_outline_and_classic_scores(self):
        from worker import draw_mark
        with pymupdf.open() as doc:
            p=doc.new_page(width=440,height=560)
            for i in range(4):
                draw_mark(p,50+i*90,50,20,"correct","handwritten",3,i)
            paths=p.get_drawings()
            self.assertEqual(len(paths),4)
            self.assertTrue(all(path["type"]=="f" and len(path["items"])>=7 for path in paths))
            self.assertEqual(len({round(path["rect"].height,3) for path in paths}),4)
            for status in ("correct","incorrect","partial","review"):
                draw_mark(p,80,150,20,status)
                draw_mark(p,80,250,20,status,"classic")
            with self.assertRaisesRegex(ValueError,"笔迹"):
                render({"markStyle":"no-such-style"})
