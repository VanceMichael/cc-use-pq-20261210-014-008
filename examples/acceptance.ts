import assert from 'node:assert/strict';
import {review,issueReceipt,reopenReceipt} from '../src/archive/kit-receipt.js';
import {buildShow,openShow} from '../src/archive/show-copy.js';
import {attendance,sceneOf} from '../src/desk/inspection.js';
import {readNotesDocument} from '../src/desk/notes-file.js';
import {resolveStationInspections,type InspectionNote} from '../src/desk/reinspection.js';
import {board,damaged,logFor,materials} from '../tests/material.js';

const inputs=materials();
const log=logFor(inputs);
const good=review(board,inputs,'tester',log);
assert.equal(good.outcome.confirmed,true);
assert.deepEqual(good.plan.placements.map(row=>row.id),[1,2,11,21]);
const broken=[inputs[0]!,damaged(inputs[1]!),inputs[2]!];
const held=review(board,broken,'tester',log);
assert.deepEqual(held.plan.placements.map(row=>row.id),[1,2]);
assert.deepEqual(held.plan.rejected.map(row=>row.reason),['missing-piece','support-missing']);
assert.equal(attendance(held.intake,held.plan).layers[1]?.issues[0]?.code,'damaged');
const packed=issueReceipt(board,inputs,'tester',log);
const accepted=reopenReceipt(packed);
assert.equal(accepted.outcome.fingerprint,good.outcome.fingerprint);
assert.deepEqual(sceneOf(accepted.plan,{x:18,y:9,width:3,height:2}).map(x=>x.id),[2,11,21]);

// 两站各送一份复检文件，其中一份末尾截断；乱序送达不改变结论。
const all:InspectionNote[]=log.filter(row=>row.kind==='review').map(row=>({
  id:'check-'+row.index,piece:row.piece,layer:row.layer,lotFingerprint:row.fingerprint,
  inspector:'staff',observation:'accept',comment:'',checkedIndex:row.index,
}));
const northFile=Buffer.from(JSON.stringify(all.filter((_,index)=>index%2===0)));
// 南站的文件在写完自己的复检单之后又写了一条未完成的记录：末尾损坏，
// 已经完整写出的部分仍可采用。
const southRaw=Buffer.from(JSON.stringify(all.filter((_,index)=>index%2===1)));
const southFile=Buffer.from(southRaw.subarray(0,southRaw.length-1).toString()+',{"id":"unfinished-');
const northDoc=readNotesDocument(northFile);
const southDoc=readNotesDocument(southFile);
const review2=resolveStationInspections(good.intake,good.plan,good.outcome,[
  {station:'south',notes:southDoc.notes as InspectionNote[],damage:southDoc.damage},
  {station:'north',notes:northDoc.notes as InspectionNote[],damage:northDoc.damage},
]);
assert.equal(review2.canDisplay,true);
assert.equal(review2.damage.length,1);

// 只带出确有依据的部件；另一个站点没有材料时不影响发件。
const packet=buildShow([
  {station:'north',receipt:packed,notes:[northFile,southFile]},
],{partial:true});
const delivered=openShow(packet.buffer);
assert.equal(delivered.stations[0]?.view.canDisplay,true);
assert.deepEqual(delivered.stations[0]?.view.sendable.map(x=>[x.layer,x.piece]),
  review2.sendable.map(x=>[x.layer,x.piece]));

console.log(JSON.stringify({assembled:good.plan.placements.length,problems:held.plan.rejected.length,
  receipt:accepted.receipt,reviewed:accepted.outcome.accepted.length,
  sent:delivered.stations[0]?.view.sendable.length,damaged:southDoc.damage?.lost}));
