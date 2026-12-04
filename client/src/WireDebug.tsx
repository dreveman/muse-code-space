import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { applyUiTheme, loadUiTheme, type ColorMode, type UiTheme } from "./colorMode";
import { loadDeviceQuirksMode, saveDeviceQuirksMode, type DeviceQuirksMode } from "./deviceQuirks";
import { RelayDebugPanel } from "./RelayDebug";
import { ModelProviderSetupDialog } from "./ModelProviderSetup";
import type { CatalogModel } from "./modelLabel";
import { ProviderIcon } from "./ProviderIcons";
import { connectedProvidersFromModels } from "./providerSetup";
import {
  DISMISSED_ITEMS_EVENT,
  getDismissedUiItems,
  setUiItemDismissed,
  type DismissibleUiItemMeta,
} from "./starterExamples";

type WireEntry = {
  at: string;
  dir: string;
  method: string;
  ms?: number;
  ok?: boolean;
  params?: string;
  error?: string;
};

type PopoverPosition = {
  top: number;
  right: number;
  width: number;
};

type SettingsMenuItemProps = {
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  trailing?: ReactNode;
  onActivate: () => void;
};

export type SessionMenuAction = {
  key: string;
  label: string;
  description: string;
  disabled?: boolean;
  checked?: boolean;
  radio?: boolean;
  onActivate: () => void;
  secondaryAction?: {
    label: string;
    onActivate: () => void;
  };
};

export type SplitViewOption = {
  id: string;
  label: string;
  description: string;
  checked: boolean;
};

function detectUiBuildId(): string {
  if (typeof document === "undefined") return "dev";
  const jsSrc = document.querySelector<HTMLScriptElement>('script[src*="chunk-"]')?.getAttribute("src") ?? "";
  const cssHref = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"][href*="chunk-"]')?.getAttribute("href") ?? "";
  const jsHash = jsSrc.match(/chunk-([a-z0-9]+)\.js/i)?.[1];
  const cssHash = cssHref.match(/chunk-([a-z0-9]+)\.css/i)?.[1];
  if (jsHash && cssHash) return `${jsHash}·${cssHash.slice(0, 4)}`;
  return jsHash ?? cssHash ?? "dev";
}

const COLOR_MODE_OPTIONS: Array<{ value: ColorMode; label: string; description: string }> = [
  { value: "system", label: "System default", description: "Follow this device's appearance" },
  { value: "light", label: "Light", description: "Always use the light palette" },
  { value: "dark", label: "Dark", description: "Always use the dark palette" },
];

const UI_THEME_OPTIONS: Array<{ value: UiTheme; label: string; description: string }> = [
  { value: "system", label: "System default", description: "Liquid Glass on iOS, Web elsewhere" },
  { value: "web", label: "Web", description: "Standard web control styling" },
  { value: "liquid-glass", label: "Liquid Glass", description: "Translucent iOS glass control styling" },
];

function ActionMenuItem({ action, onDone }: { action: SessionMenuAction; onDone: () => void }) {
  const mainBtn = (
    <button
      type="button"
      className="wire-settings-item session-menu-action"
      role={action.radio ? "menuitemradio" : action.checked === undefined ? "menuitem" : "menuitemcheckbox"}
      aria-checked={action.checked}
      disabled={action.disabled}
      onClick={() => {
        if (action.checked === undefined) onDone();
        action.onActivate();
      }}
    >
      <span className="wire-settings-item-copy">
        <span className="wire-settings-item-label">{action.label}</span>
        <span className="wire-settings-item-description">{action.description}</span>
      </span>
      {action.radio ? (
        <span className="session-menu-radio-mark" aria-hidden="true">{action.checked ? "✓" : ""}</span>
      ) : action.checked !== undefined && (
        <span className={`wire-settings-switch${action.checked ? " active" : ""}`} aria-hidden="true"><span /></span>
      )}
    </button>
  );
  if (!action.secondaryAction) return mainBtn;
  return (
    <div className="wire-settings-item-row">
      {mainBtn}
      <button
        type="button"
        className="session-menu-secondary-btn"
        disabled={action.disabled}
        aria-label={action.secondaryAction.label}
        title={action.secondaryAction.label}
        onClick={() => {
          onDone();
          action.secondaryAction!.onActivate();
        }}
      >
        +
      </button>
    </div>
  );
}

function entryDirection(entry: WireEntry): "out" | "in" {
  return entry.dir === "→" ? "out" : "in";
}

function MenuIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
      <circle cx="5.5" cy="12" r="2" />
      <circle cx="12" cy="12" r="2" />
      <circle cx="18.5" cy="12" r="2" />
    </svg>
  );
}

function SettingsMenuItem({ label, description, checked, disabled = false, trailing, onActivate }: SettingsMenuItemProps) {
  return (
    <button
      type="button"
      className="wire-settings-item"
      role="menuitemcheckbox"
      aria-checked={checked}
      disabled={disabled}
      onClick={onActivate}
    >
      <span className="wire-settings-item-copy">
        <span className="wire-settings-item-label">{label}</span>
        <span className="wire-settings-item-description">{description}</span>
      </span>
      {trailing ?? (
        <span className={`wire-settings-switch${checked ? " active" : ""}`} aria-hidden="true">
          <span />
        </span>
      )}
    </button>
  );
}

// The transcript header's burger menu: view preferences, session actions
// (the touch-friendly path to rename/archive), and the wire-log toggle.
export function SessionMenu({
  actions = [],
  colorMode,
  onColorModeChange,
  showRawToolOutput,
  onToggleRawToolOutput,
  models,
  splitViewOptions,
  onSelectSplitSession,
}: {
  actions?: SessionMenuAction[];
  colorMode: ColorMode;
  onColorModeChange: (mode: ColorMode) => void;
  showRawToolOutput: boolean;
  onToggleRawToolOutput: () => void;
  models?: readonly CatalogModel[];
  splitViewOptions?: SplitViewOption[];
  onSelectSplitSession?: (targetSessionId: string | null) => void;
}) {
  const [panelVisible, setPanelVisible] = useState(false);
  const [relayVisible, setRelayVisible] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [providerSetupOpen, setProviderSetupOpen] = useState(false);
  const [uiTheme, setUiTheme] = useState<UiTheme>(loadUiTheme);
  const [quirksMode, setQuirksMode] = useState<DeviceQuirksMode>(loadDeviceQuirksMode);
  const [dismissedItems, setDismissedItems] = useState<DismissibleUiItemMeta[]>(getDismissedUiItems);
  const [popoverPosition, setPopoverPosition] = useState<PopoverPosition>({ top: 48, right: 12, width: 560 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const wireBodyRef = useRef<HTMLDivElement>(null);
  const followWireRef = useRef(true);
  const menuId = useId();

  const wireQuery = useQuery({
    queryKey: ["wireDebug"],
    queryFn: () => api.getWireDebug({}),
    enabled: panelVisible,
    refetchInterval: panelVisible ? 2000 : false,
  });
  const relayQuery = useQuery({
    queryKey: ["relayDebug"],
    queryFn: () => api.getRelayDebug({}),
    enabled: relayVisible,
    refetchInterval: relayVisible ? 2000 : false,
  });

  const entries: WireEntry[] = wireQuery.data?.ok === true ? wireQuery.data.entries : [];
  const readError = wireQuery.data?.ok === false ? wireQuery.data.error : null;
  const connectedProviders = connectedProvidersFromModels(models);
  const showPopover = menuOpen || panelVisible || relayVisible;

  // Wire entries arrive oldest first. Follow the bottom when the log opens
  // or the user is already there; don't interrupt someone reading history.
  useLayoutEffect(() => {
    if (panelVisible && followWireRef.current && wireBodyRef.current) {
      wireBodyRef.current.scrollTop = wireBodyRef.current.scrollHeight;
    }
  }, [panelVisible, wireQuery.data?.entries]);

  useEffect(() => {
    const onThemeChange = () => setUiTheme(loadUiTheme());
    const onQuirksChange = () => setQuirksMode(loadDeviceQuirksMode());
    const onDismissedChange = () => setDismissedItems(getDismissedUiItems());
    window.addEventListener("muse-code-space:ui-theme", onThemeChange);
    window.addEventListener("muse-code-space:device-quirks", onQuirksChange);
    window.addEventListener(DISMISSED_ITEMS_EVENT, onDismissedChange);
    return () => {
      window.removeEventListener("muse-code-space:ui-theme", onThemeChange);
      window.removeEventListener("muse-code-space:device-quirks", onQuirksChange);
      window.removeEventListener(DISMISSED_ITEMS_EVENT, onDismissedChange);
    };
  }, []);

  useEffect(() => {
    if (!showPopover) return;

    const updatePosition = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const margin = 12;
      const viewportWidth = window.innerWidth;
      const width = Math.min(560, Math.max(0, viewportWidth - (margin * 2)));
      const maxRight = Math.max(margin, viewportWidth - margin - width);
      const right = Math.min(Math.max(viewportWidth - rect.right, margin), maxRight);
      setPopoverPosition({ top: rect.bottom + 6, right, width });
    };

    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [showPopover]);

  useEffect(() => {
    if (!menuOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setMenuOpen(false);
      triggerRef.current?.focus();
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuOpen]);

  const popovers = showPopover && typeof document !== "undefined" ? createPortal(
    <div
      className="wire-debug-popovers"
      style={{
        top: `${popoverPosition.top}px`,
        right: `${popoverPosition.right}px`,
        width: `${popoverPosition.width}px`,
      }}
    >
      {menuOpen && (
        <div
          ref={menuRef}
          id={menuId}
          className="wire-settings-menu"
          role="menu"
          aria-label="Companion menu"
          style={{ maxHeight: `calc(100dvh - ${popoverPosition.top + 12}px)` }}
        >
          {((actions: readonly SessionMenuAction[]) =>
            actions.map((action) => (
              <ActionMenuItem key={action.key} action={action} onDone={() => setMenuOpen(false)} />
            )))(actions.filter((action) => action.checked === undefined))}
          {onSelectSplitSession && (
            <>
              <div className="session-menu-separator" role="separator" />
              <details className="session-menu-section" role="group" aria-label="Split view">
                <summary className="session-menu-heading">
                  <span>Split view</span>
                  <span className="session-menu-chevron" aria-hidden="true">›</span>
                </summary>
                {splitViewOptions && splitViewOptions.length > 0 ? (
                  splitViewOptions.map((option) => (
                    <ActionMenuItem
                      key={`split-${option.id}`}
                      action={{
                        key: `split-${option.id}`,
                        label: option.label,
                        description: option.description,
                        checked: option.checked,
                        radio: true,
                        onActivate: () => onSelectSplitSession(option.checked ? null : option.id),
                      }}
                      onDone={() => {}}
                    />
                  ))
                ) : (
                  <div className="wire-settings-empty-hint">
                    No other active conversations to link.
                  </div>
                )}
              </details>
            </>
          )}
          {actions.some((action) => action.checked !== undefined) && (
            <>
              {actions.some((action) => action.checked === undefined) && (
                <div className="session-menu-separator" role="separator" />
              )}
              <details className="session-menu-section" role="group" aria-label="View options">
                <summary className="session-menu-heading">
                  <span>View options</span>
                  <span className="session-menu-chevron" aria-hidden="true">›</span>
                </summary>
                {actions
                  .filter((action) => action.checked !== undefined)
                  .map((action) => (
                    <ActionMenuItem key={action.key} action={action} onDone={() => setMenuOpen(false)} />
                  ))}
              </details>
            </>
          )}
          <div className="session-menu-separator" role="separator" />
          <details className="session-menu-section" role="group" aria-label="Model providers">
            <summary className="session-menu-heading">
              <span>Model providers</span>
              <span className="session-menu-chevron" aria-hidden="true">›</span>
            </summary>
            {connectedProviders === undefined ? (
              <div className="wire-settings-empty-hint">
                Checking connected providers…
              </div>
            ) : connectedProviders.length > 0 ? (
              connectedProviders.map((provider) => (
                <div key={`provider-${provider.id}`} className="wire-settings-provider-row" role="menuitem">
                  <span className="wire-settings-provider-main">
                    <span className="wire-settings-provider-icon">
                      <ProviderIcon providerId={provider.id} size={16} />
                    </span>
                    <span className="wire-settings-item-copy">
                      <span className="wire-settings-item-label">{provider.name}</span>
                      <span className="wire-settings-item-description">
                        {provider.modelCount === 1 ? "1 model available" : `${provider.modelCount} models available`}
                      </span>
                    </span>
                  </span>
                  <span className="wire-settings-provider-status" aria-label="Connected">Connected</span>
                </div>
              ))
            ) : (
              <div className="wire-settings-empty-hint">
                No providers connected yet.
              </div>
            )}
            <ActionMenuItem
              action={{
                key: "connect-new-provider",
                label: "Connect new provider",
                description: "Open API accounts and copy setup prompts",
                onActivate: () => setProviderSetupOpen(true),
              }}
              onDone={() => setMenuOpen(false)}
            />
          </details>
          {dismissedItems.length > 0 && (
            <>
              <div className="session-menu-separator" role="separator" />
              <details className="session-menu-section" role="group" aria-label="Dismissed items">
                <summary className="session-menu-heading">
                  <span>Dismissed items</span>
                  <span className="session-menu-chevron" aria-hidden="true">›</span>
                </summary>
                {dismissedItems.map((item) => (
                  <ActionMenuItem
                    key={`restore-${item.id}`}
                    action={{
                      key: `restore-${item.id}`,
                      label: `Restore ${item.label.toLowerCase()}`,
                      description: item.description,
                      onActivate: () => setUiItemDismissed(item.id, false),
                    }}
                    onDone={() => {}}
                  />
                ))}
              </details>
            </>
          )}
          <div className="session-menu-separator" role="separator" />
          <details className="session-menu-section" role="group" aria-label="Color mode">
            <summary className="session-menu-heading">Color mode<span className="session-menu-chevron" aria-hidden="true">›</span></summary>
            {COLOR_MODE_OPTIONS.map((option) => (
              <ActionMenuItem
                key={option.value}
                action={{
                  key: `color-${option.value}`,
                  label: option.label,
                  description: option.description,
                  checked: colorMode === option.value,
                  radio: true,
                  onActivate: () => onColorModeChange(option.value),
                }}
                onDone={() => { /* Keep the menu open to compare palettes. */ }}
              />
            ))}
          </details>
          <div className="session-menu-separator" role="separator" />
          <details className="session-menu-section" role="group" aria-label="Theme">
            <summary className="session-menu-heading">Theme<span className="session-menu-chevron" aria-hidden="true">›</span></summary>
            {UI_THEME_OPTIONS.map((option) => (
              <ActionMenuItem
                key={option.value}
                action={{
                  key: `ui-theme-${option.value}`,
                  label: option.label,
                  description: option.description,
                  checked: uiTheme === option.value,
                  radio: true,
                  onActivate: () => {
                    applyUiTheme(option.value);
                    setUiTheme(option.value);
                  },
                }}
                onDone={() => { /* Keep the menu open to compare themes. */ }}
              />
            ))}
          </details>
          <div className="session-menu-separator" role="separator" />
          <details className="session-menu-section" role="group" aria-label="Debug">
            <summary className="session-menu-heading">Debug<span className="session-menu-chevron" aria-hidden="true">›</span></summary>
            <SettingsMenuItem
              label="Show raw tool output"
              description="Use unformatted tool arguments and output"
              checked={showRawToolOutput}
              onActivate={onToggleRawToolOutput}
            />
            <SettingsMenuItem
              label={panelVisible ? "Hide wire log" : "Show wire log"}
              description="View pilot ↔ backend traffic"
              checked={panelVisible}
              onActivate={() => { followWireRef.current = true; setRelayVisible(false); setPanelVisible((visible) => !visible); }}
            />
            <SettingsMenuItem
              label={relayVisible ? "Hide relay log" : "Show relay log"}
              description="View safe model-connection diagnostics"
              checked={relayVisible}
              onActivate={() => { setPanelVisible(false); setRelayVisible((visible) => !visible); }}
            />
            <SettingsMenuItem
              label="Simulate iPhone Duo quirk"
              description="Force asymmetric safe-area right border"
              checked={quirksMode === "force-iphone-duo"}
              onActivate={() => {
                const next: DeviceQuirksMode = quirksMode === "force-iphone-duo" ? "auto" : "force-iphone-duo";
                saveDeviceQuirksMode(next);
                setQuirksMode(next);
              }}
            />
            <div className="wire-settings-build" aria-label={`Build ${detectUiBuildId()}`}>
              <span className="wire-settings-item-label">Build</span>
              <code className="wire-settings-build-code">{detectUiBuildId()}</code>
            </div>
          </details>
        </div>
      )}

      {panelVisible && (
        <section className="wire-debug-log" aria-label="Pilot wire log">
          <div className="wire-debug-log-header">
            <span>pilot ↔ backend</span>
            <span>{entries.length} {entries.length === 1 ? "event" : "events"}</span>
          </div>
          <div ref={wireBodyRef} className="wire-debug-log-body" role="log" aria-live="polite" onScroll={(event) => {
            const body = event.currentTarget;
            followWireRef.current = body.scrollHeight - body.scrollTop - body.clientHeight <= 4;
          }}>
            {wireQuery.isPending ? (
              <p className="wire-debug-empty">Loading…</p>
            ) : entries.length === 0 ? (
              <p className="wire-debug-empty">No wire traffic yet. Send a prompt to capture it.</p>
            ) : (
              entries.map((entry, index) => (
                <div
                  key={`${entry.at}-${entry.method}-${index}`}
                  className={`wire-debug-entry dir-${entryDirection(entry)}`}
                >
                  <span className="wire-debug-time">{entry.at.slice(11, 19)}</span>
                  <span className="wire-debug-dir" aria-label={entryDirection(entry) === "out" ? "Sent" : "Received"}>{entry.dir}</span>
                  <span className="wire-debug-method">{entry.method}</span>
                  {typeof entry.ms === "number" && <span className="wire-debug-ms">{entry.ms}ms</span>}
                  {entry.ok === false && <span className="wire-debug-error">FAIL</span>}
                  {entry.params && <span className="wire-debug-params">{entry.params}</span>}
                  {entry.error && <span className="wire-debug-error wire-debug-error-detail">{entry.error}</span>}
                </div>
              ))
            )}
          </div>
        </section>
      )}

      {relayVisible && <RelayDebugPanel data={relayQuery.data} pending={relayQuery.isPending} />}

      {readError && panelVisible && (
        <div className="wire-debug-feedback" role="alert">{readError}</div>
      )}
    </div>,
    document.body,
  ) : null;

  return (
    <div className="wire-debug">
      <button
        ref={triggerRef}
        type="button"
        className={`wire-settings-trigger${panelVisible || relayVisible ? " active" : ""}`}
        onClick={() => setMenuOpen((open) => !open)}
        title="Companion menu"
        aria-label="Companion menu"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? menuId : undefined}
      >
        <MenuIcon />
        {(panelVisible || relayVisible) && <span className="wire-settings-active-dot" aria-label="Debug log visible" />}
      </button>
      {popovers}
      {providerSetupOpen && <ModelProviderSetupDialog onClose={() => {
        setProviderSetupOpen(false);
        triggerRef.current?.focus();
      }} />}
    </div>
  );
}
