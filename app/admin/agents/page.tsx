"use client";

import { useCallback, useEffect, useState } from "react";
import {
  AgentCanvas,
  type CanvasPrompt,
  type FlowMain,
  type GraphDef,
  type ToolMeta,
} from "@/components/admin/AgentCanvas";
import { AgentNodePanel, type PanelPrompt } from "@/components/admin/AgentNodePanel";
import { Badge, Button, Card, Loader } from "@/components/ui";
import { api } from "@/lib/api";

/**
 * 멀티 에이전트 — 진단 파이프라인을 설정하는 화면 (어드민)
 *
 * 두 탭으로 나눈다.
 *  · 그래프 — 메인 에이전트를 사용자 동선 순서로 잇고, 그 메인을 거드는 지시문(전처리·폴백·보조·
 *    후처리·파일럿)을 서브로 매단 관계도. **편집 가능한 지시문이 전부** 노드로 올라가 있다.
 *    노드를 누르면 팝업에서 지시문·모델을 편집하고, 도구를 쓰는 에이전트면 도구·출력 규격도 함께 편집한다.
 *    에이전트 위에는 그 에이전트가 부르는 외부 API를, 아래에는 쓸 수 있는 도구를 매단다(작업요청 v6-1).
 *    키 등록은 '외부 연동' 화면이 원본이라 여기서 하지 않는다 — 어디에 붙어 있는지만 보여준다.
 *  · 실행 로그 — 노드 실행 이력·실패를 진단과 무관하게 최근 순으로 본다. 오류 확인은 여기서 한다.
 *
 * 지시문 편집 화면(/admin/prompts)은 2026-08-07에 이 화면으로 합쳤다 — 링크로만 들어갈 수 있어
 * 공개데이터 수집·요약 지시문이 어디서 고치는지 보이지 않았다. 지시문은 전부 이 캔버스에 있다.
 */
type GraphRes = {
  active: { version: number; graph: GraphDef };
  usingDefault: boolean;
  versions: { version: number; isActive: boolean; createdAt: string }[];
  /** 코드에는 있는데 발행 그래프에는 없는 노드 — 실행은 되는데 화면에 안 그려진다. 재발행 안내용 */
  missingInPublished?: { id: string; label: string }[];
  tools: string[];
  toolMeta: ToolMeta;
};
type NodeRun = {
  nodeId: string;
  status: string;
  durationMs: number | null;
  tokensIn: number;
  tokensOut: number;
  error: string | null;
  output: unknown;
  steps: { tool: string; input: unknown; output: string }[] | null;
  finishedAt: string | null;
};
type LogRow = {
  id: string;
  assessmentId: string;
  companyName: string | null;
  nodeId: string;
  status: string;
  durationMs: number | null;
  tokensIn: number;
  tokensOut: number;
  error: string | null;
  createdAt: string;
  /** 현재 배정 모델 단가 기준 추정 비용 — 단가를 모르는 모델·코드 단계는 null */
  estCostUsd: number | null;
};
/** 로그 필터 — 바뀌면 목록을 처음부터 다시 받는다 */
type LogFilterState = {
  status: string;
  node: string;
  q: string;
  range: "today" | "7d" | "30d" | "all";
};
type PromptItem = CanvasPrompt &
  PanelPrompt & {
    /** 저장 때마다 자동으로 다시 붙는 주입 방어 문구 전문 — 정책 전문은 policyTexts가 원본 */
    guardText?: string | null;
  };
type Providers = Record<string, { label: string; models: string[] }>;
/** 모델별 스펙 — 백엔드 메타 응답에 실리는 계약. 배포 전이면 필드가 없으니 전부 옵셔널로 받는다 */
type ModelMeta = Record<
  string,
  { contextK?: number; inPer1M?: number; outPer1M?: number; structured?: boolean; tier?: string }
>;

const RUN_TONE: Record<string, string> = {
  succeeded: "var(--fg-success)",
  failed: "var(--fg-danger)",
  running: "var(--fg-brand)",
  waiting_hitl: "var(--fg-warning)",
  queued: "var(--grey-400)",
  skipped: "var(--grey-400)",
};
/** 상태 셀렉트 선택지 — RUN_TONE과 같은 집합 */
const RUN_STATUSES = Object.keys(RUN_TONE);
/** 로그 한 번에 받는 양 — '더 보기'가 이 단위로 이어 붙인다 */
const LOG_PAGE = 100;

export default function AdminAgentsPage() {
  const [tab, setTab] = useState<"graph" | "logs">("graph");
  const [graphRes, setGraphRes] = useState<GraphRes | null>(null);
  const [prompts, setPrompts] = useState<PromptItem[]>([]);
  const [flow, setFlow] = useState<FlowMain[]>([]);
  const [providers, setProviders] = useState<Providers>({});
  const [modelMeta, setModelMeta] = useState<ModelMeta>({});
  /** 프롬프트 키 → 권장(코드 기본) 모델 */
  const [recommended, setRecommended] = useState<Record<string, string>>({});
  /** 실행 시 자동 부착되는 정책 문구 전문 — 패널 배지 클릭 시 보여준다 */
  const [policyTexts, setPolicyTexts] = useState<Record<string, { label: string; text: string }>>({});
  /** 발행 대기 초안 — 저장은 초안, '발행'이 활성화하며 리비전을 남긴다 (Phase 3) */
  const [pending, setPending] = useState<{ key: string; draftVersion: number; activeVersion: number }[]>([]);
  const [logs, setLogs] = useState<LogRow[] | null>(null);
  const [logTotal, setLogTotal] = useState(0);
  const [logFilter, setLogFilter] = useState<LogFilterState>({ status: "", node: "", q: "", range: "all" });
  /** 기업명 검색 입력 원본 — 디바운스를 거쳐 logFilter.q가 된다 */
  const [qInput, setQInput] = useState("");
  /** 로그에 한 번이라도 등장한 노드 — 필터를 좁혀도 셀렉트 선택지가 줄지 않게 누적한다 */
  const [nodeOptions, setNodeOptions] = useState<string[]>([]);
  /** 한 진단만 보기 — 행의 기업명을 눌러 건다. 서버 재조회 없는 클라이언트 필터 */
  const [assessOnly, setAssessOnly] = useState<{ id: string; name: string } | null>(null);
  /** 로그에서 펼쳐 본 실행의 상세 트레이스 (진단×노드) */
  const [logDetail, setLogDetail] = useState<{ key: string; run: NodeRun | null } | null>(null);
  /** 편집 중인 지시문 키 — 그래프 노드가 아니라 지시문이 선택 단위다 */
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);


  const load = useCallback(() => {
    api<GraphRes>("/api/admin/agent-graph")
      .then(setGraphRes)
      .catch((e) => setError(e instanceof Error ? e.message : "그래프를 불러오지 못했어요."));
    api<{
      items: PromptItem[];
      providers: Providers;
      flow: FlowMain[];
      modelMeta?: ModelMeta;
      recommended?: Record<string, string>;
      policyTexts?: Record<string, { label: string; text: string }>;
    }>("/api/admin/prompts")
      .then((res) => {
        setPrompts(res.items);
        setProviders(res.providers);
        setFlow(res.flow);
        // 모델 스펙·권장 모델은 서버가 아직 안 실어 줄 수 있다 — 없으면 표시만 조용히 생략
        setModelMeta(res.modelMeta ?? {});
        setRecommended(res.recommended ?? {});
        setPolicyTexts(res.policyTexts ?? {});
      })
      .catch(() => {});
    api<{ items: { key: string; draftVersion: number; activeVersion: number }[] }>("/api/admin/publish/pending")
      .then((res) => setPending(res.items ?? []))
      .catch(() => {});
  }, []);
  useEffect(load, [load]);

  /** offset 0이면 새 목록, 그 이상이면 '더 보기'로 이어 붙인다 */
  const loadLogs = useCallback((filter: LogFilterState, offset = 0) => {
    const qs = new URLSearchParams();
    if (filter.status) qs.set("status", filter.status);
    if (filter.node) qs.set("node", filter.node);
    if (filter.q) qs.set("q", filter.q);
    if (filter.range !== "all") {
      const from = new Date();
      if (filter.range === "today") from.setHours(0, 0, 0, 0);
      else from.setDate(from.getDate() - (filter.range === "7d" ? 7 : 30));
      qs.set("from", from.toISOString());
    }
    qs.set("limit", String(LOG_PAGE));
    if (offset > 0) qs.set("offset", String(offset));
    api<{ items: LogRow[]; total: number }>(`/api/admin/agent-logs?${qs.toString()}`)
      .then((res) => {
        setLogs((prev) => (offset > 0 && prev ? [...prev, ...res.items] : res.items));
        setLogTotal(res.total);
        setNodeOptions((prev) => [...new Set([...prev, ...res.items.map((r) => r.nodeId)])].sort());
      })
      .catch((e) => setError(e instanceof Error ? e.message : "로그를 불러오지 못했어요."));
  }, []);
  useEffect(() => {
    if (tab === "logs") loadLogs(logFilter, 0);
  }, [tab, logFilter, loadLogs]);
  // 기업명 검색 디바운스 — 타이핑이 멎고 나서 한 번만 조회한다
  useEffect(() => {
    const t = setTimeout(
      () => setLogFilter((f) => (f.q === qInput.trim() ? f : { ...f, q: qInput.trim() })),
      350,
    );
    return () => clearTimeout(t);
  }, [qInput]);

  const graph = graphRes?.active.graph;
  const toolMeta = graphRes?.toolMeta ?? {};
  const selected = prompts.find((p) => p.key === selectedKey) ?? null;
  /** 이 지시문을 쓰는 그래프 노드 — 없으면 코드가 직접 부르는 단일 호출이다 */
  const selectedNode = graph?.nodes.find((n) => n.promptKey === selectedKey) ?? null;

  /** 코드 기본값과 다른 내용으로 운영 중인가 — 저장 버전이 활성이어도 내용이 같으면 수정으로 안 친다 */
  const isModified = (p: PromptItem) =>
    !p.usingDefault && p.defaultSystem != null && p.system !== p.defaultSystem;
  /** 화면에 그리는 로그 — '이 진단만' 필터는 받아 둔 목록에서 거른다 */
  const shownLogs = (logs ?? []).filter((l) => !assessOnly || l.assessmentId === assessOnly.id);

  /** 지시문 선택 — 우측 패널을 연다. 초안은 패널이 들고 있다 */
  const selectPrompt = (key: string) => {
    setSelectedKey(key);
    setMsg(null);
  };

  const run = async (fn: () => Promise<unknown>, done: string) => {
    setError(null);
    setMsg(null);
    try {
      await fn();
      setMsg(done);
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "처리하지 못했어요.");
    }
  };

  /** 로그 행 펼치기 — 그 진단의 트레이스에서 해당 노드 실행을 찾아 도구 호출·출력을 보여준다 */
  const openLog = async (row: LogRow) => {
    const key = `${row.assessmentId}:${row.nodeId}`;
    if (logDetail?.key === key) {
      setLogDetail(null);
      return;
    }
    setLogDetail({ key, run: null });
    try {
      const res = await api<{ items: NodeRun[] }>(`/api/admin/agent-runs/${row.assessmentId}`);
      setLogDetail({ key, run: res.items.find((r) => r.nodeId === row.nodeId) ?? null });
    } catch {
      setLogDetail({ key, run: null });
    }
  };

  const tabButton = (id: "graph" | "logs", label: string) => (
    <button
      type="button"
      onClick={() => setTab(id)}
      style={{
        height: 34,
        padding: "0 14px",
        borderRadius: "var(--radius-m)",
        border: "none",
        background: tab === id ? "var(--bg-elevated)" : "transparent",
        boxShadow: tab === id ? "var(--shadow-1)" : "none",
        color: tab === id ? "var(--fg-primary)" : "var(--fg-tertiary)",
        font: "var(--text-label-s)",
        fontFamily: "var(--font-sans)",
        cursor: "pointer",
      }}
    >
      {label}
    </button>
  );

  const selectStyle: React.CSSProperties = {
    height: 32,
    padding: "0 8px",
    borderRadius: "var(--radius-m)",
    border: "1px solid var(--line-default)",
    background: "transparent",
    color: "var(--fg-secondary)",
    font: "var(--text-caption)",
  };

  return (
    <section style={{ maxWidth: 1440 }}>
      <h1 style={{ margin: "0 0 6px", font: "var(--text-h4)", letterSpacing: "var(--track-heading)", color: "var(--fg-primary)" }}>
        멀티 에이전트
      </h1>
      <p style={{ margin: "0 0 14px", font: "var(--text-caption)", color: "var(--fg-tertiary)" }}>
        진단 파이프라인 설정 — 메인 에이전트를 진단이 흐르는 순서대로 잇고, 그 메인을 거드는 지시문을
        아래에 매달아 두었어요. 노드를 누르면 지시문·모델을, 도구를 쓰는 에이전트면 도구·출력 규격까지
        편집할 수 있어요. 실행 오류는 실행 로그 탭에서 확인해요.
      </p>

      <div style={{ display: "inline-flex", gap: 4, padding: 4, borderRadius: "var(--radius-l)", background: "var(--bg-secondary)", marginBottom: 12 }}>
        {tabButton("graph", "그래프")}
        {tabButton("logs", "실행 로그")}
      </div>
      {/* 발행 — 초안(저장됐지만 비활성)을 한 번에 활성화하고 리비전을 남긴다. 진단은 완료 시 이 리비전을 들고 간다 */}
      <span style={{ display: "inline-flex", alignItems: "center", gap: 8, marginLeft: 12, marginBottom: 12, verticalAlign: "top" }}>
        <Button
          variant={pending.length ? "primary" : "secondary"}
          size="sm"
          onClick={() => {
            const note = window.prompt(
              pending.length
                ? `초안 ${pending.length}건(${pending.map((p) => p.key).join(", ")})을 발행합니다. 무엇을 바꿨는지 한 줄:`
                : "바뀐 초안이 없습니다. 현재 조합으로 리비전만 남깁니다. 메모:",
              "",
            );
            if (note === null) return;
            void run(
              () => api("/api/admin/publish", { method: "POST", body: JSON.stringify({ note }) }),
              pending.length ? `초안 ${pending.length}건을 발행했어요` : "리비전을 남겼어요",
            );
          }}
        >
          발행{pending.length ? ` (초안 ${pending.length})` : ""}
        </Button>
        {pending.length > 0 && (
          <span style={{ font: "var(--text-caption)", color: "var(--fg-tertiary)" }}>
            미발행: {pending.map((p) => `${p.key} v${p.draftVersion}`).join(" · ")}
          </span>
        )}
      </span>

      {error && (
        <p role="alert" style={{ margin: "0 0 12px", font: "var(--text-caption)", color: "var(--fg-danger)" }}>
          {error}
        </p>
      )}
      {msg && <p style={{ margin: "0 0 12px", font: "var(--text-caption)", color: "var(--fg-secondary)" }}>{msg}</p>}

      {tab === "logs" ? (
        <Card radius="xl" padded={false}>
          {/* 필터 — 상태·노드·기업명·기간. 진단 단위 필터(assessOnly)는 클라이언트에서 거른다 */}
          <div style={{ padding: "12px 16px", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", borderBottom: "1px solid var(--line-subtle)" }}>
            <select
              value={logFilter.status}
              onChange={(e) => setLogFilter((f) => ({ ...f, status: e.target.value }))}
              style={selectStyle}
              aria-label="상태"
            >
              <option value="">전체 상태</option>
              {RUN_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <select
              value={logFilter.node}
              onChange={(e) => setLogFilter((f) => ({ ...f, node: e.target.value }))}
              style={selectStyle}
              aria-label="노드"
            >
              <option value="">전체 노드</option>
              {nodeOptions.some((n) => !n.startsWith("code:")) && (
                <optgroup label="에이전트">
                  {nodeOptions
                    .filter((n) => !n.startsWith("code:"))
                    .map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                </optgroup>
              )}
              {nodeOptions.some((n) => n.startsWith("code:")) && (
                <optgroup label="코드 단계">
                  {nodeOptions
                    .filter((n) => n.startsWith("code:"))
                    .map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                </optgroup>
              )}
            </select>
            <input
              value={qInput}
              onChange={(e) => setQInput(e.target.value)}
              placeholder="기업명 검색"
              aria-label="기업명 검색"
              style={{ ...selectStyle, width: 150 }}
            />
            <select
              value={logFilter.range}
              onChange={(e) => setLogFilter((f) => ({ ...f, range: e.target.value as LogFilterState["range"] }))}
              style={selectStyle}
              aria-label="기간"
            >
              <option value="today">오늘</option>
              <option value="7d">7일</option>
              <option value="30d">30일</option>
              <option value="all">전체</option>
            </select>
            <Button variant="ghost" size="sm" onClick={() => loadLogs(logFilter, 0)}>
              새로고침
            </Button>
            {logs && (
              <span style={{ font: "var(--text-caption)", color: "var(--fg-tertiary)", marginLeft: "auto" }}>
                {shownLogs.length}건 · 실패 {shownLogs.filter((l) => l.status === "failed").length}건
              </span>
            )}
          </div>
          {/* 한 진단만 보는 중 — 행의 기업명을 누르면 걸리고, 해제하면 전체로 돌아간다 */}
          {assessOnly && (
            <div style={{ padding: "8px 16px", display: "flex", alignItems: "center", gap: 8, borderBottom: "1px solid var(--line-subtle)" }}>
              <Badge tone="accent">{assessOnly.name} · 이 진단만</Badge>
              <Button variant="ghost" size="sm" onClick={() => setAssessOnly(null)}>
                해제
              </Button>
            </div>
          )}
          {logs === null ? (
            <div style={{ display: "flex", justifyContent: "center", padding: "40px 0" }}>
              <Loader />
            </div>
          ) : shownLogs.length === 0 ? (
            <p style={{ margin: 0, padding: "24px 16px", font: "var(--text-body3)", color: "var(--fg-tertiary)" }}>
              아직 실행 기록이 없어요.
            </p>
          ) : (
            <div>
              {shownLogs.map((l) => {
                const key = `${l.assessmentId}:${l.nodeId}`;
                const open = logDetail?.key === key;
                return (
                  <div key={l.id} style={{ borderBottom: "1px solid var(--line-subtle)" }}>
                    {/* 행 전체가 트레이스 토글 — 안에 기업명(진단 필터) 버튼이 있어 button 중첩을
                        피하려고 role=button div로 둔다. 키보드는 Enter·Space로 연다 */}
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => void openLog(l)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          void openLog(l);
                        }
                      }}
                      style={{
                        width: "100%",
                        display: "flex",
                        alignItems: "center",
                        gap: 10,
                        padding: "10px 16px",
                        textAlign: "left",
                        cursor: "pointer",
                      }}
                    >
                      <span
                        aria-hidden
                        style={{ width: 7, height: 7, borderRadius: 999, background: RUN_TONE[l.status] ?? "var(--grey-400)", flex: "none" }}
                      />
                      <span style={{ font: "var(--text-label-s)", color: "var(--fg-primary)", minWidth: 120, display: "inline-flex", alignItems: "center", gap: 6 }}>
                        {l.nodeId}
                        {l.nodeId.startsWith("code:") && (
                          <span style={{ flex: "none", font: "10px/1.4 var(--font-sans)", color: "var(--fg-tertiary)", background: "var(--bg-tertiary)", borderRadius: 4, padding: "1px 5px" }}>
                            코드 단계
                          </span>
                        )}
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setAssessOnly({ id: l.assessmentId, name: l.companyName ?? "이름 없음" });
                        }}
                        title="이 진단의 실행만 모아 보기"
                        style={{
                          minWidth: 150,
                          padding: 0,
                          border: "none",
                          background: "transparent",
                          textAlign: "left",
                          font: "var(--text-caption)",
                          color: "var(--fg-tertiary)",
                          textDecoration: "underline dotted",
                          textUnderlineOffset: 3,
                          cursor: "pointer",
                        }}
                      >
                        {l.companyName ?? "이름 없음"}
                      </button>
                      <span style={{ font: "var(--text-caption)", color: "var(--fg-tertiary)", fontFamily: "var(--font-mono)", minWidth: 130 }}>
                        {l.createdAt.slice(5, 16).replace("T", " ")}
                      </span>
                      <span style={{ font: "var(--text-caption)", color: "var(--fg-tertiary)", fontFamily: "var(--font-mono)", minWidth: 70 }}>
                        {l.durationMs != null ? `${(l.durationMs / 1000).toFixed(1)}s` : "-"}
                      </span>
                      <span style={{ font: "var(--text-caption)", color: "var(--fg-quaternary)", fontFamily: "var(--font-mono)", minWidth: 110 }}>
                        in {l.tokensIn.toLocaleString("ko-KR")}
                      </span>
                      <span
                        title="현재 배정 모델 단가 기준 추정"
                        style={{ font: "var(--text-caption)", color: "var(--fg-quaternary)", fontFamily: "var(--font-mono)", minWidth: 70 }}
                      >
                        {l.estCostUsd != null ? `$${l.estCostUsd.toFixed(4)}` : "—"}
                      </span>
                      <span
                        style={{
                          font: "var(--text-caption)",
                          color: l.status === "failed" ? "var(--fg-danger)" : "var(--fg-tertiary)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          flex: 1,
                        }}
                      >
                        {l.error ?? l.status}
                      </span>
                    </div>
                    {open && (
                      <div style={{ padding: "0 16px 12px 44px" }}>
                        {/* 에러 전문 — 행에서는 한 줄로 잘리니 펼치면 전체를 보여 주고 복사할 수 있게 */}
                        {l.error && (
                          <div style={{ marginBottom: 8 }}>
                            <pre
                              style={{
                                margin: 0,
                                padding: "8px 10px",
                                borderRadius: "var(--radius-m)",
                                background: "var(--bg-danger-weak)",
                                color: "var(--fg-danger)",
                                font: "11px/1.5 var(--font-mono)",
                                whiteSpace: "pre-wrap",
                                wordBreak: "break-all",
                                maxHeight: 200,
                                overflowY: "auto",
                              }}
                            >
                              {l.error}
                            </pre>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => void navigator.clipboard.writeText(l.error ?? "")}
                            >
                              에러 복사
                            </Button>
                          </div>
                        )}
                        {logDetail?.run == null ? (
                          <p style={{ margin: 0, font: "var(--text-caption)", color: "var(--fg-tertiary)" }}>
                            상세 트레이스를 불러오는 중이거나 남아 있지 않아요.
                          </p>
                        ) : (
                          <>
                            {(logDetail.run.steps ?? []).map((s, i) => (
                              <details key={i} style={{ marginBottom: 4 }}>
                                <summary style={{ font: "var(--text-caption)", color: "var(--fg-secondary)", cursor: "pointer" }}>
                                  {i + 1}. {s.tool}
                                </summary>
                                <pre style={{ margin: "4px 0 0", padding: "8px 10px", borderRadius: "var(--radius-m)", background: "var(--bg-secondary)", font: "11px/1.5 var(--font-mono)", color: "var(--fg-secondary)", overflowX: "auto" }}>
                                  {`입력 ${JSON.stringify(s.input)}\n결과 ${s.output}`}
                                </pre>
                              </details>
                            ))}
                            {logDetail.run.output != null && (
                              <pre style={{ margin: "8px 0 0", padding: "10px 12px", borderRadius: "var(--radius-m)", background: "var(--bg-secondary)", font: "12px/1.6 var(--font-mono)", color: "var(--fg-primary)", overflowX: "auto", maxHeight: 280, overflowY: "auto" }}>
                                {JSON.stringify(logDetail.run.output, null, 2)}
                              </pre>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {/* 서버가 준 total 기준 페이지네이션 — 이어 붙이기라 보던 자리가 유지된다 */}
          {logs && logs.length < logTotal && (
            <div style={{ padding: "10px 16px", display: "flex", justifyContent: "center", borderTop: "1px solid var(--line-subtle)" }}>
              <Button variant="ghost" size="sm" onClick={() => loadLogs(logFilter, logs.length)}>
                더 보기 ({logs.length.toLocaleString("ko-KR")}/{logTotal.toLocaleString("ko-KR")})
              </Button>
            </div>
          )}
        </Card>
      ) : !graphRes || !graph || prompts.length === 0 ? (
        <div style={{ display: "flex", justifyContent: "center", padding: "40px 0" }}>
          <Loader />
        </div>
      ) : (
        <>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
            {graphRes.usingDefault ? (
              <Badge tone="outline">코드 기본 그래프</Badge>
            ) : (
              <Badge tone="success">v{graphRes.active.version} 사용 중</Badge>
            )}
            <span style={{ font: "var(--text-caption)", color: "var(--fg-tertiary)" }}>
              지시문 {prompts.length} · 메인 에이전트 {flow.length} · 도구를 쓰는 에이전트{" "}
              {graph.nodes.filter((n) => n.type === "agent").length} — 실선 화살표가 진단이 흐르는
              방향이고, 점선으로 매달린 것은 위가 외부 API·아래가 그 에이전트의 도구예요. 왼쪽 통로로
              내려간 작은 카드는 그 메인을 거드는 서브 지시문이에요. 노드를 누르면 편집 팝업이 열려요.
            </span>
          </div>

          {/* 발행 그래프에 아직 없는 코드 신규 노드 — 실행은 되는데 그림에 없다. 여기서 바로 병합 발행 */}
          {(graphRes.missingInPublished?.length ?? 0) > 0 && (
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
              <Badge tone="warning">그래프에 없는 새 노드</Badge>
              <span style={{ font: "var(--text-caption)", color: "var(--fg-tertiary)" }}>
                {graphRes.missingInPublished!.map((n) => n.label).join(" · ")} — 코드에 추가된
                노드라 실행은 되지만, 발행된 그래프(v{graphRes.active.version})에 없어 여기에 안
                그려져요.
              </span>
              <Button
                size="sm"
                variant="secondary"
                onClick={() =>
                  void run(async () => {
                    await api("/api/admin/agent-graph/sync", { method: "POST" });
                    load();
                  }, "새 노드를 병합해 발행했어요")
                }
              >
                병합해서 발행
              </Button>
            </div>
          )}

          {/* 코드 기본값과 다른 지시문으로 도는 것들 — 노드를 일일이 열지 않아도 한눈에 보인다 */}
          {(() => {
            const modified = prompts.filter(isModified);
            if (modified.length === 0) return null;
            return (
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 10, flexWrap: "wrap" }}>
                <Badge tone="warning">수정됨 {modified.length}</Badge>
                {modified.map((p) => (
                  <button
                    key={p.key}
                    type="button"
                    onClick={() => selectPrompt(p.key)}
                    title="코드 기본값(v0)과 다른 지시문으로 운영 중 — 누르면 편집 팝업이 열려요"
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      height: 24,
                      padding: "0 9px",
                      borderRadius: "var(--radius-m)",
                      border: "1px solid var(--line-default)",
                      background: "transparent",
                      font: "var(--text-caption)",
                      color: "var(--fg-secondary)",
                      cursor: "pointer",
                    }}
                  >
                    {p.label}
                    <span style={{ fontFamily: "var(--font-mono)", color: "var(--fg-quaternary)" }}>
                      v{p.activeVersion}
                    </span>
                  </button>
                ))}
              </div>
            );
          })()}

          {/* 캔버스(왼쪽) + 선택한 지시문의 사이드 패널(오른쪽) — 팝업 없이 그래프 맥락을 유지한다 */}
          <div style={{ display: "grid", gridTemplateColumns: selected ? "minmax(0, 1fr) 560px" : "1fr", gap: 14, alignItems: "start" }}>
            <Card radius="xl" padded={false} style={{ overflow: "hidden", minWidth: 0 }}>
              <AgentCanvas
                graph={graph}
                prompts={prompts}
                flow={flow}
                toolMeta={toolMeta}
                selectedKey={selectedKey}
                onSelect={selectPrompt}
              />
            </Card>
            {selected && (
              <AgentNodePanel
                key={selected.key}
                prompt={selected}
                node={selectedNode ?? null}
                graph={graph ?? null}
                tools={graphRes.tools ?? []}
                toolMeta={toolMeta}
                flow={flow}
                promptLabels={Object.fromEntries(prompts.map((p) => [p.key, p.label]))}
                providers={providers}
                modelMeta={modelMeta}
                recommended={recommended}
                policyTexts={policyTexts}
                onClose={() => setSelectedKey(null)}
                onChanged={load}
                onSelect={selectPrompt}
              />
            )}
          </div>

          {/* 선택한 지시문 편집 — 우측 사이드 패널 (Phase 5-1). 그래프는 왼쪽에 남고 선택 노드가 하이라이트된다 */}
        </>
      )}
    </section>
  );
}
