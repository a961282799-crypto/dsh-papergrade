"""Run: python -B -m unittest discover -s engine -p 'test_*.py' -v"""
from base64 import b64decode
from copy import deepcopy
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image
import pymupdf as fitz

import worker

ROOT = Path(__file__).resolve().parent
FIX = ROOT / "fixtures"
SOURCE = str(FIX / "sample.pdf")
LAYOUT = json.loads((FIX / "layout.json").read_text(encoding="utf8"))


def cli(cmd, data, ok=True, env=None):
    proc = subprocess.run([sys.executable, "-B", str(ROOT / "worker.py"), cmd],
                          input=json.dumps(data).encode(), capture_output=True, env=env)
    response = json.loads(proc.stdout)
    if ok != (proc.returncode == 0):
        raise AssertionError((proc.returncode, proc.stderr, response))
    return response


class EngineChecks(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.result = cli("scan", dict(pdfPath=SOURCE, layout=LAYOUT))
        cls.pages = cls.result["pages"]

    def test_01_actual_image_only_scans(self):
        with fitz.open(SOURCE) as doc:
            self.assertEqual(len(doc), 3)
            for page in doc:
                self.assertEqual(page.get_text().strip(), "")
                self.assertTrue(page.get_images())
        self.assertEqual([p["page"] for p in self.pages], [0,1,2])
        self.assertTrue(all(p["nameNeedsReview"] for p in self.pages))
        self.assertIsNone(self.pages[2]["name"])
        items = self.pages[0]["items"]
        self.assertEqual([i["answer"] for i in items],["C","D","B","A",None])
        self.assertEqual([i["points"] for i in items],[2,0,2,2,None])
        self.assertEqual([i["status"] for i in items],["correct","incorrect","correct","correct","review"])
        self.assertEqual(items[4]["answerBox"], LAYOUT["items"][4]["answerBox"])

    def test_02_double_blank_and_faint_never_silently_zero(self):
        for page, item in ((1,1), (1,2), (2,3)):
            result = self.pages[page]["items"][item]
            self.assertEqual(result["status"], "review")
            self.assertIsNone(result["answer"])
            self.assertIsNone(result["points"])
            self.assertTrue(result["reason"])

    def test_03_ocr_not_a_hard_requirement(self):
        with patch.object(worker, "tesseract", return_value=(None, [])):
            result = worker.scan(dict(pdfPath=SOURCE, layout=LAYOUT))
        self.assertEqual(result["ocrLanguages"], [])
        self.assertTrue(all(p["name"] is None and p["nameNeedsReview"] for p in result["pages"]))
        self.assertEqual(result["pages"][0]["items"][0]["status"], "correct")

    def test_04_geometry_mismatch_and_page_override(self):
        layout = deepcopy(LAYOUT)
        layout["aspectRatio"] = 1.1
        layout["overrides"] = {"0":deepcopy(LAYOUT)}
        layout["overrides"]["0"]["items"][0]["key"]="A"
        pages = worker.scan(dict(pdfPath=SOURCE,layout=layout))["pages"]
        self.assertTrue(pages[1]["layoutMismatch"])
        self.assertTrue(all(x["status"] == "review" for x in pages[1]["items"]))
        self.assertFalse(pages[0]["layoutMismatch"])
        self.assertEqual(pages[0]["items"][0]["status"],"incorrect")

    def test_05_invalid_calibration_rejected(self):
        for kind in ["invalid_key","duplicate_id","outside","tiny","overlap"]:
            layout = deepcopy(LAYOUT)
            q = layout["items"][0]
            if kind=="invalid_key": q["key"]="Z"
            if kind=="duplicate_id": q["id"]="2"
            if kind=="outside": q["mark"]=[1.1,1.0]
            if kind=="tiny": q["options"]["B"]=[0,0,0,0]
            if kind=="overlap": q["options"]["C"]=q["options"]["B"]
            with self.assertRaises(ValueError):
                worker.prepare_layout(layout)

    def test_06_preview_and_crop_do_not_reveal_whole_page(self):
        with tempfile.TemporaryDirectory() as temp:
            preview = Path(temp)/"preview.png"
            meta = cli("preview",dict(pdfPath=SOURCE, page=0, outputPath=str(preview)))
            self.assertEqual(meta["pageCount"],3)
            with Image.open(preview) as im:
                self.assertEqual(im.size,(meta["width"],meta["height"]))
            response=cli("crop",dict(pdfPath=SOURCE,page=0,box=LAYOUT["nameBox"],maskBoxes=[LAYOUT["nameBox"]]))
            self.assertIsNone(response["text"])
            with Image.open(io.BytesIO(b64decode(response["dataUrl"].split(",")[1]))) as im:
                self.assertEqual(im.getextrema(),(255,255))
                self.assertLess(im.width,meta["width"])

    def test_07_export_only_one_reviewed_page_original_not_modified(self):
        original = Path(SOURCE).read_bytes()
        row = deepcopy(self.pages[0])
        row["items"][-1].update(status="partial", points=1)
        with tempfile.TemporaryDirectory() as d:
            target = str(Path(d)/"review.pdf")
            self.assertEqual(cli("render",dict(pdfPath=SOURCE,outputPath=target,pages=[row]))["pageCount"],1)
            with fitz.open(target) as doc:
                self.assertEqual(len(doc),1)
                page = doc[0]
                self.assertIn("7 of 10", page.get_text())
                self.assertIn("Source 001",page.get_text())
                self.assertEqual(len(page.get_images()),1)
                self.assertEqual(doc.embfile_count(),0)
                colors=[shape["color"] for shape in page.get_drawings() if shape["color"]]
                self.assertTrue(any(g > r and g > b for r,g,b in colors))
                self.assertTrue(any(r > .7 and g < .2 for r,g,b in colors))
                self.assertTrue(any(r > .7 and g > .3 and b < .1 for r,g,b in colors))
        self.assertEqual(Path(SOURCE).read_bytes(),original)

    def test_08_no_mislabeled_scores_or_overwrite(self):
        row=deepcopy(self.pages[0])
        with self.assertRaises(ValueError):
            worker.render(dict(pdfPath=SOURCE,outputPath=SOURCE,pages=[row]))
        row["items"][0]["points"]=0
        with tempfile.TemporaryDirectory() as temp:
            out=Path(temp)/"bad.pdf"
            with self.assertRaises(ValueError):
                worker.render(dict(pdfPath=SOURCE,outputPath=str(out),pages=[row]))
            self.assertFalse(out.exists())

    def test_09_bad_pdf_and_out_of_bounds_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp)/"not.pdf"
            path.write_bytes(b"%PDF-1.5\nNot a real PDF")
            self.assertIn("error",cli("preview",{"pdfPath":str(path)},ok=False))
        self.assertIn("error",cli("preview",{"pdfPath":SOURCE,"page":100},ok=False))
        self.assertIn("error",cli("crop",{"pdfPath":SOURCE,"box":[0,0,2,1]},ok=False))

    def test_10_same_page_size_different_layout(self):
        with tempfile.TemporaryDirectory() as temp, fitz.open(SOURCE) as doc:
            path = Path(temp) / 'another.pdf'
            page = doc.new_page(width=doc[0].rect.width, height=doc[0].rect.height)
            page.draw_rect((60, 40, 300, 660), fill=(0,0,0))
            doc.save(str(path))
            with patch.object(worker,"tesseract",return_value=(None, [])):
                result = worker.scan(dict(pdfPath=str(path),layout=LAYOUT))
            self.assertEqual([p["layoutMismatch"] for p in result["pages"]], [False,False,False,True])
            self.assertTrue(all(i["status"]=="review" for i in result["pages"][-1]["items"]))

    def test_11_ocr_smoke(self):
        if not self.result["ocrLanguages"]:
            self.skipTest("No local Tesseract")
        if 'eng' in self.result["ocrLanguages"]:
            self.assertEqual(self.pages[0]["name"],"LIN XIA")
        if 'chi_sim' in self.result["ocrLanguages"]:
            self.assertEqual(self.pages[1]["name"],"王小明")
        self.assertTrue(all(0<=r["nameConfidence"]<=1 for r in self.pages))


class RecognitionSheetChecks(unittest.TestCase):
    def sheet(self, layout=LAYOUT, page=0, include_name=False, path=SOURCE):
        # Model route must never rely on a local name or local classification.
        with patch.object(worker, "tesseract", side_effect=AssertionError("local OCR")):
            with patch.object(worker, "grade_item", side_effect=AssertionError("local grading")):
                return worker.recognition_sheet(dict(pdfPath=path, page=page, layout=layout,
                                                     includeName=include_name))

    def test_12_model_inputs_no_key_and_name_opt_in(self):
        first = self.sheet()
        other = deepcopy(LAYOUT)
        other["items"][0]["key"]="A"
        self.assertEqual(first, self.sheet(other))
        self.assertFalse(first["nameIncluded"])
        self.assertNotIn('"key"', json.dumps(first))
        named = cli("recognitionSheet",dict(pdfPath=SOURCE,layout=LAYOUT,page=0,includeName=True))
        self.assertTrue(named["nameIncluded"])
        self.assertNotEqual(named["dataUrl"],first["dataUrl"])
        self.assertGreater(named["height"],first["height"])
        self.assertEqual([r["ref"] for r in first["rows"]],["Q1","Q2","Q3","Q4","Q5"])
        self.assertEqual(first["rows"][0]["options"],["A","B","C","D"])
        self.assertEqual(first["rows"][4]["type"],"manual")
        self.assertTrue(first["rows"][4]["hasImage"])
        self.assertEqual(first["rows"][0]["type"],"choice")
        with Image.open(io.BytesIO(b64decode(first["dataUrl"].split(",")[1]))) as im:
            self.assertEqual(im.size,(first["width"],first["height"]))
            self.assertLess(im.height,1000)
            self.assertFalse(im.info)

    def test_13_manual_without_box_has_metadata_but_no_pixels(self):
        layout = deepcopy(LAYOUT)
        layout["items"]=[layout["items"][-1]]
        del layout["items"][0]["answerBox"]
        result = self.sheet(layout)
        self.assertFalse(result["rows"][0]["hasImage"])
        self.assertEqual(result["rows"][0]["id"],"5")
        self.assertIsNone(result["dataUrl"])
        self.assertFalse(result["nameIncluded"])
        self.assertTrue(self.sheet(layout, include_name=True)["dataUrl"])

    def test_14_reject_overlapping_or_excessive_crops(self):
        for box in (LAYOUT["nameBox"], [0,0,1,1]):
            for target in ["manual","choice"]:
                layout = deepcopy(LAYOUT)
                if target=="manual":
                    layout["items"][-1]["answerBox"]=box
                else:
                    layout["items"][0]["options"]["A"]=box
                with self.assertRaises(ValueError):
                    self.sheet(layout)
        layout = deepcopy(LAYOUT)
        layout["nameBox"]=None
        with self.assertRaises(ValueError):
            self.sheet(layout)
        with self.assertRaises(ValueError):
            self.sheet(include_name="true")

    def test_15_model_layout_mismatch_returns_no_pixels(self):
        layout = deepcopy(LAYOUT)
        layout["aspectRatio"]=1.0
        result = self.sheet(layout, include_name=True)
        self.assertTrue(result["layoutMismatch"])
        self.assertFalse(result["nameIncluded"])
        self.assertTrue(all(not row["hasImage"] for row in result["rows"]))
        self.assertIsNone(result["dataUrl"])
        with tempfile.TemporaryDirectory() as d, fitz.open(SOURCE) as doc:
            path = Path(d)/"other.pdf"
            p = doc.new_page(width=doc[0].rect.width,height=doc[0].rect.height)
            p.draw_rect((44,85,500,680),fill=(.1,.1,.1))
            doc.save(str(path))
            different = self.sheet(path=str(path),page=3)
        self.assertTrue(different["layoutMismatch"])
        self.assertIsNone(different["dataUrl"])

    def test_16_dense_page_model_bounds(self):
        items = []
        for i in range(40):
            y=.22+.018*i
            items.append(dict(id=str(i),key='A',maxPoints=2,mark=[.9,y],
                              options={letter:[.1+j*.07,y,.12+j*.07,y+.012]
                                       for j,letter in enumerate('ABCDEFGHIJ')}))
        layout = dict(nameBox=LAYOUT["nameBox"],items=items)
        dense = self.sheet(layout,include_name=True)
        self.assertEqual(len(dense["rows"]),40)
        self.assertLessEqual(max(dense["width"],dense["height"]),1600)
        self.assertLessEqual(len(dense["dataUrl"]),3*1024*1024)
        items.append(dict(id="41",type="manual",mark=[.9,.95],maxPoints=2))
        with self.assertRaisesRegex(ValueError,"40"):
            self.sheet(layout)

    def test_17_per_page_calibration_and_no_custom_labels(self):
        layout = deepcopy(LAYOUT)
        layout["overrides"]={"1":deepcopy(LAYOUT)}
        layout["overrides"]["1"]["items"]=[dict(id="手写答案",type="manual",
            mark=[.8,.75],maxPoints=2,answerBox=LAYOUT["items"][-1]["answerBox"])]
        result = self.sheet(layout,page=1)
        self.assertEqual(len(result["rows"]),1)
        self.assertEqual(result["rows"][0]["ref"],"Q1")
        self.assertEqual(result["rows"][0]["id"],"手写答案")
        layout["items"][0]["options"]["SECRET"]=layout["items"][0]["options"].pop("A")
        with self.assertRaises(ValueError):
            self.sheet(layout)


if __name__ == "__main__":
    unittest.main()
