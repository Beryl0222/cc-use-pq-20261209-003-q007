import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Registry } from "../src/registry.js";
import type { Identity } from "../src/assets.js";
import { loadTrack } from "../src/assets.js";
import { releaseRequest } from "../src/release.js";
import {
  appendClaims,
  assertHandoverReport,
  buildClaim,
  claimCheck,
  planHandover,
  readClaimsLedger,
  readDeclarationBatch,
  readHandover,
  resolveBatch,
  sameIdentity,
  type Claim,
  type Handover,
  type ResolvedBatch,
} from "../src/handover.js";
import { cue, identity, sample, store, temp } from "./support.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const runCli = (...args: string[]) =>
  JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: "utf8" })) as unknown as Record<string, unknown>;
const runCliFail = (...args: string[]) =>
  spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });

const head = "WEBVTT\n\n";
const mainVtt = head + [
  cue("M1", "00:01.000", "00:06.000", "开路"),
  cue("M2", "00:09.000", "00:14.000", "过河"),
  cue("M3", "00:16.000", "00:22.000", "点灯"),
  cue("M4", "00:25.000", "00:31.000", "赶路"),
  cue("M5", "00:40.000", "00:46.000", "到达"),
].join("");

const placeVtt = head + [
  cue("P1", "00:01.000", "00:05.200", "ភ្លៀងធ្លាក់\n红灯路"),
  cue("P2", "00:09.000", "00:16.000", "ចង្កៀង\n红灯路口"),
  cue("P3", "00:20.000", "00:27.000", "走这条路\n红灯路", " line:1"),
  cue("P4", "00:32.000", "00:38.000", "村边空场\n红灯路"),
].join("");

const wideVtt = head + [
  cue("W1", "00:01.200", "00:07.000", "小路"),
  cue("W2", "00:09.000", "00:14.000", "河边"),
  cue("W3", "00:18.000", "00:24.000", "灯笼"),
  cue("W4", "00:32.000", "00:38.000", "回家"),
].join("");

const brokenVtt = head +
  cue("B1", "00:01.000", "00:04.000", "ខ្លី") +
  cue("B2", "00:05.000", "00:09.000", "ខ្លី") +
  "BrokenTrail\n";

const strictMainVtt = head + [
  cue("X1", "00:01.000", "00:06.000", "一二三四五六"),
  cue("X2", "00:10.000", "00:14.000", "短"),
].join("");

interface World {
  folder: string;
  registry: Registry;
  handover: Handover;
  manifestObject: unknown;
  request: ReturnType<typeof releaseRequest>;
  bytes: Record<string, Buffer>;
  ids: Record<string, Identity>;
  batchOne: ReturnType<typeof readDeclarationBatch>;
  batchMainShuffled: ReturnType<typeof readDeclarationBatch>;
}

async function world(folder: string): Promise<World> {
  const { registry } = await sample();
  const texts: Record<string, string> = {
    main: mainVtt, place: placeVtt, wide: wideVtt, broken: brokenVtt, strict: strictMainVtt,
  };
  const bytes: Record<string, Buffer> = {};
  const ids: Record<string, Identity> = {};
  for (const [name, text] of Object.entries(texts)) {
    const buffer = Buffer.from(text);
    bytes[name] = buffer;
    await store(folder, `${name}.vtt`, buffer);
    ids[name] = identity(buffer, { version: name });
  }
  const manifestObject = {
    id: "ho-test",
    film: "River",
    language: "km",
    primary: {
      id: "main-km", label: "River.km.vtt", track: ids.main,
      scope: { venues: ["village", "school"], regions: ["km"], places: [] },
    },
    alternates: [
      {
        id: "alt-place", label: "River.km.vtt", track: ids.place,
        scope: { venues: ["village"], regions: ["km"], places: ["红灯路"] },
      },
      {
        id: "alt-wide", label: "River.km.wide.vtt", track: ids.wide,
        scope: { venues: ["village", "school"], regions: ["km"], places: [] },
      },
      {
        id: "alt-broken", label: "River.km.broken.vtt", track: ids.broken,
        scope: { venues: ["village"], regions: ["km"], places: [] },
      },
    ],
  };
  const handover = readHandover(manifestObject);
  const request = releaseRequest({ label: "cut", shows: ["First", "Second"], policy: "partial" });
  const decl = (id: string, entry: string, file: string, track: Identity, seq?: number) =>
    ({ id, entry, file, track, ...(seq === undefined ? {} : { seq }) });
  const batchOne = readDeclarationBatch({
    id: "batch-one",
    declarations: [
      decl("d-place", "alt-place", "place.vtt", ids.place, 2),
      decl("d-wide", "alt-wide", "wide.vtt", ids.wide, 3),
      decl("d-broken", "alt-broken", "broken.vtt", ids.broken, 4),
    ],
  });
  const batchMainShuffled = readDeclarationBatch({
    id: "batch-main",
    declarations: [
      decl("d-broken", "alt-broken", "broken.vtt", ids.broken),
      decl("d-main", "main-km", "main.vtt", ids.main),
      decl("d-wide", "alt-wide", "wide.vtt", ids.wide),
      decl("d-place", "alt-place", "place.vtt", ids.place),
    ],
  });
  return { folder, registry, handover, manifestObject, request, bytes, ids, batchOne, batchMainShuffled };
}

function emptyResolved(batch: ResolvedBatch["batch"]): ResolvedBatch {
  return { batch, outcomes: [], tracks: new Map(), sources: new Map() };
}

test("交接材料用完整身份区分同名文件，重复条目、未知字段和未知场地都被拒绝", async () => {
  await temp(async folder => {
    const w = await world(folder);
    // 主轨与特定地名词候补标签同名，但身份（摘要/版本）不同，不是同一个本地译制。
    assert.equal(w.handover.primary.label, w.handover.alternates[0].label);
    assert.notEqual(w.handover.primary.track.digest, w.handover.alternates[0].track.digest);
    assert.equal(sameIdentity(w.ids.place, w.handover.alternates[0].track), true);
    assert.equal(sameIdentity(w.ids.place, w.ids.wide), false);

    const duplicate = structuredClone(w.manifestObject) as Record<string, unknown>;
    (duplicate.alternates as unknown[]).push(structuredClone((w.manifestObject as any).alternates[0]));
    assert.throws(() => readHandover(duplicate), /交接条目标识重复/);

    const unknownField = structuredClone(w.manifestObject) as Record<string, unknown>;
    (unknownField as any).extra = 1;
    assert.throws(() => readHandover(unknownField), /未知或缺少的字段/);

    const badVenue = structuredClone(w.manifestObject) as any;
    badVenue.alternates[0].scope.venues = ["nowhere"];
    const badHandover = readHandover(badVenue);
    const empty = emptyResolved(readDeclarationBatch({ id: "empty", declarations: [] }));
    assert.throws(() => planHandover(w.registry, badHandover, empty, null, w.request), /找不到指定场地/);

    assert.throws(() => readDeclarationBatch({ id: "b", declarations: [
      { id: "d1", entry: "x", file: "../escape.vtt", track: w.ids.main },
    ] }), /同目录内的 \.vtt/);
  });
});

test("声明按顺序或交错到达结果一致；只有完整声明加完整字幕才成为可用候补", async () => {
  await temp(async folder => {
    const w = await world(folder);
    const ordered = await resolveBatch(w.handover, folder, w.batchOne, 1);
    // 同一批声明只是数组顺序被打乱，模拟交错接收；记录内容（含序号）保持不变。
    const shuffled = readDeclarationBatch({
      id: "batch-one",
      declarations: [...w.batchOne.declarations].reverse(),
    });
    const interleaved = await resolveBatch(w.handover, folder, shuffled, 7);
    const first = planHandover(w.registry, w.handover, ordered, null, w.request);
    const second = planHandover(w.registry, w.handover, interleaved, null, w.request);
    assert.equal(second.seal, first.seal);
    assert.deepEqual(second.assignments, first.assignments);
    assert.deepEqual(second.items.map(i => [i.show, i.state, i.entry]),
      [["First", "alternate", "alt-place"], ["Second", "alternate", "alt-wide"]]);

    const broken = ordered.outcomes.find(o => o.id === "d-broken");
    assert.equal(broken?.status, "incomplete");
    assert.equal(broken?.code, "truncated_cue");
    assert.equal(ordered.tracks.get("alt-broken")?.completed, false);
    // 不完整材料不进入合格选项。
    const firstRow = first.assignments.find(a => a.show === "First")!;
    assert.equal(firstRow.candidates.find(c => c.entry === "alt-broken")?.eligible, false);
    assert.ok(firstRow.candidates.find(c => c.entry === "alt-broken")?.reasons.some(r => r.code === "material_incomplete"));

    // 未授权身份与身份冲突都保留为归集结论，不产生可用条目。
    const rogue = readDeclarationBatch({ id: "rogue", declarations: [
      { id: "d-unknown", file: "main.vtt", track: identity(w.bytes.main, { version: "rogue" }) },
      { id: "d-conflict", entry: "alt-wide", file: "wide.vtt", track: w.ids.place },
    ] });
    const rogueResolved = await resolveBatch(w.handover, folder, rogue, 4);
    assert.equal(rogueResolved.outcomes.find(o => o.id === "d-unknown")?.status, "unmatched");
    assert.equal(rogueResolved.outcomes.find(o => o.id === "d-unknown")?.code, "identity_unauthorized");
    assert.equal(rogueResolved.outcomes.find(o => o.id === "d-conflict")?.status, "conflict");
    assert.equal(rogueResolved.outcomes.find(o => o.id === "d-conflict")?.code, "identity_conflict");
    assert.equal(rogueResolved.tracks.has("alt-wide"), false);
  });
});

test("两条候补同时覆盖时段时按场地范围与地名词取舍，主轨迟到只切回未领用的合格场", async () => {
  await temp(async folder => {
    const w = await world(folder);
    const before = await resolveBatch(w.handover, folder, w.batchOne, 1);
    const report = planHandover(w.registry, w.handover, before, null, w.request);

    const first = report.assignments.find(a => a.show === "First")!;
    const second = report.assignments.find(a => a.show === "Second")!;
    assert.equal(first.state, "alternate");
    assert.equal(first.chosen, "alt-place");
    const firstItem = report.items.find(i => i.show === "First")!;
    assert.deepEqual(firstItem.options.map(o => o.entry), ["alt-place", "alt-wide"]);
    const placeCandidate = first.candidates.find(c => c.entry === "alt-place")!;
    assert.deepEqual(placeCandidate.placeTerms.map(t => [t.term, t.found]), [["红灯路", true]]);
    assert.ok(placeCandidate.coverage && placeCandidate.coverage.coveredMs >= 24000);

    assert.equal(second.state, "alternate");
    assert.equal(second.chosen, "alt-wide");
    const placeAtSchool = second.candidates.find(c => c.entry === "alt-place")!;
    assert.equal(placeAtSchool.eligible, false);
    assert.equal(placeAtSchool.scopeMatch.venue, false);
    assert.ok(placeAtSchool.reasons.some(r => r.code === "scope_venue"));
    assert.equal(second.candidates.find(c => c.entry === "alt-wide")?.quality?.ready, true);
    assert.deepEqual(report.review, []);

    // 回执可逐字节复算。
    assert.deepEqual(assertHandoverReport(w.registry, w.handover, before, null, w.request, report), {
      verified: true, id: "ho-test", items: 2, review: 0, held: 0, switchable: 0, seal: report.seal,
    });

    // 领走 First 的特定地名词备选，冻结原证据。
    const placeTrack = before.tracks.get("alt-place")!;
    const firstEntry = w.handover.alternates.find(e => e.id === "alt-place")!;
    const firstClaim = buildClaim({
      registry: w.registry, handover: w.handover, entry: firstEntry, showId: "First",
      track: placeTrack, file: "place.vtt", seq: 1, claimId: "claim-first",
    });
    const ledger = readClaimsLedger({ id: "ledger", handover: "ho-test", claims: [firstClaim] });

    // 主轨后来到达（声明交错），重新归集并在同一登记下重算。
    const afterMain = await resolveBatch(w.handover, folder, w.batchMainShuffled, 1);
    const report2 = planHandover(w.registry, w.handover, afterMain, ledger, w.request);
    const first2 = report2.assignments.find(a => a.show === "First")!;
    const second2 = report2.assignments.find(a => a.show === "Second")!;
    assert.equal(first2.state, "claimed");
    assert.equal(first2.effective?.claim?.id, "claim-first");
    assert.equal(first2.effective?.track.digest, w.ids.place.digest);
    assert.deepEqual(report2.held, ["First"]);
    assert.deepEqual(report2.switchable, ["Second"]);
    assert.equal(second2.state, "primary");
    assert.equal(second2.chosen, "main-km");
    assert.deepEqual(report2.items.find(i => i.show === "Second")!.options.map(o => o.entry),
      ["main-km", "alt-wide"]);

    // 对未交付的 Second 执行切回，追加主轨领用；旧 First 记录原封不动。
    const mainEntry = w.handover.primary;
    const mainTrack = afterMain.tracks.get("main-km")!;
    const secondClaim = buildClaim({
      registry: w.registry, handover: w.handover, entry: mainEntry, showId: "Second",
      track: mainTrack, file: "main.vtt", seq: 2, claimId: "claim-second-main",
    });
    const ledger2 = appendClaims(ledger, w.handover.id, [secondClaim]);
    assert.equal(ledger2.claims[0].proof.seal, firstClaim.proof.seal);
    const report3 = planHandover(w.registry, w.handover, afterMain, ledger2, w.request);
    assert.deepEqual(report3.held, ["First", "Second"]);
    assert.deepEqual(report3.switchable, []);
    assert.deepEqual(report3.items.map(i => [i.show, i.state, i.entry]), [
      ["First", "claimed", "alt-place"], ["Second", "claimed", "main-km"],
    ]);

    // 已领走的备选可复查资格、内容回执与实际接收来源。
    const reloadedPlace = await loadTrack(join(folder, "place.vtt"), w.ids.place, 1);
    const recheck = claimCheck(w.registry, w.handover, firstClaim, reloadedPlace);
    assert.equal(recheck.verdict, "confirmed");
    assert.equal(recheck.eligibility.ready, true);
    assert.equal(recheck.content.proofMatches, true);
    assert.equal(recheck.source.digest, w.ids.place.digest);

    const wrongSource = await loadTrack(join(folder, "main.vtt"), w.ids.main, 1);
    assert.throws(() => claimCheck(w.registry, w.handover, firstClaim, wrongSource), /实际接收文件/);

    const tampered: Claim = { ...firstClaim, proof: { ...firstClaim.proof, seal: "b".repeat(64) } };
    const tamperedCheck = claimCheck(w.registry, w.handover, tampered, reloadedPlace);
    assert.equal(tamperedCheck.verdict, "evidence_mismatch");
  });
});

test("主轨质量不过关或未完整时不可切回，未领用场继续使用合格候补", async () => {
  await temp(async folder => {
    const w = await world(folder);
    const secondOnly = releaseRequest({ label: "second", shows: ["Second"], policy: "partial" });

    // 主轨正文超过 school 的每行四字宽度：同一套质量复核不通过。
    const strictManifestObject = {
      id: "ho-strict", film: "River", language: "km",
      primary: {
        id: "main-km", label: "River.km.vtt", track: w.ids.strict,
        scope: { venues: ["village", "school"], regions: ["km"], places: [] },
      },
      alternates: [{
        id: "alt-wide", label: "River.km.wide.vtt", track: w.ids.wide,
        scope: { venues: ["village", "school"], regions: ["km"], places: [] },
      }],
    };
    const strictHandover = readHandover(strictManifestObject);
    const strictBatch = readDeclarationBatch({ id: "strict", declarations: [
      { id: "d-strict-main", entry: "main-km", file: "strict.vtt", track: w.ids.strict },
      { id: "d-wide", entry: "alt-wide", file: "wide.vtt", track: w.ids.wide },
    ] });
    const resolved = await resolveBatch(strictHandover, folder, strictBatch, 1);
    const report = planHandover(w.registry, strictHandover, resolved, null, secondOnly);
    const row = report.assignments[0];
    assert.equal(row.show, "Second");
    assert.equal(row.state, "alternate");
    assert.equal(row.chosen, "alt-wide");
    const mainCandidate = row.candidates.find(c => c.entry === "main-km")!;
    assert.equal(mainCandidate.eligible, false);
    assert.ok(mainCandidate.quality && mainCandidate.quality.ready === false);
    assert.ok(mainCandidate.quality?.codes.width);
    assert.ok(mainCandidate.reasons.some(r => r.code === "quality"));
    assert.deepEqual(report.switchable, []);

    // 主轨本身截断：归集为 incomplete，同样不能切回。
    const brokenMainManifest = structuredClone(strictManifestObject) as any;
    brokenMainManifest.id = "ho-broken-main";
    brokenMainManifest.primary.track = w.ids.broken;
    const brokenHandover = readHandover(brokenMainManifest);
    const brokenBatch = readDeclarationBatch({ id: "broken-main", declarations: [
      { id: "d-bm", entry: "main-km", file: "broken.vtt", track: w.ids.broken },
    ] });
    const brokenResolved = await resolveBatch(brokenHandover, folder, brokenBatch, 1);
    const brokenReport = planHandover(w.registry, brokenHandover, brokenResolved, null, secondOnly);
    assert.equal(brokenReport.assignments[0].state, "blocked");
    assert.ok(brokenReport.review[0].reasons.some(r => r.code === "material_incomplete"));
  });
});

test("只有部分材料时给出同一份拒绝清单，台账与声明的重复记录被拒绝", async () => {
  await temp(async folder => {
    const w = await world(folder);
    // 单一条目、单一破损材料：该场进入 review 并保留全部理由。
    const manifestObject = {
      id: "ho-only-broken", film: "River", language: "km",
      primary: {
        id: "main-km", label: "main.vtt", track: w.ids.main,
        scope: { venues: ["village", "school"], regions: ["km"], places: [] },
      },
      alternates: [{
        id: "alt-broken", label: "broken.vtt", track: w.ids.broken,
        scope: { venues: ["village"], regions: ["km"], places: [] },
      }],
    };
    const handover = readHandover(manifestObject);
    const batch = readDeclarationBatch({ id: "b", declarations: [
      { id: "d-broken", entry: "alt-broken", file: "broken.vtt", track: w.ids.broken },
      { id: "d-missing", entry: "main-km", file: "missing.vtt", track: w.ids.main },
    ] });
    const resolved = await resolveBatch(handover, folder, batch, 1);
    const request = releaseRequest({ label: "village", shows: ["First"], policy: "partial" });
    const report = planHandover(w.registry, handover, resolved, null, request);
    assert.equal(report.items.length, 0);
    assert.equal(report.review.length, 1);
    const codes = report.review[0].reasons.map(r => r.code);
    assert.ok(codes.includes("material_incomplete"));
    assert.ok(codes.includes("entry_missing") || codes.includes("batch_read"));
    const missingOutcome = resolved.outcomes.find(o => o.id === "d-missing")!;
    assert.equal(missingOutcome.status, "error");
    assert.equal(missingOutcome.code, "batch_read");

    // 台账：同场重复领用、编号重复、序号重复都不能落盘。
    const claim = buildClaim({
      registry: w.registry, handover: w.handover, entry: w.handover.alternates[1],
      showId: "Second", track: (await resolveBatch(w.handover, folder, w.batchOne, 1)).tracks.get("alt-wide")!,
      file: "wide.vtt", seq: 1, claimId: "c1",
    });
    assert.throws(() => readClaimsLedger({ id: "l", handover: "ho-test", claims: [claim, { ...claim, id: "c2", seq: 2 }] }),
      /同一场次已有领用/);
    assert.throws(() => readClaimsLedger({ id: "l", handover: "ho-test", claims: [claim, { ...claim, seq: 2, show: "First" }] }),
      /领用编号重复/);
    assert.throws(() => readClaimsLedger({ id: "l", handover: "ho-test", claims: [claim, { ...claim, id: "c2", show: "First" }] }),
      /领用序号重复/);
  });
});

test("CLI 串联交接、对账、领用、切回与来源复查，坏回执和错来源退出码为 2", async () => {
  await temp(async folder => {
    const w = await world(folder);
    const manifestPath = join(folder, "manifest.json");
    const batchPath = join(folder, "batch.json");
    const mainBatchPath = join(folder, "batch-main.json");
    const requestPath = join(folder, "request.json");
    const mainTrackPath = join(folder, "main.track.json");
    await writeFile(manifestPath, JSON.stringify(w.manifestObject));
    await writeFile(batchPath, JSON.stringify(w.batchOne));
    await writeFile(mainBatchPath, JSON.stringify(w.batchMainShuffled));
    await writeFile(requestPath, JSON.stringify({ label: "cut", shows: ["First", "Second"], policy: "partial" }));
    await writeFile(mainTrackPath, JSON.stringify(w.ids.main));

    const reg = ["--registry", "samples/registry.json"];
    const ho = ["--handover", manifestPath];

    const report = runCli("handover", ...reg, ...ho, "--batch", batchPath, "--request", requestPath) as any;
    assert.deepEqual(report.items.map((i: any) => [i.show, i.state, i.entry]),
      [["First", "alternate", "alt-place"], ["Second", "alternate", "alt-wide"]]);

    const receipt = join(folder, "receipt.json");
    runCli("handover", ...reg, ...ho, "--batch", batchPath, "--request", requestPath, "--output", receipt);
    const checked = runCli("handover-check", ...reg, ...ho, "--batch", batchPath, "--request", requestPath, "--receipt", receipt);
    assert.equal(checked.verified, true);

    const ledger1 = join(folder, "ledger1.json");
    const claimed = runCli("claim", ...reg, ...ho, "--batch", batchPath, "--request", requestPath,
      "--show", "First", "--entry", "alt-place", "--claim-id", "cli-claim-first", "--output", ledger1) as any;
    assert.equal(claimed.claim.show, "First");
    assert.equal(claimed.ledger.count, 1);

    const held = runCli("handover", ...reg, ...ho, "--batch", mainBatchPath, "--claims", ledger1, "--request", requestPath) as any;
    assert.deepEqual(held.held, ["First"]);
    assert.deepEqual(held.switchable, ["Second"]);

    const ledger2 = join(folder, "ledger2.json");
    const switched = runCli("switch", ...reg, ...ho, "--batch", mainBatchPath, "--claims", ledger1,
      "--request", requestPath, "--output", ledger2) as any;
    assert.deepEqual(switched.switchable, ["Second"]);
    assert.equal(switched.switched[0].entry, "main-km");

    const recheck = runCli("claim-check", ...reg,
      "--handover", manifestPath, "--claim", ledger2, "--show", "Second",
      "--file", join(folder, "main.vtt"), "--track", mainTrackPath) as any;
    assert.equal(recheck.verdict, "confirmed");
    assert.equal(recheck.content.proofMatches, true);

    // 篡改回执 -> 对账失败。
    const tamperedReceipt = join(folder, "bad-receipt.json");
    const bad = JSON.parse(await readFile(receipt, "utf8"));
    bad.label = "nope";
    await writeFile(tamperedReceipt, JSON.stringify(bad));
    const badCheck = runCliFail("handover-check", ...reg, ...ho, "--batch", batchPath,
      "--request", requestPath, "--receipt", tamperedReceipt);
    assert.equal(badCheck.status, 2);
    assert.match(JSON.parse(badCheck.stderr).code, /handover_proof/);

    // 重复领用 -> 退出码 2。
    const dup = runCliFail("claim", ...reg, ...ho, "--batch", mainBatchPath, "--claims", ledger1,
      "--show", "First", "--output", join(folder, "dup.json"));
    assert.equal(dup.status, 2);
    assert.equal(JSON.parse(dup.stderr).code, "already_claimed");
  });
});
