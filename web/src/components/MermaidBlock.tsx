import { useEffect, useRef, useState, useSyncExternalStore } from "react";

function subscribeToTheme(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  return () => observer.disconnect();
}

function useIsDark(): boolean {
  return useSyncExternalStore(subscribeToTheme, () =>
    document.documentElement.classList.contains("dark"),
  );
}

export function MermaidBlock({ source }: { source: string }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const dark = useIsDark();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let active = true;
    setFailed(false);
    import("../mermaidRender")
      .then((m) => m.renderMermaidInto(host, source, dark))
      .catch(() => active && setFailed(true));
    return () => {
      active = false;
    };
  }, [source, dark]);

  return (
    <>
      <div
        ref={hostRef}
        role="img"
        aria-label="Mermaid diagram"
        hidden={failed}
        className="mermaid-diagram"
      />
      {failed && (
        <div role="alert" className="mermaid-error">
          <p>Unable to render this diagram.</p>
          <pre>
            <code>{source}</code>
          </pre>
        </div>
      )}
    </>
  );
}
