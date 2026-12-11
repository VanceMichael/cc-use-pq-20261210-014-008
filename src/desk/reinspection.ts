import { createHash } from 'node:crypto';
import type { Assembly } from './assembly.js';
import type { Intake, Layer } from './intake.js';
import type { Outcome, Tryout } from './trials.js';
import { LAYERS } from './intake.js';
import { notesDigest, type NotesDamage } from './notes-file.js';

export interface InspectionNote {
  id:string;
  piece:number;
  layer:Layer;
  lotFingerprint:string;
  inspector:string;
  observation:'accept' | 'hold';
  comment:string;
  checkedIndex:number;
  /** 可选：签发复检单时对应的整轮试贴摘要，用于跨站核对。 */
  determination?:string;
}

export interface ReviewGroup {
  layer:Layer;
  piece:number;
  status:'held'|'unvisited'|'cleared';
  inspection:string|null;
  problems:string[];
}

/** 一份复检文件在一次送达中的来源信息。 */
export interface NoteBatch {
  station:string;
  notes:InspectionNote[];
  damage:NotesDamage|null;
  /** 复检文件字节摘要；用于确认同一批文件没有被替换。 */
  digest?:string;
  /** 文件实际送达的字节数。 */
  received?:number;
}

/**
 * 一份材料在当前凭据下的效力。
 *
 * - current：对应最近一次复检动作，可用于本次展示；
 * - superseded：对应更早的一次复检动作，只能证明签发它的那一次试贴；
 * - foreign：与本轮试贴对不上（版次、原件或动作不符）；
 * - conflict：同单号另有一份内容不同的材料，两份都留档待核对；
 * - duplicate：同一份材料被重复送达，只采用一次。
 */
export type NoteState = 'current' | 'superseded' | 'foreign' | 'conflict' | 'duplicate';

export interface NoteFinding {
  station:string;
  id:string;
  layer:Layer;
  piece:number;
  checkedIndex:number;
  observation:'accept' | 'hold';
  inspector:string;
  comment:string;
  lotFingerprint:string;
  state:NoteState;
  keptStation:string|null;
  reason:string|null;
}

export interface NoteConflict {
  id:string;
  layer:Layer;
  piece:number;
  /** 参与冲突的每一份材料，均保留供核对。 */
  sides:{station:string;checkedIndex:number;observation:'accept'|'hold';inspector:string}[];
  /** 同名材料落在不同部件时，冲突涉及的每一个部件。 */
  touches:{layer:Layer;piece:number}[];
  reason:'same-id-different-material';
}

export interface BatchReport {
  station:string;
  digest:string|null;
  received:number|null;
  damage:NotesDamage|null;
  used:string[];
  superseded:string[];
  dropped:{id:string;reason:string}[];
}

interface Entry {
  note:InspectionNote;
  station:string;
  batchIndex:number;
  check:Tryout|undefined;
  state:NoteState;
  reason:string|null;
}

const maxNotes=840;

function slug(value:string, description:string) {
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(value)) {
    throw new RangeError('复检'+description+'无法识别');
  }
  return value;
}

function readNote(note:InspectionNote):InspectionNote {
  const {id,piece,layer,lotFingerprint,inspector,observation,checkedIndex,comment,determination}=note;
  slug(id,'单号');
  slug(inspector,'人员');
  if (!Number.isInteger(piece) || piece<1 || piece>65535 || !LAYERS.includes(layer)
      || !Number.isInteger(checkedIndex) || checkedIndex<1 || checkedIndex>1_000_000
      || !/^[a-f0-9]{64}$/.test(lotFingerprint)) {
    throw new RangeError('复检单无法关联试贴材料');
  }
  if (determination!==undefined && (typeof determination!=='string' || !/^[a-f0-9]{64}$/.test(determination))) {
    throw new RangeError('复检单的试贴摘要无效');
  }
  if (!['accept','hold'].includes(observation)
      || typeof comment!=='string' || comment.length>250
      || (observation==='hold' && !comment.trim())) {
    throw new RangeError('需要有效的复检结论和扣留说明');
  }
  const normalized:InspectionNote={id,piece,layer,lotFingerprint,inspector,observation,
    comment:comment.trim(),checkedIndex};
  if (determination!==undefined) {
    normalized.determination=determination;
  }
  return normalized;
}

function key(layer:Layer,piece:number) {
  return layer+'/'+piece;
}

function sameMaterial(a:InspectionNote,b:InspectionNote) {
  return a.piece===b.piece && a.layer===b.layer && a.checkedIndex===b.checkedIndex
    && a.lotFingerprint===b.lotFingerprint && a.observation===b.observation
    && a.comment===b.comment && a.determination===b.determination;
}

/**
 * 把各站送达的复检单与本轮试贴动作逐条对照。
 *
 * 判定不依赖文件送达顺序：先按单号汇总，同单号不同材料一律视为冲突，
 * 冲突双方都不参与放行（对应部件转为扣留），但都保留在核对记录里。
 */
function matchNotes(plan:Assembly, outcome:Outcome, batches:NoteBatch[]) {
  if (!Array.isArray(batches) || batches.length>16) {
    throw new RangeError('复检来源数量超过范围');
  }
  const total=batches.reduce((sum,batch)=>sum+(Array.isArray(batch.notes)?batch.notes.length:0),0);
  if (total>maxNotes) {
    throw new RangeError('复检单数量超过范围');
  }
  const log=new Map(outcome.accepted.map(entry=>[entry.index,entry]));
  const latest=new Map<string,number>();
  for (const entry of outcome.accepted) {
    latest.set(key(entry.layer,entry.piece),entry.index);
  }
  const present=new Map(plan.placements.map(entry=>[key(entry.layer,entry.id),entry]));

  // 第一遍：读取并检查与试贴动作的对应关系。
  const entries:Entry[]=[];
  for (const [batchIndex,batch] of batches.entries()) {
    slug(batch.station,'来源');
    const inBatch=new Set<string>();
    for (const note of (Array.isArray(batch.notes)?batch.notes:[]).map(readNote)) {
      const label=key(note.layer,note.piece);
      const piece=present.get(label);
      const check=log.get(note.checkedIndex);
      const determinationMatches=note.determination===undefined
        || note.determination===outcome.fingerprint;
      const target=Boolean(piece && check && determinationMatches
        && check.layer===note.layer && check.piece===note.piece && check.kind==='review'
        && note.lotFingerprint===piece.origin && check.fingerprint===note.lotFingerprint);
      let reason:string|null=null;
      if (!target) {
        reason=note.determination!==undefined && !determinationMatches
          ? '不属于本轮试贴签发的复检单'
          : '不属于本轮已确认的部件复检动作';
      } else if (check!.participant===note.inspector) {
        reason='试贴员不能批准自己的复检单';
      }
      const entry:Entry={note,station:batch.station,batchIndex,check,state:'foreign',reason};
      if (target && reason===null) {
        const current=latest.get(label)===check!.index;
        entry.state=current?'current':'superseded';
        entry.reason=current?null:'只能证明签发它的那一次试贴';
      }
      if (inBatch.has(note.id)) {
        const prior=entries.find(row=>row.batchIndex===batchIndex && row.note.id===note.id)!;
        if (sameMaterial(prior.note,note)) {
          throw new RangeError('重复的复检单编号');
        }
      }
      inBatch.add(note.id);
      entries.push(entry);
    }
  }

  // 第二遍：按单号汇总。同单号不同材料（包括一正一反）同时保留。
  const byId=new Map<string,Entry[]>();
  for (const entry of entries) {
    const group=byId.get(entry.note.id)??[];
    group.push(entry);
    byId.set(entry.note.id,group);
  }
  for (const group of byId.values()) {
    const first=group[0]!.note;
    const distinct=group.filter(entry=>!sameMaterial(first,entry.note));
    if (!distinct.length) {
      // 同一份材料被多次送达：第一份采用，其余只标记重复。
      for (const entry of group.slice(1)) {
        entry.state='duplicate';
        entry.reason='重复送达的同一份复检单';
      }
      continue;
    }
    for (const entry of group) {
      entry.state='conflict';
      entry.reason='同一单号对应了不同的复检材料';
    }
  }

  const conflicts:NoteConflict[]=[];
  const conflicted:string[]=[];
  for (const group of byId.values()) {
    if (!group.some(entry=>entry.state==='conflict')) {
      continue;
    }
    const note=group[0]!.note;
    // 一组同名材料可能落在不同部件上：所有涉及的部件都必须转为扣留，
    // 不能按第一份材料的部件决定结果。
    const touches:{layer:Layer;piece:number}[]=[];
    for (const entry of group) {
      const label=key(entry.note.layer,entry.note.piece);
      if (!conflicted.includes(label)) {
        conflicted.push(label);
      }
      if (!touches.some(row=>key(row.layer,row.piece)===label)) {
        touches.push({layer:entry.note.layer,piece:entry.note.piece});
      }
    }
    touches.sort((a,b)=>a.layer.localeCompare(b.layer,'en')||a.piece-b.piece);
    const sides=group.map(entry=>({station:entry.station,checkedIndex:entry.note.checkedIndex,
      observation:entry.note.observation,inspector:entry.note.inspector}))
      .sort((a,b)=>a.station.localeCompare(b.station,'en')||a.checkedIndex-b.checkedIndex);
    conflicts.push({id:note.id,layer:touches[0]!.layer,piece:touches[0]!.piece,
      reason:'same-id-different-material',sides,touches});
  }
  conflicts.sort((a,b)=>a.layer.localeCompare(b.layer,'en')||a.piece-b.piece||a.id.localeCompare(b.id,'en'));

  const used=new Map<string,Entry[]>();
  for (const entry of entries) {
    if (entry.state!=='current') {
      continue;
    }
    const label=key(entry.note.layer,entry.note.piece);
    const group=used.get(label)??[];
    group.push(entry);
    used.set(label,group);
  }
  conflicted.sort((a,b)=>a.localeCompare(b,'en'));
  return {used,entries,conflicts,conflicted};
}

function resolveGroup(notes:Entry[], checked:Tryout|undefined, conflicted:boolean) {
  if (conflicted) {
    return {state:'held' as const,id:null,problems:['同一单号存在不同材料的复检结论，需要核对']};
  }
  if (!checked || checked.kind!=='review') {
    return {state:'unvisited' as const,id:null,problems:['试贴未完成最终复检']};
  }
  const current=notes.filter(entry=>entry.check?.index===checked.index);
  if (!current.length) {
    return {state:'unvisited' as const,id:null,problems:['最近一次试贴后缺独立复检']};
  }
  const rejected=current.filter(entry=>entry.note.observation==='hold');
  if (rejected.length) {
    return {state:'held' as const,id:rejected[0]!.note.id,
      problems:rejected.map(entry=>entry.note.comment)};
  }
  current.sort((a,b)=>a.note.id.localeCompare(b.note.id,'en'));
  return {state:'cleared' as const,id:current[0]!.note.id,problems:[]};
}

/**
 * 旧版（KDX1）结论摘要。
 *
 * 旧版签发时不会把较早动作的复检单记为丢弃：它们只是不参与最近一次
 * 动作的判定。为了在接收点按旧摘要原样回读，这里完全复刻旧算法；
 * 新签发的交接件不依赖这个摘要。
 */
function legacyInspection(intake:Intake, plan:Assembly, outcome:Outcome, notes:InspectionNote[]) {
  const log=new Map(outcome.accepted.map(entry=>[entry.index,entry]));
  const recent=new Map<string,Tryout>();
  for (const entry of outcome.accepted) {
    recent.set(key(entry.layer,entry.piece),entry);
  }
  const present=new Map(plan.placements.map(entry=>[key(entry.layer,entry.id),entry]));
  const usable=new Map<string,InspectionNote[]>();
  const discarded:{id:string;reason:string}[]=[];
  const seen=new Set<string>();
  try {
    const sorted=[...notes].map(readNote).sort((a,b)=>a.checkedIndex-b.checkedIndex||a.id.localeCompare(b.id,'en'));
    for (const note of sorted) {
      if (seen.has(note.id)) {
        // 旧版遇到重复单号会拒绝整份材料；这里只跳过。
        continue;
      }
      seen.add(note.id);
      const label=key(note.layer,note.piece);
      const piece=present.get(label);
      const check=log.get(note.checkedIndex);
      if (!piece || !check || check.layer!==note.layer || check.piece!==note.piece
          || check.kind!=='review' || note.lotFingerprint!==piece.origin
          || check.fingerprint!==note.lotFingerprint) {
        discarded.push({id:note.id,reason:'不属于本轮已确认的部件复检动作'});
      } else if (check.participant===note.inspector) {
        discarded.push({id:note.id,reason:'试贴员不能批准自己的复检单'});
      } else {
        const group=usable.get(label)??[];
        group.push(note);
        usable.set(label,group);
      }
    }
  } catch {
    // 旧件本身已通过整体摘要校验；单条无法解析时按旧版丢弃处理。
  }
  const rows:ReviewGroup[]=[];
  for (const piece of plan.placements) {
    const label=key(piece.layer,piece.id);
    const checked=recent.get(label);
    const group=usable.get(label)??[];
    const current=checked?group.filter(note=>note.checkedIndex===checked.index):[];
    if (!checked || checked.kind!=='review') {
      rows.push({layer:piece.layer,piece:piece.id,status:'unvisited',inspection:null,
        problems:['试贴未完成最终复检']});
    } else if (!current.length) {
      rows.push({layer:piece.layer,piece:piece.id,status:'unvisited',inspection:null,
        problems:['最近一次试贴后缺独立复检']});
    } else {
      const rejected=current.filter(note=>note.observation==='hold');
      rows.push(rejected.length
        ?{layer:piece.layer,piece:piece.id,status:'held',inspection:rejected[0]!.id,
          problems:rejected.map(note=>note.comment)}
        :{layer:piece.layer,piece:piece.id,status:'cleared',inspection:current[0]!.id,problems:[]});
    }
  }
  let heldOutside=0;
  for (const row of plan.rejected) {
    heldOutside++;
    rows.push({layer:row.layer,piece:row.id,status:'held',inspection:null,problems:[row.reason]});
  }
  rows.sort((a,b)=>a.layer.localeCompare(b.layer,'en')||a.piece-b.piece);
  const summary=LAYERS.map(layer=>{
    const group=rows.filter(row=>row.layer===layer);
    return {layer,cleared:group.filter(x=>x.status==='cleared').length,
      pending:group.filter(x=>x.status==='unvisited').length,held:group.filter(x=>x.status==='held').length,
      selected:intake.selected[layer]?.fingerprint??null};
  });
  return {rows,summary,heldOutside,discarded};
}

function reportBatches(batches:NoteBatch[], entries:Entry[]):BatchReport[] {
  return batches.map((batch,index)=>{
    const rows=entries.filter(entry=>entry.batchIndex===index);
    const used:string[]=[];
    const superseded:string[]=[];
    const dropped:{id:string;reason:string}[]=[];
    for (const row of rows) {
      if (row.state==='current' || row.state==='duplicate') {
        if (!used.includes(row.note.id)) {
          used.push(row.note.id);
        }
      } else if (row.state==='superseded') {
        if (!superseded.includes(row.note.id)) {
          superseded.push(row.note.id);
        }
      } else if (!dropped.some(x=>x.id===row.note.id)) {
        dropped.push({id:row.note.id,reason:row.reason??'未采用'});
      }
    }
    return {station:batch.station,digest:batch.digest??null,received:batch.received??null,
      damage:batch.damage??null,used,superseded,dropped};
  });
}

function inspectSources(intake:Intake, plan:Assembly, outcome:Outcome, batches:NoteBatch[]) {
  if (intake.edition!==plan.edition) {
    throw new RangeError('不能合并不同版的清点与试贴结果');
  }
  const {used,entries,conflicts,conflicted}=matchNotes(plan,outcome,batches);
  const recent=new Map<string,Tryout>();
  for (const entry of outcome.accepted) {
    recent.set(key(entry.layer,entry.piece),entry);
  }
  const rows:ReviewGroup[]=[];
  for (const piece of plan.placements) {
    const label=key(piece.layer,piece.id);
    const result=resolveGroup(used.get(label)??[],recent.get(label),conflicted.includes(label));
    rows.push({layer:piece.layer,piece:piece.id,status:result.state,inspection:result.id,problems:result.problems});
  }
  let heldOutside=0;
  for (const row of plan.rejected) {
    heldOutside++;
    rows.push({layer:row.layer,piece:row.id,status:'held',inspection:null,problems:[row.reason]});
  }
  rows.sort((a,b)=>a.layer.localeCompare(b.layer,'en')||a.piece-b.piece);
  const summary=LAYERS.map(layer=>{
    const group=rows.filter(row=>row.layer===layer);
    return {layer,cleared:group.filter(x=>x.status==='cleared').length,
      pending:group.filter(x=>x.status==='unvisited').length,held:group.filter(x=>x.status==='held').length,
      selected:intake.selected[layer]?.fingerprint??null};
  });
  const discardedNotes=entries.filter(entry=>entry.state==='foreign')
    .map(entry=>({id:entry.note.id,reason:entry.reason??'未采用'}));
  const findings:NoteFinding[]=entries.map(entry=>({
    station:entry.station,id:entry.note.id,layer:entry.note.layer,piece:entry.note.piece,
    checkedIndex:entry.note.checkedIndex,observation:entry.note.observation,
    inspector:entry.note.inspector,comment:entry.note.comment,
    lotFingerprint:entry.note.lotFingerprint,state:entry.state,
    keptStation:entry.state==='conflict'?null:entry.station,
    reason:entry.reason}));
  findings.sort((a,b)=>a.layer.localeCompare(b.layer,'en')||a.piece-b.piece
    ||a.checkedIndex-b.checkedIndex||a.station.localeCompare(b.station,'en')||a.id.localeCompare(b.id,'en'));
  const reports=reportBatches(batches,entries);
  const sendable=rows.filter(row=>row.status==='cleared')
    .map(row=>({layer:row.layer,piece:row.piece,inspection:row.inspection}));
  const withheld=rows.filter(row=>row.status!=='cleared')
    .map(row=>({layer:row.layer,piece:row.piece,status:row.status,problems:row.problems}));
  const damage=reports.filter(report=>report.damage).map(report=>({
    station:report.station,offset:report.damage!.offset,received:report.damage!.received,
    lost:report.damage!.lost,reason:report.damage!.reason}));
  const body={edition:plan.edition,canDisplay:outcome.confirmed && rows.every(x=>x.status==='cleared'),
    rows,summary,sendable,withheld,discardedNotes,conflicts,findings,batches:reports,damage,heldOutside};
  // 旧版交接件（KDX1）按旧算法核对四项结论摘要；已交接的材料在
  // 接收点仍能还原原来的签发范围。
  const notes=batches.flatMap(batch=>batch.notes);
  const legacy=legacyInspection(intake,plan,outcome,notes);
  const legacyBody={edition:plan.edition,
    canDisplay:outcome.confirmed && legacy.rows.every(row=>row.status==='cleared'),
    rows:legacy.rows,summary:legacy.summary,
    discardedNotes:legacy.discarded,heldOutside:legacy.heldOutside};
  return {...body,legacyDigest:createHash('sha256').update(JSON.stringify(legacyBody)).digest('hex'),
    digest:createHash('sha256').update(JSON.stringify(body)).digest('hex')};
}

/** 单份复检文件的内容；兼容旧的调用方式。 */
export function resolveInspections(intake:Intake, plan:Assembly, outcome:Outcome, notes:InspectionNote[]|NoteBatch[]) {
  if (!Array.isArray(notes)) {
    throw new RangeError('复检单数量超过范围');
  }
  const batched=notes.every(entry=>entry && typeof entry==='object'
    && 'station' in entry && 'notes' in entry && Array.isArray((entry as NoteBatch).notes));
  const batches=batched
    ? notes as NoteBatch[]
    : [{station:'desk',notes:notes as InspectionNote[],damage:null}];
  return inspectSources(intake,plan,outcome,batches);
}

/** 多来源合并：每个值守点各自送达的复检文件。 */
export function resolveStationInspections(intake:Intake, plan:Assembly, outcome:Outcome, batches:NoteBatch[]) {
  return inspectSources(intake,plan,outcome,batches);
}

/** 把一份复检文件的字节读成来源批次。 */
export function notesBatchFromBytes(station:string, raw:Buffer, damage:NotesDamage|null, notes:InspectionNote[]) {
  const batch:NoteBatch={station,notes,damage,digest:notesDigest(raw),received:raw.length};
  return batch;
}

export {notesDigest};
