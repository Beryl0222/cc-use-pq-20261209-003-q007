// 生成 samples/handover 下的可复算交接样例：
// 主轨迟到；两条候补同时覆盖节目时段——alt-place 只适用于 village 且携带
// 特定地名词“红灯路”，alt-wide 适用于 village+school 更多场地；
// alt-broken 是未完整闭合的材料，用于保留拒绝理由。
// 运行：npm run build && node scripts/gen-handover-samples.mjs
import { createHash } from "node:crypto";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { manufacture } from "../dist/src/author.js";
import { Registry } from "../dist/src/registry.js";
import {
  readHandover,
  readDeclarationBatch,
  resolveBatch,
  planHandover,
  buildClaim,
} from "../dist/src/handover.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "samples", "handover");
mkdirSync(dir, { recursive: true });
const writeJson = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value, null, 2) + "\n");
const readJson = path => JSON.parse(readFileSync(path, "utf8"));
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function makeTrack(version, cues) {
  const draft = manufacture({ film: "River", language: "km", version, cues });
  writeFileSync(join(dir, version + ".vtt"), draft.vtt);
  writeJson(version + ".track.json", draft.asset);
  return draft.asset;
}

// 主轨：短句、宽限充足，同时满足 village 与严格的 school 场地规则。
const mainTrack = makeTrack("runMain", [
  { id: "M1", start: 1000, end: 6000, line: null, align: "center", rows: ["开路"] },
  { id: "M2", start: 9000, end: 14000, line: null, align: "center", rows: ["过河"] },
  { id: "M3", start: 16000, end: 22000, line: null, align: "start", rows: ["点灯"] },
  { id: "M4", start: 25000, end: 31000, line: null, align: "center", rows: ["赶路"] },
  { id: "M5", start: 40000, end: 46000, line: null, align: "end", rows: ["到达"] },
]);

// 特定地名词候补：仅授权 village；正文携带“红灯路”地名。
const placeTrack = makeTrack("placeKm", [
  { id: "P1", start: 1000, end: 5200, line: null, align: "center", rows: ["ភ្លៀងធ្លាក់", "红灯路"] },
  { id: "P2", start: 9000, end: 16000, line: null, align: "center", rows: ["ចង្កៀង", "红灯路口"] },
  { id: "P3", start: 20000, end: 27000, line: 1, align: "start", rows: ["走这条路", "红灯路"] },
  { id: "P4", start: 32000, end: 38000, line: null, align: "end", rows: ["村边空场", "红灯路"] },
]);

// 更多地点候补：短行满足 school 的每行四字与一行限制，覆盖两个场地。
const wideTrack = makeTrack("wideKm", [
  { id: "W1", start: 1200, end: 7000, line: null, align: "center", rows: ["小路"] },
  { id: "W2", start: 9000, end: 14000, line: null, align: "center", rows: ["河边"] },
  { id: "W3", start: 18000, end: 24000, line: null, align: "center", rows: ["灯笼"] },
  { id: "W4", start: 32000, end: 38000, line: null, align: "end", rows: ["回家"] },
]);

// 未完整闭合的候补原件：完整前缀后只剩一个字幕编号。
const brokenBytes = Buffer.from(
  "WEBVTT\n\n" +
  "B1\n00:01.000 --> 00:04.000\nខ្លី\n\n" +
  "B2\n00:05.000 --> 00:09.000\nខ្លី\n\n" +
  "BrokenTrail\n",
);
writeFileSync(join(dir, "broken.vtt"), brokenBytes);
const brokenTrack = {
  film: "River", language: "km", version: "runBroken",
  size: brokenBytes.length, digest: sha256(brokenBytes),
};
writeJson("runBroken.track.json", brokenTrack);

const manifest = {
  id: "ho-river-km-001",
  film: "River",
  language: "km",
  primary: {
    id: "main-km", label: "River.km.vtt", track: mainTrack,
    scope: { venues: ["village", "school"], regions: ["km"], places: [] },
  },
  alternates: [
    {
      id: "alt-place", label: "River.km.vtt", track: placeTrack,
      scope: { venues: ["village"], regions: ["km"], places: ["红灯路"] },
    },
    {
      id: "alt-wide", label: "River.km.wide.vtt", track: wideTrack,
      scope: { venues: ["village", "school"], regions: ["km"], places: [] },
    },
    {
      id: "alt-broken", label: "River.km.broken.vtt", track: brokenTrack,
      scope: { venues: ["village"], regions: ["km"], places: [] },
    },
  ],
};
writeJson("manifest.json", manifest);

const batchOne = {
  id: "batch-before-main",
  declarations: [
    { id: "d-place", entry: "alt-place", file: "placeKm.vtt", track: placeTrack, seq: 2 },
    { id: "d-wide", entry: "alt-wide", file: "wideKm.vtt", track: wideTrack, seq: 3 },
    { id: "d-broken", entry: "alt-broken", file: "broken.vtt", track: brokenTrack, seq: 4 },
  ],
};
writeJson("batch.json", batchOne);

// 主轨后来到达；声明数组故意交错排列且不带 seq，复算结果必须与顺序无关。
const batchMain = {
  id: "batch-main-arrived",
  declarations: [
    { id: "d-broken", entry: "alt-broken", file: "broken.vtt", track: brokenTrack },
    { id: "d-main", entry: "main-km", file: "runMain.vtt", track: mainTrack },
    { id: "d-wide", entry: "alt-wide", file: "wideKm.vtt", track: wideTrack },
    { id: "d-place", entry: "alt-place", file: "placeKm.vtt", track: placeTrack },
  ],
};
writeJson("batch-main.json", batchMain);

const request = { label: "route-km", shows: ["First", "Second"], policy: "partial" };
writeJson("request.json", request);

// 用第一批材料复算初始清单，并把 First 对 alt-place 的领用冻成台账样例。
const registry = new Registry(readJson(join(root, "samples", "registry.json")));
const handover = readHandover(manifest);
const resolved = await resolveBatch(handover, dir, readDeclarationBatch(batchOne), 8192);
const report = planHandover(registry, handover, resolved, null, request);

const byShow = new Map(report.assignments.map(row => [row.show, row]));
const first = byShow.get("First");
const second = byShow.get("Second");
console.log("初始交接：", report.items.map(item => [item.show, item.state, item.entry]));
console.log("First 候选：", first.candidates.map(c => [c.entry, c.eligible, c.quality?.ready, c.placeTerms]));
console.log("Second 候选：", second.candidates.map(c => [c.entry, c.eligible, c.scopeMatch, c.quality?.ready]));
console.log("声明归集：", report.declarations.map(d => [d.id, d.status, d.code]));

if (first.state !== "alternate" || first.chosen !== "alt-place") {
  throw new Error("样例场景不符：First 应推荐特定地名词候补 alt-place");
}
if (second.state !== "alternate" || second.chosen !== "alt-wide") {
  throw new Error("样例场景不符：Second 应推荐更多场地候补 alt-wide");
}
if (!report.declarations.some(d => d.id === "d-broken" && d.status === "incomplete" && d.code === "truncated_cue")) {
  throw new Error("样例场景不符：破损候补应保留 truncated_cue 拒绝理由");
}

const placeEntry = handover.alternates.find(entry => entry.id === "alt-place");
const placeTrackLoaded = resolved.tracks.get("alt-place");
const claim = buildClaim({
  registry, handover, entry: placeEntry, showId: "First",
  track: placeTrackLoaded, file: "placeKm.vtt", seq: 1, claimId: "claim-first-place",
});
writeJson("ledger-first.json", { id: "ledger-first", handover: handover.id, claims: [claim] });
console.log("已生成 samples/handover 样例与 ledger-first.json，claim seal=", claim.proof.seal);
