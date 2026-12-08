import { useEffect, useState } from "react";
import { StatusBadge, attachmentStatusLabel } from "./ui.jsx";

const METHOD_LABEL = {
  ocr: "OCR text",
  vision: "Image understanding",
  stt: "Transcript",
  "local-faster-whisper": "Transcript (local fallback)",
  text: "PDF text",
  mixed: "PDF text + OCR",
};

// Fetches stored media with the admin token and shows a preview. The file is
// never addressed by a public or provider URL.
export function MediaAttachment({ api, jobId, attachment }) {
  const [url, setUrl] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!attachment.available) return undefined;
    let objectUrl = null;
    let cancelled = false;
    api(`/api/admin/media-jobs/${jobId}/attachments/${attachment.index}`, { raw: true }).then(
      (blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      },
      (requestError) => !cancelled && setError(requestError.message)
    );
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [api, jobId, attachment.index, attachment.available]);

  let preview = null;
  if (!attachment.available) preview = <p className="muted small">File removed by the retention policy.</p>;
  else if (error) preview = <p className="danger-text small">{error}</p>;
  else if (!url) preview = <p className="muted small">Loading file...</p>;
  else if (attachment.kind === "image") preview = <img className="media-image" src={url} alt="Customer attachment" />;
  else if (attachment.kind === "audio") preview = <audio controls src={url} className="media-audio" />;
  else if (attachment.kind === "pdf") {
    preview = (
      <div className="media-pdf">
        <iframe title="PDF preview" src={url} sandbox="" />
        <a href={url} target="_blank" rel="noreferrer" className="btn btn-sm">Open PDF</a>
      </div>
    );
  }
  return <div className="media-preview">{preview}</div>;
}

export function MediaDetails({ api, job }) {
  if (!job) return null;
  return (
    <div className="media-details">
      <div className="toolbar small">
        <StatusBadge status={job.status} text={attachmentStatusLabel(job.status)} />
        {job.lastErrorCode && <span className="danger-text">{job.lastErrorCode.replace(/_/g, " ").toLowerCase()}</span>}
        <span className="muted">attempt {job.attempts}/{job.maxAttempts}</span>
      </div>
      {job.attachments.map((attachment) => (
        <div key={attachment.index} className="media-attachment">
          <MediaAttachment api={api} jobId={job._id} attachment={attachment} />
          {attachment.errorMessage && <p className="danger-text small">{attachment.errorMessage}</p>}
          {attachment.extraction?.text && (
            <details>
              <summary>
                {METHOD_LABEL[attachment.extraction.method] || "Extracted text"}
                {attachment.extraction.language && ` · ${attachment.extraction.language}`}
                {attachment.extraction.reused && " · reused"}
                {(attachment.extraction.warnings || []).length > 0 && ` · ${attachment.extraction.warnings.join(", ").replace(/_/g, " ")}`}
              </summary>
              <pre className="extracted">{attachment.extraction.text}</pre>
            </details>
          )}
        </div>
      ))}
    </div>
  );
}
