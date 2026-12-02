// The shared graph.css is designed for a full-window web page: it redefines the
// same CSS token names the desktop uses, ships generic classes (.btn/.search-bar/
// .empty-state) and uses `position: fixed`. Imported globally that leaked into
// every desktop page (broke Marketplace) and overlapped the sidebar. We instead
// import a build-time SCOPED copy (all selectors under `.graphview-scope`,
// fixed→absolute) and render the view inside that scope container.
import "../styles/graph-view-scoped.css";

import { useEffect, useMemo, useState } from "react";
import { MyGraphView, type GraphApi } from "@kentzu213/graph-view";
import * as bridge from "../lib/aibase-api";
import { LiveProfilePanel } from "../components/LiveProfilePanel";
import { ReviewInboxPanel } from "../components/knowledge/ReviewInboxPanel";
import { MyGraphWorkspaceV2 } from "../components/v2/MyGraphWorkspaceV2";
import { createMyGraphWithCrmApi } from "../lib/mygraph-crm-overlay";
import { createOpenWebGuard, openMyGraphWebSafely } from "../lib/open-my-graph-web";
import { CRM_BACKFILL_UPDATED_EVENT } from "./customer-care-page-flow";

/**
 * Desktop "Knowledge Universe" page — a thin host around the shared
 * `@kentzu213/graph-view` component. The ~2300-line component that used to live
 * here is now published from izzi-web and consumed as a single source of truth;
 * this wrapper only injects the platform seams:
 *
 *  - `api`      → the Electron bridge adapter (renderer/lib/aibase-api), which
 *                 routes every call through `window.electronAPI.graph` so the JWT
 *                 stays in the main process. It structurally satisfies GraphApi.
 *  - `navigate` → the web used next/router to cross-link other AIBase pages; on
 *                 desktop those live on izziapi.com, so internal links open the
 *                 canonical web page in the user's default browser.
 *  - `detached` → the web's URL-param focus mode has no analogue on desktop, so
 *                 the view always renders in its normal in-app mode.
 */

// The bridge module's exported functions match the GraphApi surface 1:1.
const baseApi = bridge as unknown as GraphApi;

const IZZI_WEB = "https://izziapi.com";

function navigate(path: string): void {
  const url = path.startsWith("http")
    ? path
    : `${IZZI_WEB}${path.startsWith("/") ? "" : "/"}${path}`;
  void (
    window as unknown as {
      electronAPI?: { shell?: { openExternal?: (u: string) => void } };
    }
  ).electronAPI?.shell?.openExternal?.(url);
}

const OPEN_WEB_ERROR =
  "Không mở được trình duyệt. Hãy thử lại hoặc mở izziapi.com/aibase/my-graph.";

export default function MyGraphPage({ v2 = false }: { v2?: boolean } = {}) {
  const [openWebError, setOpenWebError] = useState<string | undefined>();
  const [openWebGuard] = useState(createOpenWebGuard);
  const [graphViewKey, setGraphViewKey] = useState(0);
  const [vaultOpen, setVaultOpen] = useState(false);
  const [liveOpen, setLiveOpen] = useState(false);
  const [vaultPendingCount, setVaultPendingCount] = useState(0);
  const api = useMemo(() => createMyGraphWithCrmApi(baseApi), []);
  const hasVaultSurface = Boolean(window.electronAPI?.vault || window.electronAPI?.knowledge);
  const hasLiveProfile = Boolean(window.electronAPI?.liveProfile);

  useEffect(() => {
    openWebGuard.setMounted(true);
    return () => openWebGuard.setMounted(false);
  }, [openWebGuard]);

  useEffect(() => () => api.dispose(), [api]);

  useEffect(() => api.onOverlayReady(() => {
    setGraphViewKey((k) => k + 1);
  }), [api]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    let lastScope = "";
    const refreshIfScopeChanged = async () => {
      try {
        const careApi = (window.electronAPI as typeof window.electronAPI & {
          customerCare?: { getSnapshot?: () => Promise<{ workspaceId?: string; pageConnection?: { state?: string } }> };
        })?.customerCare;
        const snap = await careApi?.getSnapshot?.();
        const scope = snap?.workspaceId ?? "";
        if (lastScope && scope !== lastScope) {
          api.invalidateCrmOverlay();
          setGraphViewKey((k) => k + 1);
        }
        lastScope = scope;
      } catch {
        // ignore snapshot check failures
      }
    };
    const onBackfill = () => {
      api.invalidateCrmOverlay();
      setGraphViewKey((k) => k + 1);
    };
    const onFocus = () => { void refreshIfScopeChanged(); };
    void refreshIfScopeChanged();
    window.addEventListener(CRM_BACKFILL_UPDATED_EVENT, onBackfill);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener(CRM_BACKFILL_UPDATED_EVENT, onBackfill);
      window.removeEventListener("focus", onFocus);
    };
  }, [api]);

  // Reuses the existing `graph:openMyGraphWeb` IPC; the web URL stays in main.
  // The helper logs a failure and resolves false, so there is no floating rejection (ledger #23).
  // Only the latest click on a mounted page may update the error.
  async function openMyGraphWeb(): Promise<void> {
    const isCurrent = openWebGuard.begin();
    const ok = await openMyGraphWebSafely(window.electronAPI?.graph?.openMyGraphWeb);
    if (isCurrent()) setOpenWebError(ok ? undefined : OPEN_WEB_ERROR);
  }

  if (v2) {
    return (
      <MyGraphWorkspaceV2
        graph={<MyGraphView key={graphViewKey} api={api} navigate={navigate} detached={false} />}
        headerActions={
          <>
            {hasVaultSurface && (
              <button
                type="button"
                className={`v2-button v2-button--ghost v2-mygraph__vault-btn${vaultOpen ? " is-active" : ""}`}
                aria-expanded={vaultOpen}
                onClick={() => {
                  setVaultOpen((prev) => {
                    const next = !prev;
                    if (next) setLiveOpen(false);
                    return next;
                  });
                }}
                title="Mở Izzi Vault (~/IzziVault), đồng bộ Cloud, nhập Obsidian/Codex & Hộp duyệt"
              >
                <span>Izzi Vault</span>
                {vaultPendingCount > 0 && (
                  <span className="v2-mygraph__vault-badge">{vaultPendingCount}</span>
                )}
              </button>
            )}
            {hasLiveProfile && (
              <button
                type="button"
                className={`v2-button v2-button--ghost v2-mygraph__header-btn${liveOpen ? " is-active" : ""}`}
                aria-expanded={liveOpen}
                onClick={() => {
                  setLiveOpen((prev) => {
                    const next = !prev;
                    if (next) setVaultOpen(false);
                    return next;
                  });
                }}
                title="Live.md — hồ sơ ký ức cục bộ chỉ lưu trên máy này"
              >
                Live.md
              </button>
            )}
          </>
        }
        aside={
          <>
            <LiveProfilePanel
              open={liveOpen}
              onOpenChange={setLiveOpen}
              hideLauncher
              anchor="top"
            />
            <ReviewInboxPanel
              open={vaultOpen}
              onOpenChange={setVaultOpen}
              hideLauncher
              anchor="top"
              onPendingCountChange={setVaultPendingCount}
            />
          </>
        }
        onOpenWeb={() => void openMyGraphWeb()}
        openWebError={openWebError}
      />
    );
  }

  // `.graphview-scope` both (a) confines the scoped graph.css to this subtree and
  // (b) is the positioning context: formerly-`fixed` toolbars/panels are now
  // `absolute`, so they anchor to this box (inside <main>) instead of the viewport
  // and no longer overlap the sidebar.
  // The Live.md panel sits OUTSIDE `.graphview-scope` on purpose: that scoped
  // stylesheet redefines the desktop's token names, and the panel should not
  // change appearance because of where it is mounted.
  return (
    <div style={{ position: "relative", width: "100%", height: "100%", overflow: "hidden" }}>
      <div
        className="graphview-scope"
        style={{ position: "relative", width: "100%", height: "100%", overflow: "hidden" }}
      >
        <MyGraphView key={graphViewKey} api={api} navigate={navigate} detached={false} />
      </div>
      <LiveProfilePanel />
      <ReviewInboxPanel />
    </div>
  );
}
