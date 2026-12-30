"""Optional smoke test using a clean headless browser and a deterministic model."""
from pathlib import Path
import subprocess
import tempfile
import pymupdf
import zipfile
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
mock = """
import { startPaperGrade } from './server.mjs'
let i=0
const app=await startPaperGrade({reader:async(kind,input)=>{
  if(kind==='key'){
    if(!input.text.includes('标准答案'))throw Error('DOCX text missing')
    return {items:['A','B'].map((key,i)=>({id:String(i+1),kind:'choice',max:2,key}))}
  }
  const row=(id,answer)=>({id,answer,state:'clear',x:.6,y:.2*Number(id)})
  const pages=[
    {name:'虚构甲',first:true,items:[row('1','A')]},
    {name:'',first:false,items:[row('2','A')]},
    {name:'虚构乙',first:true,items:[row('1','A'),row('2','B')]}
  ]
  return pages[i++]
}})
console.log(app.url)
process.stdin.once('data',async()=>{await app.close();process.exit(0)})
"""
chrome = Path(r'C:\Program Files\Google\Chrome\Application\chrome.exe')
proc = subprocess.Popen(['node','--input-type=module','-e',mock],cwd=root,stdin=subprocess.PIPE,stdout=subprocess.PIPE)
try:
    url=proc.stdout.readline().decode().strip()
    with tempfile.TemporaryDirectory() as d, sync_playwright() as pw:
        doc=Path(d)/'test.docx'
        with zipfile.ZipFile(doc,'w') as z:
            z.writestr('word/document.xml','<document><p><t>标准答案 1.A 2.B</t></p></document>'.encode())
        browser=pw.chromium.launch(executable_path=str(chrome) if chrome.exists() else None,headless=True)
        tab=browser.new_page(viewport={'width':1120,'height':820})
        tab.set_default_timeout(11000)
        errors=[]
        tab.on('pageerror', lambda err: errors.append(str(err)))
        tab.on("console", lambda msg: print("console",msg.text) if msg.type=='error' else None)
        try:
            tab.goto(url)
            # A standard Word table is resolved before any model call.
            local=Path(d)/'local.docx'
            table=[['题号','题型','标准答案','满分'],['1','选择题','B','2'],['2','唯一答案','cat','1.5']]
            xml='<document><body><tbl>'+''.join('<tr>'+''.join('<tc><p><r><t>'+v+'</t></r></p></tc>' for v in row)+'</tr>' for row in table)+'</tbl></body></document>'
            with zipfile.ZipFile(local,'w') as z:
                z.writestr('word/document.xml',xml.encode())
            tab.set_input_files('#paper',root/'engine/fixtures/sample.pdf')
            tab.set_input_files('#keyFile',local)
            tab.check('#allow')
            tab.click('#read')
            tab.wait_for_selector('#keyOk')
            assert '满分 3.5' in tab.inner_text('#keySum')
            assert '答案提取未调用模型' in tab.inner_text('#view')
            assert not tab.is_visible('#usage')
            tab.click('#back')
            tab.wait_for_selector('#preset')
            tab.click('#preset')
            tab.set_input_files('#paper',root/'engine/fixtures/sample.pdf')
            tab.set_input_files('#keyFile',doc)
            tab.check('#allow')
            tab.click('#read')
            tab.wait_for_selector('#keyOk')
            assert '2 题' in tab.inner_text('#keySum')
            tab.check('#keyOk')
            tab.click('#grade')
            tab.wait_for_selector('#sheet')
            classic='[data-style=classic]'
            handwritten='[data-style=handwritten]'
            assert tab.get_attribute(classic,'aria-pressed')=='true'
            tab.wait_for_selector('#waiting',state='hidden')
            before=tab.locator('#sheet').screenshot()
            tab.click(handwritten)
            assert tab.get_attribute(handwritten,'aria-pressed')=='true'
            after=tab.locator('#sheet').screenshot()
            assert before!=after
            tab.click(classic)
            assert before==tab.locator('#sheet').screenshot()
            tab.click(handwritten)
            tab.click('#rules')
            tab.click('#confirm [value=yes]')
            assert not tab.is_checked('#refresh')
            tab.check('#keyOk')
            tab.click('#grade')
            tab.wait_for_selector('#sheet')
            assert '复用 3 页转写' in tab.inner_text('#usage')
            tab.click('#next')
            tab.wait_for_selector('#first')
            assert not tab.is_checked('#first')
            tab.click('#plan')
            tab.wait_for_selector('#msg0')
            assert '满分4分' in tab.input_value('#msg0')
            assert '虚构甲' in tab.input_value('#msg0') and '虚构乙' in tab.input_value('#msg1')
            for i,count in enumerate((2,1)):
                with tab.expect_download() as download:
                    tab.click('#pdf'+str(i))
                with pymupdf.open(download.value.path()) as pdf:
                    assert len(pdf)==count
                    assert all('SCORE' in p.get_text() for p in pdf)
                    assert all('TOTAL' in p.get_text() for p in pdf)
                    assert any(part[0]=='c' for path in pdf[0].get_drawings() for part in path['items'])
            tab.click(classic)
            with tab.expect_download() as download:
                tab.click('#pdf0')
            with pymupdf.open(download.value.path()) as pdf:
                assert not any(part[0]=='c' for path in pdf[0].get_drawings() for part in path['items'])
            tab.click(handwritten)
            tab.goto(url.replace('/batch#','/#'))
            tab.click('#demo')
            assert tab.get_attribute(handwritten,'aria-pressed')=='true'
            tab.click('[data-act=scan]')
            tab.wait_for_selector('#student')
            assert tab.locator('#paint path[fill="#d01a29"]').count()>=1
            tab.click(classic)
            assert tab.locator('#paint path[fill="#d01a29"]').count()==0
            assert tab.locator('#paint path[stroke="#04854a"]').count()>=1
            tab.click(handwritten)
            for n in range(3):
                tab.wait_for_selector('#busy',state='hidden')
                tab.fill('#student','虚构学生'+str(n))
                for inp in tab.locator('input[data-score]').all():
                    if not inp.input_value(): inp.fill('1')
                tab.click('[data-act=save]')
                tab.wait_for_selector('#busy',state='hidden')
                if n<2: tab.click('[data-act=seek]')
            tab.click('[data-act=done]')
            with tab.expect_download() as download:
                tab.click('[data-act=export][data-v=page]')
            with pymupdf.open(download.value.path()) as pdf:
                assert len(pdf)==1
                assert any(part[0]=='c' for path in pdf[0].get_drawings() for part in path['items'])
            assert not errors,errors
            print('UI OK: Word, cached regrade, both pen styles in canvas, SVG, manual and class PDF, templates and private 2+1 PDFs')
        except Exception:
            print(tab.locator('body').inner_text()[:650])
            raise
        finally:
            browser.close()
finally:
    proc.communicate(input=b'X',timeout=10)
