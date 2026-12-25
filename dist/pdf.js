import * as pdf from './vendor/pdf.min.mjs'
pdf.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.mjs'
const $ = id => document.getElementById(id)
const canvas = document.querySelector('canvas'), sheet = $('sheet')
const hints={type:'Click to type a signature.',edit:'',white:'Drag to cover an area.',add:'Click to add text.'}
const files=[]
let active, doc, page = 1, tool = 'edit', history = [], busy = false
let background, picking=false, view, base, items, pending, drag

function controls() {
  for (const b of document.querySelectorAll('main button')) b.disabled = busy
  $('landing').hidden=!!active
  $('addFile').disabled=busy || files.length>=10
  $('all').hidden=files.length<2
  $('tabs').hidden=files.length<2
  const index=active?.pages.indexOf(page)
  $('prev').hidden=$('next').hidden=active?.pages.length===1
  $('prev').disabled=busy || !index
  $('next').disabled=busy || index===active?.pages.length-1
  $('delete').disabled=busy || active?.pages.length===1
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
  if(n<0){
    const bitmap=document.createElement('canvas')
    bitmap.width=1488
    bitmap.height=2105
    const ctx=bitmap.getContext('2d')
    ctx.fillStyle='white'
    ctx.fillRect(0,0,bitmap.width,bitmap.height)
    return {bitmap,clean:bitmap,v:{width:595,height:842},ops:{fnArray:[]}}
  }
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
    if (!op.box || op.fill || op.kind) continue
    ctx.save()
    ctx.beginPath()
    ctx.rect(...op.box)
    ctx.clip()
    ctx.resetTransform()
    ctx.drawImage(clean,0,0)
    ctx.restore()
  }
  for (const op of edits) {
    if(op.kind){drawObject(ctx,op,output===canvas);continue}
    if (op.fill) {
      ctx.fillStyle = op.fill
      ctx.fillRect(...op.box)
    }
    if (op.text) {
      ctx.fillStyle = op.color

      ctx.save()
      ctx.direction=op.rtl?'rtl':'ltr'
      ctx.textAlign=op.align || (op.rtl?'right':'left')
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
  $('hint').textContent = hints[tool] ?? 'Drag on the page to place '+tool+'.'
  layoutPage()
  sheet.style.touchAction = isDrawing() ? 'none' : 'auto'
  document.querySelectorAll('[data-tool]').forEach(b=>b.setAttribute('aria-pressed',b.dataset.tool===tool))
  if (tool==='edit') {
    const available = [...items.filter(i=>!history.some(o=>o.page===page && o.original===i.text && (o.sourceX ?? o.x)===i.x && (o.sourceY ?? o.y)===i.y)),...visibleEdits(page).filter(o=>o.text)]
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

  }
  objectControls()
  controls()
}
async function show(n) {
  const {v,bitmap,clean,ops,source} = await render(n)
  const maps=glyphMaps(ops)
  const content = source?await source.getTextContent():{items:[]}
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
  originals=await readWidgets(source,v,n)
  base=bitmap
  background=clean
  view=v
  canvas.width=base.width
  canvas.height=base.height
  $('count').textContent=active.pages.length===1?'1':(active.pages.indexOf(n)+1)+' / '+active.pages.length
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
  choose('edit',false)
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
        files.push({file,doc:loaded,page:1,history:[],pages:Array.from({length:loaded.numPages},(_,i)=>i+1),angle:{},blank:0})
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
$('prev').onclick=()=>run('Loading…',()=>show(active.pages[active.pages.indexOf(page)-1]))
$('next').onclick=()=>run('Loading…',()=>show(active.pages[active.pages.indexOf(page)+1]))
function undoEdit(){return run('Undoing…',async()=>{
  const last=history.pop()
  if(last.snapshot){
    Object.assign(active,last.snapshot)
    return show(last.page)
  }
  if(last.page===page) refresh()
  else await show(last.page)
})}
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

let inline, suppressClick=false
document.addEventListener('pointerdown',e=>{
  suppressClick=false
  if(!inline || inline.bar.contains(e.target) || e.target===inline.field || e.target.closest('#targets button')) return
  finish(true)
  if(sheet.contains(e.target)) suppressClick=true
},true)

function finish(save){
  if(!inline) return
  const {item,field,observer,format,bar}=inline
  inline=null
  bar.remove()
  observer.disconnect()
  field.remove()
  let result=item
  if(save && (field.value!==item.text || format.changed) && (field.value || item.text)){
    const {color,size,family,style}=format
    const op={...item,color,size,family,style,embedded:format.custom?null:item.embedded,page,text:field.value,original:item.original ?? item.text}
    if(history.includes(item)) op.replaces=item
    const original=item.original ?? item.text
    const reference=typeset(op,op.text).font===typeset(item,original).font?item:{...item,embedded:null}
    const originalWidth=lengthOf(reference,original.split('\n')[0])
    op.sourceWidth=item.sourceWidth ?? item.width
    op.stretch=!original?(item.stretch || 1):original.includes('\n')?1:Math.min(1.3,Math.max(.75,op.sourceWidth/originalWidth || 1))
    op.width=Math.max(1,...op.text.split('\n').map(t=>lengthOf(op,t)*op.stretch))
    op.sourceY=item.sourceY ?? item.y
    op.y=format.y
    op.align=format.align
    op.url=format.url
    op.destination=format.destination
    op.frameWidth=format.width
    op.frameX=format.x
    const ratio=op.align==='right'?1:op.align==='center'?0.5:0
    op.anchor=format.x+ratio*format.width
    op.x=op.anchor-ratio*op.width
    if(!item.text && /[֐-ࣿ]/.test(op.text)){
      op.rtl=true
      op.align='right'
      op.anchor=Math.min(view.width,format.x+op.width)
      op.frameX=op.anchor-op.frameWidth
      op.x=op.anchor-op.width
    }
    history.push(op)
    result=op
  }
  refresh()
  return result
}
function editLine(item,button){
  const field=document.createElement('textarea')
  const color=item.color || ink(item)
  const observer=new ResizeObserver(layout)
  const format={x:item.frameX ?? item.x,y:item.y,width:item.frameWidth ?? item.width,
    align:item.align || (item.rtl?'right':'left'),url:item.url,destination:item.destination,color,size:item.size,family:item.family || 'Arial',style:item.style || ''}
  const bar=makeFormatBar(format,field,layout)
  inline={item,field,observer,format,bar}
  field.value=item.text
  field.wrap='off'
  field.spellcheck=false
  field.dir=item.rtl?'rtl':'ltr'
  field.setAttribute('aria-label','Edit PDF text')
  field.style.cssText='all:initial;position:absolute;box-sizing:border-box;resize:none;overflow:auto;padding:0;margin:0;border:0;outline:none;background:transparent;white-space:pre;scrollbar-width:none;z-index:2'
  function layout(){
    const k=sheet.clientWidth/view.width
    const {color,size,style,family}=format
    const font=style+size*k+'px '+family
    measure.font=font
    const lines=field.value.split('\n')
    const ratio=format.align==='right'?1:format.align==='center'?0.5:0
    const anchor=(format.x+ratio*format.width)*k
    const w=Math.min(view.width*k,Math.max(format.width*k,24,...lines.map(t=>measure.measureText(t).width))+3)
    Object.assign(field.style,{font,color,direction:field.dir,textAlign:format.align,
      left:(anchor-ratio*w)+'px',top:(format.y-size*.95)*k+'px',
      width:w+'px',lineHeight:size*k*1.2+'px',height:Math.ceil(lines.length*size*k*1.2+2)+'px'})
    const r=field.getBoundingClientRect()
    bar.style.left=Math.max(0,Math.min(innerWidth-bar.offsetWidth,r.left))+'px'
    bar.style.top=scrollY+(r.top>65?r.top-bar.offsetHeight-6:r.bottom+4)+'px'
  }
  // Clear the previous rendering while typing, without recording an edit.
  paint(canvas,base,view,page,background,[...history,{...item,page,text:'',replaces:item}])
  if(button) button.style.visibility='hidden'
  field.oninput=layout
  field.onkeydown=e=>{
    if(e.isComposing) return
    if(e.key==='Escape' || (e.key==='Enter' && !e.shiftKey)){
      e.preventDefault()
      finish(e.key==='Enter')
    }
  }
  field.onblur=e=>{if(e.relatedTarget && !bar.contains(e.relatedTarget)) finish(true)}
  sheet.append(field)
  observer.observe(sheet)
  layout()
  field.focus({preventScroll:true})
  field.select()
}
function point(e) {
  const r=sheet.getBoundingClientRect()
  let u=(e.clientX-r.left)/r.width,v=(e.clientY-r.top)/r.height
  for(let i=0;i<(active.angle[page]||0);i+=90) [u,v]=[v,1-u]
  return {x:Math.max(0,Math.min(1,u))*view.width,y:Math.max(0,Math.min(1,v))*view.height}
}
sheet.onclick=e=>{
  if(suppressClick || !['add','edit','type'].includes(tool) || e.target.closest('button,textarea,.widget,.placed') || inline) return
  const {x,y}=point(e)
  editLine({x,y:y+12,family:tool==='type'?'cursive':'Arial',size:tool==='type'?22:14,width:Math.min(110,view.width-x),text:'',color:'#151515'})
}
$('pick').onclick=()=>{
  if(picking) return refresh()
  picking=true
  $('pick').setAttribute('aria-pressed','true')
  $('hint').textContent='Tap the background color you want to use, then drag to cover.'
}
$('resetFill').onclick=()=>{$('fill').value='#ffffff';refresh()}
$('fill').oninput=refresh
sheet.onpointerdown=e=>{
  if(!isDrawing() || !e.isPrimary) return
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
  const box=rectangle(e)
  if(tool==='white'){ctx.fillStyle=$('fill').value;ctx.fillRect(...box)}
  else drawObject(ctx,object(box),true)
  ctx.strokeStyle='#278cff'
  ctx.strokeRect(...box)
}
sheet.onpointercancel=()=>{drag=null;refresh()}
sheet.onpointerup=e=>{
  if(!drag || !e.isPrimary) return
  let box=rectangle(e)
  drag=null
  if(tool==='image' && box[2]<3) box=[box[0],box[1],120,120*picture.height/picture.width]
  if(box[2]>1 && box[3]>1){
    const op=tool==='white'?{page,box,fill:$('fill').value}:object(box)
    if(tool==='link'){
      const value=$('url').value.trim()
      if(!/^https?:\/\/[^\s]+$/i.test(value) && !(Number.isInteger(+value) && active.pages[+value-1])){
        refresh()
        $('hint').textContent='Enter a full https:// address or a page number first.'
        return
      }
      if(/^\d+$/.test(value)) op.destination=active.pages[+value-1]
      else op.url=value
    }
    if(tool==='dropdown') op.options=$('choices').value.split(',').map(x=>x.trim()).filter(Boolean)
    history.push(op)
  }
  refresh()
}
let zoom=1,picture
function layoutPage(){
  if(!active || !view) return
  const angle=active.angle[page] || 0
  const sideways=angle%180
  const ratio=view.height/view.width
  const width=Math.min(1200,innerWidth*(innerWidth<650?.98:.91))*zoom
  const h=sideways?width/ratio:width*ratio
  Object.assign($('frame').style,{width:width+'px',height:h+'px'})
  Object.assign(sheet.style,{width:(sideways?h:width)+'px',height:(sideways?width:h)+'px'})
  sheet.style.setProperty('--angle',angle+'deg')
}
window.addEventListener('resize',layoutPage)
for(const [id,factor] of [['plus',1.2],['minus',1/1.2]]) $(id).onclick=()=>{
  zoom=Math.min(3,Math.max(.4,zoom*factor))
  layoutPage()
}
for(const id of ['insert','delete','left','right']) $(id).onclick=()=>run('Updating page…',async()=>{
  const {angle,pages}=active,index=pages.indexOf(page)
  history.push({page,snapshot:{pages:[...pages],angle:{...angle}}})
  if(id==='insert'){
    pages.splice(index,0,--active.blank)
    await show(active.blank)
  }else if(id==='delete'){
    pages.splice(index,1)
    await show(pages[Math.min(index,pages.length-1)])
  }else{
    angle[page]=((angle[page]||0)+(id==='left'?270:90))%360
    layoutPage()
  }
})
function isDrawing(){return !['add','edit','type'].includes(tool)}
const fields=['field','multiline','dropdown','checkbox','radio']
function object(box){
  if(tool==='image'){
    const ratio=picture.height/picture.width
    box=[...box]
    box[2]=Math.min(box[2],box[3]/ratio,view.width-box[0],(view.height-box[1])/ratio)
    box[3]=box[2]*ratio
  }
  return {kind:tool,page,box,picture:tool==='image'?picture:null,
    color:$('stroke')?.value || '#1688ff',fillColor:$('solid')?.checked?$('inside').value:null}
}
function drawObject(ctx,op,preview){
  const {kind,box:[x,y,w,h],color}=op
  ctx.save()
  ctx.strokeStyle=color
  ctx.fillStyle=color
  ctx.lineWidth=1.3
  ctx.beginPath()
  if(kind==='image') ctx.drawImage(op.picture,x,y,w,h)
  else if(kind==='highlight'){
    ctx.globalAlpha=.42
    ctx.globalCompositeOperation='multiply'
    ctx.fillRect(x,y,w,h)
  }else if(kind==='link' || fields.includes(kind)){
    if(preview){
      ctx.fillStyle='#178afa25'
      ctx.fillRect(x,y,w,h)
      ctx.setLineDash([3,2])
      ctx.strokeRect(x,y,w,h)
    }
  }else{
    if(kind==='ellipse') ctx.ellipse(x+w/2,y+h/2,w/2,h/2,0,0,Math.PI*2)
    else if(kind==='rectangle') ctx.rect(x,y,w,h)
    else if(kind==='check'){
      ctx.moveTo(x,y+h*.55);ctx.lineTo(x+w*.35,y+h);ctx.lineTo(x+w,y)
    }else if(kind==='cross'){
      ctx.moveTo(x,y);ctx.lineTo(x+w,y+h);ctx.moveTo(x+w,y);ctx.lineTo(x,y+h)
    }else{
      const baseline=y+h*(kind==='underline'?1:.5)
      ctx.moveTo(x,baseline);ctx.lineTo(x+w,baseline)
    }
    if(op.fillColor){ctx.fillStyle=op.fillColor;ctx.fill()}
    ctx.stroke()
  }
  ctx.restore()
}
function addInteractive(out,target,ops,targets){
  const {PDFName,PDFString,rgb}=PDFLib
  for(const op of ops){
    const [x,top,width,height]=op.box,y=target.getHeight()-top-height
    if(op.kind==='link'){
      const destination=targets.get(op.destination)
      if(!op.url && !destination) continue
      const action=op.url?{A:{S:'URI',URI:PDFString.of(op.url)}}:{Dest:[destination.ref,PDFName.of('Fit')]}
      target.node.addAnnot(out.context.register(out.context.obj({
        Type:'Annot',Subtype:'Link',Rect:[x,y,x+width,y+height],Border:[0,0,0],...action
      })))
    }else if(fields.includes(op.kind)){
      // Field rectangles are expressed in the unrotated page's coordinate system.
      const form=out.getForm(),name='input_'+crypto.randomUUID()
      const options={x,y,width,height,borderWidth:1,borderColor:rgb(.35,.42,.5)}
      if(op.kind==='radio'){
        const key='options_'+op.page+'_'+(op.group || 'new').replaceAll('.','_')
        const group=form.getFieldMaybe(key) || form.createRadioGroup(key)
        group.addOptionToPage(name,target,options)
        if(op.value) group.select(name)
      }else{
        const f=op.kind==='checkbox'?form.createCheckBox(name):op.kind==='dropdown'?form.createDropdown(name):form.createTextField(name)
        if(op.kind==='dropdown') f.addOptions(op.options)
        if(op.kind==='multiline') f.enableMultiline()
        if(op.value && op.kind==='checkbox') f.check()
        if(op.value && op.kind==='dropdown') f.select(op.value)
        if(op.value && ['field','multiline'].includes(op.kind)) f.setText(op.value)
        f.addToPage(target,options)
      }
    }
  }
}
async function exportPdf({file,doc,history,pages,angle}){
  const bytes=new Uint8Array(await file.arrayBuffer())
  if(!history.length) return bytes
  const out=await PDFLib.PDFDocument.create()
  const original=await PDFLib.PDFDocument.load(bytes)
  const targets=new Map(),interactive=new Map()
  for(const n of pages){
    const edits=visibleEdits(n,history).filter(o=>!o.snapshot)
    const widgets=edits.filter(o=>o.kind==='link' || fields.includes(o.kind))
    const textLinks=edits.filter(o=>o.text && (o.url || o.destination))
    for(const o of textLinks) widgets.push({kind:'link',url:o.url,destination:o.destination,
      box:[o.x,o.y-o.size,o.width,o.size*1.2*o.text.split('\n').length]})
    if(n>0 && edits.length){
      const source=await doc.getPage(n)
      const originalFields=await readWidgets(source,source.getViewport({scale:1}),n)
      for(const field of originalFields) if(!widgets.some(w=>w.originalId===field.originalId)) widgets.push(field)
    }
    // Keep values that the standard PDF form font cannot encode legible.
    const flattened=widgets.filter(o=>fields.includes(o.kind) &&
      /[^\x00-\x7f]/.test([o.value,...(o.options || [])].join('')))
    const src=n>0?original.getPage(n-1):null
    let target
    if(src && (!edits.length || (!textLinks.length && !flattened.length && !widgets.some(o=>o.originalId) && edits.length===widgets.length && !src.getRotation().angle && !src.getCropBox().x && !src.getCropBox().y))){
      const [copy]=await out.copyPages(original,[n-1])
      target=out.addPage(copy)
    }else if(!src && !edits.length) target=out.addPage([595,842])
    else{
      const {v,bitmap,clean}=await render(n,doc)
      paint(bitmap,bitmap,v,n,clean,history)
      const ctx=bitmap.getContext('2d')
      for(const op of flattened){
        const [x,y,w,h]=op.box
        ctx.save()
        ctx.fillStyle='white'
        ctx.fillRect(x,y,w,h)
        ctx.fillStyle='#141414'
        const lines=String(op.value || '').split('\n')
        const size=Math.min(14,h/(1.3*lines.length))
        ctx.font=size+'px Arial'
        ctx.direction=/[\u0590-\u08ff]/.test(op.value)?'rtl':'ltr'
        ctx.textAlign='start'
        lines.forEach((line,i)=>ctx.fillText(line,ctx.direction==='rtl'?x+w-1:x+1,y+size*(1+i*1.2),Math.max(1,w-2)))
        ctx.restore()
      }
      const png=await new Promise(resolve=>bitmap.toBlob(resolve))
      const image=await out.embedPng(await png.arrayBuffer())
      target=out.addPage([v.width,v.height])
      target.drawImage(image,{width:v.width,height:v.height})
    }
    if(angle[n]) target.setRotation(PDFLib.degrees((target.getRotation().angle+angle[n])%360))
    targets.set(n,target)
    interactive.set(n,widgets.filter(o=>!flattened.includes(o)))
  }
  for(const [n,widgets] of interactive) addInteractive(out,targets.get(n),widgets,targets)
  return out.save()
}
function makeFormatBar(format,field,layout){
  const bar=document.createElement('div')
  bar.id='inlineTools'
  bar.setAttribute('role','toolbar')
  bar.setAttribute('aria-label','Text formatting')
  const initial={...format}
  const popup=document.createElement('div')
  popup.className='formatPopup'
  popup.hidden=true
  function button(title,label,action){
    const el=document.createElement('button')
    el.title=title
    el.setAttribute('aria-label',title)
    el.innerHTML=label
    el.onclick=action
    el.onpointerdown=e=>e.preventDefault()
    bar.append(el)
    return el
  }
  function close(){
    popup.hidden=true
    popup.replaceChildren()
    bar.querySelectorAll('[aria-expanded]').forEach(el=>el.ariaExpanded='false')
  }
  function back(){
    close()
    field.focus({preventScroll:true})
  }
  function update(){
    format.changed=true
    format.custom=format.style!==initial.style || format.family!==initial.family
    layout()
  }
  function dropdown(title,label,render){
    const el=button(title,label+'<small>▾</small>',()=>{
      const wasOpen=el.ariaExpanded==='true'
      close()
      if(wasOpen) return back()
      el.ariaExpanded='true'
      popup.hidden=false
      popup.style.left='0px'
      render()
      const r=bar.getBoundingClientRect()
      popup.style.left=Math.min(innerWidth-r.left-popup.offsetWidth-5,Math.max(0,el.offsetLeft-10))+'px'
      popup.classList.toggle('above',r.top>popup.offsetHeight+10 || r.top>innerHeight-r.bottom)
    })
    el.ariaExpanded='false'
    return el
  }
  function option(label,action){
    const el=document.createElement('button')
    el.textContent=label
    el.onclick=()=>{action();update();back()}
    popup.append(el)
    return el
  }
  const bold=button('Bold','<b>B</b>',()=>toggle(bold))
  const italic=button('Italic','<i>I</i>',()=>toggle(italic))
  bold.ariaPressed=String(format.style.includes('700'))
  italic.ariaPressed=String(format.style.includes('italic'))
  function toggle(btn){
    btn.ariaPressed=String(btn.ariaPressed!=='true')
    format.style=(italic.ariaPressed==='true'?'italic ':'')+(bold.ariaPressed==='true'?'700 ':'')
    update()
    back()
  }
  dropdown('Alignment',icon('M3 5h18M3 10h12M3 15h18M3 20h10'),()=>{
    for(const side of ['left','center','right']){
      const item=option(side[0].toUpperCase()+side.slice(1),()=>format.align=side)
      item.ariaPressed=String(side===format.align)
    }
  })
  dropdown('Font size','T↕',()=>{
    const size=document.createElement('input')
    size.type='number'
    size.min=1
    size.max=500
    size.step=.5
    size.title='Size in points'
    size.value=+format.size.toFixed(2)
    size.oninput=()=>{if(+size.value>=1 && +size.value<=500){format.size=+size.value;update()}}
    popup.append(size)
    for(const n of [8,9,10,11,12,14,16,18,20,24,28,32,36,48,72]) option(String(n),()=>format.size=n)
    size.select()
  })
  dropdown('Font','Aa',()=>{
    for(const name of ['Original','Arial','Times New Roman','Georgia','Verdana','Courier New','Tahoma','Trebuchet MS','Calibri','Cambria','Segoe UI','cursive']){
      const family=name==='Original'?initial.family:name
      const el=option(name,()=>format.family=family)
      el.style.fontFamily=family
      el.ariaPressed=String(format.family===family)
    }
  })
  dropdown('Text color',icon('M12 3a9 9 0 1 0 0 18c4 0-2-6 3-6h3c5 0 4-12-6-12M6 12h1m1-5h1m4-1h1m2 4h1'),()=>{
    const palette=document.createElement('div')
    palette.className='swatches'
    for(const hex of ['000000','434343','777777','cccccc','ffffff','dc2626','f97316','eab308','16a34a','0891b2','2563eb','4338ca','9333ea','db2777','713f12']){
      const swatch=option('',()=>format.color='#'+hex)
      swatch.title='#'+hex
      swatch.style.background='#'+hex
      palette.append(swatch)
    }
    const color=document.createElement('input')
    color.title='Custom color'
    color.type='color'
    color.value=format.color
    color.oninput=()=>{format.color=color.value;update()}
    popup.append(palette,color)
    option('Original color',()=>format.color=initial.color)
  })
  const link=button('Link',icon(groups[1][1]),()=>{
    close()
    popup.hidden=false
    popup.classList.toggle('above',bar.getBoundingClientRect().top>145)
    popup.style.left='0px'
    const input=document.createElement('input')
    input.placeholder='https://… or page number'
    input.title='URL or page number'
    input.value=format.url || (format.destination?active.pages.indexOf(format.destination)+1:'')
    popup.append(input)
    const set=document.createElement('button')
    set.textContent='Apply link'
    set.onclick=()=>{
      const value=input.value.trim()
      const url=/^https?:\/\/[^\s]+$/i.test(value)?value:null
      const destination=/^\d+$/.test(value)?active.pages[+value-1]:null
      if(!url && !destination){
        input.setCustomValidity('Enter an http or https address or an existing page number.')
        return input.reportValidity()
      }
      Object.assign(format,{url,destination})
      link.ariaPressed='true'
      update()
      back()
    }
    input.oninput=()=>input.setCustomValidity('')
    input.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();e.stopPropagation();set.click()}}
    popup.append(set)
    option('Remove link',()=>{format.url=format.destination=null;link.ariaPressed='false'})
    input.select()
  })
  link.ariaPressed=String(!!(format.url || format.destination))
  const move=button('Move',icon('M12 2v20M2 12h20M8 6l4-4 4 4M8 18l4 4 4-4M6 8l-4 4 4 4M18 8l4 4-4 4'),back)
  move.style.touchAction='none'
  move.style.cursor='move'
  move.onpointerdown=e=>{
    e.preventDefault()
    close()
    move.setPointerCapture(e.pointerId)
    const start=point(e),x=format.x,y=format.y
    move.onpointermove=event=>{
      const p=point(event)
      format.x=Math.max(0,Math.min(view.width-format.width,x+p.x-start.x))
      format.y=Math.max(format.size,Math.min(view.height-format.size*.3,y+p.y-start.y))
      update()
    }
    move.onlostpointercapture=()=>{move.onpointermove=null}
  }
  button('Duplicate',icon('M8 8h13v13H8zM4 16H3V3h13v1'),()=>{
    if(!field.value) return
    const source=finish(true)
    const dy=source.size*1.3*source.text.split('\n').length
    const copy={...source,box:null,replaces:undefined,original:'',sourceX:undefined,sourceY:undefined,
      y:source.y+dy<view.height?source.y+dy:Math.max(source.size,source.y-dy)}
    history.push(copy)
    refresh()
    editLine(copy,[...$('targets').querySelectorAll('button')].at(-1))
  })
  button('Delete text',icon('M4 6h16M9 3h6M6 6l1 15h10l1-15M10 10v7m4-7v7'),()=>{
    field.value=''
    finish(true)
  })
  bar.append(popup)
  bar.onkeydown=e=>{
    if(e.key==='Escape' || e.key==='Enter'){e.preventDefault();back()}
  }
  field.addEventListener('pointerdown',close)
  field.addEventListener('keydown',e=>{
    if((e.ctrlKey || e.metaKey) && ['b','i'].includes(e.key.toLowerCase())){
      e.preventDefault()
      toggle(e.key.toLowerCase()==='b'?bold:italic)
    }
  })
  document.body.append(bar)
  return bar
}

function icon(path){
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="'+path+'"/></svg>'
}
$('delete').innerHTML=icon('M4 6h16M9 3h6M6 6l1 15h10l1-15M10 10v7m4-7v7')
for(const id of ['plus','minus']) $(id).innerHTML=icon('M16 16l5 5M7 10h6M17 10a7 7 0 1 1-14 0a7 7 0 1 1 14 0'+(id==='plus'?'M10 7v6':''))
const groups=[
 ['Text','M5 7V4h14v3M12 4v16m-4 0h8',{edit:'Edit text',add:'Add text'}],
 ['Links','M9 15l6-6M8 11l-3 3a4 4 0 0 0 6 6l3-3M16 13l3-3a4 4 0 0 0-6-6l-3 3',{link:'Link'}],
 ['Forms','M3 4h18v16H3zM6 9l2 2 4-4M14 9h4M6 15h12',{field:'Text field',multiline:'Multiline text',dropdown:'Dropdown',checkbox:'Checkbox',radio:'Radio choice',check:'Check mark',cross:'Cross'}],
 ['Images','M3 4h18v16H3zM3 17l6-6 5 5 3-3 4 4M16 8h1',{upload:'New image',reuse:'Use last image'}],
 ['Sign','M2 18q13-22 10-12T6 17q4-6 7-2t8-2M3 21h18',{draw:'Draw signature',type:'Type signature',upload:'Upload signature'}],
 ['Whiteout','M3 14L14 3l7 7-10 11H9zM8 9l7 7M9 21h12',{white:'Whiteout'}],
 ['Annotate','M4 16L17 3l4 4L8 20l-5 1zM14 6l4 4',{highlight:'Highlight',strike:'Strikethrough',underline:'Underline'}],
 ['Shapes','M7 3l5 9H2zM13 13h8v8h-8zM10 18a4 4 0 1 1-8 0 4 4 0 1 1 8 0',{rectangle:'Rectangle',ellipse:'Ellipse',line:'Horizontal line'}],
 ['Undo','M3 4v7h7M3 11c6-11 18-7 18 2a8 8 0 0 1-14 5',{undo:'Undo'}]
]
function closeMenus(){document.querySelectorAll('.menu').forEach(m=>m.hidden=true)}
for(const [name,path,options] of groups){
  const div=document.createElement('div'),btn=document.createElement('button')
  div.className='group'
  btn.innerHTML=icon(path)+name
  btn.dataset.name=name
  div.append(btn)
  $('tools').append(div)
  const keys=Object.keys(options)
  if(keys.length===1){
    if(name==='Undo') {btn.id='undo';btn.onclick=undoEdit}
    else btn.onclick=()=>choose(keys[0])
    continue
  }
  const menu=document.createElement('div')
  menu.hidden=true
  menu.className='menu'
  const arrow=document.createElement('button')
  if(name==='Text'){
    btn.onclick=()=>choose('edit')
    arrow.textContent='▾'
    arrow.title='Text options'
    div.append(arrow)
  }else btn.append(' ▾')
  div.append(menu)
  const toggle=name==='Text'?arrow:btn
  toggle.onclick=()=>{const open=menu.hidden;closeMenus();menu.hidden=!open}
  for(const k of keys){
    const entry=document.createElement('button')
    entry.textContent=options[k]
    entry.onclick=()=>choose(k)
    menu.append(entry)
  }
}
document.addEventListener('click',e=>{if(!e.target.closest('.group'))closeMenus()})
document.addEventListener('keydown',e=>{
  if(e.key==='Escape') closeMenus()
  if((e.ctrlKey || e.metaKey) && e.key==='z' && !inline && !busy && !e.target.matches('input,textarea')) $('undo').click()
})
function choose(k,repaint=true){
  closeMenus()
  if(k==='upload') return $('picture').click()
  if(k==='draw') return $('signature').showModal()
  if(k==='reuse' && !picture) return $('picture').click()
  tool=k==='reuse'?'image':k
  const context=$('context')
  context.replaceChildren()
  if(tool==='link') context.innerHTML='<label>URL or page <input id="url" placeholder="https://…" style="max-width:55vw;width:300px"></label>'
  if(tool==='dropdown') context.innerHTML='<label>Choices <input id="choices" value="Yes,No"></label>'
  if(['check','cross','highlight','strike','underline','line','rectangle','ellipse'].includes(tool)){
    context.innerHTML='<label>Color <input type="color" id="stroke" value="'+(tool==='highlight'?'#ffeb00':'#146ce0')+'"></label>'
    if(['rectangle','ellipse'].includes(tool)) context.innerHTML+='<label><input id="solid" type="checkbox"> Fill</label><input id="inside" title="Fill color" type="color" value="#ffffff">'
  }
  context.hidden=!context.childElementCount
  for(const [name,,options] of groups){
    if(name!=='Undo') document.querySelector('[data-name="'+name+'"]').setAttribute('aria-pressed',Object.hasOwn(options,k) || (k==='image' && name==='Images'))
  }
  if(repaint) refresh()
}
$('picture').onchange=async()=>{
  const file=$('picture').files[0]
  if(!file)return
  $('picture').value=''
  try{picture=await createImageBitmap(file);choose('image')}
  catch{$('status').textContent='Could not read this image. Try a PNG or JPEG.'}
}
const signature=$('signature'),pad=signature.querySelector('canvas'),pen=pad.getContext('2d')
let signing=false
function penPoint(e){
  const r=pad.getBoundingClientRect()
  return [(e.clientX-r.left)*pad.width/r.width,(e.clientY-r.top)*pad.height/r.height]
}
pad.onpointerdown=e=>{
  pad.setPointerCapture(e.pointerId)
  signing=true
  pen.lineWidth=4
  pen.lineCap='round'
  pen.beginPath()
  pen.moveTo(...penPoint(e))
}
pad.onpointermove=e=>{if(signing){pen.lineTo(...penPoint(e));pen.stroke()}}
pad.onpointerup=pad.onpointercancel=()=>signing=false
$('clear').onclick=()=>pen.clearRect(0,0,pad.width,pad.height)
signature.onclose=async()=>{
  if(signature.returnValue==='use'){
    signature.returnValue=''
    picture=await createImageBitmap(pad)
    choose('image')
  }
}
$('local').onclick=()=>{$('options').hidePopover();$('file').click()}
$('addFile').onclick=()=>$('file').click()
function openFiles(list){
  if(busy)return
  const transfer=new DataTransfer()
  for(const f of list) if(/\.pdf$/i.test(f.name)) transfer.items.add(f)
  $('file').files=transfer.files
  $('file').onchange()
}
$('empty').onclick=$('blank').onclick=async()=>{
  $('options').hidePopover()
  const blank=await PDFLib.PDFDocument.create()
  blank.addPage([595,842])
  openFiles([new File([await blank.save()],'Blank.pdf',{type:'application/pdf'})])
}
document.ondragover=e=>e.preventDefault()
document.ondrop=e=>{e.preventDefault();openFiles(e.dataTransfer.files)}
$('language').onclick=()=>{
  const ar=document.documentElement.lang==='en'
  document.documentElement.lang=ar?'ar':'en'
  $('language').textContent=ar?'English':'文 A　 متاح باللغة العربية'
  document.querySelector('h1 a').textContent=ar?'محرر PDF عبر الإنترنت':'Online PDF editor'
  document.querySelector('header p').textContent=ar?'عدّل ملفات PDF واملأها ووقّعها مجانًا':'Edit PDF files for free. Fill & sign PDF'
  $('openFile').querySelector('b').textContent=ar?'اختر ملف PDF':'Upload PDF file'
  $('blank').textContent=ar?'أو ابدأ بمستند فارغ':'or start with a blank document'
  $('privacy').textContent=ar?'تبقى ملفاتك على جهازك. يمكنك فتح ١٠ ملفات في وقت واحد.':'Files stay on your device. Open up to 10 PDFs together.'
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
function position(el,[x,y,w,h]){
  Object.assign(el.style,{position:'absolute',left:x/view.width*100+'%',top:y/view.height*100+'%',
    width:w/view.width*100+'%',height:h/view.height*100+'%'})
}
function imageControls(op){
  const el=document.createElement('div')
  el.className='placed'
  el.title='Drag to move or use the corner to resize'
  const handle=document.createElement('span')
  handle.title='Resize'
  el.append(handle)
  position(el,op.box)
  el.onpointerdown=e=>{
    e.stopPropagation()
    e.preventDefault()
    const origin=point(e),[x,y,w,h]=op.box
    const resizing=e.target===handle
    el.setPointerCapture(e.pointerId)
    let next
    el.onpointermove=event=>{
      const p=point(event),dx=p.x-origin.x,dy=p.y-origin.y
      const scale=Math.min((view.width-x)/w,(view.height-y)/h,Math.max(.05,1+(dx*w+dy*h)/(w*w+h*h)))
      const box=resizing?[x,y,w*scale,h*scale]:
        [Math.max(0,Math.min(view.width-w,x+dx)),Math.max(0,Math.min(view.height-h,y+dy)),w,h]
      next={...op,box,replaces:op}
      position(el,box)
      paint(canvas,base,view,page,background,[...history,next])
    }
    el.onpointerup=()=>{
      if(next) history.push(next)
      refresh()
    }
    el.onpointercancel=refresh
  }
  el.onclick=e=>e.stopPropagation()
  $('targets').append(el)
}
function fieldControl(op){
  const el=document.createElement(op.kind==='dropdown'?'select':op.kind==='multiline'?'textarea':'input')
  position(el,op.box)
  el.className='widget'
  el.setAttribute('aria-label',op.label || op.kind)
  if(op.kind==='checkbox' || op.kind==='radio'){
    el.type=op.kind
    if(op.kind==='radio') el.name=op.group || 'options_'+page
    el.checked=!!op.value
  }else{
    if(op.kind==='dropdown') for(const option of op.options) el.add(new Option(option,option))
    el.value=op.value || ''
    el.dir='auto'
  }
  el.onclick=e=>e.stopPropagation()
  el.onchange=()=>{
    const value=['checkbox','radio'].includes(op.kind)?el.checked:el.value
    op={...op,value,replaces:op}
    history.push(op)
    controls()
  }
  $('targets').append(el)
}
let originals=[]
async function readWidgets(source,v,n){
  const originals=[]
  if(!source) return originals
  for(const a of await source.getAnnotations()){
    if(a.hidden) continue
    const [l,t,r,b]=v.convertToViewportRectangle(a.rect)
    const box=[Math.min(l,r),Math.min(t,b),Math.abs(r-l),Math.abs(b-t)]
    if(a.subtype==='Link' && /^https?:\/\//i.test(a.url)){
      originals.push({kind:'link',url:a.url,box,page:n,originalId:a.id})
      continue
    }
    if(a.subtype!=='Widget' || a.readOnly || a.pushButton) continue
    const kind=a.checkBox?'checkbox':a.radioButton?'radio':a.fieldType==='Tx'?(a.multiLine?'multiline':'field'):a.combo?'dropdown':null
    if(!kind) continue
    const value=a.checkBox?a.fieldValue!=='Off' && !!a.fieldValue:a.radioButton?a.fieldValue===a.buttonValue:
      Array.isArray(a.fieldValue)?a.fieldValue[0]:a.fieldValue
    originals.push({kind,value,box,page:n,originalId:a.id,label:a.fieldName,group:a.radioButton?a.fieldName:null,
      options:a.options?.map(x=>x.displayValue) || []})
  }
  return originals
}
function objectControls(){
  const edits=visibleEdits(page)
  const remaining=originals.filter(op=>!edits.some(e=>e.originalId===op.originalId))
  if(tool==='link'){
    for(const op of [...remaining,...edits].filter(o=>o.kind==='link')){
      const el=document.createElement('button')
      position(el,op.box)
      el.title=op.url || 'Page '+(active.pages.indexOf(op.destination)+1)
      el.style.cssText+=';background:#108aff20;outline:1px dashed #1688ff;cursor:pointer'
      el.onpointerdown=e=>e.stopPropagation()
      el.onclick=()=>{
        const input=$('url')
        input.value=op.url || active.pages.indexOf(op.destination)+1
        input.select()
        $('hint').textContent='Change the address or page number and press Enter.'
        input.onkeydown=e=>{
          if(e.key!=='Enter') return
          const value=input.value.trim()
          const url=/^https?:\/\/[^\s]+$/i.test(value)?value:null
          const destination=!url && active.pages[+value-1]
          if(!url && !destination) return
          history.push({...op,url,destination,replaces:op})
          input.onkeydown=null
          refresh()
        }
      }
      $('targets').append(el)
    }
  }
  if(tool==='edit' || tool==='image') for(const op of edits) if(op.kind==='image') imageControls(op)
  if(tool!=='edit') return
  for(const op of remaining) if(fields.includes(op.kind)) fieldControl(op)
  for(const op of edits) if(fields.includes(op.kind)) fieldControl(op)
}
