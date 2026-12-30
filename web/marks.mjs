import strokes from './pen.json' with { type: 'json' }

// The same closed Bézier outlines, selection rule and pen widths are used by
// engine/worker.py. No fonts or randomly changing marks on repeated exports.
const palettes = {correct:'#04854a',incorrect:'#d11a2b',partial:'#d96e05',review:'#d96e05'}
const tick = 'M-1 0L-.32 .72L1 -.82'
const slash = 'M.2 -.8L.2 .8'
const polylines = {
  correct:tick,
  partial:tick+slash,
  incorrect:'M-.74 -.74L.74 .74M-.74 .74L.74 -.74',
  review:'M-.53 -.44L-.32 -.83L.27 -.83L.57 -.44L.42 -.14L0 .1L0 .33M0 .77L0 .82',
}
function penPath(page, i) {
  const index = (page*3 + i*5 + Math.floor(i/5)*2) % strokes.length
  const [start, ...curves] = strokes[index]
  return 'M'+start.join(' ')+'C'+curves.flat().join(' ')
}
function geometry(style, status, page, i) {
  const ink = style === 'handwritten' && (status === 'correct' || status === 'partial')
  return {
    ink: ink ? penPath(page,i) : null,
    line: ink ? (status === 'partial' ? slash : null) : polylines[status],
    color: ink && status === 'correct' ? '#d01a29' : palettes[status],
  }
}
function translation([x,y],w,h) {
  const size = Math.min(w,h)*.016, margin = size*1.3
  return [Math.min(w-margin,Math.max(margin,x*w)),Math.min(h-margin,Math.max(margin,y*h)),size]
}
export function canvasMark(ctx,style,status,page,i,mark) {
  const {ink,line,color}=geometry(style,status,page,i)
  const [x,y,size]=translation(mark,ctx.canvas.width,ctx.canvas.height)
  ctx.save()
  ctx.translate(x,y)
  ctx.scale(size,size)
  if (ink) {
    ctx.save()
    ctx.scale(.01,.01)
    ctx.fillStyle=color
    ctx.fill(new Path2D(ink+'Z'))
    ctx.restore()
  }
  if (line) {
    ctx.lineJoin=ctx.lineCap='round'
    const path=new Path2D(line)
    if(!ink){ctx.lineWidth=.42;ctx.strokeStyle='#fff';ctx.stroke(path)}
    ctx.lineWidth=ink ? .16 : .25
    ctx.strokeStyle=color
    ctx.stroke(path)
  }
  ctx.restore()
}
function svgPaths({ink,line,color}) {
  let out = ink ? '<path d="'+ink+'Z" fill="'+color+'" transform="scale(.01)"/>' : ''
  if (line) {
    const shape = '<path d="'+line+'" fill="none" stroke-linejoin="round" stroke-linecap="round" '
    if (!ink) out+=shape+'stroke="#fff" stroke-width=".42"/>'
    out+=shape+'stroke="'+color+'" stroke-width="'+(ink ? .16 : .25)+'"/>'
  }
  return out
}
export function svgMark(style,status,page,i,mark,image) {
  const w=image.naturalWidth,h=image.naturalHeight
  if(!w||!h)return ''
  const [x,y,size]=translation(mark,w,h)
  const transform='translate('+x*1000/w+' '+y*1000/h+') scale('+size*1000/w+' '+size*1000/h+')'
  return '<g transform="'+transform+'">'+svgPaths(geometry(style,status,page,i))+'</g>'
}
export function setupMarks() {
  const root = document.getElementById('markStyle')
  let value = 'classic'
  try {if(localStorage.getItem('papergrade.markStyle')==='handwritten')value='handwritten'} catch {}
  root.innerHTML = '<span>批改笔迹</span>'+[['classic','经典勾'],['handwritten','手写勾']].map(([style,label])=>
    '<button type="button" data-style="'+style+'"><svg viewBox="-1.4 -1.3 2.8 2.6" width="26" height="24" aria-hidden="true">'+
    svgPaths(geometry(style,'correct',0,1))+'</svg>'+label+'</button>').join('')
  function update() {
    for (const b of root.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.style === value))
  }
  update()
  root.onclick=event=>{
    const style = event.target.closest('button')?.dataset.style
    if(!style || style===value)return
    value=style
    try {localStorage.setItem('papergrade.markStyle',style)} catch {}
    update()
    root.dispatchEvent(new Event('change'))
  }
  return {get value(){return value}, get label(){return value==='classic'?'经典勾':'手写勾'}}
}
