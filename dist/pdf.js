import * as pdf from './vendor/pdf.min.mjs'
pdf.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.mjs'
const $ = id => document.getElementById(id)
const canvas = document.querySelector('canvas'), sheet = $('sheet')
const dialog = document.querySelector('dialog')
const hints = {
  edit: 'Click a line to edit in place. Enter or click outside to save · Esc to cancel · Shift+Enter for a new line.',
  add: 'Click where you want your text to start.',
  white: 'Drag a rectangle over the area to cover.'
}
const files=[]
let active, doc, page = 1, tool = 'edit', history = [], busy = false
let background, picking=false, view, base, items, pending, drag

function controls() {
  for (const b of document.querySelectorAll('main button')) b.disabled = busy
  $('prev').disabled = busy || page <= 1
  $('next').disabled = busy || page >= doc?.numPages
  $('undo').disabled = busy || !history.length
  $('save').disabled = busy || !active
  $('all').disabled = busy || !files.length
  $('openFile').disabled = busy || files.length>=10
  $('editor').inert=busy
  $('name').textContent=files.length+' / 10'
  $('details').hidden=!active
  $('filename').textContent=active ? active.file.name+(history.length?' · Edited':'') : ''
  for(const [i,b] of Array.from($('tabs').children).entries()){
    b.classList.toggle('edited',!!files[i].history.length)
    b.setAttribute('aria-pressed',files[i]===active)
  }
  sheet.inert = busy
}
async function run(message, task) {
  busy = true
  controls()
  $('status').textContent = message
  try {
    const message=await task()
    $('status').textContent = message || ''
  } catch (error) {
    console.error(error)
    $('status').textContent = 'Could not finish. Try an unlocked PDF or a smaller file. ' + error.message
  } finally {
    busy = false
    controls()
  }
}
async function render(n, doc=active.doc) {
  const source = await doc.getPage(n)
  const v = source.getViewport({scale:1})
  const scale = Math.min(2.5, Math.sqrt(14000000 / (v.width*v.height)), 12000/Math.max(v.width,v.height))
  const bitmap = document.createElement('canvas')
  bitmap.width = Math.ceil(v.width*scale)
  bitmap.height = Math.ceil(v.height*scale)
  await source.render({canvas:bitmap, viewport:source.getViewport({scale})}).promise

  // Render the same page without PDF text, retaining images and vector graphics.
  const clean = bitmap.cloneNode()
  const ops = await source.getOperatorList()
  const textOps = new Set([pdf.OPS.showText,pdf.OPS.showSpacedText,
    pdf.OPS.nextLineShowText,pdf.OPS.nextLineSetSpacingShowText])
  await source.render({canvas:clean, viewport:source.getViewport({scale}),
    operationsFilter:i=>!textOps.has(ops.fnArray[i])}).promise
  return {v, bitmap, clean, ops, source}
}
function visibleEdits(n, history=active.history) {
  const replaced = new Set(history.map(o=>o.replaces))
  return history.filter(o=>o.page===n && !replaced.has(o))
}
function paint(output, bitmap, v, n, clean=background, history=active.history) {
  const ctx = output.getContext('2d')
  ctx.resetTransform()
  ctx.drawImage(bitmap,0,0)
  ctx.scale(output.width/v.width, output.height/v.height)
  const edits=visibleEdits(n,history)
  for (const op of edits) {
    if (!op.box || op.fill) continue
    ctx.save()
    ctx.beginPath()
    ctx.rect(...op.box)
    ctx.clip()
    ctx.resetTransform()
    ctx.drawImage(clean,0,0)
    ctx.restore()
  }
  for (const op of edits) {
    if (op.fill) {
      ctx.fillStyle = op.fill
      ctx.fillRect(...op.box)
    }
    if (op.text) {
      ctx.fillStyle = op.color

      ctx.save()
      ctx.direction=op.rtl?'rtl':'ltr'
      ctx.textAlign=op.rtl?'right':'left'
      ctx.translate(op.anchor ?? op.x,op.y)
      ctx.scale(op.stretch || 1,1)
      for(const [i,line] of op.text.split('\n').entries()){
        const run=typeset(op,line)
        ctx.font=run.font
        ctx.fillText(run.value,0,i*op.size*1.2)
      }
      ctx.restore()
    }
  }
}
function refresh() {
  paint(canvas,base,view,page)
  $('targets').replaceChildren()
  picking=false
  $('fillTools').hidden=tool!=='white'
  $('pick').setAttribute('aria-pressed','false')
  $('hint').textContent = hints[tool]
  sheet.style.touchAction = tool==='white' ? 'none' : 'auto'
  document.querySelectorAll('[data-tool]').forEach(b=>b.setAttribute('aria-pressed',b.dataset.tool===tool))
  if (tool==='edit') {
    const available = [...items.filter(i=>!history.some(o=>o.page===page && o.original===i.text && (o.sourceX ?? o.x)===i.x && o.y===i.y)),...visibleEdits(page).filter(o=>o.text)]
    for (const item of available) {
      const b = document.createElement('button')
      b.title = item.text
      const {x,y,size,text} = item
      const w = item.width || Math.max(...text.split('\n').map(s=>s.length))*size*.56
      Object.assign(b.style,{left:x/view.width*100+'%',top:(y-size*.9)/view.height*100+'%',
        width:Math.min(w,view.width-x)/view.width*100+'%',height:size*1.15*text.split('\n').length/view.height*100+'%'})
      b.style.backgroundColor='transparent'
      b.onpointerdown=e=>{if(inline) e.preventDefault()}
      b.onclick = ()=>{finish(true);editLine(item,b)}
      $('targets').append(b)
    }
    if (!available.length) $('hint').textContent = 'No horizontal text found. Use Whiteout and Add text on scans.'
  }
  controls()
}
async function show(n) {
  const {v,bitmap,clean,ops,source} = await render(n)
  const maps=glyphMaps(ops)
  const content = await (await doc.getPage(n)).getTextContent()
  items = []
  for (const t of content.items) {
    if (!t.str?.trim()) continue
    const [a,b,c,d,x,y] = pdf.Util.transform(v.transform,t.transform)
    if (a<=0 || Math.abs(b)>.01 || d>=0) continue
    const size = Math.hypot(c,d), width = t.width*v.scale
    const f=source.commonObjs.has(t.fontName)?source.commonObjs.get(t.fontName):null
    const name=(f?.name || '').replace(/^[A-Z]{6}\+/,'')
    const family=name.replace(/[-,](Bold|Regular|Italic|Oblique|Medium|Light|Roman).*$/i,'').replace(/MT$/,'').replace(/[^\w -]/g,'')
    const fallback=/times|georgia|cambria/i.test(name)?'"Times New Roman"':/courier/i.test(name)?'"Courier New"':content.styles[t.fontName]?.fontFamily || 'sans-serif'
    const style=(f?.italic || /italic|oblique/i.test(name)?'italic ':'')+(f?.bold || /bold|black/i.test(name)?'700 ':'')
    items.push({x,y,size,width,text:t.str.replace(/[\uFB50-\uFDFF\uFE70-\uFEFC]/gu,c=>c.normalize('NFKC')),rtl:t.dir==='rtl',style,
      family:(family?'"'+family+'", ':'')+fallback,
      embedded:f?.data && !f.disableFontFace ? f.loadedName:null,map:maps.get(t.fontName)})
  }
  items=groupLines(items)
  active.page=page=n
  base=bitmap
  background=clean
  view=v
  canvas.width=base.width
  canvas.height=base.height
  $('count').textContent=n+' / '+doc.numPages
  $('editor').hidden=false
  refresh()
}
$('openFile').onclick=()=>$('file').click()
function rebuildTabs(){
  $('tabs').replaceChildren(...files.map((entry,i)=>{
    const button=document.createElement('button')
    button.textContent=i+1
    button.title=entry.file.name
    button.setAttribute('aria-label',(i+1)+' '+entry.file.name)
    button.onclick=()=>run('Opening PDF…',()=>selectFile(entry))
    return button
  }))
}
async function selectFile(entry){
  active=entry
  doc=entry?.doc
  history=entry?.history || []
  tool='edit'
  drag=pending=null
  $('editor').hidden=true
  if(entry) await show(entry.page)
  else {
    base=background=items=null
    canvas.width=0
    $('targets').replaceChildren()
  }
}
$('file').onchange=()=>{
  const selected=Array.from($('file').files)
  $('file').value=''
  if(!selected.length) return
  if(files.length+selected.length>10){
    $('status').textContent='You can add '+(10-files.length)+' more PDFs. Close a tab to make room.'
    return
  }
  run('Opening PDFs…',async()=>{
    const start=files.length, skipped=[]
    for(const [i,file] of selected.entries()){
      $('status').textContent='Opening '+(i+1)+' of '+selected.length+'…'
      const task=pdf.getDocument({data:new Uint8Array(await file.arrayBuffer()),useSystemFonts:true,fontExtraProperties:true})
      try {
        const loaded=await task.promise
        await loaded.getPage(1)
        files.push({file,doc:loaded,page:1,history:[]})
      } catch {
        await task.destroy()
        skipped.push(file.name)
      }
    }
    rebuildTabs()
    if(files[start]) await selectFile(files[start])
    if(skipped.length) return 'Could not open these files. Check that they are unlocked PDFs. '+skipped.join(', ')
  })
}
$('remove').onclick=()=>{
  if(history.length && !confirm('Close '+active.file.name+' and discard its edits?')) return
  run('Closing…',async()=>{
    const index=files.indexOf(active)
    const [removed]=files.splice(index,1)
    rebuildTabs()
    await removed.doc.destroy()
    await selectFile(files[index] || files.at(-1))
  })
}
for (const b of document.querySelectorAll('[data-tool]')) b.onclick=()=>{tool=b.dataset.tool;refresh()}
$('prev').onclick=()=>run('Loading…',()=>show(page-1))
$('next').onclick=()=>run('Loading…',()=>show(page+1))
$('undo').onclick=()=>run('Undoing…',async()=>{
  const last=history.pop()
  if(last.page===page) refresh()
  else await show(last.page)
})
function hex(rgb) {
  return '#'+Array.from(rgb,c=>c.toString(16).padStart(2,'0')).join('')
}
function ink(item) {
  if (!item.box) return '#000000'
  const sx=base.width/view.width, sy=base.height/view.height
  const x=Math.max(0,Math.floor(item.x*sx)), y=Math.max(0,Math.floor((item.y-item.size*.8)*sy))
  const w=Math.min(base.width-x,Math.ceil(item.width*sx),1200)
  const h=Math.min(base.height-y,Math.ceil(item.size*sy),600)
  if(w<=0 || h<=0) return '#000000'
  const pixels=c=>c.getContext('2d').getImageData(x,y,w,h).data
  const a=pixels(base), b=pixels(background)
  let best=0, color='#000000'
  for(let i=0;i<a.length;i+=4){
    const delta=Math.abs(a[i]-b[i])+Math.abs(a[i+1]-b[i+1])+Math.abs(a[i+2]-b[i+2])
    if(delta>best){best=delta;color=hex(a.subarray(i,i+3))}
  }
  return color
}
// PDF.js may remap embedded glyphs to private code points. Only reuse a
// mapping when the whole line is covered. Arabic needs browser shaping.
function glyphMaps(ops){
  const maps=new Map(),stack=[]
  let map
  for(const [i,fn] of ops.fnArray.entries()){
    if(fn===pdf.OPS.save) stack.push(map)
    if(fn===pdf.OPS.restore) map=stack.pop()
    if(fn===pdf.OPS.setFont){
      const id=ops.argsArray[i][0]
      if(!maps.has(id)) maps.set(id,new Map())
      map=maps.get(id)
    }
    if(map && fn===pdf.OPS.showText){
      for(const g of ops.argsArray[i][0]){
        if(g?.unicode?.length===1 && g.fontChar && g.isInFont!==false) map.set(g.unicode,g.fontChar)
      }
    }
  }
  return maps
}
const measure=document.createElement('canvas').getContext('2d')
function typeset(op,text){
  const px=op.size+'px '
  if(op.embedded && op.map && /^[\x20-\x7e]+$/.test(text) && [...text].every(c=>op.map.has(c))){
    return {font:px+'"'+op.embedded+'"',value:[...text].map(c=>op.map.get(c)).join('')}
  }
  return {font:(op.style || '')+px+(op.family || 'Arial'),value:text}
}
function lengthOf(op,text){
  const run=typeset(op,text)
  measure.font=run.font
  return measure.measureText(run.value).width
}
function groupLines(parts){
  const rows=[],lines=[]
  for(const p of parts.sort((a,b)=>a.y-b.y)){
    const row=rows.at(-1)
    if(row && Math.abs(row[0].y-p.y)<.22*Math.min(row[0].size,p.size)) row.push(p)
    else rows.push([p])
  }
  for(const row of rows){
    let group
    for(const p of row.sort((a,b)=>a.x-b.x)){
      const prev=group?.at(-1),gap=prev && p.x-prev.x-prev.width
      if(!prev || Math.abs(prev.size-p.size)>.25*p.size || gap>1.25*Math.max(prev.size,p.size) || gap<-.4*p.size){
        group=[]
        lines.push(group)
      }
      group.push(p)
    }
  }
  return lines.map(group=>{
    const first=group[0],last=group.at(-1),x=first.x,right=last.x+last.width
    const main=group.reduce((a,b)=>a.width>=b.width?a:b)
    const rtl=group.some(p=>p.rtl && /\p{Script=Arabic}|\p{Script=Hebrew}/u.test(p.text))
    if(rtl){
      group.reverse()
      // A sequence of Latin words or digits retains its visual order in RTL.
      for(let i=0;i<group.length;){
        if(group[i].rtl){i++;continue}
        let end=i+1
        while(end<group.length && !group[end].rtl) end++
        group.splice(i,end-i,...group.slice(i,end).reverse())
        i=end
      }
    }
    let text=''
    for(const [i,p] of group.entries()){
      const prev=group[i-1]
      const gap=prev && Math.max(prev.x-p.x-p.width,p.x-prev.x-prev.width)
      if(gap>.13*main.size && !/\s$/.test(text) && !/^\s/.test(p.text)) text+=' '
      text+=p.text
    }
    const {size,y}=main,width=right-x
    return {...main,x,width,text,rtl,anchor:rtl?right:x,sourceX:x,
      box:[x-.6,y-size*.97,width+1.2,size*1.3]}
  })
}

let inline
function finish(save){
  if(!inline) return
  const {item,field,color,observer}=inline
  inline=null
  observer.disconnect()
  field.remove()
  if(save && field.value!==item.text){
    const op={...item,color,page,text:field.value,original:item.original ?? item.text}
    if(history.includes(item)) op.replaces=item
    const original=item.original ?? item.text
    const reference=typeset(op,op.text).font===typeset(item,original).font?item:{...item,embedded:null}
    const originalWidth=lengthOf(reference,original.split('\n')[0])
    op.sourceWidth=item.sourceWidth ?? item.width
    op.stretch=original.includes('\n')?1:Math.min(1.3,Math.max(.75,op.sourceWidth/originalWidth || 1))
    op.width=Math.max(1,...op.text.split('\n').map(t=>lengthOf(op,t)*op.stretch))
    op.x=op.rtl?op.anchor-op.width:item.x
    history.push(op)
  }
  refresh()
}
function editLine(item,button){
  const field=document.createElement('textarea')
  const color=item.color || ink(item)
  const anchor=item.anchor ?? item.x
  const observer=new ResizeObserver(layout)
  inline={item,field,color,observer}
  field.value=item.text
  field.wrap='off'
  field.spellcheck=false
  field.dir=item.rtl?'rtl':'ltr'
  field.setAttribute('aria-label','Edit PDF text')
  field.style.cssText='all:initial;position:absolute;box-sizing:border-box;resize:none;overflow:auto;padding:0;margin:0;border:0;outline:1px solid #235ee7;background:transparent;white-space:pre;scrollbar-width:none;z-index:2'
  function layout(){
    const k=sheet.clientWidth/view.width
    const font=(item.style || '')+item.size*k+'px '+(item.family || 'Arial')
    measure.font=font
    const lines=field.value.split('\n')
    const w=Math.min((item.rtl?anchor:view.width-anchor)*k,Math.max(item.width*k,24,...lines.map(t=>measure.measureText(t).width))+4)
    Object.assign(field.style,{font,color,direction:field.dir,textAlign:item.rtl?'right':'left',
      left:(anchor*k-(item.rtl?w:0))+'px',top:(item.y-item.size*.95)*k+'px',
      width:w+'px',lineHeight:item.size*k*1.2+'px',height:Math.ceil(lines.length*item.size*k*1.2+2)+'px'})
  }
  // Clear the previous rendering while typing, without recording an edit.
  paint(canvas,base,view,page,background,[...history,{...item,page,text:'',replaces:item}])
  button.style.visibility='hidden'
  field.oninput=layout
  field.onkeydown=e=>{
    if(e.isComposing) return
    if(e.key==='Escape' || (e.key==='Enter' && !e.shiftKey)){
      e.preventDefault()
      finish(e.key==='Enter')
    }
  }
  field.onblur=()=>finish(true)
  sheet.append(field)
  observer.observe(sheet)
  layout()
  field.focus({preventScroll:true})
  field.select()
}
function edit(item) {
  pending=item
  $('heading').textContent=item.text?'Edit text':'Add text'
  $('words').value=item.text || ''
  $('size').value=Number(item.size.toFixed(2))
  $('color').value=item.color || ink(item)
  dialog.showModal()
  $('words').select()
}
$('cancel').onclick=()=>dialog.close()
dialog.querySelector('form').onsubmit=e=>{
  e.preventDefault()
  const size=+$('size').value
  const op={...pending,original:pending.original || pending.text,page,size,color:$('color').value,text:$('words').value}
  if (!pending.text) op.y+=size*.85
  op.width=Math.max(...op.text.split('\n').map(t=>lengthOf(op,t)))
  if (history.includes(pending)) {
    history.push({...op,replaces:pending})
  } else if(op.text || op.box) history.push(op)
  dialog.close()
  refresh()
}
function point(e) {
  const r=sheet.getBoundingClientRect()
  return {x:Math.max(0,Math.min(1,(e.clientX-r.left)/r.width))*view.width,
          y:Math.max(0,Math.min(1,(e.clientY-r.top)/r.height))*view.height}
}
sheet.onclick=e=>{if(tool==='add') edit({...point(e),size:14})}
$('pick').onclick=()=>{
  if(picking) return refresh()
  picking=true
  $('pick').setAttribute('aria-pressed','true')
  $('hint').textContent='Tap the background color you want to use, then drag to cover.'
}
$('resetFill').onclick=()=>{$('fill').value='#ffffff';refresh()}
$('fill').oninput=refresh
sheet.onpointerdown=e=>{
  if(tool!=='white' || !e.isPrimary) return
  if(picking){
    const {x,y}=point(e)
    const pixel=canvas.getContext('2d').getImageData(Math.min(canvas.width-1,x*canvas.width/view.width),Math.min(canvas.height-1,y*canvas.height/view.height),1,1)
    $('fill').value=hex(pixel.data.subarray(0,3))
    refresh()
    return
  }
  sheet.setPointerCapture(e.pointerId)
  drag=point(e)
}
function rectangle(e) {
  const {x,y}=point(e)
  return [Math.min(x,drag.x),Math.min(y,drag.y),Math.abs(x-drag.x),Math.abs(y-drag.y)]
}
sheet.onpointermove=e=>{
  if(!drag || !e.isPrimary) return
  paint(canvas,base,view,page)
  const ctx=canvas.getContext('2d')
  ctx.fillStyle=$('fill').value
  ctx.strokeStyle='#235ee7'
  ctx.fillRect(...rectangle(e))
  ctx.strokeRect(...rectangle(e))
}
sheet.onpointercancel=()=>{drag=null;refresh()}
sheet.onpointerup=e=>{
  if(!drag || !e.isPrimary) return
  const box=rectangle(e)
  if(box[2]>1 && box[3]>1) history.push({page,box,fill:$('fill').value})
  drag=null
  refresh()
}
async function exportPdf({file,doc,history}){
  const bytes=new Uint8Array(await file.arrayBuffer())
  if(!history.length) return bytes
  const out=await PDFLib.PDFDocument.create()
  const original=await PDFLib.PDFDocument.load(bytes)
  for(let n=1;n<=doc.numPages;n++){
    if(!history.some(o=>o.page===n)){
      const [copy]=await out.copyPages(original,[n-1])
      out.addPage(copy)
      continue
    }
    const {v,bitmap,clean}=await render(n,doc)
    paint(bitmap,bitmap,v,n,clean,history)
    const png=await new Promise(resolve=>bitmap.toBlob(resolve))
    const image=await out.embedPng(await png.arrayBuffer())
    out.addPage([v.width,v.height]).drawImage(image,{width:v.width,height:v.height})
  }
  return out.save()
}
function filename(entry){
  const name=entry.file.name.replace(/[\\/:*?"<>|]/g,'_')
  return entry.history.length ? name.replace(/\.pdf$/i,'')+'-edited.pdf' : name
}
function download(data,name,type){
  const link=document.createElement('a')
  link.href=URL.createObjectURL(new Blob([data],{type}))
  link.download=name
  link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),60000)
}
$('save').onclick=()=>run('Preparing download…',async()=>{
  download(await exportPdf(active),filename(active),'application/pdf')
})
$('all').onclick=()=>run('Preparing ZIP…',async()=>{
  const archive={}
  for(const [i,entry] of files.entries()){
    $('status').textContent='Preparing '+(i+1)+' of '+files.length+' · '+entry.file.name
    archive[String(i+1).padStart(2,'0')+'-'+filename(entry)]=await exportPdf(entry)
  }
  download(fflate.zipSync(archive,{level:0}),'PDFs.zip','application/zip')
})
