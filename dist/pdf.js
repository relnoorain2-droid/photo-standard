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
let doc, bytes, page = 1, tool = 'edit', history = [], busy = false
let view, base, items, pending, drag

function controls() {
  for (const b of document.querySelectorAll('main button')) b.disabled = busy
  $('prev').disabled = busy || page <= 1
  $('next').disabled = busy || page >= doc?.numPages
  $('undo').disabled = busy || !history.length
  $('save').disabled = busy || !history.length
  sheet.inert = busy
}
async function run(message, task) {
  busy = true
  controls()
  $('status').textContent = message
  try {
    await task()
    $('status').textContent = ''
  } catch (error) {
    console.error(error)
    $('status').textContent = 'Could not finish. Try an unlocked PDF or a smaller file. ' + error.message
  } finally {
    busy = false
    controls()
  }
}
async function render(n) {
  const source = await doc.getPage(n)
  const v = source.getViewport({scale:1})
  const scale = Math.min(2.5, Math.sqrt(14000000 / (v.width*v.height)), 12000/Math.max(v.width,v.height))
  const bitmap = document.createElement('canvas')
  bitmap.width = Math.ceil(v.width*scale)
  bitmap.height = Math.ceil(v.height*scale)
  await source.render({canvas:bitmap, viewport:source.getViewport({scale})}).promise
  return {v, bitmap}
}
function visibleEdits(n) {
  const replaced = new Set(history.map(o=>o.replaces))
  return history.filter(o=>o.page===n && !replaced.has(o))
}
function paint(output, bitmap, v, n) {
  const ctx = output.getContext('2d')
  ctx.resetTransform()
  ctx.drawImage(bitmap,0,0)
  ctx.scale(output.width/v.width, output.height/v.height)
  for (const op of visibleEdits(n)) {
    if (op.box) {
      ctx.fillStyle = 'white'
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
  const {v,bitmap} = await render(n)
  const content = await (await doc.getPage(n)).getTextContent()
  items = []
  for (const t of content.items) {
    if (!t.str?.trim()) continue
    const [a,b,c,d,x,y] = pdf.Util.transform(v.transform,t.transform)
    if (a<=0 || Math.abs(b)>.01 || d>=0) continue
    const size = Math.hypot(c,d), width = t.width*v.scale
    items.push({x,y,size,width,text:t.str,box:[x-.5,y-size*.88,width+1,size*1.12]})
  }
  page=n
  base=bitmap
  view=v
  canvas.width=base.width
  canvas.height=base.height
  $('count').textContent=n+' / '+doc.numPages
  $('editor').hidden=false
  refresh()
}
$('openFile').onclick=()=>$('file').click()
$('file').onchange=()=>{
  const file=$('file').files[0]
  $('file').value=''
  if (!file || (history.length && !confirm('Discard current edits?'))) return
  run('Opening PDF…',async()=>{
    const data = new Uint8Array(await file.arrayBuffer())
    const loaded = await pdf.getDocument({data:data.slice(),useSystemFonts:true}).promise
    await doc?.destroy()
    doc=loaded
    bytes=data
    history=[]
    tool='edit'
    $('editor').hidden=true
    $('name').textContent=file.name
    await show(1)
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
function edit(item) {
  pending=item
  $('heading').textContent=item.text?'Edit text':'Add text'
  $('words').value=item.text || ''
  $('size').value=Number(item.size.toFixed(2))
  $('color').value=item.color || '#000000'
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
sheet.onpointerdown=e=>{
  if(tool!=='white' || !e.isPrimary) return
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
  ctx.fillStyle='white'
  ctx.strokeStyle='#235ee7'
  ctx.fillRect(...rectangle(e))
  ctx.strokeRect(...rectangle(e))
}
sheet.onpointercancel=()=>{drag=null;refresh()}
sheet.onpointerup=e=>{
  if(!drag || !e.isPrimary) return
  const box=rectangle(e)
  if(box[2]>1 && box[3]>1) history.push({page,box})
  drag=null
  refresh()
}
$('save').onclick=()=>run('Preparing download…',async()=>{
  const out=await PDFLib.PDFDocument.create()
  const original=await PDFLib.PDFDocument.load(bytes)
  for(let n=1;n<=doc.numPages;n++){
    if(!history.some(o=>o.page===n)){
      const [copy]=await out.copyPages(original,[n-1])
      out.addPage(copy)
      continue
    }
    const {v,bitmap}=await render(n)
    paint(bitmap,bitmap,v,n)
    const png=await new Promise(resolve=>bitmap.toBlob(resolve))
    const image=await out.embedPng(await png.arrayBuffer())
    out.addPage([v.width,v.height]).drawImage(image,{width:v.width,height:v.height})
  }
  const link=document.createElement('a')
  link.href=URL.createObjectURL(new Blob([await out.save()],{type:'application/pdf'}))
  link.download=$('name').textContent.replace(/\.pdf$/i,'')+'-edited.pdf'
  link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),60000)
})

