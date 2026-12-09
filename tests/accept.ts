import assert from "node:assert/strict";
import { execFileSync,spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { temp,store,identity } from "./support.js";
import { readFile } from "node:fs/promises";

const cli=fileURLToPath(new URL("../src/cli.js",import.meta.url));
const run=(...args:string[])=>JSON.parse(execFileSync(process.execPath,[cli,...args],{encoding:"utf8"}));
const reg=["--registry","samples/registry.json"];

await temp(async folder=>{
  assert.ok(run("--help").commands.includes("deliver"));
  const subtitle=join(folder,"input.vtt");
  const placed=run("author","--script","samples/script.json","--output",subtitle);
  const track=await store(folder,"track.json",JSON.stringify(placed.asset));
  const assets=["--file",subtitle,"--track",track];
  const compared=run("compare",...assets,"--widths","1,7,231");
  assert.equal(compared.same,true);
  const result=run("inspect",...assets,"--chunk","1");
  assert.equal(result.count,3);
  const view=run("preview",...assets,...reg,"--show","First","--from","106400","--to","108200");
  assert.equal(view.unshown[0].end,108000);
  assert.equal(view.display.length,2);
  const evidence=run("evidence",...assets,"--cue","Opening");
  assert.match(evidence.text,/ខ្មែរ|ភ្លៀង/);
  const quality=run("quality",...assets,...reg,"--show","Second");
  assert.equal(quality.ready,false);
  const exportFile=join(folder,"delivered");
  assert.equal(run("deliver",...assets,...reg,"--show","First","--output",exportFile).proof.count,4);
  assert.equal(run("verify",...assets,...reg,"--show","First","--delivery",exportFile).verified,true);
  const release=join(folder,"release");
  const request=["--request","samples/release.json"];
  assert.equal(run("release",...assets,...reg,...request,"--output",release).published.length,1);
  assert.equal(run("release-check",...assets,...reg,...request,"--receipt",release).verified,true);
  const original=await readFile(subtitle);
  const broken=Buffer.concat([original,Buffer.from("NoTail\n")]);
  const corruptFile=await store(folder,"broken.vtt",broken);
  const corruptTrack=await store(folder,"broken.json",JSON.stringify(identity(broken,placed.asset)));
  const options=["--file",corruptFile,"--track",corruptTrack];
  const check=run("inspect",...options,"--partial","yes","--chunk","1");
  assert.equal(check.fault.code,"truncated_cue");
  assert.equal(check.count,3);
  const denied=spawnSync(process.execPath,[cli,"deliver",...options,...reg,"--show","First"],{encoding:"utf8"});
  assert.equal(denied.status,2);
  assert.equal(JSON.parse(denied.stderr).code,"truncated_cue");
  console.log("跨块字幕、场次停显、原件回查、正式放映包和坏尾拒绝均通过");
});

await temp(async folder=>{
  const hoReg=["--registry","samples/registry.json"];
  const ho=["--handover","samples/handover/manifest.json"];
  const hoRequest=["--request","samples/handover/request.json"];
  const batch=["--batch","samples/handover/batch.json"];
  const batchMain=["--batch","samples/handover/batch-main.json"];

  const first=run("handover",...hoReg,...ho,...batch,...hoRequest);
  assert.deepEqual(first.items.map((row:any)=>[row.show,row.state,row.entry]),
    [["First","alternate","alt-place"],["Second","alternate","alt-wide"]]);
  assert.ok(first.declarations.some((row:any)=>row.id==="d-broken"&&row.code==="truncated_cue"));
  assert.equal(first.items[0].options[0].entry,"alt-place");
  assert.equal(first.items[0].options[0].placeTerms[0].found,true);

  const receipt=join(folder,"handover-receipt.json");
  run("handover",...hoReg,...ho,...batch,...hoRequest,"--output",receipt);
  assert.equal(run("handover-check",...hoReg,...ho,...batch,...hoRequest,"--receipt",receipt).verified,true);

  // First 已领走特定地名词候补并冻结尾据；主轨到达后只有未交付的 Second 可切回。
  const held=run("handover",...hoReg,...ho,...batchMain,
    "--claims","samples/handover/ledger-first.json",...hoRequest);
  assert.deepEqual(held.held,["First"]);
  assert.deepEqual(held.switchable,["Second"]);
  assert.equal(held.items[0].claim.id,"claim-first-place");

  const ledger=join(folder,"ledger-after-switch.json");
  const switched=run("switch",...hoReg,...ho,...batchMain,
    "--claims","samples/handover/ledger-first.json",...hoRequest,"--output",ledger);
  assert.deepEqual(switched.switchable,["Second"]);
  assert.equal(switched.switched[0].entry,"main-km");
  const again=run("handover",...hoReg,...ho,...batchMain,"--claims",ledger,...hoRequest);
  assert.deepEqual(again.held,["First","Second"]);
  assert.deepEqual(again.switchable,[]);

  // 已领走的候补复查资格、内容回执与实际接收来源。
  const recheck=run("claim-check",...hoReg,...ho,
    "--claim","samples/handover/ledger-first.json","--show","First",
    "--file","samples/handover/placeKm.vtt","--track","samples/handover/placeKm.track.json");
  assert.equal(recheck.verdict,"confirmed");
  assert.equal(recheck.content.proofMatches,true);

  // 别名入口与主入口在相同输入下给出同一封签。
  const alias=run("handoff",...hoReg,...ho,...batchMain,
    "--claims","samples/handover/ledger-first.json",...hoRequest);
  assert.equal(alias.seal,held.seal);
  assert.deepEqual(alias.switchable,["Second"]);
  console.log("交接范围、顺序无关归集、同质量复核、领用冻结、主轨切回与来源复查均通过");
});
