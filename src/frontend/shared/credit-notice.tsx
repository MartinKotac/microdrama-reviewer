/** Shown to whoever opens the app when the OpenRouter credit has run out. */
export function CreditNotice() {
  return (
    <div className="notice" role="alert">
      <strong>Reviews are paused: the AI credit for this demo is used up.</strong> Please let the person who shared this
      link know, and it will be topped up shortly.
    </div>
  );
}
