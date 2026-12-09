import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { manufacture,scriptFrom } from "./author.js";
import { circuit,circuitTeam } from "./circuit.js";
import { blackoutAudit,density } from "./diagnostics.js";
import { assertRelease,release,releaseRequest } from "./release.js";
import { compareTracks,loadTrack,readConfig,trackIdentity } from "./assets.js";
import { compareVersions,ranges } from "./compare.js";
import { dashboard,pageCues } from "./desk.js";
import { delivery,verifyDeliverable,writeResult } from "./delivery.js";
import { locate,showEvidence } from "./evidence.js";
import { demand,MaterialError } from "./line.js";
import { quality } from "./quality.js";
import { id,integer,language,Registry } from "./registry.js";
import { preview,schedule,venuesForFilm } from "./schedule.js";

import { libraryReview,readLibrary } from "./library.js";
import { compareShows } from "./compare-show.js";

import { agenda,readAgenda } from "./agenda.js";

import {
  appendClaims,
  assertHandoverReport,
  buildClaim,
  claimCheck,
  handoverEntries,
  nextSeq,
  planHandover,
  readClaimOrLedger,
  readClaimsLedger,
  readDeclarationBatch,
  readHandover,
  resolveBatch,
  type Claim,
} from "./handover.js";

const handoverBatchOptions=[
  "handover","manifest","batch","declarations","catalog",
  "claims","ledger","request","output",
] as const;

const commands={
  agenda:["agenda"],
  library:["catalog"],
  "show-diff":["show","other-show"],
  author:["script","output"],
  script:[],
  circuit:["team"],
  density:["show","from","to","width"],
  blackout:["show"],
  release:["request","output"],
  "release-check":["request","receipt"],
  handover:[...handoverBatchOptions],
  handoff:[...handoverBatchOptions],
  dispatch:[...handoverBatchOptions],
  roster:[...handoverBatchOptions],
  "handover-check":["handover","manifest","batch","declarations","catalog","claims","ledger","request","receipt"],
  "handoff-check":["handover","manifest","batch","declarations","catalog","claims","ledger","request","receipt"],
  claim:["handover","manifest","batch","declarations","catalog","claims","ledger","request","output","show","entry","claim-id"],
  "claim-check":["claim","claim-file","claims","ledger","handover","manifest","show"],
  switch:[...handoverBatchOptions],
  cutover:[...handoverBatchOptions],
  recheck:["claim","claim-file","claims","ledger","handover","manifest","show"],
  inspect:["partial","after","limit","from","to"],
  compare:["widths"],
  variants:["other-file","other-track","unchanged"],
  venues:["film","language"],
  dashboard:[],
  schedule:["show"],
  preview:["show","from","to"],
  quality:["show"],
  evidence:["cue"],
  locate:["from","to"],
  coverage:["from","to"],
  deliver:["show","output"],
  verify:["show","delivery"],
} as const;

type Command=keyof typeof commands;

class Options{
  private readonly values=new Map<string,string>();
  constructor(args:string[],allowed:readonly string[]){
    demand(args.length%2===0,"option",0,0,"每项选项都要指定一个值");
    for(let i=0;i<args.length;i+=2){
      const name=args[i].slice(2);
      const value=args[i+1];
      demand(args[i].startsWith("--")&&allowed.includes(name)&&!this.values.has(name)&&value&&!value.startsWith("--"),
        "option",0,0,"出现未知参数、重复参数或缺少数值");
      this.values.set(name,value);
    }
  }

  optional(name:string){
    return this.values.get(name);
  }

  value(name:string,fallback?:string){
    const value=this.values.get(name)??fallback;
    demand(value!==undefined,"option",0,0,"缺少 --"+name);
    return value;
  }

  yes(name:string){
    const value=this.value(name,"no");
    demand(value==="yes"||value==="no","option",0,0,"请输入 yes 或 no");
    return value==="yes";
  }

  number(name:string,high:number,fallback?:number){
    const value=this.value(name,fallback?.toString());
    demand(/^(0|[1-9][0-9]{0,14})$/.test(value),"option",0,0,"需要无前导零的非负整数");
    return integer(Number(value),0,high,name);
  }
}

async function handoverContext(options:Options){
  const registry=new Registry(await readConfig(options.value("registry")));
  const handoverPath=options.optional("handover")??options.optional("manifest");
  demand(handoverPath,"option",0,0,"缺少 --handover 交接材料");
  const handover=readHandover(await readConfig(handoverPath));
  const batchPath=options.optional("batch")??options.optional("declarations")??options.optional("catalog");
  demand(batchPath,"option",0,0,"缺少 --batch 文件声明批次");
  const batch=readDeclarationBatch(await readConfig(batchPath));
  const chunk=options.number("chunk",1024*1024,8192);
  const resolved=await resolveBatch(handover,dirname(batchPath),batch,chunk);
  const claimsPath=options.optional("claims")??options.optional("ledger");
  const ledger=claimsPath?readClaimsLedger(await readConfig(claimsPath,64*1024*1024)):null;
  const requestPath=options.optional("request");
  const request=requestPath?releaseRequest(await readConfig(requestPath)):null;
  return {registry,handover,batch,resolved,ledger,request};
}

async function run(command:Command,options:Options){
  if(command==="author"){
    const draft=manufacture(await readConfig(options.value("script"),32*1024*1024));
    if(options.optional("output")) await writeResult(options.value("output"),draft.vtt);
    return {asset:draft.asset,count:draft.count};
  }
  if(command==="agenda"){
    const registry=new Registry(await readConfig(options.value("registry")));
    return agenda(registry,readAgenda(await readConfig(options.value("agenda"))));
  }
  if(command==="circuit"){
    const registry=new Registry(await readConfig(options.value("registry")));
    return circuit(registry,circuitTeam(await readConfig(options.value("team"))));
  }
  if(command==="library"){
    const catalog=options.value("catalog");
    const library=readLibrary(await readConfig(catalog));
    const registry=new Registry(await readConfig(options.value("registry")));
    return libraryReview(catalog,library,registry,options.number("chunk",1024*1024,8192));
  }
  if(command==="venues"){
    const registry=new Registry(await readConfig(options.value("registry")));
    const locale=options.optional("language");
    return venuesForFilm(registry,id(options.value("film"),"film"),locale?language(locale):undefined);
  }
  if(command==="handover"||command==="handoff"||command==="dispatch"||command==="roster"){
    const ctx=await handoverContext(options);
    const report=planHandover(ctx.registry,ctx.handover,ctx.resolved,ctx.ledger,ctx.request);
    if(options.optional("output")) await writeResult(options.value("output"),JSON.stringify(report,null,2)+"\n");
    return report;
  }
  if(command==="handover-check"||command==="handoff-check"){
    const ctx=await handoverContext(options);
    const receipt=await readConfig(options.value("receipt"),64*1024*1024);
    return assertHandoverReport(ctx.registry,ctx.handover,ctx.resolved,ctx.ledger,ctx.request,receipt);
  }
  if(command==="claim"){
    const ctx=await handoverContext(options);
    const showId=id(options.value("show"),"show");
    if(ctx.ledger?.claims.some(claim=>claim.show===showId)){
      throw new MaterialError("already_claimed",0,0,"该场次已经领用，旧领用记录保持原证据");
    }
    const cut=releaseRequest({label:"claim",shows:[showId],policy:"partial"});
    const report=planHandover(ctx.registry,ctx.handover,ctx.resolved,ctx.ledger,cut);
    const row=report.assignments.find(item=>item.show===showId);
    demand(row,"claim_show",0,0,"交接清单中没有该场次");
    const forcedEntry=options.optional("entry");
    const entryId=forcedEntry??row.chosen;
    demand(entryId,"claim_entry",0,0,"该场当前没有可领用的合格条目");
    const entry=handoverEntries(ctx.handover).find(item=>item.id===entryId);
    if(!entry) throw new MaterialError("claim_entry",0,0,"指定的授权条目不存在");
    if(forcedEntry){
      const candidate=row.candidates.find(item=>item.entry===forcedEntry);
      demand(candidate?.eligible,"entry_not_eligible",0,0,"指定候补未通过适用范围或同样的质量复核");
    }else if(row.state==="blocked"){
      throw new MaterialError("not_assignable",0,0,
        "该场没有可领用的合格条目："+row.reasons.map(reason=>reason.code).join(","));
    }
    const track=ctx.resolved.tracks.get(entry.id);
    if(!track||!track.completed){
      throw new MaterialError("material_incomplete",0,0,"指定条目的字幕材料不完整，不能领用");
    }
    const claimId=options.optional("claim-id")??("claim-"+randomUUID());
    const claim=buildClaim({
      registry:ctx.registry,handover:ctx.handover,entry,showId,track,
      file:ctx.resolved.sources.get(entry.id)??entry.label,seq:nextSeq(ctx.ledger),claimId,
    });
    const ledger=appendClaims(ctx.ledger,ctx.handover.id,[claim]);
    const output=options.optional("output");
    if(output) await writeResult(output,JSON.stringify(ledger,null,2)+"\n");
    return {claim,ledger:{id:ledger.id,count:ledger.claims.length},output:output??null};
  }
  if(command==="switch"||command==="cutover"){
    const ctx=await handoverContext(options);
    const report=planHandover(ctx.registry,ctx.handover,ctx.resolved,ctx.ledger,ctx.request);
    const claims:Claim[]=[];
    let seq=nextSeq(ctx.ledger);
    for(const row of report.assignments.filter(item=>item.state==="primary")){
      const entry=handoverEntries(ctx.handover).find(item=>item.id===row.chosen);
      const track=entry?ctx.resolved.tracks.get(entry.id):undefined;
      if(!entry||!track||!track.completed) continue;
      claims.push(buildClaim({
        registry:ctx.registry,handover:ctx.handover,entry,showId:row.show,track,
        file:ctx.resolved.sources.get(entry.id)??entry.label,seq:seq++,claimId:"switch-"+randomUUID(),
      }));
    }
    const ledger=appendClaims(ctx.ledger,ctx.handover.id,claims);
    const output=options.optional("output");
    if(output) await writeResult(output,JSON.stringify(ledger,null,2)+"\n");
    return {
      handover:ctx.handover.id,switchable:report.switchable,
      switched:claims.map(claim=>({show:claim.show,entry:claim.entry,claim:claim.id,seal:claim.proof.seal})),
      held:report.held,
      review:report.review.map(row=>({show:row.show,reasons:row.reasons.map(reason=>reason.code)})),
      ledger:{id:ledger.id,count:ledger.claims.length},output:output??null,
    };
  }
  const path=options.value("file");
  const trackId=trackIdentity(await readConfig(options.value("track"),32768));
  if(command==="compare"){
    const widths=options.value("widths","1,129,8192").split(",").map(value=>{
      demand(/^[1-9][0-9]{0,6}$/.test(value),"widths",0,0,"分块宽度需要整数");
      return integer(Number(value),1,1024*1024,"widths");
    });
    return compareTracks(path,trackId,widths);
  }
  const chunk=options.number("chunk",1024*1024,8192);
  const parsed=await loadTrack(path,trackId,chunk,command==="inspect"&&options.yes("partial"));
  const bound=2*24*3_600_000;
  if(command==="inspect"){
    const from=options.optional("from")!==undefined?options.number("from",bound):undefined;
    const to=options.optional("to")!==undefined?options.number("to",bound):undefined;
    demand(from===undefined||to===undefined||from<to,"time_window",0,0,"预览时间边界有误");
    return {count:parsed.cues.length,notes:parsed.notes.length,completed:parsed.completed,
      fault:parsed.fault,scanned:parsed.scanned,
      ...pageCues(parsed,options.number("after",25000,0),options.number("limit",200,20),from,to)};
  }
  if(command==="variants"){
    const other=trackIdentity(await readConfig(options.value("other-track"),32768));
    return compareVersions(parsed,await loadTrack(options.value("other-file"),other,chunk),options.yes("unchanged"));
  }
  if(command==="script") return scriptFrom(parsed);
  if(command==="evidence") return showEvidence(path,parsed,id(options.value("cue"),"cue"));
  if(command==="locate") return locate(parsed,{from:options.number("from",parsed.size),to:options.number("to",parsed.size)});
  if(command==="coverage") return ranges(parsed,options.number("from",bound),options.number("to",bound));
  const registry=new Registry(await readConfig(options.value("registry")));
  if(command==="dashboard") return dashboard(registry,parsed);
  if(command==="release"||command==="release-check"){
    const request=releaseRequest(await readConfig(options.value("request")));
    if(command==="release-check") return assertRelease(registry,parsed,request,await readConfig(options.value("receipt")));
    const result=release(registry,parsed,request);
    if(options.optional("output")) await writeResult(options.value("output"),JSON.stringify(result,null,2)+"\n");
    return result;
  }
  if(command==="claim-check"||command==="recheck"){
    const claimPath=options.optional("claim")??options.optional("claim-file");
    demand(claimPath,"option",0,0,"缺少 --claim 领用记录或台账");
    const claimValue=await readConfig(claimPath,64*1024*1024);
    const claim=readClaimOrLedger(claimValue,options.optional("show"));
    const handoverPath=options.optional("handover")??options.optional("manifest");
    demand(handoverPath,"option",0,0,"缺少 --handover 交接材料");
    const handover=readHandover(await readConfig(handoverPath));
    return claimCheck(registry,handover,claim,parsed);
  }
  const plan=schedule(registry,options.value("show"),parsed);
  switch(command){
    case "show-diff": return compareShows(plan,schedule(registry,options.value("other-show"),parsed));
    case "density": return density(plan,{start:options.number("from",bound),end:options.number("to",bound)},options.number("width",bound));
    case "blackout": return blackoutAudit(plan);
    case "schedule": return plan;
    case "preview": return preview(plan,{start:options.number("from",bound),end:options.number("to",bound)});
    case "quality": return quality(plan);
    case "deliver": {
      const draft=delivery(registry,parsed,plan);
      if(options.optional("output")) await writeResult(options.value("output"),JSON.stringify(draft,null,2)+"\n");
      return draft;
    }
    case "verify": {
      const saved=await readConfig(options.value("delivery"),64*1024*1024);
      demand(saved&&typeof saved==="object"&&"output" in saved&&typeof saved.output==="string"&&"proof" in saved,
        "delivery",0,0,"需要由接收工具保存的放映包");
      return verifyDeliverable(delivery(registry,parsed,plan),saved.output,saved.proof);
    }
  }
}

try{
  const [first,...args]=process.argv.slice(2);
  if(first===undefined||first==="--help"&&!args.length){
    console.log(JSON.stringify({usage:"npm start -- COMMAND --track IDENTITY --file SOURCE",commands:Object.keys(commands),options:commands}));
  }else{
    demand(Object.hasOwn(commands,first),"command",0,0,"未知操作");
    const command=first as Command;
    const value=await run(command,new Options(args,["file","track","registry","chunk",...commands[command]]));
    process.stdout.write(JSON.stringify(value,null,2)+"\n");
  }
}catch(error){
  const info=error instanceof MaterialError?{code:error.code,offset:error.offset,line:error.line,message:error.message}:
    {code:"operation",message:error instanceof Error?error.message:String(error)};
  process.stderr.write(JSON.stringify(info)+"\n");
  process.exitCode=2;
}
