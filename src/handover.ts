import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { loadTrack, trackIdentity, type Identity, type Track } from "./assets.js";
import { delivery } from "./delivery.js";
import { ranges } from "./compare.js";
import { demand, MaterialError } from "./line.js";
import { id, integer, language, object, type Registry } from "./registry.js";
import { quality } from "./quality.js";
import { schedule } from "./schedule.js";
import type { ReleaseRequest } from "./release.js";

export type DeliveryProof = ReturnType<typeof delivery>["proof"];

/*
 * 巡映交班：交接材料（预定主轨 + 授权候补 + 场地/语言区域/地名词范围）、
 * 同批文件声明的顺序无关归集、逐场质量复核与领用冻结、主轨迟到后的切回清单。
 * 所有结果都是登记与已验材料的纯函数，报告带封签，可逐字节复算。
 */

export interface Scope {
  venues: string[];
  regions: string[];
  places: string[];
}

export interface EntryAuth {
  id: string;
  label: string;
  track: Identity;
  scope: Scope;
}

export interface Handover {
  id: string;
  film: string;
  language: string;
  primary: EntryAuth;
  alternates: EntryAuth[];
}

export interface Declaration {
  id: string;
  entry?: string;
  file: string;
  track: Identity;
  seq?: number;
}

export interface DeclarationBatch {
  id: string;
  declarations: Declaration[];
}

export interface Claim {
  schema: 1;
  id: string;
  handover: string;
  show: string;
  entry: string;
  role: "primary" | "alternate";
  label: string;
  file: string;
  seq: number;
  track: Identity;
  registry: string;
  proof: DeliveryProof;
}

export interface ClaimLedger {
  id: string;
  handover: string;
  claims: Claim[];
}

export type OutcomeStatus = "fulfilled" | "incomplete" | "conflict" | "unmatched" | "error";

export interface DeclarationOutcome {
  id: string;
  entry: string | null;
  file: string;
  status: OutcomeStatus;
  code: string | null;
  message: string | null;
  fault: Track["fault"];
  identity: Identity | null;
}

export interface ResolvedBatch {
  batch: DeclarationBatch;
  outcomes: DeclarationOutcome[];
  /** 交接条目编号 -> 已读取的字幕轨（未完整时也保留，故障在 fault 上） */
  tracks: Map<string, Track>;
  /** 交接条目编号 -> 实际接收来源文件名 */
  sources: Map<string, string>;
}

export interface Reason {
  code: string;
  message: string;
  entry?: string;
}

export interface PlaceTerm {
  term: string;
  found: boolean;
}

export interface Candidate {
  entry: string;
  role: "primary" | "alternate";
  label: string;
  track: Identity;
  arrived: boolean;
  completed: boolean;
  source: string | null;
  scope: Scope;
  scopeMatch: { venue: boolean; region: boolean };
  placeTerms: PlaceTerm[];
  coverage: { coveredMs: number; holeCount: number } | null;
  quality: {
    ready: boolean;
    codes: Record<string, number>;
    violations: number;
    visible: number;
    muted: number;
  } | null;
  eligible: boolean;
  specificity: number;
  reasons: Reason[];
}

export interface FrozenEffective {
  entry: string;
  role: "primary" | "alternate";
  label: string;
  track: Identity;
  source: string | null;
  claim: { id: string; seq: number; seal: string } | null;
}

export type AssignmentState = "claimed" | "primary" | "alternate" | "blocked";

export interface Assignment {
  show: string;
  film: string;
  venue: string;
  language: string;
  start: number;
  state: AssignmentState;
  chosen: string | null;
  effective: FrozenEffective | null;
  candidates: Candidate[];
  reasons: Reason[];
}

export interface EntryReport {
  id: string;
  role: "primary" | "alternate";
  label: string;
  track: Identity;
  scope: Scope;
  arrived: boolean;
  completed: boolean;
  source: string | null;
  fault: Track["fault"];
  outcomes: { id: string; status: OutcomeStatus; code: string | null }[];
}

export interface HandoverItem {
  show: string;
  venue: string;
  language: string;
  state: Exclude<AssignmentState, "blocked">;
  entry: string;
  role: "primary" | "alternate";
  label: string;
  track: Identity;
  source: string | null;
  claim: FrozenEffective["claim"] | null;
  options: { entry: string; role: "primary" | "alternate"; label: string; specificity: number; placeTerms: PlaceTerm[] }[];
}

export interface HandoverReview {
  show: string;
  venue: string | null;
  language: string | null;
  reasons: Reason[];
}

export interface HandoverReport {
  schema: 1;
  id: string;
  label: string;
  policy: string;
  cut: { kind: "route" | "request"; shows: string[] };
  registry: string;
  handover: string;
  batch: string;
  ledger: string | null;
  entries: EntryReport[];
  declarations: DeclarationOutcome[];
  assignments: Assignment[];
  items: HandoverItem[];
  review: HandoverReview[];
  held: string[];
  switchable: string[];
  seal: string;
}

/* ---------------- 校验与解析 ---------------- */

function asArray(value: unknown, min: number, max: number, group: string): unknown[] {
  demand(Array.isArray(value) && value.length >= min && value.length <= max, group, 0, 0,
    `登记条数需要在 ${min} 到 ${max} 之间`);
  return value;
}

function labelText(value: unknown, group: string): string {
  demand(typeof value === "string" && value.trim() && value.length <= 180 &&
    !/[\u0000-\u001f]/.test(value), group, 0, 0, "条目标签为空、太长或包含控制字符");
  return value.normalize("NFC");
}

function placeTerm(value: unknown): string {
  demand(typeof value === "string" && value.trim() && value.length <= 64 &&
    !/[\u0000-\u001f]/.test(value), "place", 0, 0, "地名词为空、太长或包含控制字符");
  return value.normalize("NFC");
}

export function plainVttFile(value: unknown): string {
  demand(typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,121}\.vtt$/.test(value),
    "batch_file", 0, 0, "声明材料必须是清单同目录内的 .vtt 文件名");
  return value;
}

function readScope(value: unknown, index: number): Scope {
  const row = object(value, ["venues", "regions", "places"], "scope", index);
  const venues = asArray(row.venues, 0, 96, "venues").map(item => id(item, "venue"));
  const regions = asArray(row.regions, 0, 8, "regions").map(item => language(item));
  const places = asArray(row.places, 0, 32, "places").map(placeTerm);
  demand(new Set(venues).size === venues.length, "scope_venue", index, 0, "适用场地重复登记");
  demand(new Set(regions).size === regions.length, "scope_region", index, 0, "语言区域重复登记");
  demand(new Set(places).size === places.length, "scope_place", index, 0, "地名词重复登记");
  return { venues, regions, places };
}

function readEntry(value: unknown, group: string, index: number): EntryAuth {
  const row = object(value, ["id", "label", "track", "scope"], group, index);
  return {
    id: id(row.id, "entry"),
    label: labelText(row.label, group),
    track: trackIdentity(row.track),
    scope: readScope(row.scope, index),
  };
}

export function readHandover(value: unknown): Handover {
  const root = object(value, ["id", "film", "language", "primary", "alternates"], "handover");
  const film = id(root.film, "film");
  const languageCode = language(root.language);
  const primary = readEntry(root.primary, "primary", 0);
  const alternates = asArray(root.alternates, 0, 24, "alternates").map((item, index) => readEntry(item, "alternate", index));
  const entries = [primary, ...alternates];
  demand(new Set(entries.map(item => item.id)).size === entries.length,
    "handover_entry", 0, 0, "交接条目标识重复");
  for (const entry of entries) {
    demand(entry.track.film === film, "handover_film", 0, 0, "条目的影片与交接批次不一致");
    demand(entry.track.language === languageCode, "handover_language", 0, 0, "条目的语种与交接批次不一致");
  }
  return { id: id(root.id, "handover"), film, language: languageCode, primary, alternates };
}

export function readDeclaration(value: unknown): Declaration {
  demand(value !== null && typeof value === "object" && !Array.isArray(value),
    "declaration", 0, 0, "文件声明需要对象记录");
  const row = value as Record<string, unknown>;
  const keys = Object.keys(row);
  for (const key of keys) {
    demand(["id", "entry", "file", "track", "seq"].includes(key),
      "declaration", 0, 0, "文件声明有未知或缺少的字段");
  }
  demand(keys.includes("id") && keys.includes("file") && keys.includes("track"),
    "declaration", 0, 0, "文件声明缺少编号、文件或轨道身份");
  return {
    id: id(row.id, "declaration"),
    entry: row.entry === undefined ? undefined : id(row.entry, "entry"),
    file: plainVttFile(row.file),
    track: trackIdentity(row.track),
    seq: row.seq === undefined ? undefined : integer(row.seq, 1, 1_000_000, "seq"),
  };
}

export function readDeclarationBatch(value: unknown): DeclarationBatch {
  const root = object(value, ["id", "declarations"], "batch");
  const declarations = asArray(root.declarations, 0, 128, "declarations")
    .map((item, index) => readDeclaration(item));
  demand(new Set(declarations.map(item => item.id)).size === declarations.length,
    "declaration_id", 0, 0, "文件声明编号重复");
  return { id: id(root.id, "batch"), declarations };
}

function hex64(value: unknown, name: string): string {
  demand(typeof value === "string" && /^[a-f0-9]{64}$/.test(value), name, 0, 0, "需要小写 SHA-256");
  return value;
}

const PROOF_KEYS = ["schema", "show", "film", "language", "version", "assets", "registry",
  "content", "count", "chosen", "seal"];

export function readClaim(value: unknown): Claim {
  const row = object(value, ["schema", "id", "handover", "show", "entry", "role", "label",
    "file", "seq", "track", "registry", "proof"], "claim");
  demand(row.schema === 1, "claim_schema", 0, 0, "领用记录版本不受支持");
  const role = row.role;
  demand(role === "primary" || role === "alternate", "claim_role", 0, 0, "领用角色未知");
  const proof = object(row.proof, PROOF_KEYS, "proof");
  demand(proof.schema === 1 && typeof proof.seal === "string" && /^[a-f0-9]{64}$/.test(proof.seal),
    "proof", 0, 0, "放映回执缺少封签");
  const proofCount = proof.count;
  demand(typeof proofCount === "number" && Number.isInteger(proofCount) && proofCount >= 0,
    "proof", 0, 0, "放映回执条数无效");
  return {
    schema: 1,
    id: id(row.id, "claim"),
    handover: id(row.handover, "handover"),
    show: id(row.show, "show"),
    entry: id(row.entry, "entry"),
    role,
    label: labelText(row.label, "claim_label"),
    file: plainVttFile(row.file),
    seq: integer(row.seq, 1, 100_000, "seq"),
    track: trackIdentity(row.track),
    registry: hex64(row.registry, "claim_registry"),
    proof: proof as unknown as DeliveryProof,
  };
}

export function readClaimsLedger(value: unknown): ClaimLedger {
  const root = object(value, ["id", "handover", "claims"], "ledger");
  const claims = asArray(root.claims, 0, 256, "claims").map(item => readClaim(item));
  demand(new Set(claims.map(item => item.id)).size === claims.length,
    "claim_id", 0, 0, "领用编号重复");
  demand(new Set(claims.map(item => item.show)).size === claims.length,
    "claim_show", 0, 0, "同一场次已有领用记录，旧领用必须保留原证据");
  demand(new Set(claims.map(item => item.seq)).size === claims.length,
    "claim_seq", 0, 0, "领用序号重复");
  claims.sort((left, right) => left.seq - right.seq);
  return { id: id(root.id, "ledger"), handover: id(root.handover, "handover"), claims };
}

export function readClaimOrLedger(value: unknown, showId?: string): Claim {
  if (value !== null && typeof value === "object" && !Array.isArray(value) && "claims" in value) {
    const ledger = readClaimsLedger(value);
    const wanted = showId === undefined ? undefined : id(showId, "show");
    const claim = wanted === undefined
      ? (ledger.claims.length === 1 ? ledger.claims[0] : undefined)
      : ledger.claims.find(item => item.show === wanted);
    demand(claim, "claim_show", 0, 0, "台账中找不到该场次的领用记录");
    return claim;
  }
  return readClaim(value);
}

/* ---------------- 身份与归集 ---------------- */

export function sameIdentity(left: Identity, right: Identity): boolean {
  return left.film === right.film && left.language === right.language &&
    left.version === right.version && left.digest === right.digest && left.size === right.size;
}

export function handoverEntries(handover: Handover): EntryAuth[] {
  return [handover.primary, ...handover.alternates];
}

export function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function baseLanguage(code: string): string {
  return code.split("-")[0];
}

/** 封签使用与到达顺序无关的声明投影：同一批声明无论按什么顺序或交错到达，摘要一致。 */
function normalizedBatch(batch: DeclarationBatch): unknown {
  return {
    id: batch.id,
    declarations: [...batch.declarations]
      .sort((left, right) => (left.id < right.id ? -1 : Number(left.id > right.id)))
      .map(declaration => ({
        id: declaration.id,
        ...(declaration.entry === undefined ? {} : { entry: declaration.entry }),
        file: declaration.file,
        track: declaration.track,
        ...(declaration.seq === undefined ? {} : { seq: declaration.seq }),
      })),
  };
}

export function regionMatches(regions: string[], showLanguage: string): boolean {
  return regions.length === 0 || regions.some(region =>
    region === showLanguage || baseLanguage(region) === baseLanguage(showLanguage));
}

/**
 * 按声明数组的任意顺序归集：声明先与授权条目按 entry 编号或完整轨道身份对账，
 * 再实际读取原件核对大小、摘要与完整解析。只有完整声明加完整字幕才映射为可用条目。
 */
export async function resolveBatch(
  handover: Handover,
  baseDir: string,
  batch: DeclarationBatch,
  chunk: number,
): Promise<ResolvedBatch> {
  const entries = handoverEntries(handover);
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const outcomes: DeclarationOutcome[] = [];
  const tracks = new Map<string, Track>();
  const sources = new Map<string, string>();

  const remember = (entryId: string, track: Track, file: string) => {
    const existing = tracks.get(entryId);
    if (!existing || (!existing.completed && track.completed)) {
      tracks.set(entryId, track);
      sources.set(entryId, file);
    }
  };

  for (const declaration of [...batch.declarations].sort((a, b) =>
    (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER) ||
    (a.id < b.id ? -1 : Number(a.id > b.id)))) {
    const outcome: DeclarationOutcome = {
      id: declaration.id, entry: declaration.entry ?? null, file: declaration.file,
      status: "error", code: null, message: null, fault: null, identity: declaration.track,
    };
    let entry: EntryAuth | undefined;
    if (declaration.entry !== undefined) {
      entry = byId.get(declaration.entry);
      if (!entry) {
        outcome.status = "error";
        outcome.code = "entry_unknown";
        outcome.message = `声明引用了交接材料中不存在的条目：${declaration.entry}`;
        outcomes.push(outcome);
        continue;
      }
    } else {
      entry = entries.find(item => sameIdentity(item.track, declaration.track));
      if (!entry) {
        outcome.status = "unmatched";
        outcome.code = "identity_unauthorized";
        outcome.message = "声明的轨道身份不在交接授权范围内（同名文件不等于同一译制）";
        outcomes.push(outcome);
        continue;
      }
      outcome.entry = entry.id;
    }

    if (!sameIdentity(entry.track, declaration.track)) {
      // 同名文件但身份与授权条目不一致：这正是“不能因同名误当成同一译制”的拒绝点，
      // 保留 identity_conflict 理由，且不把该声明映射到授权条目。
      outcomes.push({
        ...outcome,
        status: "conflict",
        code: "identity_conflict",
        message: "声明身份与授权条目不一致，拒绝按同一条候补归集",
      });
      continue;
    }

    try {
      const track = await loadTrack(resolve(baseDir, declaration.file), declaration.track, chunk, true);
      outcome.fault = track.fault;
      if (track.completed) {
        outcome.status = "fulfilled";
        remember(entry.id, track, declaration.file);
      } else {
        outcome.status = "incomplete";
        outcome.code = track.fault?.code ?? "incomplete";
        outcome.message = track.fault?.message ?? "字幕材料未读完整";
        remember(entry.id, track, declaration.file);
      }
    } catch (error) {
      if (error instanceof MaterialError) {
        outcome.code = error.code;
        outcome.message = error.message;
      } else {
        outcome.code = "batch_read";
        outcome.message = error instanceof Error ? error.message : String(error);
      }
    }
    outcomes.push(outcome);
  }

  return { batch, outcomes, tracks, sources };
}

/* ---------------- 逐场评估与交接计划 ---------------- */

interface Cut {
  label: string;
  shows: string[];
  policy: string;
}

function assertHandoverRegistry(registry: Registry, handover: Handover): void {
  registry.film(handover.film);
  for (const entry of handoverEntries(handover)) {
    for (const venueId of entry.scope.venues) registry.venue(venueId);
  }
}

function coverageOf(track: Track, duration: number): { coveredMs: number; holeCount: number } | null {
  try {
    const coverage = ranges(track, 0, duration);
    return { coveredMs: coverage.total, holeCount: coverage.holes.length };
  } catch {
    return null;
  }
}

function evaluateCandidate(
  registry: Registry,
  showId: string,
  show: { id: string; film: string; venue: string; language: string },
  filmDuration: number,
  entry: EntryAuth,
  role: "primary" | "alternate",
  resolved: ResolvedBatch,
  manifestIndex: number,
): Candidate {
  const reasons: Reason[] = [];
  const track = resolved.tracks.get(entry.id) ?? null;
  const source = resolved.sources.get(entry.id) ?? null;
  const venueOk = entry.scope.venues.length === 0 || entry.scope.venues.includes(show.venue);
  const regionOk = regionMatches(entry.scope.regions, show.language);
  if (!venueOk) {
    reasons.push({ code: "scope_venue", entry: entry.id, message: "该候补的适用场地不含本场场地" });
  }
  if (!regionOk) {
    reasons.push({ code: "scope_region", entry: entry.id, message: "该候补的语言区域不覆盖本场语种" });
  }
  const identityOk = entry.track.film === show.film && entry.track.language === show.language;
  if (!identityOk) {
    reasons.push({ code: "track_scope", entry: entry.id, message: "条目的影片或语种与本场不符" });
  }

  let qualityReport: Candidate["quality"] = null;
  let coverage: Candidate["coverage"] = null;
  if (!track) {
    reasons.push({ code: "entry_missing", entry: entry.id, message: "该授权条目尚未收到完整声明与字幕" });
  } else if (!track.completed) {
    reasons.push({
      code: "material_incomplete", entry: entry.id,
      message: `字幕原件未完整闭合：${track.fault?.code ?? "incomplete"}`,
    });
  } else if (identityOk) {
    try {
      const plan = schedule(registry, showId, track);
      const report = quality(plan);
      qualityReport = {
        ready: report.ready, codes: report.codes, violations: report.violations.length,
        visible: report.visible, muted: report.muted,
      };
      coverage = coverageOf(track, filmDuration);
      if (!report.ready) {
        const codes = Object.keys(report.codes).join(",") || "violation";
        reasons.push({ code: "quality", entry: entry.id, message: `同样的质量复核未通过：${codes}` });
      }
    } catch (error) {
      if (error instanceof MaterialError) {
        reasons.push({ code: error.code, entry: entry.id, message: error.message });
      } else {
        throw error;
      }
    }
  }

  const placeTerms = entry.scope.places.map(term => ({
    term,
    found: Boolean(track && track.cues.some(cue => cue.rows.some(row => row.text.includes(term)))),
  }));
  const placeHits = placeTerms.filter(item => item.found).length;
  const specificity = placeHits * 10_000 - entry.scope.venues.length * 100 +
    entry.scope.places.length * 10 + manifestIndex;
  const eligible = Boolean(track?.completed && venueOk && regionOk && identityOk && qualityReport?.ready);

  return {
    entry: entry.id,
    role,
    label: entry.label,
    track: entry.track,
    arrived: Boolean(track),
    completed: Boolean(track?.completed),
    source,
    scope: entry.scope,
    scopeMatch: { venue: venueOk, region: regionOk },
    placeTerms,
    coverage,
    quality: qualityReport,
    eligible,
    specificity,
    reasons,
  };
}

// 候补排序：真正承载已声明地名词、适用场地更窄的本地化候补优先；
// 同分时按地名词命中数、场地数、地名词数、清单顺序与编号稳定排序。
function placeHitsOf(candidate: Candidate): number {
  return candidate.placeTerms.filter(item => item.found).length;
}

function compareCandidates(left: Candidate, right: Candidate): number {
  return ((left.role === "primary" ? 0 : 1) - (right.role === "primary" ? 0 : 1)) ||
    placeHitsOf(right) - placeHitsOf(left) ||
    left.scope.venues.length - right.scope.venues.length ||
    right.scope.places.length - left.scope.places.length ||
    left.specificity - right.specificity ||
    (left.entry < right.entry ? -1 : Number(left.entry > right.entry));
}

function rankAlternates(candidates: Candidate[]): Candidate[] {
  return candidates.filter(item => item.role === "alternate" && item.eligible).sort(compareCandidates);
}

export function planHandover(
  registry: Registry,
  handover: Handover,
  resolved: ResolvedBatch,
  ledger: ClaimLedger | null,
  request: ReleaseRequest | null,
): HandoverReport {
  assertHandoverRegistry(registry, handover);
  const entries = handoverEntries(handover);
  const roleOf = new Map(entries.map(entry => [entry.id, entry === handover.primary ? "primary" as const : "alternate" as const]));

  const routeShows = registry.entries()
    .filter(item => item.film === handover.film && item.language === handover.language)
    .map(item => item.id);
  const cut: Cut = request
    ? { label: request.label, shows: [...request.shows], policy: request.policy }
    : { label: handover.id, shows: routeShows, policy: "partial" };

  const claimByShow = new Map<string, Claim>();
  for (const claim of ledger?.claims ?? []) claimByShow.set(claim.show, claim);

  const assignments: Assignment[] = [];
  for (const showId of cut.shows) {
    const reasons: Reason[] = [];
    let context: ReturnType<Registry["forShow"]>;
    try {
      context = registry.forShow(showId);
    } catch (error) {
      if (!(error instanceof MaterialError)) throw error;
      assignments.push({
        show: showId, film: handover.film, venue: "", language: handover.language, start: 0,
        state: "blocked", chosen: null, effective: null, candidates: [],
        reasons: [{ code: error.code, message: error.message }],
      });
      continue;
    }
    const { show, film, venue } = context;
    const candidates = entries.map((entry, index) =>
      evaluateCandidate(registry, showId, show, film.duration, entry,
        roleOf.get(entry.id) ?? "alternate", resolved, index));

    // 归集层针对条目的冲突/读取错误也在本场保留说明。
    for (const outcome of resolved.outcomes) {
      if (outcome.entry !== null && entries.some(entry => entry.id === outcome.entry) &&
        (outcome.status === "conflict" || outcome.status === "error")) {
        reasons.push({
          code: outcome.code ?? outcome.status, entry: outcome.entry,
          message: outcome.message ?? "声明归集失败",
        });
      }
    }

    const claim = claimByShow.get(showId);
    if (claim) {
      const frozen: FrozenEffective = {
        entry: claim.entry, role: claim.role, label: claim.label, track: claim.track,
        source: claim.file, claim: { id: claim.id, seq: claim.seq, seal: claim.proof.seal },
      };
      reasons.push({ code: "claim_frozen", message: "该场已领走备选，原领用证据保持不变，主轨迟到也不自动切回" });
      assignments.push({
        show: showId, film: show.film, venue: venue.id, language: show.language, start: show.start,
        state: "claimed", chosen: claim.entry, effective: frozen, candidates, reasons,
      });
      continue;
    }

    const primaryCandidate = candidates.find(item => item.role === "primary");
    if (primaryCandidate?.eligible) {
      assignments.push({
        show: showId, film: show.film, venue: venue.id, language: show.language, start: show.start,
        state: "primary", chosen: primaryCandidate.entry,
        effective: {
          entry: primaryCandidate.entry, role: "primary", label: primaryCandidate.label,
          track: primaryCandidate.track, source: primaryCandidate.source, claim: null,
        },
        candidates, reasons,
      });
      continue;
    }

    const ranked = rankAlternates(candidates);
    const chosen = ranked[0];
    if (chosen) {
      assignments.push({
        show: showId, film: show.film, venue: venue.id, language: show.language, start: show.start,
        state: "alternate", chosen: chosen.entry,
        effective: {
          entry: chosen.entry, role: "alternate", label: chosen.label,
          track: chosen.track, source: chosen.source, claim: null,
        },
        candidates, reasons,
      });
    } else {
      for (const candidate of candidates) reasons.push(...candidate.reasons);
      assignments.push({
        show: showId, film: show.film, venue: venue.id, language: show.language, start: show.start,
        state: "blocked", chosen: null, effective: null, candidates, reasons,
      });
    }
  }

  const items: HandoverItem[] = assignments
    .filter((item): item is Assignment & { state: Exclude<AssignmentState, "blocked"> } =>
      item.state !== "blocked")
    .map(item => {
      const eligibleOptions = item.candidates
        .filter(candidate => candidate.eligible)
        .sort(compareCandidates);
      const effective = item.effective!;
      return {
        show: item.show, venue: item.venue, language: item.language,
        state: item.state,
        entry: effective.entry, role: effective.role, label: effective.label,
        track: effective.track, source: effective.source,
        claim: effective.claim,
        options: eligibleOptions.map(candidate => ({
          entry: candidate.entry, role: candidate.role, label: candidate.label,
          specificity: candidate.specificity, placeTerms: candidate.placeTerms,
        })),
      };
    });

  const review: HandoverReview[] = assignments
    .filter(item => item.state === "blocked")
    .map(item => ({ show: item.show, venue: item.venue || null, language: item.language || null, reasons: item.reasons }));

  const entryReports: EntryReport[] = entries.map(entry => {
    const track = resolved.tracks.get(entry.id) ?? null;
    return {
      id: entry.id, role: roleOf.get(entry.id)!, label: entry.label, track: entry.track, scope: entry.scope,
      arrived: Boolean(track), completed: Boolean(track?.completed),
      source: resolved.sources.get(entry.id) ?? null, fault: track?.fault ?? null,
      outcomes: resolved.outcomes
        .filter(outcome => outcome.entry === entry.id)
        .sort((left, right) => (left.id < right.id ? -1 : Number(left.id > right.id)))
        .map(outcome => ({ id: outcome.id, status: outcome.status, code: outcome.code })),
    };
  });

  // 审计清单按编号规范化排序，使报告只依赖声明集合而不依赖到达/处理顺序。
  const declarationSummary = [...resolved.outcomes]
    .sort((left, right) => (left.id < right.id ? -1 : Number(left.id > right.id)));

  const details = {
    schema: 1 as const,
    id: handover.id,
    label: cut.label,
    policy: cut.policy,
    cut: { kind: request ? "request" as const : "route" as const, shows: cut.shows },
    registry: registry.digest,
    handover: fingerprint(handover),
    batch: fingerprint(normalizedBatch(resolved.batch)),
    ledger: ledger ? fingerprint(ledger) : null,
    entries: entryReports,
    declarations: declarationSummary,
    assignments,
    items,
    review,
    held: assignments.filter(item => item.state === "claimed").map(item => item.show),
    switchable: assignments.filter(item => item.state === "primary").map(item => item.show),
  };
  return { ...details, seal: fingerprint(details) };
}

export function assertHandoverReport(
  registry: Registry,
  handover: Handover,
  resolved: ResolvedBatch,
  ledger: ClaimLedger | null,
  request: ReleaseRequest | null,
  value: unknown,
): { verified: true; id: string; items: number; review: number; held: number; switchable: number; seal: string } {
  const rebuilt = planHandover(registry, handover, resolved, ledger, request);
  demand(JSON.stringify(rebuilt) === JSON.stringify(value),
    "handover_proof", 0, 0, "交接清单与登记、声明或领用台账不一致");
  return {
    verified: true, id: rebuilt.id, items: rebuilt.items.length, review: rebuilt.review.length,
    held: rebuilt.held.length, switchable: rebuilt.switchable.length, seal: rebuilt.seal,
  };
}

/* ---------------- 领用与切回 ---------------- */

export interface BuildClaimInput {
  registry: Registry;
  handover: Handover;
  entry: EntryAuth;
  showId: string;
  track: Track;
  file: string;
  seq: number;
  claimId: string;
}

export function buildClaim(input: BuildClaimInput): Claim {
  const { registry, handover, entry, showId, track, file, seq, claimId } = input;
  const { show } = registry.forShow(showId);
  demand(show.film === entry.track.film && show.language === entry.track.language,
    "claim_scope", 0, 0, "领用轨道不属于该场次的影片或语种");
  demand(track.completed, "incomplete", 0, 0, "材料未读完整，不能领用");
  const plan = schedule(registry, showId, track);
  const draft = delivery(registry, track, plan);
  return {
    schema: 1,
    id: id(claimId, "claim"),
    handover: handover.id,
    show: showId,
    entry: entry.id,
    role: entry === handover.primary ? "primary" : "alternate",
    label: entry.label,
    file: plainVttFile(file),
    seq: integer(seq, 1, 100_000, "seq"),
    track: { film: track.film, language: track.language, version: track.version, digest: track.digest, size: track.size },
    registry: registry.digest,
    proof: draft.proof,
  };
}

export function nextSeq(ledger: ClaimLedger | null): number {
  return ledger ? ledger.claims.reduce((max, claim) => Math.max(max, claim.seq), 0) + 1 : 1;
}

export function appendClaims(ledger: ClaimLedger | null, handoverId: string, claims: Claim[]): ClaimLedger {
  const base = ledger ? ledger.claims : [];
  const merged = [...base, ...claims];
  const result: ClaimLedger = { id: ledger?.id ?? `${handoverId}-ledger`, handover: handoverId, claims: merged };
  // 复用解析器的唯一性与序号约束，保证落盘台账可被重新读取。
  return readClaimsLedger(result);
}

export interface ClaimCheckReport {
  schema: 1;
  claim: string;
  show: string;
  entry: string;
  verdict: "confirmed" | "review" | "evidence_mismatch";
  source: { file: string; digest: string; size: number; completed: boolean };
  eligibility: { ready: boolean; codes: Record<string, number>; violations: number; visible: number; muted: number };
  content: { count: number; seal: string; proofMatches: boolean; recomputed: boolean };
  scope: { venue: boolean; region: boolean };
}

/**
 * 复查已领走的备选：身份/登记/回执证据必须一致；资格用同一套质量复核；
 * 实际接收来源由调用方传入重新读取并验过摘要的 Track（CLI 的 --file/--track）。
 */
export function claimCheck(
  registry: Registry,
  handover: Handover,
  claim: Claim,
  sourceTrack: Track,
): ClaimCheckReport {
  demand(registry.digest === claim.registry, "claim_registry", 0, 0, "场次登记已变化，旧领用证据需重新核对");
  demand(handover.id === claim.handover, "claim_handover", 0, 0, "领用记录不属于这份交接材料");
  const entry = handoverEntries(handover).find(item => item.id === claim.entry);
  demand(entry, "claim_entry", 0, 0, "交接材料中找不到领用的授权条目");
  demand(sameIdentity(entry.track, claim.track), "claim_identity", 0, 0, "领用记录与授权条目的轨道身份不一致");
  demand(sameIdentity(sourceTrack, claim.track), "claim_source_identity", 0, 0,
    "实际接收文件与领用记录的大小、摘要、影片、语种或版本不符");

  const { show } = registry.forShow(claim.show);
  const plan = schedule(registry, claim.show, sourceTrack);
  const review = quality(plan);
  const venueOk = entry.scope.venues.length === 0 || entry.scope.venues.includes(show.venue);
  const regionOk = regionMatches(entry.scope.regions, show.language);

  let proofMatches = false;
  let recomputed = false;
  if (sourceTrack.completed && review.ready) {
    const draft = delivery(registry, sourceTrack, plan);
    proofMatches = JSON.stringify(draft.proof) === JSON.stringify(claim.proof);
    recomputed = true;
  }
  const verdict: ClaimCheckReport["verdict"] =
    review.ready && proofMatches ? "confirmed" : review.ready ? "evidence_mismatch" : "review";

  return {
    schema: 1,
    claim: claim.id,
    show: claim.show,
    entry: claim.entry,
    verdict,
    source: { file: claim.file, digest: sourceTrack.digest, size: sourceTrack.size, completed: sourceTrack.completed },
    eligibility: {
      ready: review.ready, codes: review.codes, violations: review.violations.length,
      visible: review.visible, muted: review.muted,
    },
    content: { count: claim.proof.count, seal: claim.proof.seal, proofMatches, recomputed },
    scope: { venue: venueOk, region: regionOk },
  };
}

// 便于不同入口命名复用的别名。
export const parseHandover = readHandover;
export const parseManifest = readHandover;
export const readManifest = readHandover;
export const parseDeclarationBatch = readDeclarationBatch;
export const parseBatch = readDeclarationBatch;
export const readBatch = readDeclarationBatch;
export const parseClaimsLedger = readClaimsLedger;
export const readLedger = readClaimsLedger;
export const evaluateHandover = planHandover;
export const buildHandover = planHandover;
export const plan = planHandover;
export const verifyHandover = assertHandoverReport;
export const assertHandover = assertHandoverReport;
export const resolveDeclarations = resolveBatch;
export const reviewClaim = claimCheck;
export const checkClaim = claimCheck;
export const recheckClaim = claimCheck;
export const issueClaim = buildClaim;
export const recordClaim = buildClaim;
export const createClaim = buildClaim;
