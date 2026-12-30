// Display only usage reported by Harness. Do not estimate tokens from file size.
export function showUsage(stats) {
  const el=document.getElementById('usage')
  if(!stats){el.hidden=true;el.textContent='';return}
  const fmt=n=>n.toLocaleString('zh-CN')
  const parts=['本批模型调用 '+stats.calls+' 次']
  if(stats.reported){
    const qualifier=stats.reported<stats.calls?'（已回报 '+stats.reported+' 次）':''
    parts.push(fmt(stats.total)+' tokens'+qualifier+'，输入 '+fmt(stats.input)+' / 输出 '+fmt(stats.output))
    if(stats.cacheRead) parts.push('含服务端缓存读取 '+fmt(stats.cacheRead))
  }else if(stats.calls) parts.push('Harness 暂未回报用量')
  if(stats.pagesReused)parts.push('复用 '+stats.pagesReused+' 页转写')
  if(stats.gradesReused)parts.push('复用 '+stats.gradesReused+' 次评分')
  if(stats.keysReused)parts.push('复用 '+stats.keysReused+' 次答案提取')
  if(stats.sheetsReused)parts.push('复用 '+stats.sheetsReused+' 页裁图识别')
  el.hidden=stats.calls===0
  el.textContent=parts.join('　·　')
}
