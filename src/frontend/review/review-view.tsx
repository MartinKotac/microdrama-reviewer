"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { CATEGORY_LABEL, SHOWN_SEVERITY_LABEL, STAGES, formatTime, severityLevels, type Category, type Issue, type ReviewResult, type ReviewStatus, type ShownSeverity } from "@/domain/review";
import { CreditNotice } from "@/frontend/shared/credit-notice";

interface ReviewResponse {
  status: ReviewStatus;
  result: ReviewResult | null;
  queuePosition: number | null;
}

export function ReviewView({ id }: { id: string }) {
  const [data, setData] = useState<ReviewResponse | null>(null);
  const [missing, setMissing] = useState(false);
  const [filter, setFilter] = useState<Category | "all">("all");
  const [severity, setSeverity] = useState<ShownSeverity | "all">("all");
  const [current, setCurrent] = useState(0);
  const video = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const response = await fetch(`/api/reviews/${id}`, { cache: "no-store" });
        if (response.status === 404) {
          setMissing(true);
          return;
        }
        const body = (await response.json()) as ReviewResponse;
        if (stop) return;
        setData(body);
        if (body.status.state === "done" || body.status.state === "failed") return;
      } catch {}
      if (!stop) timer = setTimeout(poll, 1500);
    };
    void poll();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [id]);

  const issues = useMemo(() => (data?.result?.issues ?? []) as (Omit<Issue, "severity"> & { severity: ShownSeverity })[], [data]);
  const levels = useMemo(() => severityLevels(issues.map((i) => i.severity)), [issues]);
  const ofSeverity = severity === "all" ? issues : issues.filter((i) => i.severity === severity);
  const visible = filter === "all" ? ofSeverity : ofSeverity.filter((i) => i.category === filter);
  const categories = useMemo(() => [...new Set(issues.map((i) => i.category))], [issues]);
  const count = (s: ShownSeverity) => issues.filter((i) => i.severity === s).length;
  const active = useMemo(() => {
    let match: { id: string } | null = null;
    for (const issue of issues) if (issue.time <= current + 0.05 && current - issue.time < 2.5) match = issue;
    return match?.id ?? null;
  }, [issues, current]);

  if (missing) return <p>This review does not exist or has expired. <a href="/">Upload an episode</a>.</p>;
  if (!data) return <p className="muted">Loading…</p>;

  const { status, result } = data;
  const videoReady = status.stages.prepare === "done";

  function seek(time: number) {
    const v = video.current;
    if (!v) return;
    v.currentTime = time;
    v.pause();
  }

  return (
    <main>
      {status.outOfCredit && <CreditNotice />}
      <div className="review">
        <div className="player">
          {videoReady ? (
            <video ref={video} src={`/api/reviews/${id}/video`} controls playsInline preload="auto" onTimeUpdate={(e) => setCurrent(e.currentTarget.currentTime)} onSeeked={(e) => setCurrent(e.currentTarget.currentTime)} />
          ) : (
            <div className="panel muted">Preparing the video…</div>
          )}
          <div className="summary">
            <span title={status.fileName}>{status.fileName.length > 40 ? `${status.fileName.slice(0, 37)}…` : status.fileName}</span>
            {result && (
              <>
                <span className="mono">{formatTime(result.video.duration)}</span>
                <span>{result.shots.length} shots</span>
                <span>reviewed in {Math.round(result.durationMs / 1000)} s</span>
                <span>cost ${result.costUsd.toFixed(2)}</span>
              </>
            )}
          </div>
        </div>

        <section aria-live="polite">
          {status.state !== "done" && <Progress status={status} queuePosition={data.queuePosition} />}
          {result && (
            <>
              <h2 style={{ margin: "0 0 10px", fontSize: 18 }}>
                {issues.length} {issues.length === 1 ? "note" : "notes"}
                <span className="muted" style={{ fontWeight: 400, fontSize: 14 }}>{levels.map((s) => ` · ${count(s)} ${SHOWN_SEVERITY_LABEL[s].toLowerCase()}`).join("")}</span>
              </h2>
              {result.incomplete.length > 0 && (
                <p className="muted" style={{ fontSize: 13 }}>Some checks did not complete, so this review may miss issues: {result.incomplete.join("; ")}.</p>
              )}
              {issues.length > 0 && (
                <div className="filters" role="group" aria-label="Filter by severity">
                  <button className="chip" aria-pressed={severity === "all"} onClick={() => setSeverity("all")}>All severities</button>
                  {levels.map((s) => (
                    <button key={s} className={`chip sev-chip ${s}`} aria-pressed={severity === s} disabled={count(s) === 0} onClick={() => setSeverity(s)}>
                      {SHOWN_SEVERITY_LABEL[s]} ({count(s)})
                    </button>
                  ))}
                </div>
              )}
              {categories.length > 1 && (
                <div className="filters" role="group" aria-label="Filter by category">
                  <button className="chip" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>All categories</button>
                  {categories.map((c) => (
                    <button key={c} className="chip" aria-pressed={filter === c} onClick={() => setFilter(c)}>
                      {CATEGORY_LABEL[c]} ({ofSeverity.filter((i) => i.category === c).length})
                    </button>
                  ))}
                </div>
              )}
              {issues.length === 0 && <p className="muted">No issues found that held up on verification.</p>}
              {issues.length > 0 && visible.length === 0 && <p className="muted">No notes match these filters.</p>}
              <ol className="notes">
                {visible.map((issue) => (
                  <li key={issue.id}>
                    <button className={`note${active === issue.id ? " active" : ""}`} onClick={() => seek(issue.time)}>
                      <span className="time">{formatTime(issue.time)}</span>
                      <span className="meta">
                        <span className={`sev ${issue.severity}`}>{SHOWN_SEVERITY_LABEL[issue.severity] ?? issue.severity}</span>
                        {CATEGORY_LABEL[issue.category]}
                      </span>
                      <p>{issue.description}</p>
                    </button>
                  </li>
                ))}
              </ol>
            </>
          )}
        </section>
      </div>
    </main>
  );
}

function Progress({ status, queuePosition }: { status: ReviewStatus; queuePosition: number | null }) {
  return (
    <div className="panel" style={{ marginBottom: 16 }}>
      <h2 style={{ margin: "0 0 12px", fontSize: 17 }}>
        {status.state === "failed" ? "The review stopped" : status.state === "queued" ? "Waiting to start" : "Reviewing the episode"}
      </h2>
      {queuePosition && <p className="muted">Another review is running; this one is next in line (position {queuePosition}).</p>}
      {status.state !== "failed" && (
        <ul className="stages">
          {STAGES.map((stage) => (
            <li key={stage.key}>
              <span className={`dot ${status.stages[stage.key]}`} aria-hidden />
              <span className={status.stages[stage.key] === "pending" ? "muted" : ""}>{stage.label}</span>
            </li>
          ))}
        </ul>
      )}
      {status.messages.map((m, i) => (
        <p key={i} className={status.state === "failed" ? "error" : "muted"} style={{ margin: "10px 0 0", fontSize: 14 }}>{m}</p>
      ))}
      {status.state === "running" && <p className="muted" style={{ margin: "12px 0 0", fontSize: 13 }}>Usually a few minutes. You can leave this page open or come back to this link.</p>}
      {status.state === "failed" && <p style={{ marginTop: 12 }}><a href="/">Upload an episode</a></p>}
    </div>
  );
}
