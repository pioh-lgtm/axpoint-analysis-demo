"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { FlowMain, GraphDef, GraphNode, ToolMeta } from "@/components/admin/AgentCanvas";
import { FieldHelp } from "@/components/admin/FieldHelp";
import { diffCounts, diffLines, PromptDiff } from "@/components/admin/PromptDiff";
import { Badge, Button, Loader } from "@/components/ui";
import { api } from "@/lib/api";

/**
 * 노드 상세 사이드 패널 — 멀티 에이전트 화면의 오른쪽. 팝업을 없애고(Phase 5-1) 그래프 옆에서 편집한다.
 *
 *  탭 ① 받는 것 → 지시문 → 내는 것 : 이 노드가 무엇을 받아(앞 노드·도구), 어떤 지시로(층별), 무엇을 내는지(필드 표)
 *     — 최근 실행의 실제 입력·출력을 예시로 붙인다.
 *  탭 ② 도구 : 이 노드에 허용된 도구만(allowedTools). 그룹(내부 자료·진단 데이터·외부 조회)으로 묶는다.
 *  탭 ③ 실행 : 드라이런 — 저장하지 않은 초안으로 돌려 보고 이전 결과와 나란히 본다.
 *
 * 지시문은 층으로 다룬다(Phase 1): 역할(읽기) · 작업 지침(편집) · 표기 규칙(편집) · 정책(자동 부착, 배지).
 * 편집 상태(초안·드라이런)는 이 컴포넌트가 들고, 저장이 끝나면 onChanged로 부모가 목록을 다시 받는다.
 */

export type PanelPrompt = {
  key: string;
  label: string;
  desc: string;
  vars: { name: string; desc: string }[];
  guard: boolean;
  policies?: { key: string; label: string }[];
  tier?: { key: string; label: string; model: string; deterministic: boolean; desc: string };
  role?: string;
  defaultRole?: string;
  notation?: string;
  defaultNotation?: string;
  defaultSystem: string;
  system: string;
  usingDefault: boolean;
  activeVersion: number | null;
  /** 발행 대기 초안 — 저장은 초안, 운영 반영은 상단 '발행' (Phase 3) */
  draftVersion?: number | null;
  versions: { version: number; isActive: boolean; createdAt: string }[];
  provider: string;
  model: string;
};
type Providers = Record<string, { label: string; models: string[] }>;
type ModelMeta = Record<string, { contextK?: number; inPer1M?: number; outPer1M?: number; structured?: boolean; tier?: string }>;
type LatestRun = {
  assessmentId: string;
  nodeId: string;
  companyName: string | null;
  input: string;
  output: unknown;
  steps: { tool: string; input: unknown; output: string; ms?: number }[] | null;
  tokensIn: number;
  tokensOut: number;
  durationMs: number | null;
  finishedAt: string | null;
};
type DryRunRes = {
  assessmentId: string;
  input: string;
  durationMs: number;
  model: string;
  output?: unknown;
  valid?: boolean;
  schemaErrors?: string[];
  tokensIn?: number;
  tokensOut?: number;
  error?: string;
};

type Props = {
  prompt: PanelPrompt;
  node: GraphNode | null;
  graph: GraphDef | null;
  tools: string[];
  toolMeta: ToolMeta;
  flow: FlowMain[];
  promptLabels: Record<string, string>;
  providers: Providers;
  modelMeta: ModelMeta;
  recommended: Record<string, string>;
  policyTexts: Record<string, { label: string; text: string }>;
  onClose: () => void;
  onChanged: () => void;
  onSelect: (key: string) => void;
};

/* ── 작은 스타일 헬퍼 — 디자인 토큰만 쓴다 ─────────────────────────────── */
const cap: CSSProperties = { font: "var(--text-caption)", color: "var(--fg-tertiary)" };
const labelS: CSSProperties = { font: "var(--text-label-s)", color: "var(--fg-primary)" };
const card: CSSProperties = { border: "1px solid var(--line-default)", borderRadius: "var(--radius-l)", padding: "12px 14px", marginBottom: 12 };
const mono: CSSProperties = { fontFamily: "var(--font-mono)" };
const textarea: CSSProperties = { width: "100%", padding: "10px 12px", borderRadius: "var(--radius-m)", border: "1px solid var(--line-default)", background: "var(--bg-surface, transparent)", color: "var(--fg-primary)", fontFamily: "var(--font-mono)", fontSize: 13, lineHeight: 1.6, resize: "vertical" };
const selectStyle: CSSProperties = { height: 32, padding: "0 8px", borderRadius: "var(--radius-m)", border: "1px solid var(--line-default)", background: "transparent", color: "var(--fg-secondary)", font: "var(--text-caption)" };
const pre: CSSProperties = { margin: "4px 0 0", padding: "8px 10px", borderRadius: "var(--radius-m)", background: "var(--bg-secondary)", font: "11px/1.5 var(--font-mono)", color: "var(--fg-secondary)", whiteSpace: "pre-wrap", wordBreak: "break-all", maxHeight: 260, overflowY: "auto" };
const numCircle = (n: number) => (
  <span style={{ display: "inline-flex", width: 20, height: 20, borderRadius: 999, background: "var(--fg-primary)", color: "var(--bg-primary)", font: "11px/1 var(--font-sans)", fontWeight: 700, alignItems: "center", justifyContent: "center", marginRight: 8 }}>
    {n}
  </span>
);

/* ── 도구 그룹 — 레지스트리 이름 규칙으로 묶는다(내부 자료 / 진단 데이터 / 외부 조회) ── */
const TOOL_GROUPS: { label: string; match: (name: string, external: boolean) => boolean; note: string }[] = [
  { label: "내부 자료", match: (n, ext) => !ext && /^(list_evidence_docs|read_document|list_files|read_raw_text)$/.test(n), note: "이 진단에 올라온 서류" },
  { label: "진단 데이터", match: (n, ext) => !ext && /^get_/.test(n), note: "문항·판정·카탈로그(마스터·산출물)" },
  { label: "외부 조회", match: (_n, ext) => ext, note: "외부 API — 키가 없으면 실패, 느리다" },
];

/* ── 출력 스키마 → 필드 표 ────────────────────────────────────────────── */
type Field = { path: string; type: string; required: boolean; description: string };
type Schema = { type?: string | string[]; properties?: Record<string, Schema>; required?: string[]; items?: Schema; description?: string; title?: string };
function schemaFields(schema: Schema | null, prefix = "", depth = 0): Field[] {
  if (!schema?.properties || depth > 2) return [];
  const req = new Set(schema.required ?? []);
  const out: Field[] = [];
  for (const [name, s] of Object.entries(schema.properties)) {
    const path = prefix ? `${prefix}.${name}` : name;
    const t = Array.isArray(s.type) ? s.type.join(" | ") : (s.type ?? "");
    out.push({ path, type: s.type === "array" ? `${(s.items?.type as string) ?? "item"}[]` : t, required: req.has(name), description: s.description ?? "" });
    if (s.properties) out.push(...schemaFields(s, path, depth + 1));
    if (s.items?.properties) out.push(...schemaFields(s.items, `${path}[]`, depth + 1));
  }
  return out;
}
/** 경로의 description만 바꾼 새 스키마 — a.b / a[].b 경로를 따라간다 */
function withDescription(schema: Schema, path: string, description: string): Schema {
  const parts = path.split(".");
  const walk = (s: Schema, i: number): Schema => {
    const raw = parts[i];
    const isArr = raw.endsWith("[]");
    const name = isArr ? raw.slice(0, -2) : raw;
    const child = s.properties?.[name];
    if (!child) return s;
    if (i === parts.length - 1) return { ...s, properties: { ...s.properties, [name]: { ...child, description } } };
    const inner = isArr ? child.items : child;
    if (!inner) return s;
    const nextInner = walk(inner, i + 1);
    return { ...s, properties: { ...s.properties, [name]: isArr ? { ...child, items: nextInner } : nextInner } };
  };
  return walk(schema, 0);
}

export function AgentNodePanel({ prompt, node, graph, tools, toolMeta, flow, promptLabels, providers, modelMeta, recommended, policyTexts, onClose, onChanged, onSelect }: Props) {
  const isAgent = node?.type === "agent";
  /** 도구·상한·스키마를 편집할 수 있는 노드 — 그래프 agent 노드일 때만 */
  const agentNode: GraphNode | null = isAgent && node ? node : null;
  const [tab, setTab] = useState<"flow" | "tools" | "run">("flow");
  const [systemDraft, setSystemDraft] = useState(prompt.system);
  const [notationDraft, setNotationDraft] = useState(prompt.notation ?? "");
  const [toolDraft, setToolDraft] = useState<string[]>(agentNode?.tools ?? []);
  const [stepDraft, setStepDraft] = useState(agentNode?.maxSteps ?? 12);
  const [schemaDraft, setSchemaDraft] = useState(JSON.stringify(agentNode?.outputSchema ?? {}, null, 2));
  const [showDiff, setShowDiff] = useState(false);
  const [confirmSave, setConfirmSave] = useState(false);
  const [policyOpen, setPolicyOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 최근 성공 실행 — undefined: 불러오는 중(에이전트) / null: 기록 없음 또는 단일 호출 */
  const [latest, setLatest] = useState<LatestRun | null | undefined>(isAgent ? undefined : null);
  const [dryRun, setDryRun] = useState<{ phase: "running" | "done"; res?: DryRunRes; failMsg?: string } | null>(null);
  /** 이전 드라이런 결과 — 초안을 고친 뒤 다시 돌리면 나란히 비교한다 */
  const [prevRun, setPrevRun] = useState<DryRunRes | null>(null);
  const sysRef = useRef<HTMLTextAreaElement | null>(null);

  /* 다른 지시문을 고르면 부모가 key={prompt.key}로 다시 마운트한다 — 초안·드라이런·탭이 전부 초기값으로 돌아간다.
     effect에서 setState로 되돌리지 않는다(react-hooks/set-state-in-effect) */

  // 최근 실행 예시 — 에이전트 노드만 있다(단일 호출은 node_run에 안 남는다). 응답 콜백에서만 상태를 바꾼다
  const agentNodeId = agentNode?.id ?? null;
  useEffect(() => {
    if (!agentNodeId) return;
    let alive = true;
    api<{ item: LatestRun | null }>(`/api/admin/agent-runs/latest?node=${encodeURIComponent(agentNodeId)}`)
      .then((r) => { if (alive) setLatest(r.item); })
      .catch(() => { if (alive) setLatest(null); });
    return () => { alive = false; };
  }, [agentNodeId]);

  const run = useCallback(async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true); setError(null); setMsg(null);
    try { await fn(); setMsg(done); onChanged(); }
    catch (e) { setError(e instanceof Error ? e.message : "처리하지 못했어요."); }
    finally { setBusy(false); }
  }, [onChanged]);

  /* ── 관계: 이 지시문이 어느 메인에 속하고 앞·뒤가 무엇인지 (PROMPT_FLOW) ── */
  const rel = useMemo(() => {
    const main = flow.find((m) => m.key === prompt.key) ?? flow.find((m) => m.subs.some((s) => s.key === prompt.key)) ?? null;
    const sub = main?.subs.find((s) => s.key === prompt.key) ?? null;
    const prev = main ? main.after : [];
    const next = main ? flow.filter((m) => m.after.includes(main.key)).map((m) => m.key) : [];
    const uses = sub?.uses ?? main?.uses ?? [];
    return { main, sub, prev, next, uses };
  }, [flow, prompt.key]);

  const v0 = prompt.defaultSystem;
  const missingVars = prompt.vars.map((v) => v.name).filter((n) => v0.includes(`{${n}}`) && !systemDraft.includes(`{${n}}`));
  const isModified = !prompt.usingDefault && prompt.system !== prompt.defaultSystem;
  const dirty = systemDraft !== prompt.system || notationDraft !== (prompt.notation ?? "");

  const allowed = agentNode?.allowedTools ?? tools;
  const parsedSchema = useMemo<Schema | null>(() => { try { return JSON.parse(schemaDraft) as Schema; } catch { return null; } }, [schemaDraft]);
  const fields = useMemo(() => schemaFields(parsedSchema), [parsedSchema]);

  const insertVar = (name: string) => {
    const token = `{${name}}`;
    const el = sysRef.current;
    const start = el?.selectionStart ?? systemDraft.length;
    const end = el?.selectionEnd ?? start;
    setSystemDraft(systemDraft.slice(0, start) + token + systemDraft.slice(end));
    setConfirmSave(false);
    requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(start + token.length, start + token.length); });
  };

  const savePrompt = () => {
    setConfirmSave(false);
    void run(() => api(`/api/admin/prompts/${prompt.key}`, { method: "PUT", body: JSON.stringify({ system: systemDraft, notation: notationDraft }) }), "초안으로 저장했어요 — 운영 반영은 상단 '발행'에서");
  };

  /** 노드 속성(도구·상한·스키마) 저장 — 새 버전 저장 후 발행. 허용 목록 밖 도구는 서버가 막는다 */
  const saveNode = () => {
    if (!graph || !agentNode) return;
    if (!parsedSchema) { setError("출력 스키마가 올바른 JSON이 아니에요."); return; }
    const next: GraphDef = { ...graph, nodes: graph.nodes.map((n) => (n.id === agentNode.id ? { ...n, tools: toolDraft, maxSteps: stepDraft, outputSchema: parsedSchema as Record<string, unknown> } : n)) };
    void run(async () => {
      const saved = await api<{ version: number }>("/api/admin/agent-graph", { method: "PUT", body: JSON.stringify(next) });
      await api("/api/admin/agent-graph/activate", { method: "POST", body: JSON.stringify({ version: saved.version }) });
    }, "그래프 새 버전을 발행했어요");
  };

  /** 드라이런 — 지금 초안(지시문·도구·상한·스키마)으로. 저장본과 같으면 보내지 않는다 */
  const runDryRun = () => {
    if (!agentNode) return;
    if (dryRun?.res) setPrevRun(dryRun.res);
    setDryRun({ phase: "running" });
    const overrides: Record<string, unknown> = {};
    if (systemDraft !== prompt.system) overrides.system = systemDraft;
    if (JSON.stringify(toolDraft) !== JSON.stringify(agentNode.tools ?? [])) overrides.tools = toolDraft;
    if (stepDraft !== (agentNode.maxSteps ?? 12)) overrides.maxSteps = stepDraft;
    if (parsedSchema && schemaDraft !== JSON.stringify(agentNode.outputSchema ?? {}, null, 2)) overrides.outputSchema = parsedSchema;
    api<DryRunRes>("/api/admin/agent-dry-run", { method: "POST", body: JSON.stringify({ node: agentNode.id, ...(Object.keys(overrides).length ? { overrides } : {}) }) })
      .then((res) => setDryRun({ phase: "done", res }))
      .catch((e) => setDryRun({ phase: "done", failMsg: e instanceof Error ? e.message : "실행하지 못했어요." }));
  };

  const nodeKindLabel = isAgent ? "에이전트 (도구 사용)" : node?.type === "code" ? "코드" : "AI 한 번";
  const tabBtn = (id: typeof tab, label: string) => (
    <button type="button" onClick={() => setTab(id)} style={{ height: 34, padding: "0 12px", border: "none", borderBottom: `2px solid ${tab === id ? "var(--fg-brand)" : "transparent"}`, background: "transparent", color: tab === id ? "var(--fg-primary)" : "var(--fg-tertiary)", font: "var(--text-label-s)", cursor: "pointer" }}>
      {label}
    </button>
  );
  const chip = (k: string) => (
    <button key={k} type="button" onClick={() => onSelect(k)} title="이 지시문으로 이동" style={{ padding: "3px 9px", borderRadius: 999, border: "1px solid var(--line-default)", background: "transparent", font: "var(--text-caption)", color: "var(--fg-secondary)", cursor: "pointer" }}>
      {promptLabels[k] ?? k}
    </button>
  );

  return (
    <div style={{ position: "sticky", top: 12, maxHeight: "calc(100vh - 120px)", overflowY: "auto", border: "1px solid var(--line-default)", borderRadius: "var(--radius-xl)", background: "var(--bg-elevated, var(--bg-primary))", padding: "16px 18px 20px" }}>
      {/* 헤더 — 이름·유형·용도·버전·닫기 */}
      <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <h2 style={{ margin: 0, font: "var(--text-h5)", color: "var(--fg-primary)", display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            {prompt.label}
            <span style={{ ...cap, ...mono }}>{prompt.key}</span>
          </h2>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
            <Badge tone={isAgent ? "accent" : "neutral"}>{nodeKindLabel}</Badge>
            {prompt.tier && (
              <Badge tone="outline" title={`${prompt.tier.desc} · 모델 ${prompt.model}${prompt.tier.deterministic ? " · temperature 0" : ""}`}>
                {prompt.tier.label} · {prompt.model}
              </Badge>
            )}
            {prompt.usingDefault ? <Badge tone="outline">코드 기본값</Badge> : <Badge tone="success">v{prompt.activeVersion} 사용 중</Badge>}
            {isModified && <Badge tone="warning" title="코드 기본값(v0)과 다른 지시문으로 운영 중">수정됨</Badge>}
            {prompt.draftVersion != null && <Badge tone="accent" title="저장됐지만 아직 발행되지 않은 초안 — 상단 '발행'으로 운영에 반영">초안 v{prompt.draftVersion} 미발행</Badge>}
          </div>
          <p style={{ margin: "6px 0 0", ...cap }}>{prompt.desc}</p>
        </div>
        <Button variant="ghost" size="sm" onClick={onClose} aria-label="닫기">닫기</Button>
      </div>

      {/* 흐름 한 줄 — 앞 ▶ 이 노드 ▶ 뒤 (메인 기준). 서브면 어느 메인을 돕는지 */}
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", margin: "12px 0", padding: "8px 10px", borderRadius: "var(--radius-m)", background: "var(--bg-secondary)", font: "var(--text-caption)", color: "var(--fg-secondary)" }}>
        {rel.sub && rel.main ? (
          <>
            <span>{rel.sub.role} →</span>{chip(rel.main.key)}
          </>
        ) : (
          <>
            {rel.prev.length ? rel.prev.map(chip) : <span style={cap}>(시작)</span>}
            <span>▶</span>
            <span style={{ fontWeight: 700, color: "var(--fg-primary)" }}>{prompt.label}</span>
            <span>▶</span>
            {rel.next.length ? rel.next.map(chip) : <span style={cap}>(끝)</span>}
          </>
        )}
      </div>

      {error && <p role="alert" style={{ margin: "0 0 8px", font: "var(--text-caption)", color: "var(--fg-danger)" }}>{error}</p>}
      {msg && <p style={{ margin: "0 0 8px", font: "var(--text-caption)", color: "var(--fg-secondary)" }}>{msg}</p>}

      <div style={{ display: "flex", gap: 2, borderBottom: "1px solid var(--line-subtle)", marginBottom: 12 }}>
        {tabBtn("flow", "받는 것 → 지시문 → 내는 것")}
        {isAgent && tabBtn("tools", `도구 ${toolDraft.length}`)}
        {isAgent && tabBtn("run", "실행")}
      </div>

      {/* ── 탭 ① ─────────────────────────────────────────────────────── */}
      {tab === "flow" && (
        <>
          <div style={card}>
            <p style={{ margin: "0 0 6px", ...labelS }}>{numCircle(1)}받는 것</p>
            {isAgent ? (
              <>
                <p style={{ margin: 0, font: "var(--text-body-s)", color: "var(--fg-secondary)" }}>
                  입력 JSON(앞 단계 산출물) + 도구로 직접 읽는 것: {toolDraft.length ? toolDraft.map((t) => toolMeta[t]?.label ?? t).join(" · ") : "도구 없음(입력만)"}
                </p>
              </>
            ) : (
              <ul style={{ margin: 0, paddingLeft: 18, font: "var(--text-body-s)", color: "var(--fg-secondary)" }}>
                {rel.uses.length ? rel.uses.map((u) => <li key={u}>{u}</li>) : <li>코드가 조립한 입력</li>}
              </ul>
            )}
            {isAgent && (
              <details style={{ marginTop: 8 }}>
                <summary style={{ ...cap, cursor: "pointer" }}>
                  최근 실행 입력 보기{latest ? ` — ${latest.companyName ?? latest.assessmentId.slice(0, 8)} · ${latest.finishedAt?.slice(0, 16).replace("T", " ") ?? ""}` : latest === undefined ? " (불러오는 중)" : " (기록 없음)"}
                </summary>
                {latest && <pre style={pre}>{latest.input}</pre>}
              </details>
            )}
          </div>

          <div style={card}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={labelS}>{numCircle(2)}지시문</span>
              {/* 공급자·모델·버전 — 저장 즉시 반영된다 */}
              <select value={prompt.provider} disabled={busy} style={{ ...selectStyle, marginLeft: "auto" }} aria-label="공급자"
                onChange={(e) => { const provider = e.target.value; const models = providers[provider]?.models ?? []; void run(() => api(`/api/admin/prompts/${prompt.key}/model`, { method: "PUT", body: JSON.stringify({ provider, model: models[0] ?? prompt.model }) }), "모델을 저장했어요"); }}>
                {Object.entries(providers).map(([id, p]) => <option key={id} value={id}>{p.label}</option>)}
              </select>
              <select value={prompt.model} disabled={busy} style={selectStyle} aria-label="모델"
                onChange={(e) => void run(() => api(`/api/admin/prompts/${prompt.key}/model`, { method: "PUT", body: JSON.stringify({ provider: prompt.provider, model: e.target.value }) }), "모델을 저장했어요")}>
                {(providers[prompt.provider]?.models ?? [prompt.model]).map((m) => { const meta = modelMeta[m]; const parts = [m]; if (meta?.inPer1M != null) parts.push(`$${meta.inPer1M.toFixed(2)}/1M`); if (recommended[prompt.key] === m) parts.push("권장"); return <option key={m} value={m}>{parts.join(" · ")}</option>; })}
              </select>
              <select value={prompt.usingDefault ? 0 : (prompt.activeVersion ?? 0)} disabled={busy} style={selectStyle} aria-label="사용할 지시문 버전"
                onChange={(e) => { const version = Number(e.target.value); if (version === 0) { void run(() => api(`/api/admin/prompts/${prompt.key}`, { method: "DELETE" }), "v0(코드 기본값)으로 되돌렸어요"); return; } void run(() => api(`/api/admin/prompts/${prompt.key}/activate`, { method: "POST", body: JSON.stringify({ version }) }), `v${version}으로 되돌렸어요`); }}>
                <option value={0}>v0 · 코드 기본값{prompt.usingDefault ? " (사용 중)" : ""}</option>
                {prompt.versions.map((v) => <option key={v.version} value={v.version}>v{v.version} · {v.createdAt.slice(0, 10)}{v.isActive ? " (사용 중)" : ""}</option>)}
              </select>
            </div>

            {/* 역할 — 개발자 층, 읽기 */}
            {(prompt.role || prompt.defaultRole) && (
              <p style={{ margin: "10px 0 0", ...cap }}>
                <span style={{ color: "var(--fg-secondary)", fontWeight: 600 }}>역할</span> · {prompt.role || prompt.defaultRole}
              </p>
            )}

            {/* 작업 지침 — 컨설턴트 층, 편집 */}
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
              <span style={{ ...labelS, fontWeight: 600 }}>작업 지침</span>
              <FieldHelp title="작업 지침">
                <p style={{ margin: 0 }}>AI에게 매 실행마다 먼저 주는 지침이에요. 무엇을 어떤 순서로 판단·작성할지를 여기서 정합니다. 역할 한 문장과 정책(주입 방어·컨설팅 4단·축 표기·JSON 강제)은 실행 때 자동으로 붙으니 여기 쓰지 않아도 돼요.</p>
              </FieldHelp>
              {prompt.vars.length > 0 && (
                <span style={cap}>
                  자리표시자{" "}
                  {prompt.vars.map((v, i) => (
                    <span key={v.name}>{i > 0 && " · "}<button type="button" onClick={() => insertVar(v.name)} title={v.desc} style={{ padding: 0, border: "none", borderBottom: "1px dashed var(--line-default)", background: "transparent", font: "inherit", ...mono, color: "var(--fg-secondary)", cursor: "pointer" }}>{`{${v.name}}`}</button></span>
                  ))}
                </span>
              )}
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, marginLeft: "auto", ...cap, cursor: "pointer" }}>
                <input type="checkbox" checked={showDiff} onChange={(e) => setShowDiff(e.target.checked)} style={{ accentColor: "var(--blue-500)" }} /> v0과 비교
              </label>
            </div>
            {missingVars.length > 0 && (
              <p role="alert" style={{ margin: "8px 0 0", padding: "8px 10px", borderRadius: "var(--radius-m)", background: "var(--bg-warning-weak)", font: "var(--text-caption)", color: "var(--fg-warning)" }}>
                자리표시자 누락 — {missingVars.map((n) => `{${n}}`).join(" · ")} · v0에는 있는데 편집본에 없어요(저장은 가능).
              </p>
            )}
            {showDiff && <PromptDiff base={v0} draft={systemDraft} />}
            <textarea ref={sysRef} value={systemDraft} onChange={(e) => { setSystemDraft(e.target.value); setConfirmSave(false); }} spellCheck={false} rows={Math.min(20, systemDraft.split("\n").length + 2)} style={{ ...textarea, marginTop: 8 }} aria-label="작업 지침" />

            {/* 표기 규칙 — 컨설턴트 층, 편집(비어 있으면 작업 지침에 섞여 있는 것) */}
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 12 }}>
              <span style={{ ...labelS, fontWeight: 600 }}>표기 규칙</span>
              <span style={cap}>문체·길이·금지 표현 — 비어 있으면 작업 지침 안에 있는 거예요</span>
            </div>
            <textarea value={notationDraft} onChange={(e) => { setNotationDraft(e.target.value); setConfirmSave(false); }} spellCheck={false} rows={Math.max(2, Math.min(8, notationDraft.split("\n").length + 1))} style={{ ...textarea, marginTop: 6 }} aria-label="표기 규칙" placeholder="예: 문체는 '~다/~함'. 제목은 100자 이내." />

            {/* 정책 — 자동 부착, 읽기 */}
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginTop: 10 }}>
              <span style={cap}>실행 시 자동으로 붙는 정책</span>
              {(prompt.policies ?? []).map((p) => (
                <button key={p.key} type="button" onClick={() => setPolicyOpen(policyOpen === p.key ? null : p.key)} style={{ padding: "3px 9px", borderRadius: 999, border: `1px solid ${policyOpen === p.key ? "var(--blue-500)" : "var(--line-default)"}`, background: "transparent", font: "var(--text-caption)", color: "var(--fg-secondary)", cursor: "pointer" }}>
                  {p.label}
                </button>
              ))}
              {(prompt.policies ?? []).length === 0 && <span style={cap}>— 없음</span>}
            </div>
            {policyOpen && policyTexts[policyOpen] && <pre style={pre}>{policyTexts[policyOpen].text}</pre>}

            <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
              {confirmSave ? (() => { const { added, removed } = diffCounts(diffLines(prompt.system, systemDraft)); return (<><span style={cap}>추가 {added}줄 · 삭제 {removed}줄</span><Button variant="secondary" size="sm" disabled={busy} onClick={savePrompt}>저장 확정</Button></>); })() : (
                <Button variant="secondary" size="sm" disabled={busy || !dirty || systemDraft.trim().length < 10} onClick={() => setConfirmSave(true)}>초안 저장</Button>
              )}
              <Button variant="ghost" size="sm" disabled={busy || !dirty} onClick={() => { setSystemDraft(prompt.system); setNotationDraft(prompt.notation ?? ""); setConfirmSave(false); }}>편집 취소</Button>
              <span title="한글 위주 근사치 — 글자 수 ÷ 2.5" style={{ marginLeft: "auto", ...cap, ...mono }}>{systemDraft.length.toLocaleString("ko-KR")}자 · 약 {Math.round(systemDraft.length / 2.5).toLocaleString("ko-KR")}토큰</span>
            </div>
          </div>

          <div style={card}>
            <p style={{ margin: "0 0 6px", ...labelS }}>{numCircle(3)}내는 것</p>
            {isAgent ? (
              <>
                {fields.length ? (
                  <table style={{ width: "100%", borderCollapse: "collapse", font: "var(--text-caption)" }}>
                    <thead><tr style={{ color: "var(--fg-tertiary)" }}><th style={th}>필드</th><th style={th}>타입</th><th style={th}>필수</th><th style={th}>설명 (= 모델 지시)</th></tr></thead>
                    <tbody>
                      {fields.map((f) => (
                        <tr key={f.path}>
                          <td style={{ ...td, ...mono, whiteSpace: "nowrap" }}>{f.path}</td>
                          <td style={td}>{f.type}</td>
                          <td style={td}>{f.required ? "●" : ""}</td>
                          <td style={td}>
                            <input value={f.description} onChange={(e) => { if (!parsedSchema) return; setSchemaDraft(JSON.stringify(withDescription(parsedSchema, f.path, e.target.value), null, 2)); }} style={{ width: "100%", border: "1px solid transparent", borderRadius: 4, background: "transparent", color: "var(--fg-primary)", font: "inherit", padding: "2px 4px" }} aria-label={`${f.path} 설명`} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p style={cap}>{parsedSchema ? "필드가 없는 스키마예요." : "출력 스키마가 올바른 JSON이 아니에요 — 아래 고급에서 고치세요."}</p>
                )}
                <p style={{ margin: "6px 0 0", ...cap }}>설명을 고치면 출력 스키마의 description이 바뀌어요 — 저장은 도구 탭의 「노드 저장 · 발행」.</p>
                <details style={{ marginTop: 8 }}>
                  <summary style={{ ...cap, cursor: "pointer" }}>최근 실행 출력 보기{latest ? "" : latest === undefined ? " (불러오는 중)" : " (기록 없음)"}</summary>
                  {latest && <pre style={pre}>{JSON.stringify(latest.output, null, 2)}</pre>}
                </details>
                <details style={{ marginTop: 4 }}>
                  <summary style={{ ...cap, cursor: "pointer" }}>고급 — 출력 스키마 JSON 원문</summary>
                  <textarea value={schemaDraft} onChange={(e) => setSchemaDraft(e.target.value)} spellCheck={false} rows={Math.min(18, schemaDraft.split("\n").length + 1)} style={{ ...textarea, fontSize: 12, marginTop: 6 }} aria-label="출력 스키마" />
                </details>
              </>
            ) : (
              <p style={{ margin: 0, font: "var(--text-body-s)", color: "var(--fg-secondary)" }}>
                {node?.type === "code" ? "코드 노드 — 산식은 코드가 원본이라 여기서 편집하지 않아요." : "출력 규격(JSON 스키마)은 이 지시문을 부르는 코드가 정해요 — 결과는 호출부가 바로 저장합니다."}
              </p>
            )}
          </div>
        </>
      )}

      {/* ── 탭 ② 도구 ──────────────────────────────────────────────── */}
      {tab === "tools" && agentNode && (
        <div style={card}>
          <p style={{ margin: "0 0 4px", ...labelS }}>이 노드가 쓸 수 있는 도구 <span style={cap}>({allowed.length}) — 체크한 것만 에이전트에게 보여요</span></p>
          {TOOL_GROUPS.map((g) => {
            const names = allowed.filter((t) => g.match(t, toolMeta[t]?.external ?? false));
            if (!names.length) return null;
            return (
              <div key={g.label} style={{ marginTop: 10 }}>
                <p style={{ margin: "0 0 4px", ...cap }}><b style={{ color: "var(--fg-secondary)" }}>{g.label}</b> · {g.note}</p>
                {names.map((t) => { const on = toolDraft.includes(t); const meta = toolMeta[t]; return (
                  <label key={t} style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 0", borderBottom: "1px solid var(--line-subtle)", cursor: "pointer" }}>
                    <input type="checkbox" checked={on} onChange={() => setToolDraft((d) => (on ? d.filter((x) => x !== t) : [...d, t]))} style={{ accentColor: "var(--blue-500)" }} />
                    <span style={{ flex: 1 }}><span style={{ font: "var(--text-body-s)", color: "var(--fg-primary)" }}>{meta?.label ?? t}</span> <span style={{ ...cap, ...mono }}>{t}</span>{meta && <span style={{ display: "block", ...cap }}>{meta.source}</span>}</span>
                  </label>
                ); })}
              </div>
            );
          })}
          {allowed.length === 0 && <p style={cap}>도구를 쓰지 않는 노드예요 — 입력으로 직접 받아요.</p>}
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
            <span style={labelS}>도구 스텝 상한</span>
            <input type="number" min={1} max={60} value={stepDraft} onChange={(e) => setStepDraft(Number(e.target.value))} style={{ width: 72, height: 32, padding: "0 8px", borderRadius: "var(--radius-m)", border: "1px solid var(--line-default)", background: "transparent", color: "var(--fg-primary)", font: "var(--text-caption)" }} aria-label="도구 스텝 상한" />
            <span style={cap}>마지막 1스텝은 결론 작성 — 한 스텝에 도구 여러 개를 부를 수 있어요</span>
          </div>
          <div style={{ marginTop: 12, display: "flex", gap: 8, alignItems: "center" }}>
            <Button variant="secondary" size="sm" disabled={busy} onClick={saveNode}>노드 저장 · 발행</Button>
            <span style={cap}>도구·상한·출력 스키마(설명 포함)를 그래프 새 버전으로 저장하고 발행해요</span>
          </div>
        </div>
      )}

      {/* ── 탭 ③ 실행 · 드라이런 ──────────────────────────────────── */}
      {tab === "run" && agentNode && (
        <div style={card}>
          <p style={{ margin: "0 0 4px", ...labelS }}>드라이런 <span style={cap}>— 지금 편집 중인 초안(지시문·도구·상한·스키마)으로 이 노드만 한 번. 기록은 남지 않아요</span></p>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Button variant="secondary" size="sm" disabled={dryRun?.phase === "running"} onClick={runDryRun}>{dryRun?.res ? "다시 실행 (이전과 비교)" : "실행"}</Button>
            <span style={{ ...cap, color: "var(--fg-warning)" }}>실제 모델을 호출해요 — 비용이 들고 수십 초 걸릴 수 있어요.</span>
            {dryRun?.phase === "running" && <><Loader /><span style={cap}>실행 중…</span></>}
          </div>
          {dryRun?.phase === "done" && (
            <div style={{ display: "grid", gridTemplateColumns: prevRun ? "1fr 1fr" : "1fr", gap: 10, marginTop: 10 }}>
              {prevRun && <RunResult title="이전" res={prevRun} />}
              {dryRun.failMsg != null ? <p role="alert" style={{ margin: 0, font: "var(--text-caption)", color: "var(--fg-danger)" }}>{dryRun.failMsg}</p> : dryRun.res ? <RunResult title={prevRun ? "이번" : "결과"} res={dryRun.res} /> : null}
            </div>
          )}
          {latest && (
            <details style={{ marginTop: 12 }}>
              <summary style={{ ...cap, cursor: "pointer" }}>최근 운영 실행 — {latest.companyName ?? latest.assessmentId.slice(0, 8)} · in {latest.tokensIn.toLocaleString("ko-KR")} / out {latest.tokensOut.toLocaleString("ko-KR")} · {latest.durationMs != null ? `${(latest.durationMs / 1000).toFixed(1)}s` : ""}</summary>
              {latest.steps?.length ? (
                <ol style={{ margin: "6px 0 0", paddingLeft: 18, ...cap }}>
                  {latest.steps.map((s, i) => <li key={i}><span style={mono}>{s.tool}</span>{s.ms != null ? ` · ${s.ms}ms` : ""} — {s.output.slice(0, 80)}</li>)}
                </ol>
              ) : <p style={cap}>도구 호출 없음</p>}
            </details>
          )}
        </div>
      )}
    </div>
  );
}

const th: CSSProperties = { textAlign: "left", padding: "4px 6px", borderBottom: "1px solid var(--line-default)", fontWeight: 600 };
const td: CSSProperties = { padding: "4px 6px", borderBottom: "1px solid var(--line-subtle)", verticalAlign: "top", color: "var(--fg-secondary)" };

function RunResult({ title, res }: { title: string; res: DryRunRes }) {
  return (
    <div style={{ padding: "10px 12px", borderRadius: "var(--radius-m)", border: "1px solid var(--line-default)", minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span style={{ font: "var(--text-label-s)", color: "var(--fg-primary)" }}>{title}</span>
        {res.error != null ? <Badge tone="danger">실행 실패</Badge> : res.valid ? <Badge tone="success">스키마 통과</Badge> : <Badge tone="danger">스키마 불일치</Badge>}
        <span style={{ font: "11px/1.5 var(--font-mono)", color: "var(--fg-tertiary)" }}>
          {res.model} · {res.assessmentId.slice(0, 8)}{res.tokensIn != null && ` · in ${res.tokensIn.toLocaleString("ko-KR")} · out ${(res.tokensOut ?? 0).toLocaleString("ko-KR")}`} · {(res.durationMs / 1000).toFixed(1)}s
        </span>
      </div>
      {res.error != null && <pre style={{ ...pre, background: "var(--bg-danger-weak)", color: "var(--fg-danger)" }}>{res.error}</pre>}
      {(res.schemaErrors ?? []).length > 0 && <ul style={{ margin: "6px 0 0", paddingLeft: 18, font: "var(--text-caption)", color: "var(--fg-danger)" }}>{(res.schemaErrors ?? []).map((s, i) => <li key={i}>{s}</li>)}</ul>}
      <details style={{ marginTop: 6 }}><summary style={{ ...cap, cursor: "pointer" }}>입력 (앞 4,000자)</summary><pre style={pre}>{res.input}</pre></details>
      {res.error == null && <details style={{ marginTop: 4 }}><summary style={{ ...cap, cursor: "pointer" }}>출력</summary><pre style={{ ...pre, color: "var(--fg-primary)" }}>{JSON.stringify(res.output, null, 2)}</pre></details>}
    </div>
  );
}
