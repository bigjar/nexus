import {useLayoutEffect,useMemo,useRef,useState,type CSSProperties} from 'react'
import {ArtifactChart,type ArtifactChartData} from './ArtifactChart'
import {ConfirmDialog} from './InteractionSurface'
export type SpreadsheetCell={address:string;row:number;column:number;input:string;display:string;value:unknown;formula:boolean;error?:string|null;style_id?:string;style?:{bold?:boolean;italic?:boolean;underline?:boolean;font_size?:number;font_family?:string;color?:string;fill?:string;align?:string}}
export type SpreadsheetSheet={id:string;name:string;cells:SpreadsheetCell[];row_count:number;column_count:number;column_widths?:Record<number,number>;charts?:ArtifactChartData[]}
const MAX_ROWS=5000
const MAX_COLUMNS=256
const ROW_HEIGHT=28
const COLUMN_WIDTH=112
const ROW_HEADER_WIDTH=44
const BUFFER=4

function visibleRange(offset:number,size:number,step:number,total:number){
 const start=Math.min(total,Math.max(0,Math.floor(offset/step)-BUFFER))
 const end=Math.min(total,Math.ceil((offset+size)/step)+BUFFER)
 return {start,end,items:Array.from({length:Math.max(0,end-start)},(_,index)=>start+index+1)}
}

export const cellAddress=(row:number,column:number)=>{let name='';while(column>0){column--;name=String.fromCharCode(65+column%26)+name;column=Math.floor(column/26)}return name+row}
function coordinate(raw:string){const match=/^([A-Z]{1,3})([1-9][0-9]{0,3})$/.exec(raw.trim().toUpperCase());if(!match)return null;let column=0;for(const char of match[1])column=column*26+char.charCodeAt(0)-64;const row=Number(match[2]);return row<=MAX_ROWS&&column<=MAX_COLUMNS?{row,column,address:cellAddress(row,column)}:null}
function validateRange(raw:string):string{
 const trimmed=raw.trim().toUpperCase()
 if(!trimmed)return '请输入有效单元格或区域（例如 A1 或 A1:B4）'
 const parts=trimmed.split(':')
 if(parts.length>2)return '区域格式无效，应为 A1 或 A1:B4'
 const parsed=parts.map(coordinate)
 if(parsed.some(item=>!item))return '区域地址超出范围（有效范围 A1 至 IV5000）'
 if(parsed.length===2&&parsed[0]&&parsed[1]&&(parsed[0].row>parsed[1].row||parsed[0].column>parsed[1].column))return '区域起始单元格不能位于结束单元格之后'
 return ''
}
export function csvSource(rows:string[][],separator:string){return rows.map(row=>row.map(value=>value.includes(separator)||/["\r\n]/.test(value)?'"'+value.replaceAll('"','""')+'"':value).join(separator)).join('\n')+'\n'}
export function SpreadsheetGrid({sheets,editing,onCell,onOperation,shared=false,onReference}:{onReference?:(anchor:Record<string,unknown>)=>void;shared?:boolean;sheets:SpreadsheetSheet[];editing:boolean;onCell:(sheet:string,address:string,input:string)=>void;onOperation?:(operation:Record<string,unknown>)=>void}){
 const [sheetName,setSheetName]=useState(''),[range,setRange]=useState('A1:B4'),[chartType,setChartType]=useState('bar'),[chartTitle,setChartTitle]=useState('图表'),[bold,setBold]=useState(false),[fill,setFill]=useState('#ffffff'),[color,setColor]=useState('#000000'),[fontSize,setFontSize]=useState(11),[align,setAlign]=useState('left')
 const [sheetId,setSheetId]=useState(''),[selected,setSelected]=useState('A1'),[address,setAddress]=useState('A1'),[error,setError]=useState('')
 const [position,setPosition]=useState({top:0,left:0,width:640,height:336})
 const [location,setLocation]=useState<{row:number;column:number}|null>(null)
 const [referenceOpen,setReferenceOpen]=useState(false)
 const [deletingChart,setDeletingChart]=useState<{id:string;title:string}|null>(null)
 const viewport=useRef<HTMLDivElement>(null)
 const sheet=sheets.find(item=>item.id===sheetId)??sheets[0]
 const cells=useMemo(()=>new Map(sheet?.cells.map(cell=>[cell.address,cell])),[sheet?.cells])
 const current=cells.get(selected)
 const rows=Math.min(MAX_ROWS,Math.max(32,(sheet?.row_count??0)+8,location?.row??0))
 const columns=Math.min(MAX_COLUMNS,Math.max(12,(sheet?.column_count??0)+4,location?.column??0))
 const columnWidths=useMemo(()=>Array.from({length:columns},(_,index)=>{
  const width=sheet?.column_widths?.[index+1]
  return width&&Number.isFinite(width)?Math.min(1800,Math.max(24,Math.floor(width*7+5))):COLUMN_WIDTH
 }),[columns,sheet?.column_widths])
 const columnEnds=useMemo(()=>{
  let end=0
  return columnWidths.map(width=>end+=width)
 },[columnWidths])
 const visibleRows=visibleRange(position.top,position.height,ROW_HEIGHT,rows)
 const firstColumn=columnEnds.findIndex(end=>end>position.left)
 const lastColumn=columnEnds.findIndex(end=>end>=position.left+position.width-ROW_HEADER_WIDTH)
 const columnStart=Math.max(0,firstColumn-BUFFER)
 const columnEnd=lastColumn<0?columns:Math.min(columns,lastColumn+1+BUFFER)
 const visibleColumns=Array.from({length:columnEnd-columnStart},(_,index)=>columnStart+index+1)

 function measure(node:HTMLDivElement){
  setPosition(previous=>{
   const next={top:node.scrollTop,left:node.scrollLeft,width:node.clientWidth,height:node.clientHeight}
   return previous.top===next.top&&previous.left===next.left&&previous.width===next.width&&previous.height===next.height?previous:next
  })
 }
 useLayoutEffect(()=>{
  const node=viewport.current
  if(!node)return
  measure(node)
  const observer=new ResizeObserver(()=>measure(node))
  observer.observe(node)
  return ()=>observer.disconnect()
 },[sheet?.id])
 useLayoutEffect(()=>{
  const node=viewport.current
  if(!node||!location)return
  const top=(location.row-1)*ROW_HEIGHT,left=columnEnds[location.column-2]??0
  if(top<node.scrollTop||top+ROW_HEIGHT>node.scrollTop+node.clientHeight-ROW_HEIGHT)node.scrollTop=top
  if(left<node.scrollLeft||columnEnds[location.column-1]>node.scrollLeft+node.clientWidth-ROW_HEADER_WIDTH)node.scrollLeft=left
  measure(node)
 },[location,columnEnds])

 if(!sheet)return <p>没有工作表。</p>

 function selectCell(value:string){setSelected(value);setAddress(value)}
 function moveCell(row:number,column:number){
  const nextRow=Math.min(MAX_ROWS,Math.max(1,row))
  const nextColumn=Math.min(MAX_COLUMNS,Math.max(1,column))
  const nextAddress=cellAddress(nextRow,nextColumn)
  selectCell(nextAddress)
  setLocation({row:nextRow,column:nextColumn})
  requestAnimationFrame(()=>{
   requestAnimationFrame(()=>{
    viewport.current?.querySelector<HTMLElement>(`[data-cell="${nextAddress}"]`)?.focus({preventScroll:true})
   })
  })
 }
 function onCellKeyDown(event:React.KeyboardEvent<HTMLElement>,row:number,column:number,isInput:boolean){
  if(event.nativeEvent.isComposing)return
  if(event.key==='ArrowUp'){event.preventDefault();moveCell(row-1,column);return}
  if(event.key==='ArrowDown'){event.preventDefault();moveCell(row+1,column);return}
  if(event.key==='Enter'){event.preventDefault();moveCell(row+(event.shiftKey?-1:1),column);return}
  if(event.key==='ArrowLeft'){
   if(isInput){
    const input=event.currentTarget as HTMLInputElement
    if(input.selectionStart!==0||input.selectionEnd!==0)return
   }
   event.preventDefault();moveCell(row,column-1);return
  }
  if(event.key==='ArrowRight'){
   if(isInput){
    const input=event.currentTarget as HTMLInputElement
    if(input.selectionStart!==input.value.length||input.selectionEnd!==input.value.length)return
   }
   event.preventDefault();moveCell(row,column+1)
  }
 }
 function choose(value:string){
  const parsed=coordinate(value)
  if(!parsed){setError('地址范围为 A1 至 IV5000');return}
  setError('');selectCell(parsed.address);setLocation(parsed)
 }
 function selectSheet(id:string){
  if(sheet.id===id)return
  setSheetId(id);selectCell('A1');setLocation(null);setError('');setReferenceOpen(false)
  viewport.current?.scrollTo(0,0)
 }
 const operation=(kind:string,extra:Record<string,unknown>={})=>onOperation?.({kind,sheet:sheet.id,...extra})
 function applyRangeFormat(){
  const rangeError=validateRange(range)
  if(rangeError){setError(rangeError);return}
  if(!Number.isFinite(fontSize)||fontSize<6||fontSize>100){setError('区域字号须在 6 至 100 之间');return}
  setError('')
  operation('format_range',{range:range.trim().toUpperCase(),style:{bold,color,fill,font_size:fontSize,align}})
 }
 function insertChart(){
  const rangeError=validateRange(range)
  if(rangeError){setError(rangeError);return}
  setError('')
  operation('add_chart',{range:range.trim().toUpperCase(),title:chartTitle.trim()||'图表',chart_type:chartType})
 }
 return <section className="spreadsheet-grid" aria-label="可编辑电子表格">
  {editing&&onOperation?<details className="artifact-object-tools"><summary>{shared?'共享工作表、图表和区域格式':'工作表、图表和区域格式（立即保存）'}</summary><p>{shared?'结构进入共享操作日志；确认保存共享版本后写文件。新工作表需保存后重新加入才能编辑单元格。':'结构操作会立即保存并记录版本；有文字草稿时请先保存。'}图表首行作系列标题、首列作分类。</p><div className="artifact-controls"><label>工作表名称<input aria-label="工作表名称" value={sheetName} onChange={e=>setSheetName(e.target.value)}/></label><button type="button" disabled={!sheetName.trim()} onClick={()=>operation('add_sheet',{name:sheetName.trim()})}>添加工作表</button><button type="button" disabled={!sheetName.trim()} onClick={()=>operation('rename_sheet',{name:sheetName.trim()})}>重命名当前工作表</button><button type="button" disabled={sheets.length<2} onClick={()=>{if(window.confirm('删除当前工作表？引用它的公式将变为 #REF!，可通过版本历史恢复。'))operation('delete_sheet')}}>删除当前工作表</button></div><div className="artifact-controls"><label>区域<input aria-label="操作区域" value={range} onChange={e=>setRange(e.target.value.toUpperCase())}/></label><label><input aria-label="区域粗体" type="checkbox" checked={bold} onChange={e=>setBold(e.target.checked)}/>粗体</label><label>文字颜色<input aria-label="区域文字颜色" type="color" value={color} onChange={e=>setColor(e.target.value)}/></label><label>填充<input aria-label="区域填充颜色" type="color" value={fill} onChange={e=>setFill(e.target.value)}/></label><label>字号<input aria-label="区域字号" type="number" min="6" max="100" value={fontSize} onChange={e=>setFontSize(Number(e.target.value))}/></label><label>对齐<select aria-label="区域对齐" value={align} onChange={e=>setAlign(e.target.value)}><option value="left">左</option><option value="center">居中</option><option value="right">右</option></select></label><button type="button" onClick={applyRangeFormat}>应用区域格式</button></div><div className="artifact-controls"><label>图表标题<input aria-label="图表标题" value={chartTitle} onChange={e=>setChartTitle(e.target.value)}/></label><label>类型<select aria-label="图表类型" value={chartType} onChange={e=>setChartType(e.target.value)}>{[['bar','柱形'],['line','折线'],['pie','饼图'],['area','面积'],['scatter','散点']].map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></label><button type="button" onClick={insertChart}>插入图表</button></div></details>:null}{editing?<div className="spreadsheet-formula"><form onSubmit={event=>{event.preventDefault();choose(address)}}><label>单元格地址<input aria-label="单元格地址" value={address} onChange={event=>setAddress(event.target.value)}/></label><button>定位</button></form><label>{selected} 输入/公式<input aria-label="单元格输入或公式" value={current?.input||''} readOnly={!editing} onChange={event=>onCell(sheet.id,selected,event.target.value)}/></label><output aria-label="单元格计算结果">{current?.display||''}</output>{current?.error?<small role="status">{current.error}</small>:null}</div>:null}
  {error?<p role="alert">{error}</p>:null}
  <div className="spreadsheet-viewport" aria-label="工作表滚动区" ref={viewport} onScroll={event=>measure(event.currentTarget)}>
   <table aria-label={`${sheet.name} 单元格`} aria-rowcount={rows+1} aria-colcount={columns+1} style={{width:ROW_HEADER_WIDTH+columnEnds[columns-1]}}>
    <colgroup><col style={{width:ROW_HEADER_WIDTH}}/>{columnWidths.map((width,index)=><col key={index} style={{width}}/>)}</colgroup>
    <thead><tr aria-rowindex={1}><th className="spreadsheet-corner" aria-label="行号"/>
     {columnStart>0?<td aria-hidden="true" colSpan={columnStart}/>:null}
     {visibleColumns.map(column=><th key={column} scope="col" aria-colindex={column+1}>{cellAddress(1,column).slice(0,-1)}</th>)}
     {columnEnd<columns?<td aria-hidden="true" colSpan={columns-columnEnd}/>:null}
    </tr></thead>
    <tbody>
     {visibleRows.start>0?<tr aria-hidden="true" className="spreadsheet-spacer"><td colSpan={columns+1} style={{height:visibleRows.start*ROW_HEIGHT}}/></tr>:null}
     {visibleRows.items.map(row=><tr key={row} aria-rowindex={row+1}><th scope="row">{row}</th>
      {columnStart>0?<td aria-hidden="true" colSpan={columnStart}/>:null}
      {visibleColumns.map(column=>{
       const ref=cellAddress(row,column),cell=cells.get(ref),style=cell?.style
       return <td key={column} aria-colindex={column+1} title={cell?.error||cell?.input} className={ref===selected?'selected-cell':''}
        style={style?{fontWeight:style.bold?700:undefined,fontStyle:style.italic?'italic':undefined,textDecoration:style.underline?'underline':undefined,fontSize:style.font_size?style.font_size+'pt':undefined,fontFamily:style.font_family,color:style.color,backgroundColor:style.fill,textAlign:style.align as CSSProperties['textAlign']}:undefined}>
        {editing?<input data-cell={ref} aria-label={`${sheet.name} ${ref}`} value={cell?.input||''} onFocus={()=>selectCell(ref)} onKeyDown={event=>onCellKeyDown(event,row,column,true)} onChange={event=>onCell(sheet.id,ref,event.target.value)}/>:<button type="button" data-cell={ref} aria-label={`选择 ${sheet.name} ${ref}`} onKeyDown={event=>onCellKeyDown(event,row,column,false)} onClick={()=>selectCell(ref)}>{cell?.display||''}</button>}
       </td>
      })}
      {columnEnd<columns?<td aria-hidden="true" colSpan={columns-columnEnd}/>:null}
     </tr>)}
     {visibleRows.end<rows?<tr aria-hidden="true" className="spreadsheet-spacer"><td colSpan={columns+1} style={{height:(rows-visibleRows.end)*ROW_HEIGHT}}/></tr>:null}
    </tbody>
   </table>
  </div>
  {sheet.charts?.length?<details className="spreadsheet-charts" open={editing||undefined}><summary>图表 · {sheet.charts.length}</summary><div>{sheet.charts?.map(chart=><ArtifactChart key={chart.id} chart={chart} onReference={onReference?()=>onReference({kind:'spreadsheet_chart',sheet_id:sheet.id,chart_id:chart.id,title:chart.title}):undefined} onDelete={editing&&onOperation?()=>setDeletingChart({id:chart.id,title:chart.title}):undefined}/>)}</div></details>:null}
  {onReference&&referenceOpen?<div className="artifact-controls"><label>引用区域<input aria-label="引用工作表区域" value={range} onChange={e=>setRange(e.target.value.toUpperCase())}/></label><button onClick={()=>{const rangeError=validateRange(range);if(rangeError){setError(rangeError);return}onReference({kind:'spreadsheet_range',sheet_id:sheet.id,sheet_name:sheet.name,range:range.trim().toUpperCase()});setError('');setReferenceOpen(false)}}>引用工作表区域到提问</button></div>:null}
  <div className="spreadsheet-footer">
   <nav className="artifact-sections" aria-label="工作表">{sheets.map(item=><button type="button" key={item.id} aria-pressed={item.id===sheet.id} className={item.id===sheet.id?'selected':''} onClick={()=>selectSheet(item.id)}>{item.name}</button>)}</nav>
   {onReference?<button type="button" aria-expanded={referenceOpen} onClick={()=>{setReferenceOpen(value=>!value);setError('')}}>引用区域</button>:null}
  </div>
  <ConfirmDialog
   open={Boolean(deletingChart)}
   title="删除图表？"
   message={deletingChart?`确认删除图表“${deletingChart.title}”？此结构修改会立即保存，可通过版本历史恢复。`:''}
   confirmLabel="删除图表"
   danger
   onCancel={()=>setDeletingChart(null)}
   onConfirm={()=>{if(!deletingChart)return;const target=deletingChart;setDeletingChart(null);operation('delete_chart',{chart:target.id})}}
  />
 </section>
}
