import { createHash } from 'node:crypto';
import { reopenReceipt } from './kit-receipt.js';
import { notesBatchFromBytes, resolveStationInspections,
  type InspectionNote, type NoteBatch } from '../desk/reinspection.js';
import { readNotesDocument } from '../desk/notes-file.js';

const LEGACY=Buffer.from('KDX1');
const MAGIC=Buffer.from('KDX2');
const HASH=32;
const MAX_PICK=16;
const MAX_BYTES=3*1024*1024;
const MAX_NOTES=230_000;
const MAX_FILES=16;

/** 一个展台要发出的材料：凭据、复检文件（可多份）和可选备注。 */
export interface ShowItem {
  station:string;
  receipt:Buffer;
  /** 复检文件原始字节；也可以直接给出复检单数组（旧调用方式）。 */
  notes?:Buffer[]|unknown[];
  /** 直接给出的复检单，仅用于兼容旧调用。 */
  noteList?:unknown[];
}

export interface ShowOptions {
  /** 允许只发出确有依据的部件；默认要求整件都能展示。 */
  partial?:boolean;
}

function hash(data:Buffer) {
  return createHash('sha256').update(data).digest();
}

function validateStation(station:string) {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(station)) {
    throw new RangeError('展台接收点无效');
  }
  return station;
}

function lengths(a:number,b:number) {
  const bytes=Buffer.alloc(8);
  bytes.writeUInt32LE(a,0);
  bytes.writeUInt32LE(b,4);
  return bytes;
}

/** 把一组复检文件读成来源批次；坏文件只损失自己的尾部。 */
export function readNoteBatches(station:string, files:Buffer[]) {
  const batches:NoteBatch[]=[];
  for (const raw of files) {
    const doc=readNotesDocument(raw);
    batches.push(notesBatchFromBytes(station,raw,doc.damage,doc.notes as never[]));
  }
  return batches;
}

/** 复检材料：Buffer 是文件字节，其余按复检单数组处理。 */
function splitNotes(value:Buffer[]|unknown[]|undefined) {
  const files:Buffer[]=[];
  const direct:unknown[]=[];
  for (const entry of value??[]) {
    if (Buffer.isBuffer(entry)) {
      files.push(entry);
    } else {
      direct.push(entry);
    }
  }
  return {files,direct};
}

function inspect(item:ShowItem) {
  const opened=reopenReceipt(item.receipt);
  const station=validateStation(item.station);
  const {files,direct}=splitNotes(item.notes);
  const batches=readNoteBatches(station,files);
  const carried=[...direct,...(item.noteList??[])];
  const unique:unknown[]=[];
  const seen=new Set<string>();
  for (const note of carried) {
    const key=JSON.stringify(note);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(note);
    }
  }
  const added:NoteBatch[]=unique.length
    ?[{station,notes:unique as never[],damage:null}]:[];
  const view=resolveStationInspections(opened.intake,opened.plan,opened.outcome,[...batches,...added]);
  return {station,edition:opened.plan.edition,receipt:opened.receipt,view,
    files:files.map(raw=>({bytes:raw.length,digest:hash(raw).toString('hex')}))};
}

function notesFor(inspection:ReturnType<typeof inspect>, carried:unknown) {
  return Buffer.from(JSON.stringify({
    digest:inspection.view.digest,
    legacyDigest:inspection.view.legacyDigest,
    sendable:inspection.view.sendable,
    withheld:inspection.view.withheld,
    conflicts:inspection.view.conflicts,
    damage:inspection.view.damage,
    files:inspection.files,
    notes:carried,
  }));
}

/**
 * 发出一份展台交接件。
 *
 * 每个站点只带自己确有依据的部件：默认要求全部部件都被最近一次复检
 * 放行并且没有同名冲突；partial 时随件列出 sendable，资格不足的部件
 * 留在 withheld 里不发。复检文件按原样归档，接收端可独立重算。
 * 某个站点没有可发材料时只跳过该站，不影响其他站点的正常发件；
 * 如果所有站点都没有可发材料，则整包退回。
 */
export function buildShow(items:ShowItem[], options:ShowOptions = {}) {
  if (!Array.isArray(items) || !items.length || items.length>MAX_PICK) {
    throw new RangeError('展台交接件数量超出范围');
  }
  const partial=options.partial===true;
  const inspected=items.map(item=>({item,inspection:inspect(item)})).sort((a,b)=>
    a.item.station.localeCompare(b.item.station,'en') || a.inspection.edition-b.inspection.edition);
  if (!partial) {
    // 严格发件：任一站点资格不足就整包退回，不替它挑选部件。
    const short=inspected.find(({inspection})=>!inspection.view.canDisplay);
    if (short) {
      throw new RangeError('所选展台的试贴未达到展示资格：'+short.item.station);
    }
  }
  const rows=inspected.filter(({inspection})=>
    inspection.view.canDisplay || (partial && inspection.view.sendable.length>0));
  const omitted=inspected
    .filter(({inspection})=>!inspection.view.canDisplay
      && !(partial && inspection.view.sendable.length>0))
    .map(({item,inspection})=>({station:item.station,edition:inspection.edition,
      reason:inspection.view.conflicts.length?'同名复检单冲突':'复检结论不足以展示'}));
  if (!rows.length) {
    throw new RangeError('所选展台的试贴未达到展示资格：'+inspected[0]!.item.station);
  }
  const buffers:Buffer[]=[MAGIC,Buffer.from([rows.length])];
  let total=5;
  let last='';
  for (const {item,inspection} of rows) {
    const key=item.station+'/'+inspection.edition;
    if (last===key) {
      throw new RangeError('同一展台版号只能登记一次');
    }
    last=key;
    const identity=Buffer.from(item.station,'ascii');
    const {files,direct}=splitNotes(item.notes);
    const carried=item.noteList??(direct.length?direct:null);
    const notes=notesFor(inspection,carried);
    if (notes.length>MAX_NOTES) {
      throw new RangeError('复检说明超出展台交接预算');
    }
    const header=Buffer.concat([Buffer.from([identity.length]),identity,
      lengths(item.receipt.length,notes.length),hash(item.receipt),hash(notes),
      Buffer.from([files.length]),...files.flatMap(raw=>[lengths(raw.length,0),hash(raw)])]);
    total+=header.length+item.receipt.length+notes.length+files.reduce((n,raw)=>n+raw.length,0);
    if (total>MAX_BYTES-HASH) {
      throw new RangeError('展台交接件过大');
    }
    buffers.push(header,item.receipt,notes,...files);
  }
  const body=Buffer.concat(buffers);
  return {buffer:Buffer.concat([body,hash(body)]),omitted,
    stations:rows.map(row=>row.item.station)};
}

/** 只取得交接件字节，忽略跳过清单。 */
export function exportShow(items:ShowItem[], options:ShowOptions = {}) {
  return buildShow(items,options).buffer;
}

interface ParsedRow {
  name:string;
  receipt:Buffer;
  notes:Buffer;
  files:Buffer[];
}

function parseRow(body:Buffer, read:(size:number)=>Buffer, legacy:boolean):ParsedRow {
  const width=read(1)[0]!;
  if (width>32) {
    throw new RangeError('包内展台标记超出范围');
  }
  const name=validateStation(read(width).toString('latin1'));
  const sizes=read(8);
  const receiptDigest=read(HASH);
  const notesDigest=read(HASH);
  const descriptors:{bytes:number;digest:Buffer}[]=[];
  if (!legacy) {
    const fileCount=read(1)[0]!;
    if (fileCount>MAX_FILES) {
      throw new RangeError('包内复检文件数量超出范围');
    }
    for (let n=0;n<fileCount;n++) {
      const pair=read(8);
      descriptors.push({bytes:pair.readUInt32LE(0),digest:Buffer.from(read(HASH))});
    }
  }
  const receipt=read(sizes.readUInt32LE(0));
  const notes=read(sizes.readUInt32LE(4));
  if (notes.length>MAX_NOTES || !hash(receipt).equals(receiptDigest) || !hash(notes).equals(notesDigest)) {
    throw new RangeError('展台原件或复检说明不完整');
  }
  const files:Buffer[]=[];
  for (const descriptor of descriptors) {
    const file=read(descriptor.bytes);
    if (!hash(file).equals(descriptor.digest)) {
      throw new RangeError('包内复检文件不完整');
    }
    files.push(file);
  }
  return {name,receipt,notes,files};
}

function decodeNotes(raw:Buffer) {
  const saved=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
  if (!saved || typeof saved!=='object' || typeof saved.digest!=='string') {
    throw new RangeError('展台交接件缺少结论摘要');
  }
  return saved as {digest:string;legacyDigest?:string;notes?:unknown};
}

/**
 * 打开一份展台交接件。
 *
 * KDX1 是旧版包：只带一份内联复检说明，按旧的四项结论摘要回读。
 * KDX2 带原始复检文件，接收端重新计算；同名冲突、损坏范围和每个
 * 部件是否发出都能独立回查。
 */
export function openShow(raw:Buffer, station?:string) {
  if (station!==undefined) {
    validateStation(station);
  }
  if (raw.length>MAX_BYTES || raw.length<=5+HASH) {
    throw new RangeError('展台交接件长度不符');
  }
  const body=raw.subarray(0,-HASH);
  if (!hash(body).equals(raw.subarray(-HASH))) {
    throw new RangeError('展台交接件摘要不符');
  }
  const magic=body.subarray(0,4);
  if (!magic.equals(LEGACY) && !magic.equals(MAGIC)) {
    throw new RangeError('展台交接件格式不明');
  }
  const legacy=magic.equals(LEGACY);
  let offset=4;
  const read=(size:number)=>{
    if (size<0 || size>body.length-offset) {
      throw new RangeError('展台交接件截断于字节 '+offset);
    }
    const at=offset;
    offset+=size;
    return body.subarray(at,offset);
  };
  const count=read(1)[0]!;
  if (!count || count>MAX_PICK) {
    throw new RangeError('展台交接件条数无效');
  }
  const rows=[];
  let previousStation='';
  let previousEdition=0;
  for (let i=0;i<count;i++) {
    const row=parseRow(body,read,legacy);
    const saved=decodeNotes(row.notes);
    const item=inspect({station:row.name,receipt:row.receipt,
      notes:row.files,...(saved.notes?{noteList:saved.notes as InspectionNote[]}:{})});
    const ordered=previousStation.localeCompare(row.name,'en');
    if (ordered>0 || ordered===0 && previousEdition>=item.edition) {
      throw new RangeError('交接展台及版号没有唯一的排序');
    }
    const expected=saved.digest;
    // 旧包只保存四项结论的摘要，按旧算法回读；新包必须与现算的整体摘要一致。
    const checked=legacy?item.view.legacyDigest:item.view.digest;
    if (checked!==expected) {
      throw new RangeError('回读的复检结论与展台交接件不符');
    }
    previousStation=row.name;
    previousEdition=item.edition;
    if (!station || station===row.name) {
      rows.push(item);
    }
  }
  if (offset!==body.length) {
    throw new RangeError('交接件尾部有未登记资料');
  }
  return {format:legacy?'KDX1':'KDX2',fingerprint:hash(raw).toString('hex'),stations:rows};
}
