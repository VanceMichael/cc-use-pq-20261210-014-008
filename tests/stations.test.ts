import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { issueReceipt,review } from '../src/archive/kit-receipt.js';
import { buildShow,exportShow,openShow } from '../src/archive/show-copy.js';
import { readNotesDocument } from '../src/desk/notes-file.js';
import { resolveStationInspections,type InspectionNote } from '../src/desk/reinspection.js';
import { board,logFor,materials } from './material.js';

const build=(edition=4)=>{
  const sources=materials(edition);
  const panel={...board,edition};
  const operations=logFor(sources,panel);
  const result=review(panel,sources,'tester',operations);
  const proof=issueReceipt(panel,sources,'tester',operations);
  return {sources,panel,operations,result,proof};
};

function notes(operations:ReturnType<typeof logFor>,prefix='check') {
  return operations.flatMap((row):InspectionNote[]=>row.kind==='review'?[{
    id:prefix+'-'+row.index,piece:row.piece,layer:row.layer,lotFingerprint:row.fingerprint,
    inspector:'staff',observation:'accept',comment:'',checkedIndex:row.index,
  }]:[]);
}

function digest(bytes:Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 把复检单数组编码成文件，可选截掉末尾若干字节模拟损坏。 */
function fileOf(rows:unknown[],cut=0) {
  const raw=Buffer.from(JSON.stringify(rows));
  return cut?raw.subarray(0,raw.length-cut):raw;
}

function batchRows(raw:Buffer) {
  const doc=readNotesDocument(raw);
  assert.ok(doc.damage===null,doc.damage?.reason);
  return doc.notes as InspectionNote[];
}

test('复检文件末尾损坏时，完整写出的复检单仍可采用，损坏范围单独报告',()=>{
  const {result,operations}=build();
  const whole=fileOf(notes(operations));
  const truncated=whole.subarray(0,whole.length-40);
  const doc=readNotesDocument(truncated);
  assert.ok(doc.damage);
  assert.equal(doc.damage.received,truncated.length);
  assert.ok(doc.damage.lost>0);
  assert.equal(doc.damage.offset+doc.damage.lost,truncated.length);
  assert.ok(doc.notes.length>=1 && doc.notes.length<notes(operations).length);
  // 完整文件在任意截断点都只损失尾部：已解析出的复检单是完整的前缀。
  for (const cut of [1,17,40,90]) {
    const partial=readNotesDocument(whole.subarray(0,whole.length-cut));
    assert.ok(partial.damage);
    const kept=partial.notes.length;
    assert.deepEqual(partial.notes,batchRows(whole).slice(0,kept));
  }
  // 包装成 {station, notes} 的文件同样只损失尾部，并保留来源标记。
  const wrapped=Buffer.from(JSON.stringify({station:'north',notes:batchRows(whole)}));
  const cutWrapped=readNotesDocument(wrapped.subarray(0,wrapped.length-25));
  assert.equal(cutWrapped.station,'north');
  assert.ok(cutWrapped.damage);
  assert.equal(cutWrapped.damage.received,wrapped.length-25);
  assert.deepEqual(cutWrapped.notes,batchRows(whole).slice(0,cutWrapped.notes.length));
  assert.ok(cutWrapped.notes.length>0);
  assert.equal(readNotesDocument(wrapped).station,'north');
});

test('两站乱序送达、同名一正一反、其中一份损坏时，各站只发出确有依据的部件',()=>{
  const {result,operations,proof}=build();
  const all=notes(operations);
  const north=all.filter((_,i)=>i%2===0);
  const south=all.filter((_,i)=>i%2===1);
  const northFile=fileOf(north);
  const southFile=fileOf(south);
  const first=resolveStationInspections(result.intake,result.plan,result.outcome,[
    {station:'north',notes:batchRows(northFile),damage:null,digest:digest(northFile),received:northFile.length},
    {station:'south',notes:batchRows(southFile),damage:null,digest:digest(southFile),received:southFile.length},
  ]);
  const reversed=resolveStationInspections(result.intake,result.plan,result.outcome,[
    {station:'south',notes:batchRows(southFile),damage:null,digest:digest(southFile),received:southFile.length},
    {station:'north',notes:batchRows(northFile),damage:null,digest:digest(northFile),received:northFile.length},
  ]);
  assert.deepEqual(first.rows,reversed.rows);
  assert.deepEqual(first.summary,reversed.summary);
  assert.equal(first.canDisplay,true);
  assert.equal(first.conflicts.length,0);

  // 同一单号在一站是 accept，在另一站是 hold：两份都留档，部件转为扣留。
  const clash={...batchRows(northFile)[0]!,observation:'hold' as const,comment:'边角起翘'};
  const held=resolveStationInspections(result.intake,result.plan,result.outcome,[
    {station:'north',notes:batchRows(northFile),damage:null},
    {station:'south',notes:[clash],damage:null},
  ]);
  assert.equal(held.canDisplay,false);
  assert.equal(held.conflicts.length,1);
  assert.equal(held.conflicts[0]?.id,clash.id);
  assert.deepEqual(held.conflicts[0]?.sides.map(s=>s.observation).sort(),['accept','hold']);
  assert.equal(held.rows.find(row=>row.piece===clash.piece)?.status,'held');
  // 另一个部件仍有独立复检，不因冲突被连带扣留。
  assert.ok(held.rows.some(row=>row.status==='cleared'));
  assert.ok(held.sendable.length>=1);

  // 只发有依据的部件：冲突件不发，其余照常发出。
  const sent=buildShow([{station:'north',receipt:proof,notes:[northFile,fileOf([clash])]}],{partial:true});
  const opened=openShow(sent.buffer);
  assert.deepEqual(opened.stations[0]?.view.sendable.map(x=>[x.layer,x.piece]),
    held.sendable.map(x=>[x.layer,x.piece]));
  assert.ok(opened.stations[0]?.view.withheld.some(x=>x.piece===clash.piece));
});

test('撤件与补件只让旧复检证明原来那一次试贴，新动作需要新的独立复检',()=>{
  const {sources,operations,panel}=build();
  const top=operations.at(-1)!;
  const reworked=review(panel,sources,'tester',[...operations,
    {...top,kind:'remove' as const,index:9},{...top,kind:'place' as const,index:10}]);
  assert.equal(reworked.outcome.confirmed,false);
  const old=notes(operations);
  const stale=resolveStationInspections(reworked.intake,reworked.plan,reworked.outcome,
    [{station:'north',notes:old,damage:null}]);
  assert.equal(stale.rows.at(-1)?.status,'unvisited');
  const extra=[{...top,kind:'remove' as const,index:9},{...top,kind:'place' as const,index:10},
    {...top,index:11}];
  const result=review(panel,sources,'tester',[...operations,...extra]);
  assert.equal(result.outcome.confirmed,true);
  const refreshed=notes(result.outcome.accepted);
  const fresh=resolveStationInspections(result.intake,result.plan,result.outcome,
    [{station:'north',notes:[...old,refreshed.at(-1)!],damage:null}]);
  assert.equal(fresh.rows.at(-1)?.status,'cleared');
  assert.equal(fresh.rows.at(-1)?.inspection,refreshed.at(-1)!.id);
  // 旧复检仍可回查：它们只是标为较早动作，没有被删除。
  assert.ok(fresh.findings.some(row=>row.state==='superseded'));
});

test('某站最新复检被撤回时，另一站正常发件仍可完成，旧发件记录继续可读',()=>{
  const stale=build(4);
  const fresh=build(5);
  const oldPacket=exportShow([{station:'south',receipt:stale.proof,notes:notes(stale.operations)}]);
  // 新版试贴撤销后，最新复检不再提供资格。
  const top=fresh.operations.at(-1)!;
  const withdrawn=review(fresh.panel,fresh.sources,'tester',[...fresh.operations,
    {...top,kind:'remove' as const,index:9}]);
  const latest=resolveStationInspections(withdrawn.intake,withdrawn.plan,withdrawn.outcome,
    [{station:'north',notes:notes(fresh.operations),damage:null}]);
  // 撤回后只有被撤部件的复检材料失效，其余部件仍可正常发件。
  assert.equal(latest.canDisplay,false);
  assert.ok(latest.sendable.length>0);
  assert.ok(latest.rows.some(row=>row.status==='unvisited'));

  // 该站最新复检被撤回（文件缺最后一条），另一站完整发件不受影响。
  const partialNotes=notes(fresh.operations).filter(note=>note.checkedIndex!==top.index);
  const packet=buildShow([
    {station:'north',receipt:fresh.proof,notes:partialNotes},
    {station:'south',receipt:stale.proof,notes:notes(stale.operations)},
  ],{partial:true});
  assert.deepEqual(packet.stations,['north','south']);
  const opened=openShow(packet.buffer);
  const north=opened.stations[0]!;
  assert.equal(north.view.canDisplay,false);
  assert.ok(north.view.withheld.some(x=>x.piece===top.piece));
  assert.deepEqual(north.view.sendable.map(x=>[x.layer,x.piece]),
    latest.sendable.map(x=>[x.layer,x.piece]));
  assert.equal(opened.stations[1]!.view.canDisplay,true);

  // 旧发件记录仍按原来的签发范围回读。
  const old=openShow(oldPacket);
  assert.equal(old.stations.length,1);
  assert.equal(old.stations[0]?.edition,4);
  assert.equal(old.stations[0]?.view.canDisplay,true);

  // 撤回站完全没有可用材料时只跳过该站，另一站照常发件。
  const only=buildShow([
    {station:'north',receipt:fresh.proof,notes:[]},
    {station:'south',receipt:stale.proof,notes:notes(stale.operations)},
  ],{partial:true});
  assert.deepEqual(only.stations,['south']);
  assert.deepEqual(only.omitted.map(x=>x.station),['north']);
  assert.equal(openShow(only.buffer).stations[0]?.view.canDisplay,true);
  // 严格发件不会替材料不足的站点代发。
  assert.throws(()=>exportShow([
    {station:'north',receipt:fresh.proof,notes:[]},
    {station:'south',receipt:stale.proof,notes:notes(stale.operations)},
  ]),/未达到展示资格/);
});

test('交接件内嵌原始复检文件，接收端可独立回查损坏范围与同名冲突',()=>{
  const {result,operations,proof}=build();
  const all=notes(operations);
  const healthy=fileOf(all);
  const broken=fileOf(all.slice(0,2),30);
  const brokenDoc=readNotesDocument(broken);
  assert.ok(brokenDoc.damage);
  const item={station:'north',receipt:proof,notes:[healthy,broken]};
  const view=resolveStationInspections(result.intake,result.plan,result.outcome,[
    {station:'north',notes:batchRows(healthy),damage:null},
    {station:'north',notes:brokenDoc.notes as InspectionNote[],damage:brokenDoc.damage},
  ]);
  assert.equal(view.canDisplay,true);
  const doc=brokenDoc;
  assert.ok(doc.damage);
  assert.deepEqual(view.damage.map(x=>[x.station,x.offset,x.lost]),
    [['north',doc.damage.offset,doc.damage.lost]]);

  const packet=exportShow([item]);
  const reopened=openShow(packet);
  const station=reopened.stations[0]!;
  // 重新计算时来源顺序固定为文件顺序，摘要与交接前一致。
  const replay=resolveStationInspections(result.intake,result.plan,result.outcome,[
    {station:'north',notes:batchRows(healthy),damage:null,
      digest:digest(healthy),received:healthy.length},
    {station:'north',notes:brokenDoc.notes as InspectionNote[],damage:brokenDoc.damage,
      digest:digest(broken),received:broken.length},
  ]);
  assert.equal(station.view.digest,replay.digest);
  assert.deepEqual(station.view.damage,view.damage);
  assert.deepEqual(station.view.sendable,view.sendable);
  assert.deepEqual(station.view.batches.map(x=>[x.digest,x.damage?.lost]),
    replay.batches.map(x=>[x.digest,x.damage?.lost]));

  // 同名冲突也必须能由接收端复算出来。
  const clash=[{...all[0]!,observation:'hold' as const,comment:'褶皱'}];
  const conflictView=resolveStationInspections(result.intake,result.plan,result.outcome,[
    {station:'north',notes:all,damage:null},
    {station:'south',notes:clash,damage:null},
  ]);
  assert.equal(conflictView.conflicts.length,1);
  const packets=exportShow([{station:'north',receipt:proof,notes:[fileOf(all),fileOf(clash)]}],{partial:true});
  const seen=openShow(packets).stations[0]!;
  assert.deepEqual(seen.view.conflicts.map(x=>x.id),conflictView.conflicts.map(x=>x.id));
  // 交接包内的两份材料同属一个站点，冲突双方都保留。
  assert.equal(seen.view.findings.filter(x=>x.state==='conflict').length,2);
  const sides=seen.view.conflicts[0]!.sides.map(x=>x.observation).sort();
  assert.deepEqual(sides,['accept','hold']);
});

test('重新贴回同一部件时，早先的复检不会被当作本次动作的结论',()=>{
  const {result,operations}=build();
  const all=notes(operations);
  // 把第二条复检单改成指向同一次 review 的旧单号：内容相同即重复送达。
  const duplicate={...all[1]!};
  const view=resolveStationInspections(result.intake,result.plan,result.outcome,[
    {station:'north',notes:all,damage:null},
    {station:'south',notes:[duplicate],damage:null},
  ]);
  assert.equal(view.conflicts.length,0);
  assert.equal(view.findings.filter(x=>x.state==='duplicate').length,1);
  assert.equal(view.canDisplay,true);

  // 单号相同、动作不同：两份材料都要保留，不能按送达顺序覆盖。
  const forced={...all[1]!,checkedIndex:all[0]!.checkedIndex,piece:all[0]!.piece,
    layer:all[0]!.layer,lotFingerprint:all[0]!.lotFingerprint};
  const ordered=resolveStationInspections(result.intake,result.plan,result.outcome,[
    {station:'north',notes:all,damage:null},
    {station:'south',notes:[forced],damage:null},
  ]);
  const flipped=resolveStationInspections(result.intake,result.plan,result.outcome,[
    {station:'south',notes:[forced],damage:null},
    {station:'north',notes:all,damage:null},
  ]);
  assert.deepEqual(ordered.rows,flipped.rows);
  assert.deepEqual(ordered.conflicts,flipped.conflicts);
  assert.equal(ordered.conflicts.length,1);
  assert.equal(ordered.conflicts[0]?.id,forced.id);
  // 冲突双方各自保留自己的动作和结论，供负责人核对。
  const sides=ordered.conflicts[0]!.sides;
  assert.deepEqual(sides.map(x=>[x.checkedIndex]).sort(),[[all[0]!.checkedIndex],[all[1]!.checkedIndex]].sort());
  assert.ok(ordered.findings.some(row=>row.state==='conflict'&&row.station==='north'));
  assert.ok(ordered.findings.some(row=>row.state==='conflict'&&row.station==='south'));
  // 同名材料落在两个部件上：两个部件都转为扣留，其他部件照常放行。
  assert.deepEqual(ordered.conflicts[0]?.touches.map(x=>[x.layer,x.piece]),
    [['A',all[0]!.piece],['A',all[1]!.piece]].sort());
  for (const piece of [all[0]!.piece,all[1]!.piece]) {
    assert.equal(ordered.rows.find(row=>row.layer==='A'&&row.piece===piece)?.status,'held');
  }
  assert.equal(ordered.rows.find(row=>row.layer==='B')?.status,'cleared');
  assert.equal(ordered.rows.find(row=>row.layer==='C')?.status,'cleared');
});
