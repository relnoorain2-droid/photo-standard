import * as pdf from './vendor/pdf.min.mjs'
pdf.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.mjs'
const $ = id => document.getElementById(id)
const canvas = document.querySelector('canvas'), sheet = $('sheet')
const dialog = document.querySelector('dialog')
const hints = {
  edit: 'Select highlighted text to replace it. Clear the text to erase it.',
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
  return {v, bitmap, clean}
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
      ctx.font = op.size + 'px Arial'
      op.text.split('\n').forEach((line,i)=>ctx.fillText(line,op.x,op.y+i*op.size*1.2))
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
    const available = [...items.filter(i=>!history.some(o=>o.page===page && o.original===i.text && o.x===i.x && o.y===i.y)),...visibleEdits(page).filter(o=>o.text)]
    for (const item of available) {
      const b = document.createElement('button')
      b.title = item.text
      const {x,y,size,text} = item
      const w = item.width || Math.max(...text.split('\n').map(s=>s.length))*size*.56
      Object.assign(b.style,{left:x/view.width*100+'%',top:(y-size*.9)/view.height*100+'%',
        width:Math.min(w,view.width-x)/view.width*100+'%',height:size*1.15*text.split('\n').length/view.height*100+'%'})
      b.onclick = ()=>edit(item)
      $('targets').append(b)
    }
    if (!available.length) $('hint').textContent = 'No horizontal text found. Use Whiteout and Add text on scans.'
  }
  controls()
}
async function show(n) {
  const {v,bitmap,clean} = await render(n)
  const content = await (await doc.getPage(n)).getTextContent()
  items = []
  for (const t of content.items) {
    if (!t.str?.trim()) continue
    const [a,b,c,d,x,y] = pdf.Util.transform(v.transform,t.transform)
    if (a<=0 || Math.abs(b)>.01 || d>=0) continue
    const size = Math.hypot(c,d), width = t.width*v.scale
    items.push({x,y,size,width,text:t.str,box:[x-.5,y-size*.88,width+1,size*1.12]})
  }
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
      const task=pdf.getDocument({data:new Uint8Array(await file.arrayBuffer()),useSystemFonts:true})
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
