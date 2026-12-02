"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { CreditNotice } from "@/frontend/shared/credit-notice";

interface Props {
  outOfCredit: boolean;
  maxMb: number;
  maxSeconds: number;
}

export function UploadForm({ outOfCredit, maxMb, maxSeconds }: Props) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [noCredit, setNoCredit] = useState(outOfCredit);

  function upload(file: File) {
    setError(null);
    if (file.size > maxMb * 1024 * 1024) {
      setError(`The file is over ${maxMb} MB.`);
      return;
    }
    // XMLHttpRequest rather than fetch: it reports upload progress.
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/reviews");
    xhr.setRequestHeader("x-file-name", encodeURIComponent(file.name));
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    xhr.upload.onprogress = (e) => e.lengthComputable && setProgress(e.loaded / e.total);
    xhr.onload = () => {
      let body: { id?: string; error?: string; outOfCredit?: boolean } = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status === 201 && body.id) {
        router.push(`/review/${body.id}`);
        return;
      }
      setProgress(null);
      if (body.outOfCredit) setNoCredit(true);
      else setError(body.error ?? "The upload failed. Please try again.");
    };
    xhr.onerror = () => {
      setProgress(null);
      setError("The upload failed. Check the connection and try again.");
    };
    setProgress(0);
    xhr.send(file);
  }

  const busy = progress !== null;
  return (
    <main>
      {noCredit && <CreditNotice />}
      <p className="intro">
        Upload an episode and get <strong>timecoded review notes</strong> on visual storytelling, performance, character
        consistency, continuity, visual defects, audio and story. Click a note to jump to that moment. A review takes two to four minutes.
      </p>
      <label
        className={`drop${dragging ? " active" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          const file = e.dataTransfer.files[0];
          if (file && !busy && !noCredit) upload(file);
        }}
        aria-disabled={busy || noCredit}
      >
        <input
          ref={input}
          type="file"
          accept="video/*"
          disabled={busy || noCredit}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) upload(file);
            e.target.value = "";
          }}
        />
        {busy ? (
          <>
            <strong>{progress! < 1 ? "Uploading…" : "Checking the video…"}</strong>
            <div className="progress"><div style={{ width: `${Math.round(progress! * 100)}%` }} /></div>
          </>
        ) : (
          <>
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M12 16V4M7 9l5-5 5 5" />
              <path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" />
            </svg>
            <strong>Drop an episode here</strong>
            <span className="button">Choose a file</span>
            <span className="muted" style={{ fontSize: 13 }}>MP4, MOV or WebM · up to {maxMb} MB and {Math.round(maxSeconds / 60)} minutes</span>
          </>
        )}
        {error && <span className="error">{error}</span>}
      </label>

      <section className="how" aria-label="How the review works">
        <div><b>Shots, not the whole video</b>Every cut is found first, so each shot is examined at full resolution and every note points to a real moment.</div>
        <div><b>Shots in sequence</b>Every eight shots are read together with their lengths and the dialogue, asking what each frame is for, the way a strategist watches the cut. Each character's appearances are compared side by side.</div>
        <div><b>Measured audio</b>Loudness, silences and cuts are measured, then listened to; lip-sync, voices and story are judged on the whole episode.</div>
        <div><b>A second reviewer</b>Every finding is re-checked against its evidence by a different model, and dropped if it doesn't hold up.</div>
      </section>
    </main>
  );
}
