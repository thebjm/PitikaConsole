import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Button } from "../../components/ui";
import { VIEW_SHORTCUT_LABEL } from "./useSessionView";
import type { SessionView } from "./useSessionView";

/** The two toolbar buttons that enter Focus / Full screen. */
export function SessionViewButtons({ view, className }: { view: SessionView; className: string }) {
  return (
    <>
      <Button
        className={className}
        onClick={view.enterFocus}
        title={`Focus: hide the menus, sidebar and tabs so this session fills the window (${VIEW_SHORTCUT_LABEL})`}
      >
        Focus
      </Button>
      <Button
        className={className}
        onClick={view.enterFullscreen}
        title="Full screen: use the whole monitor (Esc to leave)"
      >
        Full screen
      </Button>
    </>
  );
}

const REVEAL_MS = 2500;
const HIDE_DELAY_MS = 700;

/**
 * Small toolbar floating at the top of a session in Focus or Full screen mode. It shows for a
 * moment on entry, then tucks away into a handle and comes back when the pointer reaches the
 * top edge (or the handle is tapped). `children` adds session controls, e.g. the special keys.
 */
export function SessionFloatingBar(props: {
  view: SessionView;
  label: string;
  children?: ReactNode;
}) {
  if (props.view.mode === "normal") return null;
  // Keyed by mode so the bar shows itself again on every switch.
  return <FloatingBar key={props.view.mode} {...props} />;
}

function FloatingBar({
  view,
  label,
  children,
}: {
  view: SessionView;
  label: string;
  children?: ReactNode;
}) {
  const [visible, setVisible] = useState(true);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const show = () => {
    clearTimeout(hideTimer.current);
    setVisible(true);
  };
  const hideSoon = (delay = HIDE_DELAY_MS) => {
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      setVisible(false);
    }, delay);
  };

  useEffect(() => {
    hideTimer.current = setTimeout(() => {
      setVisible(false);
    }, REVEAL_MS);
    return () => {
      clearTimeout(hideTimer.current);
    };
  }, []);

  const button = "!px-2 !py-0.5 text-xs";
  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 z-30 flex justify-center">
      {/* Hover strip along the top edge that brings the bar back. */}
      <div
        aria-hidden="true"
        className="pointer-events-auto absolute inset-x-0 top-0 h-2"
        onMouseEnter={show}
      />
      {visible ? (
        <div
          role="toolbar"
          aria-label="Session view"
          data-testid="session-floating-bar"
          className="pointer-events-auto mt-1 flex max-w-[calc(100%-1rem)] flex-wrap items-center justify-center gap-1 rounded-md border border-slate-600 bg-slate-900/90 px-2 py-1 text-xs text-slate-100 shadow-lg"
          onMouseEnter={show}
          onMouseLeave={() => {
            hideSoon();
          }}
          onFocus={show}
        >
          <span className="max-w-48 truncate px-1 font-medium">{label}</span>
          {children}
          {view.mode === "focus" ? (
            <Button className={button} onClick={view.enterFullscreen}>
              Full screen
            </Button>
          ) : (
            <Button className={button} onClick={view.enterFocus}>
              Focus
            </Button>
          )}
          <Button
            variant="primary"
            className={button}
            onClick={view.exit}
            title={view.mode === "fullscreen" ? "Leave full screen (Esc)" : VIEW_SHORTCUT_LABEL}
          >
            {view.mode === "fullscreen" ? "Exit full screen" : "Exit focus"}
          </Button>
        </div>
      ) : (
        <button
          type="button"
          aria-label="Show session controls"
          data-testid="session-floating-handle"
          className="pointer-events-auto mt-0.5 h-2 w-16 rounded-full bg-slate-400/70 hover:bg-slate-300"
          onMouseEnter={show}
          onClick={show}
        />
      )}
    </div>
  );
}
